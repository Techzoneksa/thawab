/** Static HTML for the public demo landing page (served without touching any DB). */

export type DemoNotice = "ended" | "full" | "rate" | "unavailable" | "failed" | null;

const NOTICES: Record<Exclude<DemoNotice, null>, { tone: "ok" | "warn"; text: string }> = {
  ended: { tone: "ok", text: "انتهت تجربتك وتم حذف جميع البيانات التي أضفتها. يمكنك البدء من جديد في أي وقت." },
  full: { tone: "warn", text: "التجربة مشغولة حاليًا بعدد كبير من الزوار. حاول مرة أخرى بعد دقائق." },
  rate: { tone: "warn", text: "بدأت عدة تجارب خلال وقت قصير. حاول مرة أخرى بعد قليل." },
  unavailable: { tone: "warn", text: "النسخة التجريبية غير متاحة حاليًا. حاول لاحقًا." },
  failed: { tone: "warn", text: "تعذّر تجهيز نسختك التجريبية. حاول مرة أخرى." },
};

export function demoLandingHtml(opts: { notice: DemoNotice; idleMin: number }): string {
  const n = opts.notice ? NOTICES[opts.notice] : null;
  const notice = n ? `<div class="notice ${n.tone}" role="status">${n.text}</div>` : "";
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>ثواب — النسخة التجريبية</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700;800&display=swap" rel="stylesheet">
<style>
  :root { --navy:#0b1f3a; --navy-2:#14325e; --blue:#1d6fe0; --blue-dark:#1559b8; --white:#fff; --muted:#51607a; --line:#e3e9f3; --soft:#eef3fb; }
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:16px;
         background:linear-gradient(160deg,var(--navy) 0%,var(--navy-2) 100%); color:var(--navy);
         font-family:"Tajawal","Segoe UI",Tahoma,Arial,sans-serif; line-height:1.8; }
  .card { width:100%; max-width:540px; background:var(--white); border-radius:18px; padding:36px 24px 28px;
          box-shadow:0 20px 50px rgba(0,0,0,.35); border-top:6px solid var(--blue); }
  .brand { text-align:center; font-size:2.4rem; font-weight:800; margin:0; letter-spacing:.5px; }
  .tag { text-align:center; margin:0 0 4px; color:var(--blue); font-weight:700; }
  .lead { text-align:center; color:var(--muted); margin:8px 0 18px; font-size:1.05rem; }
  ul { list-style:none; padding:0; margin:0 0 22px; }
  li { display:flex; gap:10px; align-items:flex-start; padding:8px 12px; margin-bottom:8px; background:var(--soft);
       border-radius:10px; font-size:.98rem; }
  li::before { content:"✓"; color:var(--blue); font-weight:800; flex-shrink:0; }
  button { width:100%; padding:14px; border:0; border-radius:12px; background:var(--blue); color:var(--white);
           font-family:inherit; font-size:1.15rem; font-weight:700; cursor:pointer; }
  button:hover, button:focus-visible { background:var(--blue-dark); }
  button[disabled] { opacity:.7; cursor:wait; }
  .notice { border-radius:10px; padding:10px 14px; margin:0 0 16px; font-size:.95rem; }
  .notice.ok { background:#e8f5ee; color:#14532d; }
  .notice.warn { background:#fff4e5; color:#7a4100; }
  .foot { text-align:center; color:var(--muted); font-size:.85rem; margin:14px 0 0; }
</style>
</head>
<body>
  <main class="card">
    <h1 class="brand">ثواب</h1>
    <p class="tag">النسخة التجريبية</p>
    <p class="lead">جرّب نظام ثواب لإدارة الجمعيات ببيانات جمعية وهمية، وأضف وعدّل ما تشاء.</p>
    ${notice}
    <ul>
      <li>بيانات وهمية بالكامل، ولا ترتبط بأي جمعية حقيقية.</li>
      <li>تحصل على نسخة خاصة بك وحدك، ولا يرى غيرك ما تضيفه.</li>
      <li>تُحذف كل بياناتك تلقائيًا عند الخروج، أو بعد ${opts.idleMin} دقيقة من عدم الاستخدام.</li>
    </ul>
    <form method="post" action="/__demo/start" onsubmit="this.querySelector('button').disabled=true;this.querySelector('button').textContent='جارٍ تجهيز نسختك…'">
      <button type="submit">ابدأ التجربة</button>
    </form>
    <p class="foot">لا يلزم تسجيل أو إدخال أي بيانات شخصية.</p>
  </main>
  <script>try{localStorage.removeItem("session_token")}catch(e){}</script>
</body>
</html>`;
}
