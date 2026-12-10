import http from "node:http";
export const HOST = process.env.DHOST || "demob.jaadpro.com";
function req(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((res, rej) => {
    const r = http.request({ host: "127.0.0.1", port: 3000, method, path, headers: { host: HOST, ...headers } }, (resp) => {
      let d = ""; resp.setEncoding("utf8"); resp.on("data", (c) => (d += c)); resp.on("end", () => res({ status: resp.statusCode || 0, text: d }));
    });
    r.on("error", rej); if (body) r.write(body); r.end();
  });
}
export async function login(email: string) {
  const r = await req("POST", "/api/auth", { "content-type": "application/json" }, JSON.stringify({ email, password: "Demo@2026" }));
  const j: any = JSON.parse(r.text); if (!j.token) throw new Error("login failed " + r.text); return j.token as string;
}
export function client(token: string) {
  return async function api(method: string, path: string, body?: unknown): Promise<any> {
    const r = await req(method, encodeURI(path), { "content-type": "application/json", "x-session-token": token }, body === undefined ? undefined : JSON.stringify(body));
    let j: any; try { j = JSON.parse(r.text); } catch { j = r.text; }
    if (r.status >= 400) throw new Error(`${method} ${path} → ${r.status}: ${r.text.slice(0, 300)}`);
    return j;
  };
}
