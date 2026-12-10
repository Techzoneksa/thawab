/**
 * Daily security report — READ-ONLY. Scans the last 24 h and e-mails an Arabic
 * summary: "سليم ✅ / يحتاج انتباه ⚠️ / خطير 🔴".
 *
 *   node_modules/.bin/tsx scripts/security-report.ts [--dry-run] [--out file.html]
 *
 * It never changes application data, never blocks anyone, and sends nothing
 * anywhere except the report e-mail. Run daily by the systemd timer installed by
 * scripts/security-report-install.sh.
 *
 * Sources
 *   - every association DB in the tenant registry: failed / successful logins,
 *     sensitive audit events (users, roles, backups, period reopen, deletes…)
 *   - Nginx access logs (whole server): errors, scanners, attack patterns
 *   - SSH (journalctl): failed + accepted logins
 *   - server state diffed against yesterday: SSH keys, system users, cron,
 *     enabled services, listening ports, Thawab files, PM2 restarts
 *   - TLS certificates, disk, memory, the public demo
 *
 * Config: /root/thawab-security.json → {"to": "you@example.com"} (or REPORT_TO).
 * SMTP_* come from the environment or the app's ecosystem.config.cjs.
 * State (yesterday's snapshot): $SEC_STATE_DIR (default /var/lib/thawab-security).
 */
