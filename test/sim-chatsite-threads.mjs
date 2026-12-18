// סימולציה: שרשורים שלא נקראו באתר הצאט ובקו – מצב הקריאה של כל שרשור בגוגל, שרשורים שאני עוקב אחריהם,
// שרשורים ישנים שההודעה הפותחת שלהם לא נטענה, סימון כנקרא וכלא נקרא.
import worker from "../entry.js";
import { phoneThreads, phoneThreadsRead } from "../chatsite.js";
import { chatUnreadAll } from "../lib/menus.js";

const kv = new Map([["g:refresh", "rt"], ["g:me", "1"]]);
const KV = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); } };
const env = { KV, PIN: "1234", BRIDGE_KEY: "bk", BUSINESS_EMAIL: "x@example-biz.com" };
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const LAST = ago(1);
// T1: פתחתי אני, שתי תגובות של משה אחרי שקראתי (אחת לפני). T2: לא שלי ולא מתייגים אותי. T3: ההודעה הפותחת ישנה (שלי), תגובה חדשה.
const msgs = [
  { name: "spaces/G/messages/r1", sender: { name: "users/1" }, text: "שאלה שלי", thread: { name: "spaces/G/threads/T1" }, createTime: ago(60) },
  { name: "spaces/G/messages/a", sender: { name: "users/2" }, text: "תשובה ישנה", thread: { name: "spaces/G/threads/T1" }, threadReply: true, createTime: ago(50) },
  { name: "spaces/G/messages/r2", sender: { name: "users/3" }, text: "נושא אחר", thread: { name: "spaces/G/threads/T2" }, createTime: ago(40) },
  { name: "spaces/G/messages/c", sender: { name: "users/2" }, text: "תגובה בנושא אחר", thread: { name: "spaces/G/threads/T2" }, threadReply: true, createTime: ago(30) },
  { name: "spaces/G/messages/d", sender: { name: "users/2" }, text: "תשובה חדשה 1", thread: { name: "spaces/G/threads/T1" }, threadReply: true, createTime: ago(20) },
  { name: "spaces/G/messages/e", sender: { name: "users/1" }, text: "אני עניתי", thread: { name: "spaces/G/threads/T1" }, threadReply: true, createTime: ago(15) },
  { name: "spaces/G/messages/f", sender: { name: "users/2" }, text: "תשובה חדשה 2", thread: { name: "spaces/G/threads/T1" }, threadReply: true, createTime: ago(10) },
  { name: "spaces/G/messages/g", sender: { name: "users/2" }, text: "המשך בשרשור הישן", thread: { name: "spaces/G/threads/T3" }, threadReply: true, createTime: LAST },
];
// שיחה פרטית: שרשור שהאדם השני פתח וענה בו – בשיחה פרטית כל שרשור נחשב שלי
const dmMsgs = [
  { name: "spaces/D/messages/q", sender: { name: "users/2" }, text: "שאלה בפרטי", thread: { name: "spaces/D/threads/TD" }, createTime: ago(20) },
  { name: "spaces/D/messages/q2", sender: { name: "users/2" }, text: "המשך בפרטי", thread: { name: "spaces/D/threads/TD" }, threadReply: true, createTime: ago(3) },
];
const oldRoot = { name: "spaces/G/messages/old", sender: { name: "users/1" }, text: "הודעה ישנה שלי", thread: { name: "spaces/G/threads/T3" }, createTime: ago(30 * 24 * 60) };
const reads = { T1: ago(45), T2: ago(45), T3: ago(60), TD: ago(30) };
const patched = [];
const json = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init = {}) => {
  const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
  const method = init.method || "GET";
  if (url.includes("oauth2")) return json({ access_token: "at", expires_in: 3600 });
  if (url.includes("people.googleapis.com")) return json({ names: [{ displayName: "משה" }] });
  const tr = url.match(/threads\/(T\w)\/threadReadState/);
  if (tr) {
    if (method === "PATCH") { const t = JSON.parse(init.body).lastReadTime; patched.push(tr[1] + "@" + t); reads[tr[1]] = t; return json({ lastReadTime: t }); }
    return json({ lastReadTime: reads[tr[1]] });
  }
  if (url.includes("/spaceReadState")) return json({ lastReadTime: ago(5) });
  if (url.includes("/members")) return json({ memberships: [{ member: { name: "users/1", displayName: "אני" } }, { member: { name: "users/2", displayName: "משה כהן" } }, { member: { name: "users/3", displayName: "דוד" } }] });
  if (url.includes("/messages?") && url.includes("thread.name = spaces/G/threads/T3") && url.includes("pageSize=1&")) return json({ messages: [oldRoot] });
  if (url.includes("/spaces/D/messages?")) return json({ messages: dmMsgs.slice().reverse() });
  if (url.includes("/messages?")) { const f = url.match(/createTime > "([^"]+)"/); return json({ messages: msgs.filter((m) => !f || Date.parse(m.createTime) > Date.parse(f[1])).reverse() }); }
  if (url.includes("chat.googleapis.com/v1/spaces?")) return json({ spaces: [{ name: "spaces/G", spaceType: "SPACE", displayName: "צוות", lastActiveTime: LAST }, { name: "spaces/D", spaceType: "DIRECT_MESSAGE", lastActiveTime: ago(3) }] });
  throw new Error("unmocked " + method + " " + url);
};
const ectx = { waitUntil() {} };
const ORIGIN = "https://shmuel-lamed.github.io";
async function call(op, body, token, q = "") {
  const r = await worker.fetch(new Request(`https://w.dev/chatsite/${op}${q}`, { method: body ? "POST" : "GET", headers: { origin: ORIGIN, ...(token ? { "x-chat-token": token } : {}) }, body: body ? JSON.stringify(body) : undefined }), env, ectx);
  return { status: r.status, j: await r.json() };
}
const assert = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } console.log("ok -", m); };

