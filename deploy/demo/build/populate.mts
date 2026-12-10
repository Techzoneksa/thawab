// Fills the demo template with a fictional association, through the real API.
import { login, client } from "./api.mts";

const demo = client(await login("demo@thawab.demo"));
const rev = client(await login("reviewer@thawab.demo"));
const step = (s: string) => console.log("•", s);

// ---------- organization & branches
step("org");
await demo("PUT", "/api/settings/org", {
  name: "جمعية النماء الخيرية (نسخة تجريبية)",
  regNo: "0000",
  unifiedNo: "7000000000",
  email: "info@example.org",
  phone: "0110000000",
  ceo: "أحمد المدير",
  city: "الرياض",
  district: "حي النموذج",
  street: "شارع التجربة",
  currency: "SAR",
});
for (const b of [
  { name: "الفرع الرئيسي", city: "الرياض", manager: "أحمد المدير" },
  { name: "فرع الشمال", city: "حائل", manager: "خالد الشمري" },
]) await demo("POST", "/api/settings/branches", b).catch((e) => console.warn("  branch:", e.message));

// ---------- cash & bank
step("cash/bank");
const cb = (await demo("POST", "/api/finance/cashboxes", { code: "CB-01", name: "الصندوق الرئيسي", linkedAccountId: "ACC-110101" })).item;
const bank = (await demo("POST", "/api/finance/bank-accounts", { code: "BNK-01", bankName: "البنك الرئيسي", accountName: "الحساب الجاري", linkedAccountId: "ACC-110201" })).item;

// ---------- donors
step("donors");
const donorDefs: [string, string, string, string][] = [
  ["عبدالله بن سعد الحربي", "individual", "الرياض", "gold"],
  ["مؤسسة الخير الوقفية", "organization", "الرياض", "platinum"],
  ["نورة محمد العتيبي", "individual", "جدة", "silver"],
  ["شركة البناء المتقدم", "organization", "الدمام", "gold"],
  ["فهد عبدالرحمن القحطاني", "individual", "الرياض", "bronze"],
  ["هند سالم الدوسري", "individual", "الخبر", "silver"],
  ["مجموعة الرواد التجارية", "organization", "جدة", "platinum"],
  ["محمد ناصر الشهري", "individual", "أبها", "bronze"],
  ["سارة خالد المطيري", "individual", "الرياض", "silver"],
  ["مؤسسة البر للتنمية", "organization", "حائل", "gold"],
  ["يوسف إبراهيم الزهراني", "individual", "مكة المكرمة", "bronze"],
  ["ريم عبدالعزيز السبيعي", "individual", "الرياض", "silver"],
  ["شركة الأفق للتقنية", "organization", "الرياض", "gold"],
  ["متبرع فاعل خير", "individual", "الرياض", "bronze"],
];
const donors: string[] = [];
for (const [i, [name, type, city, tag]] of donorDefs.entries()) {
  donors.push((await demo("POST", "/api/donors", { name, type, city, tag, phone: `05000000${String(i + 10)}`, recurring: i % 4 === 0 })).item.id);
}

// ---------- projects
step("projects");
const projDefs = [
  { name: "كفالة الأيتام", budget: 240000, status: "active", fund: "restricted", progress: 65, category: "رعاية اجتماعية", startDate: "2026-01-01", endDate: "2026-12-31" },
  { name: "السلال الغذائية الرمضانية", budget: 150000, status: "completed", fund: "restricted", progress: 100, category: "إغاثة", startDate: "2026-02-01", endDate: "2026-03-31" },
  { name: "سقيا الماء", budget: 90000, status: "active", fund: "restricted", progress: 40, category: "مياه", startDate: "2026-04-01", endDate: "2027-03-31" },
  { name: "الحقيبة المدرسية", budget: 60000, status: "completed", fund: "restricted", progress: 100, category: "تعليم", startDate: "2026-07-15", endDate: "2026-09-15" },
  { name: "ترميم منازل الأسر المحتاجة", budget: 180000, status: "active", fund: "restricted", progress: 25, category: "إسكان", startDate: "2026-06-01", endDate: "2027-05-31" },
  { name: "العلاج الطبي للمرضى المحتاجين", budget: 120000, status: "planned", fund: "restricted", progress: 0, category: "صحة", startDate: "2027-01-01", endDate: "2027-12-31" },
];
const projects: string[] = [];
for (const p of projDefs) projects.push((await demo("POST", "/api/projects", { ...p, branch: "الفرع الرئيسي", manager: "أحمد المدير" })).item.id);