import { createHash, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { freemem, hostname, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import postgres from "postgres";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const OUT = args.includes("--out") ? args[args.indexOf("--out") + 1] : null;
const STATE_DIR = process.env.SEC_STATE_DIR || "/var/lib/thawab-security";
const NGINX_LOGS = (process.env.SEC_NGINX_LOGS || "/var/log/nginx/access.log,/var/log/nginx/access.log.1")
  .split(",")
  .filter(Boolean);
const NOW = Date.now();
const SINCE = new Date(NOW - 24 * 3600_000);
const SINCE_ISO = SINCE.toISOString();

// ------------------------------------------------------------------ helpers
type Level = "ok" | "warn" | "crit";
interface Finding {
  level: Level;
  section: string;
  text: string;
}
const findings: Finding[] = [];
const details: Record<string, string[]> = {};
const flag = (level: Level, section: string, text: string) => findings.push({ level, section, text });
const note = (section: string, line: string) => (details[section] ??= []).push(line);

function sh(cmd: string, a: string[], timeout = 20_000): string {
  try {
    return execFileSync(cmd, a, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
  } catch {
    return "";
  }
}
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const riyadhHour = (iso: string) => (new Date(iso).getUTCHours() + 3) % 24;
const top = <T,>(m: Map<T, number>, n = 5) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
const inc = <T,>(m: Map<T, number>, k: T, by = 1) => m.set(k, (m.get(k) ?? 0) + by);

// Load SMTP / registry env from the app's PM2 ecosystem file when not set.
function loadAppEnv() {
  const f = join(ROOT, "ecosystem.config.cjs");
  if (!existsSync(f)) return;
  try {
    const cfg = createRequire(import.meta.url)(f);
    const app = (cfg.apps || []).find((a: { name?: string }) => a.name === "thawab") || cfg.apps?.[0];
    for (const [k, v] of Object.entries(app?.env || {})) if (process.env[k] === undefined) process.env[k] = String(v);
  } catch (e) {
    note("ملاحظات", `تعذر قراءة إعدادات التطبيق: ${(e as Error).message}`);
  }
}

// ------------------------------------------------------------------ state
interface State {
  at?: string;
  sshKeys?: string[];
  sysUsers?: string[];
  cron?: Record<string, string>;
  services?: string[];
  ports?: string[];
  pm2Restarts?: Record<string, number>;
  sshIps?: string[];
  userIps?: Record<string, string[]>; // "tenant/userId" → known IPs
}
const statePath = join(STATE_DIR, "state.json");
const prev: State = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const FIRST_RUN = !prev.at;
const next: State = { at: new Date(NOW).toISOString(), userIps: { ...(prev.userIps ?? {}) } };
const newItems = (cur: string[], old?: string[]) => (old ? cur.filter((x) => !old.includes(x)) : []);

// ------------------------------------------------------------------ 1. associations
async function scanTenants() {
  const S = "الجمعيات";
  const file = process.env.THAWAB_TENANTS_FILE || "/root/thawab-tenants.json";
  const raw = process.env.TENANTS_JSON || (existsSync(file) ? readFileSync(file, "utf8") : "");
  if (!raw.trim()) {
    note(S, "لا يوجد سجل جمعيات على هذا الخادم.");
    return;
  }
  const registry = JSON.parse(raw) as Record<string, { databaseUrl?: string }>;
  const failedIpTenants = new Map<string, Set<string>>();

  for (const [slug, t] of Object.entries(registry)) {
    if (!t?.databaseUrl) continue;
    const sql = postgres(t.databaseUrl, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => {} });
    try {
      // failed logins
      const failed = await sql<{ email: string; ip: string; at: string }[]>`
        SELECT email, ip, at FROM login_attempts WHERE success = false AND at >= ${SINCE_ISO}`;
      const byIp = new Map<string, number>();
      const byEmail = new Map<string, number>();
      for (const f of failed) {
        inc(byIp, f.ip || "?");
        inc(byEmail, f.email || "?");
        (failedIpTenants.get(f.ip) ?? failedIpTenants.set(f.ip, new Set()).get(f.ip)!).add(slug);
      }
      note(S, `<b>${esc(slug)}</b>: محاولات دخول فاشلة ${failed.length}`);
      if (failed.length >= 20) flag("warn", S, `${slug}: ${failed.length} محاولة دخول فاشلة خلال 24 ساعة`);
      for (const [ip, n] of top(byIp)) {
        if (n >= 10) flag("warn", S, `${slug}: العنوان ${ip} حاول الدخول ${n} مرة وفشل (تخمين كلمات مرور محتمل)`);
      }
      if (failed.length)
        note(S, `&nbsp;&nbsp;أكثر الحسابات استهدافاً: ${top(byEmail, 3).map(([e, n]) => `${esc(e)} (${n})`).join("، ")}`);

      // successful logins (sessions created)
      const logins = await sql<{ user_id: string; ip: string; created_at: string; name: string; role: string }[]>`
        SELECT s.user_id, s.ip, s.created_at, u.name, u.role
          FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.created_at >= ${SINCE_ISO}`;
      note(S, `&nbsp;&nbsp;تسجيلات دخول ناجحة: ${logins.length}`);
      const ipsPerUser = new Map<string, Set<string>>();
      for (const l of logins) {
        const key = `${slug}/${l.user_id}`;
        const isAdmin = l.role === "role-admin";
        (ipsPerUser.get(key) ?? ipsPerUser.set(key, new Set()).get(key)!).add(l.ip);
        const h = riyadhHour(l.created_at);
        if (h < 5)
          flag(isAdmin ? "warn" : "ok", "أشياء مريبة", `${slug}: دخول ${l.name} الساعة ${h}:00 فجراً (بتوقيت الرياض) من ${l.ip}`);
        const known = next.userIps![key] ?? [];
        if (l.ip && !known.includes(l.ip)) {
          if (known.length && !FIRST_RUN)
            flag(isAdmin ? "warn" : "ok", "أشياء مريبة", `${slug}: ${l.name} دخل من عنوان جديد ${l.ip}`);
          next.userIps![key] = [...known, l.ip].slice(-50);
        }
      }
      for (const [key, ips] of ipsPerUser)
        if (ips.size >= 4) flag("warn", "أشياء مريبة", `${key.split("/")[0]}: حساب واحد دخل من ${ips.size} عناوين مختلفة خلال يوم`);

      // sensitive audit events
      const ev = await sql<{ action: string; entity_type: string; user_name: string; description: string; ip: string; timestamp: string }[]>`
        SELECT action, entity_type, user_name, description, ip, timestamp FROM audit_log
         WHERE timestamp >= ${SINCE_ISO}
           AND (entity_type IN ('user','role')
                OR action IN ('backup_restore','backup_download','PERIOD_REOPENED','reopen','delete','void',
                              'cancel','disable','activate','unlock','import','export'))
         ORDER BY timestamp`;
      const bulk = new Map<string, number>();
      for (const e of ev) {
        const who = e.user_name || "؟";
        const line = `${slug}: ${who} — ${e.description || `${e.action} ${e.entity_type}`}`;
        if (e.action === "backup_restore") flag("crit", S, `${line} (استعادة نسخة احتياطية)`);
        else if (e.entity_type === "role") flag("warn", S, `${line} (تعديل صلاحيات)`);
        else if (e.entity_type === "user") flag("warn", S, line);
        else if (["backup_download", "PERIOD_REOPENED", "reopen", "export"].includes(e.action)) flag("warn", "أشياء مريبة", line);
        if (["delete", "void", "cancel"].includes(e.action)) inc(bulk, who);
      }
      for (const [who, n] of bulk)
        if (n >= 10) flag("warn", "أشياء مريبة", `${slug}: ${who} نفّذ ${n} عملية حذف/إلغاء خلال يوم (عمليات بالجملة)`);
      note(S, `&nbsp;&nbsp;أحداث حساسة في سجل التدقيق: ${ev.length}`);

      // new admin accounts
      const admins = await sql<{ name: string; email: string }[]>`
        SELECT name, email FROM users WHERE role = 'role-admin' AND created_at >= ${SINCE_ISO}`;
      for (const a of admins) flag("crit", S, `${slug}: حساب مدير جديد — ${a.name} (${a.email})`);
    } catch (e) {
      flag("warn", S, `${slug}: تعذر فحص قاعدة البيانات (${(e as Error).message.slice(0, 120)})`);
    } finally {
      await sql.end({ timeout: 5 });
    }
  }
  for (const [ip, set] of failedIpTenants)
    if (set.size >= 2 && ip) flag("warn", "أشياء مريبة", `العنوان ${ip} حاول الدخول إلى أكثر من جمعية: ${[...set].join("، ")}`);
}

// ------------------------------------------------------------------ 2. nginx
const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const LINE = /^(\S+) \S+ \S+ \[(\d\d)\/(\w{3})\/(\d{4}):(\d\d):(\d\d):(\d\d) ([+-]\d{4})\] "(\S+) ([^"]*?) HTTP\/[\d.]+" (\d{3})/;
const SCAN = /\/\.(env|git|aws|ssh)\b|wp-(admin|login|content|includes)|phpmyadmin|xmlrpc\.php|\/etc\/passwd|\.\.\/|\.\.%2f|cgi-bin|\/vendor\/phpunit|\/actuator|\/server-status|\/boaform|\.php(\?|$)/i;
const INJECT = /union(\s|%20|\+)+select|(%27|')(\s|%20|\+)*(or|and)(\s|%20|\+)+\d|<script|%3cscript|sleep\(\d|benchmark\(|\$\{jndi:/i;

async function scanNginx() {
  const S = "حركة المواقع (Nginx)";
  let total = 0, e5 = 0, e4 = 0, scans = 0, inj = 0;
  const ipCount = new Map<string, number>();
  const scanIp = new Map<string, number>();
  const injSamples: string[] = [];
  let read = 0;
  for (const f of NGINX_LOGS) {
    if (!existsSync(f)) continue;
    read++;
    const input = f.endsWith(".gz") ? createReadStream(f).pipe(createGunzip()) : createReadStream(f);
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      const m = LINE.exec(line);
      if (!m) continue;
      const tz = m[8];
      const ts = Date.UTC(+m[4], MONTHS[m[3]], +m[2], +m[5], +m[6], +m[7]) -
        (tz[0] === "-" ? -1 : 1) * (+tz.slice(1, 3) * 60 + +tz.slice(3)) * 60_000;
      if (ts < SINCE.getTime()) continue;
      total++;
      const ip = m[1], path = m[10], st = +m[11];
      inc(ipCount, ip);
      if (st >= 500) e5++;
      else if (st === 401 || st === 403) e4++;
      if (SCAN.test(path)) { scans++; inc(scanIp, ip); }
      if (INJECT.test(path)) {
        inj++;
        const sample = `${ip} ${path.slice(0, 90)}`;
        if (injSamples.length < 3 && !injSamples.includes(sample)) injSamples.push(sample);
      }
    }
  }
  if (!read) { note(S, "لم أجد سجلات Nginx."); return; }
  note(S, `طلبات خلال 24 ساعة (كل مواقع الخادم): ${total.toLocaleString("en")}`);
  note(S, `أخطاء خادم 5xx: ${e5} · مرفوضة 401/403: ${e4}`);
  note(S, `محاولات مسح/بحث عن ثغرات معروفة: ${scans} · أنماط حقن: ${inj}`);
  note(S, `أكثر العناوين طلباً: ${top(ipCount).map(([ip, n]) => `${ip} (${n})`).join("، ")}`);
  if (scans) note(S, `أكثر الماسحين: ${top(scanIp, 3).map(([ip, n]) => `${ip} (${n})`).join("، ")}`);
  for (const s of injSamples) note(S, `عينة حقن: <code>${esc(s)}</code>`);
  if (e5 >= 200) flag("warn", S, `${e5} خطأ خادم (5xx) خلال يوم — قد يكون عطلاً أو ضغطاً`);
  if (inj >= 20) flag("warn", S, `${inj} طلباً بأنماط حقن (SQL/سكربت) — محاولات اختراق آلية`);
  for (const [ip, n] of top(ipCount, 3)) if (n >= 50_000) flag("warn", S, `العنوان ${ip} أرسل ${n} طلباً خلال يوم (ضغط غير طبيعي)`);
}

