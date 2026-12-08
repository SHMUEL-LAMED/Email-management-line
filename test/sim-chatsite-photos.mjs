// סימולציה: תמונות פרופיל וסמלי מרחבים באתר הצאט
import worker from "../entry.js";
const kv = new Map([["g:refresh", "rt"], ["g:me", "1"]]);
const KV = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); } };
const env = { KV, PIN: "1234", BRIDGE_KEY: "bk" };
let peopleCalls = 0;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("oauth2")) return json({ access_token: "at", expires_in: 3600 });
  if (url.includes("people.googleapis.com/v1/people/22222?personFields=photos")) { peopleCalls++; return json({ photos: [{ url: "https://lh3.googleusercontent.com/a/ABC=s100" }] }); }
  if (url.includes("people.googleapis.com/v1/people/33333?personFields=photos")) { peopleCalls++; return json({ photos: [{ url: "https://lh3.googleusercontent.com/a/default=s100", default: true }] }); }
  if (url.includes("people.googleapis.com")) return json({ names: [{ displayName: "משה" }] });
  if (url.includes("chat.googleapis.com/v1/spaces?")) return json({ spaces: [{ name: "spaces/DMAAAAAAAA", spaceType: "DIRECT_MESSAGE", lastActiveTime: "2026-11-08T10:00:00Z" }, { name: "spaces/AAQAs3HEZtA", spaceType: "SPACE", displayName: "מיוזיק", lastActiveTime: "2026-11-01T00:00:00Z" }] });
  if (url.includes("/spaceReadState")) return json({ lastReadTime: "2026-11-09T00:00:00Z" });
  if (url.includes("/members")) return json({ memberships: [{ name: "spaces/x/members/1", member: { name: "users/1", displayName: "אני" } }, { name: "spaces/x/members/2", member: { name: "users/22222", displayName: "משה" } }, { name: "spaces/x/members/3", member: { name: "users/33333", displayName: "דוד" } }] });
  if (url.includes("/messages?")) return json({ messages: [{ name: "spaces/AAQAs3HEZtA/messages/2", sender: { name: "users/33333" }, text: "ב", createTime: "2026-11-08T10:01:00Z" }, { name: "spaces/AAQAs3HEZtA/messages/1", sender: { name: "users/22222" }, text: "א", createTime: "2026-11-08T10:00:00Z" }] });
  throw new Error("unmocked " + url);
};
const call = async (op, body, token, q = "") => { const r = await worker.fetch(new Request(`https://w.dev/chatsite/${op}${q}`, { method: body ? "POST" : "GET", headers: { origin: "https://shmuel-lamed.github.io", ...(token ? { "x-chat-token": token } : {}) }, body: body ? JSON.stringify(body) : undefined }), env, { waitUntil() {} }); return { status: r.status, j: await r.json() }; };
const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } console.log("ok -", m); };
const T = (await call("login", { pin: "1234" })).j.token;
const sv = await call("icons", { icons: { AAQAs3HEZtA: "e:1f3a4", AAQAowaINhE: "https://lh3.googleusercontent.com/dra/AEJNBu", bad: "javascript:x", AAQAxxxxxxx: "https://evil.example.com/x.png" } }, T);
ok(sv.j.saved === 2 && (await call("icons", null, T)).j.icons.AAQAs3HEZtA === "e:1f3a4", "שמירת סמלים: רק מזהים וכתובות תקינים");
const sp = (await call("spaces", null, T)).j.spaces;
ok(sp.find((x) => x.dm).photo === "https://lh3.googleusercontent.com/a/ABC", "שיחה פרטית מקבלת את תמונת הפרופיל של האדם השני (בלי גודל קבוע)");
ok(sp.find((x) => !x.dm).icon === "e:1f3a4", "מרחב מקבל את הסמל שלו");
const ms = (await call("messages", null, T, "?space=spaces/AAQAs3HEZtA")).j.messages;
ok(ms[0].photo === "https://lh3.googleusercontent.com/a/ABC" && ms[1].photo === "", "להודעה יש תמונת שולח; תמונת ברירת מחדל של גוגל לא נשלחת");
const before = peopleCalls;
await call("messages", null, T, "?space=spaces/AAQAs3HEZtA");
ok(peopleCalls === before, "התמונות נשמרות במטמון ולא נשאלות שוב");
console.log("תמונות וסמלים: כל הבדיקות עברו");