// ---------- campaigns
step("campaigns");
const campaigns: string[] = [];
for (const c of [
  { name: "حملة رمضان الخير", goal: 200000, startDate: "2026-02-15", endDate: "2026-03-30", status: "completed" },
  { name: "حملة العودة إلى المدارس", goal: 70000, startDate: "2026-08-01", endDate: "2026-09-10", status: "completed" },
  { name: "حملة شتاء دافئ", goal: 100000, startDate: "2026-11-15", endDate: "2027-01-31", status: "active" },
]) campaigns.push((await demo("POST", "/api/campaigns", c)).item.id);

// ---------- donations (confirmed → posted to the GL on their date)
step("donations");
const methods = ["transfer", "cash", "pos", "online", "transfer", "cheque"];
let seed = 7;
const rnd = (n: number) => ((seed = (seed * 9301 + 49297) % 233280), Math.floor((seed / 233280) * n));
const plan: { m: number; project?: number; campaign?: number; amount: number; fund?: string }[] = [];
for (let m = 1; m <= 12; m++) {
  const count = m === 3 ? 6 : m === 2 || m === 8 || m === 12 ? 4 : 3;
  for (let k = 0; k < count; k++) {
    const amount = [500, 1000, 1500, 2500, 3000, 5000, 7500, 10000, 15000, 20000][rnd(10)];
    let project: number | undefined, campaign: number | undefined;
    if (m >= 2 && m <= 3) { project = 1; campaign = 0; }
    else if (m >= 8 && m <= 9) { project = 3; campaign = 1; }
    else if (m === 12) { campaign = 2; project = [0, 4][rnd(2)]; }
    else project = [0, 2, 4, 0, undefined as unknown as number][rnd(5)];
    plan.push({ m, project, campaign, amount, fund: project === undefined ? "unrestricted" : "restricted" });
  }
}
// m=12 only up to today's day
const today = new Date().toISOString().slice(0, 10);
const donationIds: string[] = [];
for (const [i, d] of plan.entries()) {
  const day = String(1 + rnd(27)).padStart(2, "0");
  let date = `2026-${String(d.m).padStart(2, "0")}-${day}`;
  if (date > today) date = today;
  const item = (
    await demo("POST", "/api/donations", {
      donorId: donors[rnd(donors.length)],
      amount: d.amount,
      method: methods[rnd(methods.length)],
      fund: d.fund,
      projectId: d.project !== undefined ? projects[d.project] : null,
      campaignId: d.campaign !== undefined ? campaigns[d.campaign] : null,
      date,
      notes: i % 5 === 0 ? "تبرع عبر المنصة" : "",
    })
  ).item;
  donationIds.push(item.id);
  if (i % 2 === 0) await demo("POST", "/api/donations", { id: item.id, action: "issueReceipt" });
}
// two drafts waiting for confirmation
for (const amt of [2000, 3500]) {
  await demo("POST", "/api/donations", { donorId: donors[rnd(donors.length)], amount: amt, method: "transfer", status: "draft", projectId: projects[0], date: today, fund: "restricted" });
}

// ---------- beneficiaries
step("beneficiaries");
const benDefs: [string, string, number, number, string][] = [
  ["أسرة أبو محمد", "needy_family", 6, 2500, "married"],
  ["أم عبدالله", "widow", 4, 1800, "widowed"],
  ["الطفل سلمان (يتيم)", "orphan", 1, 0, "single"],
  ["أسرة أبو فيصل", "needy_family", 8, 3000, "married"],
  ["العم صالح", "elderly", 2, 1200, "married"],
  ["أم ريان", "widow", 5, 1500, "widowed"],
  ["الطفلة جود (يتيمة)", "orphan", 1, 0, "single"],
  ["أسرة أبو خالد", "needy_family", 7, 2800, "married"],
  ["الأخ ماجد", "disabled", 3, 900, "married"],
  ["أم نواف", "widow", 3, 1700, "widowed"],
  ["أسرة أبو سعود", "needy_family", 5, 2200, "married"],
  ["الطفل عمر (يتيم)", "orphan", 1, 0, "single"],
  ["العمة فاطمة", "elderly", 1, 800, "widowed"],
  ["أسرة أبو ناصر", "needy_family", 9, 3500, "married"],
  ["الأخت منى", "disabled", 2, 1000, "single"],
];
const bens: string[] = [];
for (const [i, [name, category, familyMembers, monthlyIncome, maritalStatus]] of benDefs.entries()) {
  bens.push(
    (await demo("POST", "/api/beneficiaries", {
      name, category, familyMembers, monthlyIncome, maritalStatus,
      fileNumber: `B-${String(1001 + i)}`, idNumber: `10000000${String(10 + i)}`, city: i % 3 ? "الرياض" : "حائل",
      status: i < 13 ? "active" : "new",
    })).item.id,
  );
}