// ------------------------------------------------------------------ 3. SSH
function scanSsh() {
  const S = "الدخول إلى الخادم (SSH)";
  const out = sh("journalctl", ["-u", "ssh", "-u", "sshd", "--since", "24 hours ago", "-o", "cat", "--no-pager"]);
  if (!out) { note(S, "لا توجد سجلات SSH متاحة."); return; }
  const failIp = new Map<string, number>();
  const accepted: string[] = [];
  for (const l of out.split("\n")) {
    let m = /Failed \S+ for (?:invalid user )?\S+ from (\S+)/.exec(l) || /Invalid user \S+ from (\S+)/.exec(l);
    if (m) { inc(failIp, m[1]); continue; }
    m = /Accepted (\S+) for (\S+) from (\S+)/.exec(l);
    if (m) accepted.push(`${m[2]}@${m[3]} (${m[1]})`);
  }
  const fails = [...failIp.values()].reduce((a, b) => a + b, 0);
  const f2b = sh("systemctl", ["is-active", "fail2ban"]).trim() === "active";
  note(S, `محاولات دخول فاشلة: ${fails} من ${failIp.size} عنوان · fail2ban: ${f2b ? "يعمل ✅" : "غير مفعّل"}`);
  if (fails) note(S, `أكثر المحاولين: ${top(failIp, 3).map(([ip, n]) => `${ip} (${n})`).join("، ")}`);
  const ips = [...new Set(accepted.map((a) => a.split("@")[1].split(" ")[0]))];
  note(S, `دخول ناجح: ${accepted.length ? [...new Set(accepted)].join("، ") : "لا يوجد"}`);
  for (const ip of newItems(ips, prev.sshIps))
    flag("warn", "أشياء مريبة", `دخول ناجح إلى الخادم (SSH) من عنوان جديد: ${ip} — تأكد أنه أنت`);
  next.sshIps = [...new Set([...(prev.sshIps ?? []), ...ips])].slice(-100);
  if (fails >= 100 && !f2b) flag("warn", S, `${fails} محاولة تخمين على SSH و fail2ban غير مفعّل`);
}

