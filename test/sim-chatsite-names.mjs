// סימולציה: שם אמיתי לשולח שגוגל לא מחזירה את שמו (במקום "משתתף")
import worker from "../entry.js";
const kv = new Map([["g:refresh", "rt"], ["g:me", "1"]]);
const KV = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); } };
const env = { KV, PIN: "1234", BRIDGE_KEY: "bk" };
let dirCalls = 0;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("oauth2")) return json({ access_token: "at", expires_in: 3600 });
  if (url.includes("/otherContacts?")) { dirCalls++; return json({ otherContacts: [{ names: [{ displayName: "יוסי כהן" }], metadata: { sources: [{ type: "PROFILE", id: "55555" }] } }] }); }
  if (url.includes("/connections?")) return json({ connections: [{ names: [{ displayName: "דוד" }], metadata: { sources: [{ type: "CONTACT", id: "c1" }, { type: "PROFILE", id: "66666" }] } }] });
  if (url.includes("personFields=photos")) return json({});
  if (url.includes("people.googleapis.com")) return json({}, 404);
  if (url.includes("/members")) return json({ memberships: [{ name: "spaces/x/members/1", member: { name: "users/1" } }, { name: "spaces/x/members/5", member: { name: "users/55555" } }, { name: "spaces/x/members/6", member: { name: "users/66666" } }] });
  if (url.includes("/spaceReadState")) return json({ lastReadTime: "2026-11-09T00:00:00Z" });
  if (url.includes("/messages?")) return json({ messages: [{ name: "spaces/AAQAs3HEZtA/messages/2", sender: { name: "users/66666" }, text: "ב", createTime: "2026-11-08T10:01:00Z" }, { name: "spaces/AAQAs3HEZtA/messages/1", sender: { name: "users/55555" }, text: "א", createTime: "2026-11-08T10:00:00Z" }] });
  if (url.includes("chat.googleapis.com/v1/spaces?")) return json({ spaces: [{ name: "spaces/AAQAs3HEZtA", spaceType: "SPACE", displayName: "מיוזיק", lastActiveTime: "2026-11-08T10:01:00Z" }] });
  throw new Error("unmocked " + url);
};
const call = async (op, body, token, q = "") => { const r = await worker.fetch(new Request(`https://w.dev/chatsite/${op}${q}`, { method: body ? "POST" : "GET", headers: { origin: "https://shmuel-lamed.github.io", ...(token ? { "x-chat-token": token } : {}) }, body: body ? JSON.stringify(body) : undefined }), env, { waitUntil() {} }); return { status: r.status, j: await r.json() }; };
const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } console.log("ok -", m); };
const T = (await call("login", { pin: "1234" })).j.token;
const ms = (await call("messages", null, T, "?space=spaces/AAQAs3HEZtA")).j.messages;
const who = ms.map((m) => m.who);
ok(who.includes("יוסי כהן") && who.includes("דוד"), "השולחים מקבלים שם אמיתי מאנשי הקשר: " + who.join(", "));
const sp = (await call("spaces", null, T)).j.spaces;
ok(sp[0].previewWho === "דוד", "בתצוגה המקדימה מופיע השם האמיתי ולא 'משתתף'");
ok(dirCalls === 1, "מדריך השמות נטען פעם אחת ונשמר");
console.log("שמות שולחים: כל הבדיקות עברו");
kv.set("cs:prev:spaces/AAQAs3HEZtA", JSON.stringify({ t: "2026-11-08T10:01:00Z", text: "ב", who: "משתתף" }));
const sp2 = (await call("spaces", null, T)).j.spaces;
ok(sp2[0].previewWho === "דוד", "תצוגה מקדימה ישנה ששמורה עם 'משתתף' מתעדכנת לשם האמיתי");
