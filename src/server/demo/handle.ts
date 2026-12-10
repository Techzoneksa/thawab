/**
 * Request routing for the public demo host. Called from src/server.ts ONLY when
 * the Host is the demo host; real tenants never reach this code.
 *
 *   POST /__demo/start  → new private sandbox + auto sign-in → "/"
 *   POST /__demo/end    → drop the sandbox → landing ("انتهت تجربتك")
 *   logout (POST /api/auth {action:"logout"}) also ends the sandbox
 *   no live sandbox     → landing page (HTML) / 401 JSON for /api/*
 *   live sandbox        → the app, bound to THAT visitor's database
 */
import type { TenantContext } from "../db/tenant-context";
import { runWithTenant } from "../db/tenant-context";
import {
  DEMO_COOKIE,
  DEMO_USER_ID,
  DemoError,
  demoConfig,
  demoPgUrl,
  demoTenant,
  endDemo,
  startDemo,
  touchDemo,
} from "./manager";
import { demoLandingHtml, type DemoNotice } from "./pages";

type Next = (tenant: TenantContext | null) => Promise<Response>;

function secure(): boolean {
  if (process.env.SESSION_COOKIE_SECURE === "false") return false;
  return process.env.NODE_ENV === "production";
}

function cookie(name: string, value: string, maxAge: number, sameSite = "Lax"): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, "HttpOnly", "Path=/", `SameSite=${sameSite}`, `Max-Age=${maxAge}`];
  if (secure()) parts.push("Secure");
  return parts.join("; ");
}

function readCookie(request: Request, name: string): string | null {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

function clearAll(h: Headers) {
  h.append("Set-Cookie", cookie(DEMO_COOKIE, "", 0));
  h.append("Set-Cookie", cookie("session_token", "", 0, "Strict"));
}

function landing(notice: DemoNotice, clear: boolean, status = 200): Response {
  const h = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-robots-tag": "noindex",
  });
  if (clear) clearAll(h);
  return new Response(demoLandingHtml({ notice, idleMin: demoConfig.idleMin }), { status, headers: h });
}

function redirect(location: string, setCookies: string[] = []): Response {
  const h = new Headers({ location, "cache-control": "no-store" });
  for (const c of setCookies) h.append("Set-Cookie", c);
  return new Response(null, { status: 303, headers: h });
}

function json(body: unknown, status: number, clear = false): Response {
  const h = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
  if (clear) clearAll(h);
  return new Response(JSON.stringify(body), { status, headers: h });
}

/**
 * Visitor IP for the per-IP start limit. Prefer X-Real-IP (set by Nginx from
 * the socket); otherwise the LAST X-Forwarded-For hop (the one our proxy
 * appended) — the first hop is client-controlled and could be forged.
 */
function ipOf(request: Request): string {
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const xff = request.headers.get("x-forwarded-for");
  return xff ? (xff.split(",").pop() ?? "").trim() : "";
}

/** Built assets need no tenant and no sandbox. */
function isStaticAsset(path: string): boolean {
  return (
    path.startsWith("/assets/") ||
    /\.(?:js|mjs|css|map|png|jpe?g|svg|ico|webp|gif|woff2?|ttf|txt|webmanifest)$/i.test(path)
  );
}

const BLOCKED_MSG = "هذه العملية غير متاحة في النسخة التجريبية";

/** Operations a public visitor must not run, even inside their own sandbox. */
function blocked(request: Request, url: URL): boolean {
  const p = url.pathname;
  if (p.startsWith("/api/internal/") || p === "/api/diagnose" || p === "/api/auth-setup") return true;
  // Backups write files on the server disk — not for anonymous visitors.
  if (p === "/api/settings/backup") {
    return request.method !== "GET" || url.searchParams.has("download");
  }
  return false;
}

export async function handleDemoRequest(request: Request, next: Next): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (isStaticAsset(path)) return next(null);
  if (!demoPgUrl()) {
    return path.startsWith("/api/")
      ? json({ error: true, message: "النسخة التجريبية غير متاحة", code: "DEMO_UNAVAILABLE" }, 503)
      : landing("unavailable", false, 503);
  }

  const sid = readCookie(request, DEMO_COOKIE);

  if (path === "/__demo/start") {
    if (request.method !== "POST") return redirect("/");
    try {
      // A visitor starting again from the landing page: release the old one.
      if (sid) await endDemo(sid).catch(() => {});
      const newSid = await startDemo(ipOf(request));
      const tenant = demoTenant(newSid, request.headers.get("host") ?? "");
      const { createSession } = await import("../db/auth");
      const token = await runWithTenant(tenant, () =>
        createSession(DEMO_USER_ID, ipOf(request), request.headers.get("user-agent") ?? ""),
      );
      const ttl = demoConfig.maxMin * 60;
      return redirect("/__demo/enter", [
        cookie(DEMO_COOKIE, newSid, ttl),
        cookie("session_token", token, ttl, "Strict"),
      ]);
    } catch (e) {
      const code = e instanceof DemoError ? e.code : "FAILED";
      if (!(e instanceof DemoError)) console.error("[demo] start failed:", e);
      const notice: DemoNotice =
        code === "FULL" ? "full" : code === "RATE_LIMITED" ? "rate" : code === "NOT_CONFIGURED" ? "unavailable" : "failed";
      return landing(notice, true, code === "FULL" || code === "RATE_LIMITED" ? 429 : 503);
    }
  }

  // The SPA keeps its auth token in localStorage (see src/lib/api/auth.tsx):
  // hand it the sandbox session minted at start, then open the dashboard.
  if (path === "/__demo/enter") {
    const token = readCookie(request, "session_token");
    if (!(await touchDemo(sid).catch(() => false)) || !token || !/^[a-f0-9]{64}$/.test(token)) {
      return redirect("/");
    }
    const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>ثواب</title></head><body><script>try{localStorage.setItem("session_token",${JSON.stringify(token)})}catch(e){}location.replace("/");</script></body></html>`;
    return new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
    });
  }

  if (path === "/__demo/end") {
    if (sid) await endDemo(sid).catch((e) => console.error("[demo] end failed:", e));
    const h = new Headers({ location: "/?ended=1", "cache-control": "no-store" });
    clearAll(h);
    return new Response(null, { status: 303, headers: h });
  }

  const live = await touchDemo(sid).catch((e) => {
    console.error("[demo] touch failed:", e?.message ?? e);
    return false;
  });
  if (!live) {
    if (path.startsWith("/api/")) {
      return json({ error: true, message: "انتهت جلسة التجربة", code: "DEMO_ENDED" }, 401, !!sid);
    }
    return landing(sid || url.searchParams.has("ended") ? "ended" : null, !!sid);
  }

  if (blocked(request, url)) return json({ error: true, message: BLOCKED_MSG, code: "DEMO_BLOCKED" }, 403);

  // Signing out of the demo = leaving it: drop the sandbox right away.
  if (path === "/api/auth" && request.method === "POST") {
    const body = (await request.clone().json().catch(() => null)) as { action?: string } | null;
    if (body?.action === "logout") {
      await endDemo(sid).catch((e) => console.error("[demo] end failed:", e));
      return json({ success: true }, 200, true);
    }
  }

  return next(demoTenant(sid!, request.headers.get("host") ?? ""));
}