// ------------------------------------------------------------------ 4. server state diff
function scanServerState() {
  const S = "أشياء مريبة";
  // SSH keys
  const keyFiles = ["/root/.ssh/authorized_keys", ...(existsSync("/home") ? readdirSync("/home").map((u) => `/home/${u}/.ssh/authorized_keys`) : [])];
  const keys: string[] = [];
  for (const f of keyFiles)
    if (existsSync(f))
      for (const l of readFileSync(f, "utf8").split("\n"))
        if (l.trim() && !l.startsWith("#")) keys.push(`${f.split("/.ssh")[0]}:${l.trim().split(/\s+/).slice(-1)[0]}:${sha(l.trim())}`);
  for (const k of newItems(keys, prev.sshKeys)) flag("crit", S, `مفتاح SSH جديد أُضيف: ${k.split(":").slice(0, 2).join(" — ")}`);
  next.sshKeys = keys;

  // system users with a login shell
  const users = existsSync("/etc/passwd")
    ? readFileSync("/etc/passwd", "utf8").split("\n").filter((l) => l && !/(nologin|false|sync)$/.test(l)).map((l) => l.split(":")[0])
    : [];
  for (const u of newItems(users, prev.sysUsers)) flag("crit", S, `مستخدم نظام جديد يستطيع الدخول: ${u}`);
  next.sysUsers = users;

  // cron
  const cron: Record<string, string> = {};
  for (const f of ["/etc/crontab"]) if (existsSync(f)) cron[f] = sha(readFileSync(f));
  for (const d of ["/etc/cron.d", "/var/spool/cron/crontabs"])
    if (existsSync(d)) for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isFile()) cron[p] = sha(readFileSync(p)); }
  if (prev.cron)
    for (const [f, h] of Object.entries(cron)) {
      if (!(f in prev.cron)) flag("crit", S, `مهمة مجدولة جديدة: ${f}`);
      else if (prev.cron[f] !== h) flag("crit", S, `تغيّرت مهمة مجدولة: ${f}`);
    }
  next.cron = cron;

  // enabled services
  const services = sh("systemctl", ["list-unit-files", "--type=service", "--state=enabled", "--no-legend", "--no-pager"])
    .split("\n").map((l) => l.trim().split(/\s+/)[0]).filter(Boolean);
  for (const s of newItems(services, prev.services)) flag("warn", S, `خدمة نظام جديدة مفعّلة: ${s}`);
  if (services.length) next.services = services;

  // public listening ports
  const ports = [...new Set(sh("ss", ["-ltnH"]).split("\n").map((l) => l.trim().split(/\s+/)[3]).filter(Boolean)
    .filter((a) => !/^(127\.|\[::1\]|::1)/.test(a)))];
  for (const p of newItems(ports, prev.ports)) flag("warn", S, `منفذ جديد مفتوح للشبكة: ${p}`);
  if (ports.length) next.ports = ports;

  // Thawab files changed outside a deploy
  const dirty = sh("git", ["-C", ROOT, "status", "--porcelain", "--untracked-files=no"]).trim();
  if (dirty) flag("crit", S, `ملفات ثواب على الخادم معدّلة خارج النشر الرسمي: ${esc(dirty.split("\n").slice(0, 5).join(" ، "))}`);
}