const T = (await call("login", { pin: "1234" })).j.token;
const sp = (await call("spaces", null, T)).j.spaces;
const g = sp.find((s) => s.space === "spaces/G"), d = sp.find((s) => s.space === "spaces/D");
assert(g.th.length === 2, "רשימת השיחות: שני שרשורים שאני עוקב אחריהם עם חדשות");
assert(d.th.length === 1 && d.th[0].root === "שאלה בפרטי" && d.th[0].n === 1, "שיחה פרטית: שרשור שהאדם השני פתח נחשב, כמו בגוגל צ'אט");
const t1 = g.th.find((x) => x.thread === "spaces/G/threads/T1"), t3 = g.th.find((x) => x.thread === "spaces/G/threads/T3");
assert(t1 && t1.n === 2 && t1.who === "משה כהן" && t1.text === "תשובה חדשה 2" && t1.root === "שאלה שלי" && t1.rootWho === "אתה", "שרשור שפתחתי: שתי תגובות חדשות של אחרים (התגובה שלי לא נספרת), עם השולח והטקסט");
assert(t3 && t3.n === 1 && t3.root === "הודעה ישנה שלי", "שרשור ישן: ההודעה הפותחת נטענת בנפרד, ואני עוקב כי פתחתי אותו");
assert(!g.th.some((x) => x.thread.endsWith("T2")), "שרשור של אחרים שלא מתייגים בו אותי לא נחשב");
assert(!("reps" in t1), "לאתר לא נשלחות כל התגובות, רק תקציר");

