import postgres from "postgres";
import { randomBytes, scryptSync } from "node:crypto";
const sql = postgres(process.env.DBU!, { max: 1 });
const hash = (p: string) => { const s = randomBytes(16).toString("hex"); return `scrypt$16384$${s}$${scryptSync(p, s, 64, { N: 16384 }).toString("hex")}`; };
const ts = new Date().toISOString();
await sql`DELETE FROM users WHERE id = 'USR-admin'`;
for (const [id, name, email, role] of [
  ["USR-demo", "أحمد المدير", "demo@thawab.demo", "role-admin"],
  ["USR-reviewer", "سارة المراجعة", "reviewer@thawab.demo", "role-admin"],
]) {
  await sql`INSERT INTO users (id, name, email, password, role, status, must_change_password, created_at)
            VALUES (${id}, ${name}, ${email}, ${hash("Demo@2026")}, ${role}, 'active', false, ${ts})
            ON CONFLICT (id) DO NOTHING`;
}
console.log(await sql`SELECT id, email, role FROM users`);
await sql.end();