// ------------------------------------------------------------------ 5. health
function scanHealth() {
  const S = "صحة الخادم";
  // PM2
  try {
    const list = JSON.parse(sh("pm2", ["jlist"]) || "[]") as { name: string; pm2_env: { status: string; restart_time: number } }[];
    const restarts: Record<string, number> = {};
    for (const p of list) {
      restarts[p.name] = p.pm2_env.restart_time;
      const delta = p.pm2_env.restart_time - (prev.pm2Restarts?.[p.name] ?? p.pm2_env.restart_time);
      if (p.name === "thawab" && p.pm2_env.status !== "online") flag("crit", S, `تطبيق ثواب متوقف (${p.pm2_env.status})`);
      else if (p.pm2_env.status !== "online") flag("warn", S, `التطبيق ${p.name} حالته ${p.pm2_env.status}`);
      if (delta >= 3) flag("warn", S, `التطبيق ${p.name} أُعيد تشغيله ${delta} مرات منذ آخر تقرير (قد يكون ينهار)`);
    }
    note(S, `تطبيقات PM2: ${list.map((p) => `${p.name} ${p.pm2_env.status === "online" ? "✅" : "❌"}`).join("، ")}`);
    if (list.length) next.pm2Restarts = restarts;
  } catch { note(S, "تعذر قراءة PM2."); }

  // certificates
  const live = "/etc/letsencrypt/live";
  if (existsSync(live))
    for (const n of readdirSync(live)) {
      const f = join(live, n, "cert.pem");
      if (!existsSync(f) || !/jaadpro/.test(n)) continue;
      try {
        const c = new X509Certificate(readFileSync(f));
        const days = Math.floor((Date.parse(c.validTo) - NOW) / 86_400_000);
        const names = (c.subjectAltName || "").replace(/DNS:/g, "");
        note(S, `شهادة ${esc(n)}: ${days} يوماً متبقية (${esc(names)})`);
        if (days <= 7) flag("crit", S, `شهادة ${n} تنتهي خلال ${days} أيام`);
        else if (days <= 14) flag("warn", S, `شهادة ${n} تنتهي خلال ${days} يوماً`);
      } catch { /* ignore unreadable */ }
    }

  // disk + memory
  const df = sh("df", ["-P", "/"]).split("\n")[1]?.trim().split(/\s+/);
  if (df) {
    const pct = parseInt(df[4]);
    note(S, `المساحة المستخدمة: ${df[4]}`);
    if (pct >= 90) flag("crit", S, `المساحة شبه ممتلئة: ${df[4]}`);
    else if (pct >= 80) flag("warn", S, `المساحة المستخدمة مرتفعة: ${df[4]}`);
  }
  const memPct = Math.round((1 - freemem() / totalmem()) * 100);
  note(S, `الذاكرة: ${memPct}% مستخدمة (يشمل الذاكرة المؤقتة)`);
}

