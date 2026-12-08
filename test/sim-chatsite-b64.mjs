// סימולציה: הורדת וידאו מהצאט כטקסט (base64 ב-JSON), כדי שנטפרי יעביר אותו
import worker from "../entry.js";

const kv = new Map([["g:refresh", "rt"], ["g:me", "1"]]);
const KV = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); } };
const env = { KV, PIN: "1234", BRIDGE_KEY: "bk" };
const FILE = new Uint8Array(10_000).map((_, i) => (i * 7) % 256);
let ranged = true;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("oauth2")) return new Response(JSON.stringify({ access_token: "at", expires_in: 3600 }));
  if (url.includes("/media/")) {
    const m = /bytes=(\d+)-(\d+)/.exec(init.headers?.Range || "");
    if (ranged && m) {
      const a = +m[1], b = Math.min(+m[2], FILE.length - 1);
      if (a >= FILE.length) return new Response("", { status: 416 });
      return new Response(FILE.slice(a, b + 1), { status: 206, headers: { "content-type": "video/mp4", "content-range": `bytes ${a}-${b}/${FILE.length}` } });
    }
    return new Response(FILE, { status: 200, headers: { "content-type": "video/mp4" } });
  }
  throw new Error("unmocked " + url);
};
const call = async (q, token) => {
  const r = await worker.fetch(new Request("https://w.dev/chatsite/file" + q, { headers: { origin: "https://shmuel-lamed.github.io", ...(token ? { "x-chat-token": token } : {}) } }), env, { waitUntil() {} });
  return { status: r.status, type: r.headers.get("content-type") || "", j: r.headers.get("content-type")?.includes("json") ? await r.json() : null };
};
const login = await worker.fetch(new Request("https://w.dev/chatsite/login", { method: "POST", headers: { origin: "https://shmuel-lamed.github.io" }, body: JSON.stringify({ pin: "1234" }) }), env, { waitUntil() {} });
const T = (await login.json()).token;
const assert = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } console.log("ok -", m); };
const dec = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const R = (a, b) => "?ref=x1&name=v.mp4&b64=1&range=" + encodeURIComponent(`bytes=${a}-${b}`);

assert((await call(R(0, 3999))).status === 401, "בלי כניסה – חסום");
const p0 = await call(R(0, 3999), T);
assert(p0.status === 200 && p0.type.startsWith("application/json"), "החלק מגיע כ-JSON (טקסט), לא כווידאו");
assert(p0.j.total === 10000 && p0.j.size === 4000 && p0.j.start === 0 && p0.j.type === "video/mp4", "גודל הקובץ, גודל החלק וסוג הקובץ");
const parts = [p0.j];
for (let a = 4000; a < 10000; a += 4000) parts.push((await call(R(a, a + 3999), T)).j);
const all = new Uint8Array(parts.reduce((n, p) => n + p.size, 0));
let o = 0; for (const p of parts) { all.set(dec(p.data), o); o += p.size; }
assert(all.length === FILE.length && all.every((b, i) => b === FILE[i]), "החלקים מתחברים בדיוק לקובץ המקורי");
assert((await call(R(10000, 13999), T)).status === 416, "אחרי סוף הקובץ – 416");
assert((await call(R(0, 5 * 1024 * 1024), T)).status === 400, "חלק גדול מ-4MB נדחה");
assert((await call("?ref=x1&name=v.mp4&b64=1", T)).status === 400, "מצב טקסט בלי טווח נדחה");
ranged = false;
const nr = await call(R(4000, 7999), T);
assert(nr.status === 200 && nr.j.total === 10000 && nr.j.size === 4000 && dec(nr.j.data)[0] === FILE[4000], "גם כשגוגל מחזיר את כל הקובץ – נשלח רק החלק המבוקש");
ranged = true;
const bin = await call("?ref=x1&name=v.mp4&range=" + encodeURIComponent("bytes=0-99"), T);
assert(bin.type.startsWith("video/mp4"), "בלי b64 ההורדה הרגילה לא השתנתה");
console.log("הורדה כטקסט: כל הבדיקות עברו");
