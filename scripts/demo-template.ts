/**
 * (Re)build the public-demo TEMPLATE database from deploy/demo/template.sql.gz
 * (a fictional association — no real data) and bring it to the current schema.
 *
 *   node_modules/.bin/tsx scripts/demo-template.ts [--force]
 *
 * Runs at every deploy (scripts/deploy-vps.sh). It only rebuilds when the
 * template file or the migrations changed (or with --force); a rebuild first
 * ends every live demo sandbox, since they were cloned from the old schema.
 * Exits 0 and does nothing when the demo is not configured (see
 * src/server/demo/manager.ts for the config).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const force = process.argv.includes("--force");

// This script never uses a default database; keep client.ts from warning.
process.env.TENANTS_JSON ||= "{}";

const { demoPgUrl, demoConfig, endAllDemos, closeDemoAdmin } = await import(
  "../src/server/demo/manager.ts"
);
const pgUrl = demoPgUrl();
if (!pgUrl) {
  console.log("[demo-template] demo not configured — skipped");
  process.exit(0);
}

const gz = readFileSync(resolve(root, "deploy/demo/template.sql.gz"));
const journal = readFileSync(resolve(root, "drizzle/meta/_journal.json"));
const version =
  createHash("sha256").update(gz).digest("hex").slice(0, 16) +
  ":" +
  createHash("sha256").update(journal).digest("hex").slice(0, 16);

const name = demoConfig.templateDb;
if (!/^[a-z0-9_]+$/.test(name)) throw new Error("bad template name");
const urlFor = (db: string) => {
  const u = new URL(pgUrl);
  u.pathname = "/" + db;
  return u.toString();
};

const admin = postgres(pgUrl, { max: 1, prepare: false, onnotice: () => {} });
await admin`CREATE TABLE IF NOT EXISTS demo_meta (key text PRIMARY KEY, value text NOT NULL)`;
const exists = (await admin`SELECT 1 FROM pg_database WHERE datname = ${name}`).length > 0;
const current = (await admin`SELECT value FROM demo_meta WHERE key = 'template_version'`)[0]?.value;
if (exists && current === version && !force) {
  console.log(`[demo-template] up to date (${version})`);
  await admin.end();
  await closeDemoAdmin();
  process.exit(0);
}

console.log(`[demo-template] rebuilding ${name} (${current ?? "none"} → ${version})`);
const ended = await endAllDemos();
if (ended) console.log(`[demo-template] ended ${ended} live sandbox(es)`);

await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
await admin.unsafe(`CREATE DATABASE "${name}"`);

// 1) load the fictional association (plain SQL; psql meta lines already stripped)
const loader = postgres(urlFor(name), { max: 1, prepare: false, onnotice: () => {} });
await loader.unsafe(gunzipSync(gz).toString("utf8"));
await loader.end();

// 2) bring it to the CURRENT schema with the same controlled runner as tenants
const { runWithTenant } = await import("../src/server/db/tenant-context.ts");
const { db, closeTenantPool } = await import("../src/server/db/client.ts");
const { runBootMigrations, resolveDrizzleFolder } = await import(
  "../src/server/db/migrate-controlled.ts"
);
const folder = resolveDrizzleFolder();
if (!folder) throw new Error("migrations folder not found");
await runWithTenant({ id: "demo_template", host: "", databaseUrl: urlFor(name), demo: true }, () =>
  runBootMigrations(db as never, folder),
);
await closeTenantPool(urlFor(name));

// 3) nobody may connect to the template (a connection would block cloning)
await admin.unsafe(`ALTER DATABASE "${name}" WITH ALLOW_CONNECTIONS false`);
await admin`
  INSERT INTO demo_meta (key, value) VALUES ('template_version', ${version})
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
await admin.end();
await closeDemoAdmin();
console.log(`[demo-template] ready (${version})`);
process.exit(0);