// ------------------------------------------------------------------ 6. demo
async function scanDemo() {
  const S = "النسخة التجريبية";
  process.env.TENANTS_JSON ||= "{}";
  const { demoPgUrl } = await import("../src/server/demo/manager.ts");
  const url = demoPgUrl();
  if (!url) { note(S, "غير مفعّلة على هذا الخادم."); return; }
  const sql = postgres(url, { max: 1, prepare: false, connect_timeout: 10, onnotice: () => {} });
  try {
    const st = (await sql`SELECT coalesce(sum(started),0)::int s, coalesce(sum(rate_limited),0)::int r, coalesce(sum(full_refused),0)::int f
                            FROM demo_stats WHERE day >= (current_date - 1)`.catch(() => [{ s: 0, r: 0, f: 0 }]))[0];
    const live = (await sql`SELECT count(*)::int c FROM demo_sessions`)[0].c;
    const orphans = (await sql`SELECT count(*)::int c FROM pg_database d WHERE d.datname ~ '^demo_[a-f0-9]{24}$'
                       AND NOT EXISTS (SELECT 1 FROM demo_sessions s WHERE s.db_name = d.datname)`)[0].c;
    note(S, `تجارب بدأت (أمس واليوم): ${st.s} · مفتوحة الآن: ${live} · رُفضت لتجاوز الحد: ${st.r} · رُفضت لامتلاء السعة: ${st.f}`);
    if (st.r >= 20) flag("warn", S, `${st.r} محاولة تجاوزت حد إنشاء التجارب — قد يكون استغلالاً آلياً للديمو`);
    if (orphans) flag("warn", S, `${orphans} قاعدة ديمو يتيمة لم تُحذف`);
  } catch (e) {
    flag("warn", S, `تعذر فحص الديمو (${(e as Error).message.slice(0, 100)})`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

// ------------------------------------------------------------------ report
function render(): { subject: string; html: string; text: string } {
  const crit = findings.filter((f) => f.level === "crit");
  const warn = findings.filter((f) => f.level === "warn");
  const info = findings.filter((f) => f.level === "ok");
  const [badge, color, label] = crit.length
    ? ["🔴", "#b42318", "خطير — يحتاج تصرفاً"]
    : warn.length
      ? ["⚠️", "#b54708", "يحتاج انتباه"]
      : ["✅", "#067647", "سليم"];
  const day = new Date(NOW + 3 * 3600_000).toISOString().slice(0, 10);
  const list = (arr: Finding[], c: string) =>
    arr.length ? `<ul style="margin:6px 0 12px;padding-inline-start:20px">${arr.map((f) => `<li style="margin:4px 0;color:${c}"><b>${esc(f.section)}:</b> ${esc(f.text)}</li>`).join("")}</ul>` : "";
  const sections = Object.entries(details)
    .map(([s, lines]) => `<h3 style="margin:18px 0 6px;font-size:15px;color:#0b1f3a">${esc(s)}</h3><div style="font-size:13px;line-height:1.9;color:#344054">${lines.join("<br>")}</div>`)
    .join("");
  const html = `<!doctype html><html dir="rtl" lang="ar"><body style="margin:0;background:#f2f4f7;font-family:Tahoma,Arial,sans-serif">
<div style="max-width:680px;margin:20px auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e4e7ec">
<div style="background:#0b1f3a;color:#fff;padding:16px 22px"><div style="font-size:18px;font-weight:bold">تقرير الأمان اليومي — ثواب</div>
<div style="font-size:12px;opacity:.8">${day} · آخر 24 ساعة · الخادم ${esc(hostname())}</div></div>
<div style="padding:18px 22px">
<div style="font-size:20px;font-weight:bold;color:${color};margin-bottom:8px">${badge} ${label}</div>
${FIRST_RUN ? `<p style="color:#475467;font-size:13px">هذا أول تقرير: أخذتُ صورة أساسية للخادم (مفاتيح SSH، المستخدمين، المهام المجدولة، المنافذ). من الغد يظهر لك أي جديد مقارنة بها.</p>` : ""}
${crit.length ? `<h3 style="color:#b42318;margin:12px 0 0">🔴 خطير</h3>${list(crit, "#b42318")}` : ""}
${warn.length ? `<h3 style="color:#b54708;margin:12px 0 0">⚠️ يحتاج انتباه</h3>${list(warn, "#b54708")}` : ""}
${info.length ? `<h3 style="color:#475467;margin:12px 0 0">ℹ️ للعلم</h3>${list(info, "#475467")}` : ""}
${!crit.length && !warn.length ? `<p style="color:#067647">لا شيء يستدعي القلق خلال آخر 24 ساعة.</p>` : ""}
<hr style="border:0;border-top:1px solid #eaecf0;margin:18px 0">${sections}
<p style="font-size:11px;color:#98a2b3;margin-top:22px">هذا الفحص للقراءة فقط: لا يعدّل أي بيانات ولا يحظر أحداً تلقائياً.</p>
</div></div></body></html>`;
  const text = [
    `${badge} ${label} — ${day}`,
    ...crit.map((f) => `[خطير] ${f.section}: ${f.text}`),
    ...warn.map((f) => `[انتباه] ${f.section}: ${f.text}`),
    ...info.map((f) => `[للعلم] ${f.section}: ${f.text}`),
    "",
    ...Object.entries(details).flatMap(([s, l]) => [`== ${s}`, ...l.map((x) => x.replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " "))]),
  ].join("\n");
  return { subject: `[ثواب] تقرير الأمان اليومي ${badge} ${label} — ${day}`, html, text };
}

async function send(r: { subject: string; html: string; text: string }) {
  const cfgFile = process.env.SEC_CONFIG || "/root/thawab-security.json";
  const to = process.env.REPORT_TO || (existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, "utf8")).to : "");
  if (!to) throw new Error(`no recipient (set "to" in ${cfgFile})`);
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_SECURE, SMTP_FROM } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) throw new Error("SMTP is not configured (SMTP_HOST/SMTP_USER/SMTP_PASS)");
  const nodemailer = (await import("nodemailer")).default;
  const port = Number(SMTP_PORT || 465);
  const tx = nodemailer.createTransport({
    host: SMTP_HOST, port, secure: SMTP_SECURE ? SMTP_SECURE === "true" : port === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
  await tx.sendMail({ from: SMTP_FROM || SMTP_USER, to, subject: r.subject, html: r.html, text: r.text });
}

// ------------------------------------------------------------------ main
loadAppEnv();
const steps: [string, () => unknown][] = [
  ["الجمعيات", scanTenants], ["Nginx", scanNginx], ["SSH", scanSsh],
  ["حالة الخادم", scanServerState], ["الصحة", scanHealth], ["الديمو", scanDemo],
];
for (const [name, fn] of steps) {
  try { await fn(); } catch (e) { flag("warn", "ملاحظات", `تعذر إكمال فحص ${name}: ${(e as Error).message.slice(0, 150)}`); }
}
const report = render();
if (OUT) writeFileSync(OUT, report.html);
if (DRY) {
  console.log(report.subject + "\n\n" + report.text);
} else {
  try {
    await send(report);
    console.log(`[security-report] sent: ${report.subject}`);
  } catch (e) {
    mkdirSync(join(STATE_DIR, "reports"), { recursive: true, mode: 0o700 });
    const f = join(STATE_DIR, "reports", `${new Date(NOW).toISOString().slice(0, 10)}.html`);
    writeFileSync(f, report.html, { mode: 0o600 });
    console.error(`[security-report] e-mail failed (${(e as Error).message}); saved to ${f}`);
    process.exitCode = 2;
  }
}
// Save today's snapshot only after a complete run (dry runs don't move the baseline).
if (!DRY) {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(statePath, JSON.stringify(next, null, 1), { mode: 0o600 });
}
process.exit(process.exitCode ?? 0);
