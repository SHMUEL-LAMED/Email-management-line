// סימולציה: עיון במרחבים, הצטרפות, הזמנות ודחייה באתר הצאט
import worker from "../entry.js";

const kv = new Map([["g:refresh", "rt"], ["g:me", "1"]]);
const KV = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); } };
const env = { KV, PIN: "1234", BRIDGE_KEY: "bk", BUSINESS_EMAIL: "x@example-biz.com" };
const calls = [], joined = [], deleted = [];
let joinFails = false;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const b64 = (t) => btoa(String.fromCharCode(...new TextEncoder().encode(t))).replace(/\+/g, "-").replace(/\//g, "_");
globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = init.method || "GET";
  calls.push(method + " " + url);
  if (url.includes("oauth2")) return json({ access_token: "at", expires_in: 3600 });
  if (url.includes("spaces:search")) return json({ spaces: [
    { name: "spaces/JOINEDSPACE1", displayName: "צוות הפרויקט", membershipCount: { joinedDirectHumanUserCount: 7 } },
    { name: "spaces/OTHERSPACE1", displayName: "פרויקט חדש", membershipCount: { joinedDirectHumanUserCount: 3 }, externalUserAllowed: true },
  ] });
  if (url.includes("chat.googleapis.com/v1/spaces?")) return json({ spaces: [
    { name: "spaces/JOINEDSPACE1", displayName: "צוות הפרויקט", spaceType: "SPACE" },
    { name: "spaces/OLDSPACE123", displayName: "פרויקט ישן", spaceType: "SPACE" },
    { name: "spaces/DMSPACE1234", spaceType: "DIRECT_MESSAGE" },
  ] });
  if (url.includes("gmail.googleapis.com") && url.includes("messages?")) return json({ messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] });
  if (url.includes("gmail.googleapis.com") && url.includes("messages/m1")) return json({ internalDate: "1765000000000", snippet: "", payload: { headers: [{ name: "Subject", value: "הוזמנת למרחב המשותף \"שיעור ערב\"" }, { name: "From", value: "\"דוד כהן (via Google Chat)\" <chat-noreply@google.com>" }], mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: b64('<a href=https://chat.google.com/preview/room/INVITEDSP01?cls=12&amp;cet=1 target=_blank>הצטרפות לשיחה</a>') } }] } });
  if (url.includes("gmail.googleapis.com") && url.includes("messages/m2")) return json({ internalDate: "1764000000000", snippet: "", payload: { headers: [{ name: "Subject", value: "הודעה חדשה ב-צוות הפרויקט" }], mimeType: "text/plain", body: { data: b64("https://chat.google.com/room/JOINEDSPACE1") } } });
  if (url.includes("gmail.googleapis.com") && url.includes("messages/m3")) return json({ internalDate: "1763000000000", snippet: "invited you", payload: { headers: [{ name: "Subject", value: "Sara invited you to Book club" }], mimeType: "text/plain", body: { data: b64("open https://chat.google.com/room/JOINEDSPACE1 now") } } });
  if (/\/v1\/spaces\/INVITEDSP01\/members\/users\/1$/.test(url) && method === "GET") return json({ name: "spaces/INVITEDSP01/members/1", state: joined.length ? "JOINED" : "INVITED" });
  if (/\/v1\/spaces\/JOINEDSPACE1\/members\/users\/1$/.test(url)) return json({ name: "spaces/JOINEDSPACE1/members/1", state: "JOINED" });
  if (/\/v1\/spaces\/OTHERSPACE1\/members\/[^/]+$/.test(url) && method === "GET") return json({ error: { message: "not found" } }, 404);
  if (/\/v1\/spaces\/OTHERSPACE1\/members\/users\/1$/.test(url)) return json({ error: { message: "not found" } }, 404);
  if (/\/v1\/spaces\/[\w-]+\/members$/.test(url) && method === "POST") {
    if (joinFails) return json({ error: { message: "The caller does not have permission" } }, 403);
    joined.push(url.split("/v1/")[1] + " " + JSON.parse(init.body).member.name); return json({ name: "x", state: "JOINED" });
  }
  if (/\/v1\/spaces\/[\w-]+\/members\/\d+$/.test(url) && method === "DELETE") { deleted.push(url.split("/v1/")[1]); return json({}); }
  if (/\/v1\/spaces\/INVITEDSP01$/.test(url)) return json({ name: "spaces/INVITEDSP01", displayName: "שיעור ערב", membershipCount: { joinedDirectHumanUserCount: 12 } });
  if (/\/v1\/spaces\/JOINEDSPACE1$/.test(url)) return json({ name: "spaces/JOINEDSPACE1", displayName: "צוות הפרויקט" });
  throw new Error("unmocked " + method + " " + url);
};
const ectx = { waitUntil() {} };
async function call(op, body, token, q = "") {
  const r = await worker.fetch(new Request(`https://w.dev/chatsite/${op}${q}`, { method: body ? "POST" : "GET", headers: { origin: "https://shmuel-lamed.github.io", ...(token ? { "x-chat-token": token } : {}) }, body: body ? JSON.stringify(body) : undefined }), env, ectx);
  return { status: r.status, j: await r.json() };
}
const assert = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } console.log("ok -", m); };