// ---------- aid (approved by the reviewer, delivered → posted)
step("aid");
const aidDefs: [number, number | null, string, number, boolean][] = [
  [0, 1, "seasonal", 1200, true], [1, 0, "monthly", 1500, true], [2, 0, "monthly", 1000, true],
  [3, 1, "seasonal", 1200, true], [4, 4, "urgent", 8000, true], [5, 0, "monthly", 1500, true],
  [6, 0, "monthly", 1000, true], [7, 3, "educational", 900, true], [8, null, "medical", 3500, true],
  [9, 4, "urgent", 6000, false], [10, null, "in_kind", 1500, false],
];
for (const [b, p, type, amount, deliver] of aidDefs) {
  const a = (await demo("POST", "/api/aid", { beneficiaryId: bens[b], projectId: p === null ? null : projects[p], type, amount })).item;
  if (deliver) {
    await rev("POST", "/api/aid", { action: "approve", id: a.id }).catch((e) => console.warn("  aid approve:", e.message));
    await rev("POST", "/api/aid", { action: "deliver", id: a.id, deliveryMethod: "تحويل بنكي" }).catch((e) => console.warn("  aid deliver:", e.message));
  }
}

// ---------- operating expenses (payment vouchers: maker → checker → posted)
step("payment vouchers");
const exp: [string, string, string, number, boolean][] = [
  ["2026-01-28", "ACC-5201", "رواتب شهر يناير", 18000, true],
  ["2026-02-27", "ACC-5201", "رواتب شهر فبراير", 18000, true],
  ["2026-03-01", "ACC-5301", "إيجار المقر — الربع الأول", 15000, true],
  ["2026-03-28", "ACC-5201", "رواتب شهر مارس", 18000, true],
  ["2026-04-10", "ACC-5302", "فواتير الكهرباء والمياه", 2400, true],
  ["2026-06-01", "ACC-5301", "إيجار المقر — الربع الثاني", 15000, true],
  ["2026-06-28", "ACC-5201", "رواتب شهر يونيو", 18500, true],
  ["2026-09-01", "ACC-5301", "إيجار المقر — الربع الثالث", 15000, true],
  ["2026-09-20", "ACC-5304", "قرطاسية ولوازم مكتبية", 1800, true],
  ["2026-11-27", "ACC-5201", "رواتب شهر نوفمبر", 18500, true],
  [today, "ACC-5303", "اشتراك الإنترنت والاتصالات", 950, false],
];
for (const [date, acc, desc, amount, post] of exp) {
  const v = (await demo("POST", "/api/finance/payment-vouchers", {
    voucherDate: date, bankAccountId: bank.id, payeeName: desc.includes("رواتب") ? "الموظفون" : "مورد خدمات",
    description: desc, totalAmount: amount, lines: [{ accountId: acc, amount, description: desc }],
  })).item;
  await demo("POST", "/api/finance/payment-vouchers", { id: v.id, action: "submit" });
  if (post) {
    await rev("POST", "/api/finance/payment-vouchers", { id: v.id, action: "approve" });
    await rev("POST", "/api/finance/payment-vouchers", { id: v.id, action: "post" }).catch(async (e) => {
      console.warn("  post by reviewer:", e.message.slice(0, 120));
      await demo("POST", "/api/finance/payment-vouchers", { id: v.id, action: "post" });
    });
  }
}

// ---------- approvals & notifications
step("approvals/notifications");
for (const a of [
  { type: "صرف مساعدة", subject: "صرف مساعدة عاجلة لأسرة أبو سعود", amount: 6000, priority: "high", projectId: projects[4] },
  { type: "شراء", subject: "شراء 200 سلة غذائية لحملة شتاء دافئ", amount: 30000, priority: "medium", projectId: projects[0] },
  { type: "مصروف تشغيلي", subject: "تجديد اشتراك نظام الاتصالات", amount: 950, priority: "low" },
]) await demo("POST", "/api/approvals", a);
for (const n of [
  { title: "تم تأكيد تبرعات جديدة لحملة شتاء دافئ", tone: "success", link: "/donations" },
  { title: "طلب صرف مساعدة بانتظار اعتمادك", tone: "warning", link: "/approvals" },
  { title: "اقترب موعد انتهاء مشروع سقيا الماء من مرحلته الأولى", tone: "info", link: "/projects" },
]) await demo("POST", "/api/notifications", n);

console.log("done:", { donors: donors.length, projects: projects.length, donations: plan.length + 2, beneficiaries: bens.length });
