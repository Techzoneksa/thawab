/**
 * Public demo (thawabdemo.<BASE_DOMAIN>) — one throw-away database per visitor.
 *
 * Every visitor who presses "ابدأ التجربة" gets a PRIVATE copy of a fictional
 * association, cloned in ~1s from a template database
 * (`CREATE DATABASE demo_<sid> TEMPLATE thawab_demo_template`). Visitors never
 * share data, so one prospect's edits can never show up for another, and the
 * real associations (nsba, radifa, …) are untouched: their databases live on
 * other servers that the demo's Postgres role cannot even reach.
 *
 * Lifetime of a sandbox:
 *   - ended immediately on logout / "إنهاء التجربة"  → database dropped
 *   - ended after DEMO_IDLE_MIN minutes without a request (closed the tab)
 *   - ended after DEMO_MAX_MIN minutes at most, whatever happens
 * A sweeper runs every minute and also drops orphaned demo_* databases (e.g.
 * after a crash), so nothing accumulates.
 *
 * CONFIG (inert when absent — the demo host then shows "unavailable"):
 *   DEMO_PG_URL  or the file $THAWAB_DEMO_FILE (default /root/thawab-demo.json,
 *                {"pgUrl": "postgres://thawab_demo:…@127.0.0.1:5432/thawab_demo_control"})
 *                The role needs only LOGIN + CREATEDB (NOT superuser). It owns the
 *                control DB, the template and every sandbox it creates.
 *   DEMO_HOST        subdomain label of the demo (default "thawabdemo")
 *   DEMO_TEMPLATE_DB template database name (default "thawab_demo_template")
 *   DEMO_IDLE_MIN / DEMO_MAX_MIN / DEMO_MAX_ACTIVE (30 / 120 / 25)
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import postgres from "postgres";
import type { TenantContext } from "../db/tenant-context";

export const DEMO_COOKIE = "thawab_demo";
export const DEMO_USER_ID = "USR-demo";

const SID_RE = /^[a-f0-9]{24}$/;

function num(name: string, dflt: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

export const demoConfig = {
  hostLabel: (process.env.DEMO_HOST || "thawabdemo").toLowerCase(),
  templateDb: process.env.DEMO_TEMPLATE_DB || "thawab_demo_template",
  idleMin: num("DEMO_IDLE_MIN", 30),
  maxMin: num("DEMO_MAX_MIN", 120),
  maxActive: num("DEMO_MAX_ACTIVE", 25),
};

let _pgUrl: string | null | undefined;
/** The control-database URL, or null when the demo is not configured. */
export function demoPgUrl(): string | null {
  if (_pgUrl !== undefined) return _pgUrl;
  let url = process.env.DEMO_PG_URL?.trim() || "";
  if (!url) {
    const file = process.env.THAWAB_DEMO_FILE || "/root/thawab-demo.json";
    try {
      if (existsSync(file)) url = String(JSON.parse(readFileSync(file, "utf8")).pgUrl || "").trim();
    } catch {
      url = "";
    }
  }
  _pgUrl = url || null;
  return _pgUrl;
}

/** True when `host` is the demo host (thawabdemo.<BASE_DOMAIN> or thawabdemo.*). */
export function isDemoHost(host: string): boolean {
  const h = (host || "").split(":")[0].trim().toLowerCase();
  const base = (process.env.BASE_DOMAIN || "").trim().toLowerCase();
  if (base) return h === `${demoConfig.hostLabel}.${base}`;
  return h.split(".")[0] === demoConfig.hostLabel;
}

export function dbNameFor(sid: string): string {
  return `demo_${sid}`;
}

/** Connection string for one sandbox: the control URL with the database swapped. */
export function sandboxUrl(sid: string): string {
  const u = new URL(demoPgUrl()!);
  u.pathname = "/" + dbNameFor(sid);
  return u.toString();
}

export function demoTenant(sid: string, host: string): TenantContext {
  return { id: dbNameFor(sid), host, databaseUrl: sandboxUrl(sid), demo: true, poolMax: 2 };
}

