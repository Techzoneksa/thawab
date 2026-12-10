# Public demo — thawabdemo.jaadpro.com

Each visitor gets a private throw-away copy of a **fictional** association
(`CREATE DATABASE demo_<id> TEMPLATE thawab_demo_template`). It is dropped on
logout / "إنهاء التجربة", after 30 min idle, or after 2 h. Code: `src/server/demo/`.

- `template.sql.gz` — the fictional association (no real data). Loaded into the
  template DB and migrated by `scripts/demo-template.ts` at every deploy (only
  when this file or the migrations change).
- `build/` — how `template.sql.gz` was produced: a fresh DB (migrate + `scripts/seed.ts`),
  `users.mts` (demo users), then `populate.mts` drives the real API so every
  journal entry/balance is genuine; finally `pg_dump --inserts --no-owner --no-privileges`
  with the `\restrict` lines removed, gzipped.

VPS config: `/root/thawab-demo.json` → `{"pgUrl": "postgres://thawab_demo:…@127.0.0.1:<port>/thawab_demo_control"}`
(role with LOGIN + CREATEDB only; never superuser).
