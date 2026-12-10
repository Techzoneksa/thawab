import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { runWithTenant } from "./server/db/tenant-context";
import { resolveTenantByHost } from "./server/db/tenant-registry";
import type { TenantContext } from "./server/db/tenant-context";
import { isDemoHost } from "./server/demo/manager";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!body.includes('"unhandled":true') || !body.includes('"message":"HTTPError"')) {
    return response;
  }

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    const host = request.headers.get("host") ?? "";
    const serve = (tenant: TenantContext | null) =>
      runWithTenant(tenant, async () => {
        try {
          const handler = await getServerEntry();
          const response = await handler.fetch(request, env, ctx);
          return await normalizeCatastrophicSsrResponse(response);
        } catch (error) {
          console.error(error);
          return new Response(renderErrorPage(), {
            status: 500,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
      });

    // Public demo host: every visitor gets a private throw-away database (see
    // src/server/demo). Checked FIRST so the demo can never resolve to a real
    // association's database, whatever the tenant registry contains.
    if (isDemoHost(host)) {
      const { handleDemoRequest } = await import("./server/demo/handle");
      return handleDemoRequest(request, serve);
    }

    // Bind the request to its tenant (by Host subdomain) for the whole async
    // call tree, so `db` resolves that tenant's database. Returns null in
    // single-tenant deployments → the default DATABASE_URL is used, unchanged.
    return serve(resolveTenantByHost(host));
  },
};