/** Quote an identifier we generated ourselves (still validated, belt and braces). */
function ident(name: string): string {
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("bad identifier");
  return `"${name}"`;
}

// ---------------------------------------------------------------- control DB

let _admin: ReturnType<typeof postgres> | null = null;
let _ready: Promise<void> | null = null;

function admin() {
  if (!_admin) {
    _admin = postgres(demoPgUrl()!, {
      max: 3,
      prepare: false,
      onnotice: () => {},
      idle_timeout: 30,
      connect_timeout: 10,
    });
  }
  return _admin;
}

function ready(): Promise<void> {
  if (!_ready) {
    _ready = admin()`
      CREATE TABLE IF NOT EXISTS demo_sessions (
        sid        text PRIMARY KEY,
        db_name    text NOT NULL,
        ip         text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        last_seen  timestamptz NOT NULL DEFAULT now()
      )`
      .then(
        () => admin()`
          CREATE TABLE IF NOT EXISTS demo_stats (
            day          date PRIMARY KEY,
            started      int NOT NULL DEFAULT 0,
            rate_limited int NOT NULL DEFAULT 0,
            full_refused int NOT NULL DEFAULT 0
          )`,
      )
      .then(() => undefined);
    _ready.catch(() => {
      _ready = null;
    });
  }
  return _ready;
}

/** Daily counters for the security report (best effort, never throws). */
async function bump(col: "started" | "rate_limited" | "full_refused") {
  try {
    await admin().unsafe(
      `INSERT INTO demo_stats (day, ${col}) VALUES (current_date, 1)
       ON CONFLICT (day) DO UPDATE SET ${col} = demo_stats.${col} + 1`,
    );
  } catch {
    /* stats are informational only */
  }
}

// ---------------------------------------------------------------- lifecycle

export class DemoError extends Error {
  constructor(
    public code: "NOT_CONFIGURED" | "FULL" | "RATE_LIMITED" | "FAILED",
    message: string,
  ) {
    super(message);
  }
}

// Per-IP start limit (in memory): at most 4 new sandboxes per 10 minutes.
const _starts = new Map<string, number[]>();
function rateLimited(ip: string): boolean {
  // Unknown IP (proxy not forwarding it): rely on the global DEMO_MAX_ACTIVE cap
  // instead of lumping every visitor into one shared bucket.
  if (!ip) return false;
  const nowMs = Date.now();
  const recent = (_starts.get(ip) ?? []).filter((t) => nowMs - t < 10 * 60_000);
  if (recent.length >= 4) {
    _starts.set(ip, recent);
    return true;
  }
  recent.push(nowMs);
  _starts.set(ip, recent);
  if (_starts.size > 5000) _starts.clear();
  return false;
}

/** Create a fresh sandbox; returns its session id. */
export async function startDemo(ip: string): Promise<string> {
  if (!demoPgUrl()) throw new DemoError("NOT_CONFIGURED", "demo not configured");
  await ready();
  startSweeper();
  const [{ c }] = await admin()<{ c: number }[]>`SELECT count(*)::int AS c FROM demo_sessions`;
  if (c >= demoConfig.maxActive) {
    await bump("full_refused");
    throw new DemoError("FULL", "demo full");
  }
  if (rateLimited(ip)) {
    await bump("rate_limited");
    throw new DemoError("RATE_LIMITED", "too many");
  }

  const sid = randomBytes(12).toString("hex");
  const name = dbNameFor(sid);
  // Row first, database second: a demo_* database without a row is then always
  // a true orphan (safe for the sweeper to drop), never one mid-creation.
  await admin()`INSERT INTO demo_sessions (sid, db_name, ip) VALUES (${sid}, ${name}, ${ip || ""})`;
  try {
    await admin().unsafe(
      `CREATE DATABASE ${ident(name)} TEMPLATE ${ident(demoConfig.templateDb)}`,
    );
  } catch (e) {
    await admin()`DELETE FROM demo_sessions WHERE sid = ${sid}`.catch(() => {});
    console.error("[demo] create failed:", e instanceof Error ? e.message : e);
    throw new DemoError("FAILED", "create failed");
  }
  await bump("started");
  console.log(`[demo] started ${name}`);
  return sid;
}