const ms = (await call("messages", null, T, "?space=spaces/G")).j;
const r1 = ms.messages.find((m) => m.id === "spaces/G/messages/r1"), r2 = ms.messages.find((m) => m.id === "spaces/G/messages/r2");
assert(r1.thNew === 2 && r1.replies === 4 && r2.thNew === 1, "בשיחה: מספר התגובות החדשות לכל שרשור, גם לשרשור שאני לא עוקב אחריו");
assert(JSON.stringify(r1.repliers.map((x) => x.who)) === JSON.stringify(["משה כהן", "אתה"]) && !r2.repliers.some((x) => x.who === "אתה"), "מי ענה בשרשור: האחרון קודם, בלי כפילויות");
assert(ms.old.length === 1 && ms.old[0].thread === "spaces/G/threads/T3" && ms.old[0].n === 1 && ms.old[0].root === "הודעה ישנה שלי" && ms.old[0].who === "משה כהן", "שרשור ישן עם תגובה חדשה מוחזר בנפרד, עם ההודעה הפותחת");

assert((await call("read", { space: "spaces/G", thread: "spaces/X/threads/T1" }, T)).status === 400, "שרשור משיחה אחרת נדחה");
await call("read", { space: "spaces/G", threads: ["spaces/G/threads/T1", "spaces/G/threads/T3"] }, T);
assert(patched.length === 2, "סימון כמה שרשורים כנקראו בבת אחת");
const sp2 = (await call("spaces", null, T)).j.spaces.find((s) => s.space === "spaces/G");
assert(sp2.th.length === 0, "אחרי הסימון השיחה כבר לא מסומנת בגלל שרשורים");

await call("unread", { space: "spaces/G", thread: "spaces/G/threads/T1", at: msgs[6].createTime }, T);
assert(Date.parse(reads.T1) === Date.parse(msgs[6].createTime) - 1000, "סימון שרשור כלא נקרא: קראתי עד שנייה לפני התגובה");
const sp3 = (await call("spaces", null, T)).j.spaces.find((s) => s.space === "spaces/G");
assert(sp3.th.length === 1 && sp3.th[0].n === 1, "אחרי סימון כלא נקרא השרשור חוזר עם תגובה חדשה אחת");

// בקו: ההודעות החדשות בשיחה (אחרי "קראתי עד" של השיחה), ותגובות בשרשורים שעוד לא נקראו – בלי כפילויות
await call("unread", { space: "spaces/G", thread: "spaces/G/threads/T3", at: LAST }, T);
const convs = await chatUnreadAll(env, "group");
const cg = convs.find((c) => c.space === "spaces/G");
assert(cg && cg.threads.length === 2 && cg.msgs.filter((m) => m.pre).length === 2 && cg.msgs.find((m) => m.pre && m.pre.includes("הודעה ישנה שלי")), "בקו: תגובות חדשות בשרשורים מוקראות עם ההודעה הפותחת של השרשור");
assert(new Set(cg.msgs.map((m) => m.name)).size === cg.msgs.length, "בקו: אין הודעה שמוקראת פעמיים");
const cd = (await chatUnreadAll(env, "dm")).find((c) => c.space === "spaces/D");
assert(cd && cd.dm && cd.title === "משה כהן" && cd.threads.length === 1 && cd.msgs.some((m) => m.pre && m.pre.includes("שאלה בפרטי")), "בקו: גם שרשורים בשיחה פרטית מוקראים, עם שם האדם");
assert(!(await chatUnreadAll(env, "group")).some((c) => c.space === "spaces/D"), "בקו: שיחה פרטית לא מופיעה בקבוצות");
await phoneThreadsRead(env, ["spaces/G/threads/T3"]);
const ph = await phoneThreads(env);
assert(ph.length === 2 && ph[0].title === "צוות" && ph[0].items[0].reps.length === 1 && ph[0].items[0].reps[0].full === "תשובה חדשה 2", "לקו: קבוצות עם שרשורים חדשים, עם הטקסט המלא של התגובות");
await phoneThreadsRead(env, ["spaces/G/threads/T1"]);
assert((await phoneThreads(env)).filter((x) => !x.dm).length === 0, "הקו מסמן את השרשורים כנקראו");
console.log("שרשורים: כל הבדיקות עברו");