assert((await call("browse", null, "", "?q=x")).status === 401, "עיון בלי כניסה – חסום");
const T = (await call("login", { pin: "1234" })).j.token;

const br = await call("browse", null, T, "?q=" + encodeURIComponent("פרויקט"));
assert(br.status === 200 && br.j.results.length === 2, "עיון במרחבים מחזיר תוצאות מהחיפוש של גוגל");
assert(br.j.results[0].joined === true && br.j.results[1].joined === false && br.j.results[1].members === 3 && br.j.results[1].external === true, "תוצאה מסמנת אם כבר חבר, כמה חברים ואם פתוח לחיצוניים");
assert(br.j.joined.map((x) => x.title).join() === "צוות הפרויקט,פרויקט ישן", "גם מרחבים שאני חבר בהם (כל הרשימה) לפי שם");
const sq = decodeURIComponent(calls.find((c) => c.includes("spaces:search")));
assert(sq.includes('spaceType = "SPACE" AND displayName:"פרויקט"'), "השאילתה לגוגל בפורמט הנכון");
await call("browse", null, T, "?q=" + encodeURIComponent('a" OR spaceType'));
assert(!decodeURIComponent(calls.filter((c) => c.includes("spaces:search")).pop()).includes('a" OR'), "מירכאות בחיפוש לא שוברות את השאילתה");
assert((await call("browse", null, T, "?q=")).j.results.length === 0, "חיפוש ריק לא פונה לגוגל");

const inv = await call("invites", null, T, "?force=1");
assert(inv.status === 200 && inv.j.invites.length === 1, "הזמנות: רק מרחב שהוזמנתי ועוד לא הצטרפתי");
assert(inv.j.invites[0].space === "spaces/INVITEDSP01" && inv.j.invites[0].title === "שיעור ערב" && inv.j.invites[0].state === "INVITED" && inv.j.invites[0].members === 12 && inv.j.invites[0].from === "דוד כהן", "פרטי ההזמנה: שם, מצב, מספר חברים ושולח");

const jn = await call("join", { space: "spaces/INVITEDSP01" }, T);
assert(jn.j.ok && joined[0] === "spaces/INVITEDSP01/members users/1", "אישור הזמנה = הצטרפות עם החשבון שלי");
assert((await call("join", { space: "spaces/JOINEDSPACE1" }, T)).j.state === "JOINED" && joined.length === 1, "מרחב שכבר חבר בו – לא נשלחת הצטרפות נוספת");
joinFails = true;
const jf = await call("join", { space: "spaces/OTHERSPACE1" }, T);
assert(jf.status === 400 && jf.j.error.includes("The caller does not have permission"), "סירוב של גוגל מוצג עם הסיבה");
assert((await call("join", { space: "../x" }, T)).status === 400, "מזהה מרחב לא תקין נדחה");

joined.length = 0;
const dc = await call("decline", { space: "spaces/INVITEDSP01" }, T);
assert(dc.j.ok && dc.j.removed && deleted[0] === "spaces/INVITEDSP01/members/1", "דחיית הזמנה מוחקת את ההזמנה בגוגל");
assert(JSON.parse(kv.get("cs:hidinv")).includes("spaces/INVITEDSP01"), "הזמנה שנדחתה מוסתרת מהרשימה");
assert((await call("invites", null, T, "?force=1")).j.invites.length === 0 && (await call("invites", null, T)).j.invites.length === 0, "אחרי דחייה ההזמנה לא חוזרת");
console.log("כל הבדיקות של הצטרפות, עיון והזמנות עברו");