// last_seen writes are throttled to once a minute per sandbox.
const _touched = new Map<string, number>();

/**
 * Validate a sandbox id from the cookie. Returns true when it is live (and
 * refreshes its last-seen time); false when unknown/expired.
 */
export async function touchDemo(sid: string | null | undefined): Promise<boolean> {
  if (!sid || !SID_RE.test(sid) || !demoPgUrl()) return false;
  await ready();
  startSweeper();
  const last = _touched.get(sid) ?? 0;
  if (Date.now() - last < 60_000) return true;
  const rows = await admin()<{ sid: string }[]>`
    UPDATE demo_sessions SET last_seen = now()
     WHERE sid = ${sid}
       AND created_at > now() - make_interval(mins => ${demoConfig.maxMin})
    RETURNING sid`;
  if (!rows.length) {
    _touched.delete(sid);
    return false;
  }
  _touched.set(sid, Date.now());
  return true;
}

/** Drop a sandbox and everything in it. Safe to call twice. */
export async function endDemo(sid: string | null | undefined): Promise<void> {
  if (!sid || !SID_RE.test(sid) || !demoPgUrl()) return;
  await ready();
  _touched.delete(sid);
  const { closeTenantPool } = await import("../db/client");
  await closeTenantPool(sandboxUrl(sid));
  await dropDb(dbNameFor(sid));
  await admin()`DELETE FROM demo_sessions WHERE sid = ${sid}`;
  console.log(`[demo] ended ${dbNameFor(sid)}`);
}

async function dropDb(name: string) {
  try {
    await admin().unsafe(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
  } catch (e) {
    console.error(`[demo] drop ${name} failed:`, e instanceof Error ? e.message : e);
  }
}

/** One sweep: expire idle/old sandboxes and drop orphaned demo_* databases. */
export async function sweepDemos(): Promise<number> {
  if (!demoPgUrl()) return 0;
  await ready();
  const expired = await admin()<{ sid: string }[]>`
    SELECT sid FROM demo_sessions
     WHERE last_seen  < now() - make_interval(mins => ${demoConfig.idleMin})
        OR created_at < now() - make_interval(mins => ${demoConfig.maxMin})`;
  for (const r of expired) await endDemo(r.sid);
  // Orphans: demo_<24 hex> databases we own that no session row points at.
  const orphans = await admin()<{ datname: string }[]>`
    SELECT d.datname FROM pg_database d
     WHERE d.datname ~ '^demo_[a-f0-9]{24}$'
       AND pg_get_userbyid(d.datdba) = current_user
       AND NOT EXISTS (SELECT 1 FROM demo_sessions s WHERE s.db_name = d.datname)`;
  for (const o of orphans) {
    const sid = o.datname.slice(5);
    const { closeTenantPool } = await import("../db/client");
    await closeTenantPool(sandboxUrl(sid));
    await dropDb(o.datname);
    console.log(`[demo] dropped orphan ${o.datname}`);
  }
  return expired.length + orphans.length;
}

let _sweeper: NodeJS.Timeout | null = null;
function startSweeper() {
  if (_sweeper) return;
  _sweeper = setInterval(() => {
    sweepDemos().catch((e) => console.error("[demo] sweep failed:", e?.message ?? e));
  }, 60_000);
  _sweeper.unref?.();
  sweepDemos().catch(() => {});
}

/** Drop EVERY sandbox (template rebuilt with a new schema). Ops only. */
export async function endAllDemos(): Promise<number> {
  if (!demoPgUrl()) return 0;
  await ready();
  const rows = await admin()<{ sid: string }[]>`SELECT sid FROM demo_sessions`;
  for (const r of rows) await endDemo(r.sid);
  return rows.length + (await sweepDemos());
}

export async function closeDemoAdmin() {
  if (_sweeper) clearInterval(_sweeper);
  _sweeper = null;
  if (_admin) await _admin.end({ timeout: 5 });
  _admin = null;
  _ready = null;
}
