// אתר הצאט (shmuel-lamed.github.io/chat) – ה-API שהאתר פונה אליו.
// מודול נפרד מ-worker.js: משתמש באותו KV ובאותו חיבור לגוגל (g:refresh / g:access), בלי הרשאות חדשות.
// כניסה עם הקוד הסודי של הקו; מקבלים אסימון לחודש (נשמר ב-KV רק כ-hash).
import { checkPin, hasPin } from "./worker.js";
const CHAT = "https://chat.googleapis.com/v1/";
const PEOPLE = "https://people.googleapis.com/v1/";
const ORIGINS = ["https://shmuel-lamed.github.io"];

async function sha(s) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s)));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randKey(n = 32) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return [...a].map((b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("");
}
async function kvJson(env, key, def) {
  try { const v = await env.KV.get(key); return v ? JSON.parse(v) : def; } catch { return def; }
}
async function logEvent(env, line) {
  try {
    const l = await kvJson(env, "log", []);
    l.unshift(new Date().toISOString().slice(0, 16).replace("T", " ") + " | " + line);
    await env.KV.put("log", JSON.stringify(l.slice(0, 60)));
  } catch {}
}
class NotConnected extends Error { constructor() { super("not connected"); } }

// אותו מנגנון כמו ב-worker.js: אסימון גישה שמור ב-KV, ואם פג – חידוש עם ה-refresh token
async function accessToken(env) {
  const cached = await env.KV.get("g:access");
  if (cached) return cached;
  const refresh = await env.KV.get("g:refresh");
  if (!refresh) throw new NotConnected();
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: refresh, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!j.access_token) {
    if (j.error === "invalid_grant") throw new NotConnected();
    throw new Error("token: " + (j.error || r.status));
  }
  await env.KV.put("g:access", j.access_token, { expirationTtl: Math.max(60, (j.expires_in || 3600) - 300) });
  return j.access_token;
}
async function gapi(env, url, opts = {}) {
  const tok = await accessToken(env);
  const r = await fetch(url, {
    method: opts.method || (opts.body ? "POST" : "GET"),
    headers: { Authorization: "Bearer " + tok, ...(opts.body ? { "content-type": "application/json" } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(`google ${r.status}: ${j?.error?.message || ""}`.slice(0, 300)); e.status = r.status; throw e; }
  return j;
}
async function myUserId(env) {
  let me = await env.KV.get("g:me");
  if (me) return me;
  try { me = String((await gapi(env, `${PEOPLE}people/me?personFields=names`)).resourceName || "").replace("people/", ""); } catch {}
  if (me) await env.KV.put("g:me", me, { expirationTtl: 8 * 3600 });
  return me || "";
}
async function userName(env, userRes) {
  const id = String(userRes || "").replace(/^users\//, "");
  if (!id) return "משתתף";
  const c = await env.KV.get("name:" + id);
  if (c) return c;
  let n = "";
  try {
    const j = await gapi(env, `${PEOPLE}people/${id}?personFields=names,emailAddresses`);
    n = j.names?.[0]?.displayName || j.emailAddresses?.[0]?.value?.split("@")[0] || "";
  } catch {}
  if (!n) n = (await nameDir(env))[id] || "";
  if (n) await env.KV.put("name:" + id, n, { expirationTtl: 7 * 86400 });
  return n || "משתתף";
}
// מדריך שמות: אנשי הקשר ו"אנשי קשר אחרים" (מי שהתכתבת איתו), לפי מספר הפרופיל בגוגל, כדי להחליף את "משתתף" בשם אמיתי
let dirMem = null, dirAt = 0;
async function nameDir(env) {
  if (dirMem && Date.now() - dirAt < 3600e3) return dirMem;
  dirAt = Date.now();
  const c = await env.KV.get("cs:namedir");
  if (c) return (dirMem = JSON.parse(c));
  const dir = {};
  const add = (p) => {
    const nm = p.names?.[0]?.displayName || p.emailAddresses?.[0]?.value?.split("@")[0] || "";
    if (!nm) return;
    for (const src of p.metadata?.sources || []) if (src.type === "PROFILE" && /^\d{5,30}$/.test(src.id || "")) dir[src.id] = dir[src.id] || nm;
  };
  const pages = async (base, key) => {
    let tok = "";
    for (let i = 0; i < 10; i++) {
      const j = await gapi(env, base + (tok ? "&pageToken=" + encodeURIComponent(tok) : "")).catch(() => ({}));
      for (const p of j[key] || []) add(p);
      tok = j.nextPageToken; if (!tok) break;
    }
  };
  await Promise.all([
    pages(`${PEOPLE}otherContacts?pageSize=1000&readMask=names,emailAddresses,metadata&sources=READ_SOURCE_TYPE_PROFILE&sources=READ_SOURCE_TYPE_CONTACT`, "otherContacts"),
    pages(`${PEOPLE}people/me/connections?pageSize=1000&personFields=names,emailAddresses,metadata`, "connections"),
  ]);
  await env.KV.put("cs:namedir", JSON.stringify(dir), { expirationTtl: Object.keys(dir).length ? 86400 : 3600 });
  return (dirMem = dir);
}
// תמונת פרופיל של משתמש (מ-People API), נשמרת ל-7 ימים; "-" = אין תמונה
async function userPhoto(env, userRes) {
  const id = String(userRes || "").replace(/^users\//, "");
  if (!/^\d{5,30}$/.test(id)) return "";
  const c = await env.KV.get("photo:" + id);
  if (c) return c === "-" ? "" : c;
  let url = "";
  try {
    const j = await gapi(env, `${PEOPLE}people/${id}?personFields=photos`);
    const ph = (j.photos || []).find((x) => x.url && !x.default);
    if (ph && /^https:\/\/[\w.-]+\.googleusercontent\.com\//.test(ph.url)) url = ph.url.replace(/=s\d+(-[\w-]+)?$/, "");
  } catch {
    // תקלה זמנית (למשל עומס בגוגל): לא שומרים "אין תמונה", כדי לנסות שוב בפעם הבאה
    return "";
  }
  await env.KV.put("photo:" + id, url || "-", { expirationTtl: 7 * 86400 });
  return url;
}
const iconOk = (v) => /^e:[0-9a-f_]{2,40}$/.test(v) || /^https:\/\/(lh\d\.googleusercontent\.com|www\.gstatic\.com|fonts\.gstatic\.com)\/[\w\/.~%-]{5,400}$/.test(v);
const isDM = (s) => s.spaceType === "DIRECT_MESSAGE" || s.type === "DM";
async function memberList(env, space) {
  const out = [];
  try {
    const j = await gapi(env, `${CHAT}${space}/members?pageSize=200`);
    for (const m of j.memberships || []) {
      const u = m.member;
      if (u?.name && u.type !== "BOT") out.push({ uid: u.name, mid: m.name || "", name: u.displayName || (u.email ? u.email.split("@")[0] : ""), manager: m.role === "ROLE_MANAGER" });
    }
  } catch {}
  return out;
}
async function members(env, space) {
  const map = {};
  for (const m of await memberList(env, space)) map[m.uid] = m.name;
  return map;
}
// שם שחסר ברשימת החברים (גוגל לא תמיד מחזיר אותו) מושלם מאנשי הקשר
async function namedMembers(env, space) {
  const list = await memberList(env, space);
  await Promise.all(list.map(async (m) => { if (!m.name) m.name = await userName(env, m.uid); }));
  return list;
}
// פרטי אדם לכרטיס הפרופיל ולטבלת המשתתפים: שם, מייל ותמונה (נשמר לשבוע; תקלה זמנית לא נשמרת)
async function userInfo(env, userRes) {
  const id = String(userRes || "").replace(/^users\//, "");
  if (!/^\d{5,30}$/.test(id)) return { name: "", email: "", photo: "" };
  const c = await env.KV.get("pinfo:" + id);
  if (c) return JSON.parse(c);
  let j;
  try { j = await gapi(env, `${PEOPLE}people/${id}?personFields=names,emailAddresses,photos`); }
  catch { return { name: "", email: "", photo: await userPhoto(env, userRes).catch(() => "") }; }
  const ph = (j.photos || []).find((x) => x.url && !x.default);
  const out = {
    name: j.names?.[0]?.displayName || "",
    email: (j.emailAddresses || []).map((e) => String(e.value || "").toLowerCase()).find(emailOk) || "",
    photo: ph && /^https:\/\/[\w.-]+\.googleusercontent\.com\//.test(ph.url) ? ph.url.replace(/=s\d+(-[\w-]+)?$/, "") : "",
  };
  await env.KV.put("pinfo:" + id, JSON.stringify(out), { expirationTtl: 7 * 86400 });
  return out;
}
// חברי המרחב עם תמונת פרופיל ומייל, לחלונית ולטבלת המשתתפים (כמו בגוגל צ'אט)
async function membersWithPhotos(env, space) {
  const list = await namedMembers(env, space);
  // לא יותר מ-4 בקשות בבת אחת, כדי לא להיחסם בגוגל במרחב גדול
  for (let i = 0; i < list.length; i += 4) await Promise.all(list.slice(i, i + 4).map(async (m) => { const u = await userInfo(env, m.uid).catch(() => ({})); m.photo = u.photo || ""; m.email = u.email || ""; }));
  return list;
}
const snippet = (m) => String(m?.text || "").replace(/\s+/g, " ").trim().slice(0, 90) || (m?.attachment?.length ? "📎 " + (m.attachment[0].contentName || "קובץ") : "");
async function readState(env, space) {
  try { return (await gapi(env, `${CHAT}users/me/${space}/spaceReadState`)).lastReadTime || "1970-01-01T00:00:00Z"; }
  catch { return "1970-01-01T00:00:00Z"; }
}
async function lastMessages(env, space, n, before = "") {
  const f = before ? "&filter=" + encodeURIComponent(`createTime < "${before}"`) : "";
  const j = await gapi(env, `${CHAT}${space}/messages?pageSize=${n}${f}&orderBy=${encodeURIComponent("createTime desc")}`);
  return (j.messages || []).reverse();
}
async function threadMessages(env, space, thread) {
  const f = encodeURIComponent(`thread.name = ${thread}`);
  const j = await gapi(env, `${CHAT}${space}/messages?pageSize=200&filter=${f}&orderBy=${encodeURIComponent("createTime asc")}`);
  return j.messages || [];
}
const threadOk = (space, t) => typeof t === "string" && t.startsWith(space + "/threads/") && /^spaces\/[\w-]+\/threads\/[\w-]+$/.test(t);
// מצב הקריאה של שרשור בגוגל צ'אט: תגובות של אחרים אחרי "קראתי עד" הן חדשות, כמו בגוגל צ'אט.
// נשמר בזיכרון לזמן קצר, כי האתר מרענן כל כמה שניות: שרשור שנקרא כולו (או שאין לו מצב) – 10 דקות, שרשור עם חדשות – דקה.
const TH_READ = new Map();
const tms = (t) => Date.parse(t || "") || 0;
async function threadRead(env, thread, latest) {
  const c = TH_READ.get(thread), now = Date.now();
  if (c && c.latest === latest && now - c.at < (c.read === null || tms(c.read) >= tms(latest) ? 600000 : 60000)) return c.read;
  let read = null;
  try { read = (await gapi(env, `${CHAT}users/me/${thread}/threadReadState`)).lastReadTime || null; } catch {}
  TH_READ.set(thread, { latest, read, at: now });
  if (TH_READ.size > 2000) TH_READ.delete(TH_READ.keys().next().value);
  return read;
}
// שרשורים שאני עוקב אחריהם (פתחתי, עניתי או תייגו אותי) ויש בהם תגובות של אחרים שלא קראתי.
// משמש את רשימת השיחות באתר (שיחה מודגשת), את מסך השרשורים, את ההתראות ואת הקו בטלפון.
// לכל שיחה נשמר בזיכרון עד שהשיחה משתנה, ולא יותר משתי דקות (כדי לתפוס קריאה בגוגל צ'אט עצמו).
const TH_SPACE = new Map(), ROOTS = new Map();
const mentionsMe = (m, me) => (m?.annotations || []).some((a) => a.type === "USER_MENTION" && (a.userMention?.user?.name === "users/" + me || a.userMention?.type === "ALL" || a.userMention?.user?.name === "users/all"));
async function threadRoot(env, space, thread) {
  if (ROOTS.has(thread)) return ROOTS.get(thread);
  const f = encodeURIComponent(`thread.name = ${thread}`);
  const m = ((await gapi(env, `${CHAT}${space}/messages?pageSize=1&filter=${f}&orderBy=${encodeURIComponent("createTime asc")}`)).messages || [])[0] || null;
  ROOTS.set(thread, m);
  if (ROOTS.size > 3000) ROOTS.delete(ROOTS.keys().next().value);
  return m;
}
const dropThreads = (space) => TH_SPACE.delete(space);
async function unreadThreads(env, space, lat, me, all = false, dm = false) {
  const c = TH_SPACE.get(space), now = Date.now();
  if (!all && c && c.lat === lat && now - c.at < 120000) return c.items;
  const since = new Date(now - 14 * 86400000).toISOString();
  let items = [];
  if (lat && lat > since) {
    const f = encodeURIComponent(`createTime > "${since}"`);
    const raw = (await gapi(env, `${CHAT}${space}/messages?pageSize=200&filter=${f}&orderBy=${encodeURIComponent("createTime desc")}`)).messages || [];
    const by = {};
    for (const m of raw) if (m.thread?.name) (by[m.thread.name] = by[m.thread.name] || []).push(m);
    const cand = Object.entries(by).map(([t, ms]) => {
      const others = ms.filter((m) => m.threadReply && (m.sender?.name || "") !== "users/" + me);
      return { t, ms, others, latest: others.reduce((a, m) => (tms(m.createTime) > tms(a) ? m.createTime : a), "") };
    }).filter((x) => x.others.length).sort((a, b) => tms(b.latest) - tms(a.latest)).slice(0, 12);
    let rootBudget = 4, names = null;
    const nm = async (u) => { if (!names) names = await members(env, space).catch(() => ({})); return names[u] || (await userName(env, u)); };
    for (const x of cand) {
      const read = await threadRead(env, x.t, x.latest);
      if (read === null) continue;
      const fresh = x.others.filter((m) => tms(m.createTime) > tms(read)).sort((a, b) => tms(a.createTime) - tms(b.createTime));
      if (!fresh.length) continue;
      let root = x.ms.find((m) => !m.threadReply) || null;
      if (!root && rootBudget-- > 0) root = await threadRoot(env, space, x.t).catch(() => null);
      const followed = [root, ...x.ms].some((m) => m && ((m.sender?.name || "") === "users/" + me || mentionsMe(m, me)));
      // בשיחה פרטית כל שרשור הוא שלי (רק שנינו בשיחה)
      if (!followed && !all && !dm) continue;
      const reps = [];
      for (const m of fresh.slice(-5)) reps.push({ id: m.name || "", who: await nm(m.sender?.name || ""), text: snippet(m).slice(0, 300), full: String(m.text || "").slice(0, 600), at: m.createTime || "" });
      const lastM = fresh[fresh.length - 1];
      items.push({
        thread: x.t, rootId: root?.name || "", n: fresh.length, last: lastM.createTime || "", read,
        who: reps[reps.length - 1].who, text: reps[reps.length - 1].text,
        root: root ? snippet(root) : "", rootWho: root ? ((root.sender?.name || "") === "users/" + me ? "אתה" : await nm(root.sender?.name || "")) : "",
        toMe: fresh.some((m) => mentionsMe(m, me)), followed, reps,
      });
    }
  }
  if (!all) {
    TH_SPACE.set(space, { lat, at: now, items });
    if (TH_SPACE.size > 300) TH_SPACE.delete(TH_SPACE.keys().next().value);
  }
  return items;
}
async function markThreadRead(env, thread, at) {
  const t = at || new Date().toISOString();
  await gapi(env, `${CHAT}users/me/${thread}/threadReadState?updateMask=lastReadTime`, { method: "PATCH", body: { lastReadTime: t } });
  TH_READ.set(thread, { latest: "", read: t, at: Date.now() });
  dropThreads(thread.split("/threads/")[0]);
}
// לקו בטלפון: שרשורים עם תגובות חדשות בשיחות הפעילות (קבוצות ושיחות פרטיות, לא מושתקות)
export async function phoneThreads(env) {
  const me = await myUserId(env);
  const mute = await kvJson(env, "mute", []);
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const spaces = ((await gapi(env, `${CHAT}spaces?pageSize=1000`)).spaces || [])
    .filter((s) => !mute.includes(s.name) && (s.lastActiveTime || "") > since)
    .sort((a, b) => String(b.lastActiveTime || "").localeCompare(String(a.lastActiveTime || ""))).slice(0, 8);
  const out = await Promise.all(spaces.map(async (s) => ({ space: s.name, dm: isDM(s), title: s.displayName || "", items: await unreadThreads(env, s.name, s.lastActiveTime || "", me, false, isDM(s)).catch(() => []) })));
  const res = out.filter((x) => x.items.length);
  // שם של שיחה פרטית: האדם השני בשיחה
  for (const x of res) if (!x.title) x.title = x.dm ? (await env.KV.get("cs:title:" + x.space)) || Object.entries(await members(env, x.space).catch(() => ({}))).find(([u]) => u !== "users/" + me)?.[1] || "איש קשר" : "קבוצה בלי שם";
  return res;
}
export async function phoneThreadsRead(env, threads) {
  await Promise.all((threads || []).slice(0, 20).map((t) => markThreadRead(env, t).catch(() => {})));
}
const msgOk = (space, m) => typeof m === "string" && m.startsWith(space + "/messages/") && /^spaces\/[\w-]+\/messages\/[\w.-]+$/.test(m);
const isoOk = (t) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(String(t || ""));
const emailOk = (e) => /^[^\s@"\\/]+@[^\s@"\\/]+\.[^\s@"\\/]+$/.test(String(e || "")) && String(e).length < 200;
// רק הודעה שאני כתבתי אפשר לתקן או למחוק מהאתר (מנהל קבוצה יכול בגוגל למחוק גם של אחרים – כאן לא)
async function ownMessage(env, name) {
  const [m, me] = await Promise.all([gapi(env, CHAT + name), myUserId(env)]);
  return !!me && m.sender?.name === "users/" + me;
}
const MAX_UPLOAD = 8 * 1024 * 1024;
const MAX_FILES = 5;
const LARGE_UPLOAD = 200 * 1024 * 1024, CHUNK = 4 * 1024 * 1024;
async function uploadProof(env, ...parts) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.GOOGLE_CLIENT_SECRET), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2,"0")).join("");
}
function googleUploadUrl(value) {
  try { const u = new URL(value); return u.protocol === "https:" && u.hostname === "chat.googleapis.com" && /^\/(?:resumable\/)?upload\/v1\//.test(u.pathname) && !u.username && !u.password && !u.port; } catch {return false;}
}

const B64_PART = 4 * 1024 * 1024;
function toB64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(out);
}
const cleanName = (n) => String(n || "").replace(/[\r\n\0]/g, " ").trim().slice(0, 80);
function b64bytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
// העלאת קובץ לשיחה (כמו בהודעה קולית מהקו): מחזיר את האסימון שמצרפים להודעה
async function uploadAttachment(env, space, bytes, filename, type) {
  const b = "b" + randKey(12);
  const enc = new TextEncoder();
  const head = enc.encode(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ filename })}\r\n--${b}\r\nContent-Type: ${type}\r\n\r\n`);
  const tail = enc.encode(`\r\n--${b}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head); body.set(bytes, head.length); body.set(tail, head.length + bytes.length);
  const r = await fetch(`https://chat.googleapis.com/upload/v1/${space}/attachments:upload?uploadType=multipart`, {
    method: "POST", headers: { Authorization: "Bearer " + (await accessToken(env)), "Content-Type": `multipart/related; boundary=${b}` }, body,
  });
  const j = await r.json().catch(() => ({}));
  const tok = j.attachmentDataRef?.attachmentUploadToken || j.attachmentUploadToken || "";
  if (!r.ok || !tok) throw new Error("chat upload " + r.status);
  return tok;
}
async function findPeople(env, q) {
  const out = new Map();
  const add = (p) => {
    const e = String(p?.emailAddresses?.[0]?.value || "").toLowerCase();
    if (e && !out.has(e)) out.set(e, { name: p.names?.[0]?.displayName || e.split("@")[0], email: e });
  };
  const mask = "readMask=names,emailAddresses&pageSize=10&query=" + encodeURIComponent(q);
  const [c, d, o] = await Promise.all([
    gapi(env, `${PEOPLE}people:searchContacts?${mask}`).catch(() => ({})),
    gapi(env, `${PEOPLE}people:searchDirectoryPeople?${mask}&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE`).catch(() => ({})),
    gapi(env, `${PEOPLE}otherContacts:search?${mask}`).catch(() => ({})),
  ]);
  (c.results || []).forEach((r) => add(r.person));
  (d.people || []).forEach(add);
  (o.results || []).forEach((r) => add(r.person));
  return [...out.values()].slice(0, 12);
}
const markRead = (env, space) => gapi(env, `${CHAT}users/me/${space}/spaceReadState?updateMask=lastReadTime`, { method: "PATCH", body: { lastReadTime: new Date().toISOString() } });
async function summarize(env, text) {
  const system = "סכם בעברית, בקצרה ובנקודות, את השיחה הבאה מצאט: מה נדון, מה סוכם, ומה מחכה לתשובה ממני.";
  if (env.GEMINI_KEY) {
    for (const model of String(env.GEMINI_MODELS || "gemini-2.5-flash,gemini-2.0-flash").split(",").map((x) => x.trim()).filter(Boolean)) {
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_KEY}`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: system + "\n\n" + text }] }], generationConfig: { maxOutputTokens: 800 } }),
        });
        const j = await r.json();
        const out = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
        if (out) return out;
      } catch {}
    }
  }
  if (!env.AI) return "לא ניתן לסכם כרגע.";
  const r = await env.AI.run(env.AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "system", content: system }, { role: "user", content: text }], max_tokens: 700 });
  return String(r?.response ?? r?.result?.response ?? "").trim() || "לא ניתן לסכם כרגע.";
}


// ---- הצטרפות למרחבים, עיון במרחבים והזמנות (כמו בגוגל צ'אט)
// משתמש בהרשאות שכבר קיימות: chat.spaces.readonly (חיפוש), chat.memberships (הצטרפות), gmail.modify (מיילי ההזמנה)
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me/";
const spaceIdOk = (id) => /^[\w-]{6,40}$/.test(String(id || ""));
async function joinedNames(env) {
  const out = new Set(), list = [];
  let page = "";
  for (let i = 0; i < 5; i++) {
    const j = await gapi(env, `${CHAT}spaces?pageSize=1000&fields=${encodeURIComponent("spaces(name,displayName,spaceType),nextPageToken")}${page ? "&pageToken=" + encodeURIComponent(page) : ""}`);
    for (const s of j.spaces || []) out.add(s.name);
    list.push(...(j.spaces || []));
    if (!j.nextPageToken) break;
    page = j.nextPageToken;
  }
  return { names: out, list };
}
// החברות שלי במרחב: מחזיר את מצב החברות (JOINED / INVITED) או "" אם לא חבר
async function myMembership(env, space) {
  const me = await myUserId(env);
  for (const id of [me && "users/" + me, me, env.BUSINESS_EMAIL].filter(Boolean)) {
    try {
      const m = await gapi(env, `${CHAT}${space}/members/${encodeURIComponent(id).replace(/%2F/g, "/")}`);
      if (m?.name) return { name: m.name, state: m.state || "JOINED" };
    } catch (e) { if (e.status !== 404 && e.status !== 400) throw e; }
  }
  return { name: "", state: "" };
}
function b64text(d) {
  try { return new TextDecoder().decode(Uint8Array.from(atob(String(d || "").replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))); } catch { return ""; }
}
function mailText(part, out = []) {
  if (!part) return out;
  if (part.body?.data && /text\/(plain|html)/.test(part.mimeType || "")) out.push(b64text(part.body.data));
  for (const p of part.parts || []) mailText(p, out);
  return out;
}
const SPACE_LINK = /(?:chat\/space\/|\/room\/|chat\.google\.com\/[^"'\s]*?space\/|spaces\/)([A-Za-z0-9_-]{9,20})\b/g;
async function inviteMails(env) {
  const q = 'from:(chat-noreply@google.com) newer_than:120d';
  const j = await gapi(env, `${GMAIL}messages?maxResults=25&q=${encodeURIComponent(q)}`);
  const found = new Map();
  for (const m of (j.messages || []).slice(0, 25)) {
    let full;
    try { full = await gapi(env, `${GMAIL}messages/${m.id}?format=full`); } catch { continue; }
    const h = Object.fromEntries((full.payload?.headers || []).map((x) => [String(x.name).toLowerCase(), x.value]));
    const subj = String(h.subject || "");
    // רק מיילים של הזמנה (עברית או אנגלית)
    if (!/הוזמנ|הזמנ|הזמין|invit|added you/i.test(subj + " " + (full.snippet || ""))) continue;
    const text = mailText(full.payload).join("\n");
    for (const x of text.matchAll(SPACE_LINK)) {
      const id = x[1];
      if (!found.has(id)) found.set(id, { id, subject: subj.slice(0, 160), from: String(h.from || "").replace(/<[^>]*>/g, "").replace(/"/g, "").replace(/\s*\((via )?Google Chat\)\s*/i, "").trim().slice(0, 80), at: full.internalDate ? new Date(+full.internalDate).toISOString() : "" });
    }
  }
  return [...found.values()].slice(0, 15);
}
const gerr = (e) => String(e?.message || e || "").replace(/^google \d+: /, "").slice(0, 200);

export async function chatSiteApi(req, env, url) {
  const origin = req.headers.get("origin") || "";
  const cors = {
    "access-control-allow-origin": ORIGINS.includes(origin) ? origin : ORIGINS[0],
    "access-control-allow-headers": "content-type, x-chat-token",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-max-age": "86400",
    vary: "origin",
  };
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors } });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const op = url.pathname.split("/")[2] || "";
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const spaceOk = (s) => /^spaces\/[\w-]+$/.test(String(s || ""));
  try {
    if (op === "login") {
      if (req.method !== "POST") return J({error:"שיטה לא מורשית"},405);
      if (typeof body.pin !== "string" || body.pin.length > 128) return J({error:"בקשה לא תקינה"},400);
      // מונה ניסיונות שגויים נפרד מזה של הקו: 6 טעויות נועלות לשעה את האתר בלבד,
      // כדי שמי שמנחש קודים באתר (שפתוח לכולם) לא ינעל את הכניסה בטלפון
      const fails = +(await env.KV.get("cs:pinfails")) || 0;
      if (fails >= 6) return J({ error: "הכניסה חסומה לשעה בגלל ניסיונות שגויים" }, 429);
      if (!(await hasPin(env))) return J({ error: "לא הוגדר קוד סודי" }, 503);
      if (!(await checkPin(env, body.pin))) {
        await env.KV.put("cs:pinfails", String(fails + 1), { expirationTtl: 3600 });
        await logEvent(env, fails + 1 >= 6 ? "אתר הצאט ננעל לשעה אחרי 6 קודים שגויים" : "קוד שגוי בכניסה לאתר הצאט");
        return J({ error: "קוד שגוי" }, 401);
      }
      await env.KV.delete("cs:pinfails").catch(() => {});
      const tok = randKey(32);
      await env.KV.put("cs:tok:v2:" + (await sha(tok)), "1", { expirationTtl: 30 * 86400 });
      await logEvent(env, "כניסה לאתר הצאט");
      return J({ token: tok });
    }
    const tok = req.headers.get("x-chat-token") || "";
    if (!tok || tok.length > 256 || !(await env.KV.get("cs:tok:v2:" + (await sha(tok))))) return J({ error: "צריך להיכנס מחדש" }, 401);
    if (op === "logout") { await env.KV.delete("cs:tok:v2:" + (await sha(tok))); return J({ ok: true }); }

    if (op === "spaces") {
      const me = await myUserId(env);
      const [mute, pins, icons] = await Promise.all([kvJson(env, "mute", []), kvJson(env, "cs:pins", []), kvJson(env, "cs:icons", {})]);
      // תצוגה מקדימה של ההודעה האחרונה נשמרת ב-KV ומתחדשת רק לשיחה שהשתנתה, ולא יותר מכמה בכל בקשה
      let budget = 8, thBudget = 3;
      const thSince = new Date(Date.now() - 14 * 86400000).toISOString();
      const j = await gapi(env, `${CHAT}spaces?pageSize=1000`);
      const spaces = (j.spaces || []).sort((a, b) => String(b.lastActiveTime || "").localeCompare(String(a.lastActiveTime || ""))).slice(0, 40);
      const list = await Promise.all(spaces.map(async (s) => {
        let title = s.displayName || "", photo = "";
        if (isDM(s)) {
          const ck = "cs:title:" + s.name, pk = "cs:peer:" + s.name;
          title = (await env.KV.get(ck)) || "";
          let peer = (await env.KV.get(pk)) || "";
          if (!title || !peer) {
            const other = Object.entries(await members(env, s.name)).find(([u]) => u !== "users/" + me);
            if (!title) { title = other?.[1] || ""; if (title) await env.KV.put(ck, title, { expirationTtl: 7 * 86400 }); }
            if (!peer && other?.[0]) { peer = other[0]; await env.KV.put(pk, peer, { expirationTtl: 30 * 86400 }); }
          }
          photo = peer ? await userPhoto(env, peer) : "";
        }
        const [lr, cached] = await Promise.all([readState(env, s.name), kvJson(env, "cs:prev:" + s.name, null)]);
        let prev = cached;
        if (s.lastActiveTime && (!prev || prev.t !== s.lastActiveTime || prev.who === "משתתף") && budget-- > 0) {
          try {
            const m = (await lastMessages(env, s.name, 1)).at(-1);
            const u = m?.sender?.name || "";
            prev = { t: s.lastActiveTime, text: snippet(m), who: !m ? "" : u === "users/" + me ? "אתה" : isDM(s) ? "" : await userName(env, u) };
            await env.KV.put("cs:prev:" + s.name, JSON.stringify(prev), { expirationTtl: 30 * 86400 });
          } catch {}
        }
        // שרשורים שאני עוקב אחריהם עם תגובות חדשות: רק בקבוצות פעילות, ולא יותר משלוש שיחות שמחושבות מחדש בכל בקשה
        let th = [];
        if ((s.lastActiveTime || "") > thSince) {
          const c = TH_SPACE.get(s.name);
          if (c && c.lat === (s.lastActiveTime || "") && Date.now() - c.at < 120000) th = c.items;
          else if (thBudget-- > 0) th = await unreadThreads(env, s.name, s.lastActiveTime || "", me, false, isDM(s)).catch(() => []);
          else th = c ? c.items : [];
        }
        return {
          th: th.map(({ reps, ...x }) => x),
          space: s.name, dm: isDM(s), title: title || (isDM(s) ? "איש קשר" : "קבוצה בלי שם"), last: s.lastActiveTime || "",
          unread: !!(s.lastActiveTime && s.lastActiveTime > lr), muted: mute.includes(s.name), pinned: pins.includes(s.name),
          preview: prev?.text || "", previewWho: prev?.who || "",
          photo, icon: icons[s.name.replace("spaces/", "")] || "", ext: !!s.externalUserAllowed,
        };
      }));
      return J({ spaces: list });
    }
    if (op === "messages" || op === "thread") {
      const space = url.searchParams.get("space");
      if (!spaceOk(space)) return J({ error: "שיחה לא תקינה" }, 400);
      const thread = url.searchParams.get("thread") || "";
      if (op === "thread" && !threadOk(space, thread)) return J({ error: "שרשור לא תקין" }, 400);
      const before = url.searchParams.get("before") || "";
      if (before && !isoOk(before)) return J({ error: "זמן לא תקין" }, 400);
      const me = await myUserId(env);
      const PAGE = 80;
      // lastRead: עד איפה קראתי לפני הפתיחה, כדי שהאתר יסמן מאיפה ההודעות החדשות
      const [raw, names, lastRead] = await Promise.all([
        op === "thread" ? threadMessages(env, space, thread) : lastMessages(env, space, PAGE, before),
        members(env, space),
        op === "messages" && !before ? readState(env, space) : "",
      ]);
      // בתצוגה הראשית: רק הודעות פותחות, ולכל אחת מספר התגובות בשרשור
      const replies = {};
      if (op === "messages") for (const m of raw) if (m.threadReply && m.thread?.name) replies[m.thread.name] = (replies[m.thread.name] || 0) + 1;
      // מי ענה בכל שרשור (האחרון קודם), לתמונות שמתחת להודעה, כמו בגוגל צ'אט
      const repBy = {};
      if (op === "messages") for (const m of raw) if (m.threadReply && m.thread?.name && m.sender?.name) { const l = (repBy[m.thread.name] = repBy[m.thread.name] || []), i = l.indexOf(m.sender.name); if (i >= 0) l.splice(i, 1); l.push(m.sender.name); }
      // לכל שרשור: הזמנים של התגובות של אחרים, וכמה מהן אחרי "קראתי עד" של השרשור בגוגל
      const others = {}, thRead = {};
      if (op === "messages") {
        for (const m of raw) if (m.threadReply && m.thread?.name && (m.sender?.name || "") !== "users/" + me) (others[m.thread.name] = others[m.thread.name] || []).push(m.createTime || "");
        const ts = Object.keys(others).map((t) => [t, others[t].reduce((a, x) => (tms(x) > tms(a) ? x : a), "")]).sort((a, b) => tms(b[1]) - tms(a[1])).slice(0, 25);
        for (let i = 0; i < ts.length; i += 8) await Promise.all(ts.slice(i, i + 8).map(async ([t, latest]) => { thRead[t] = { latest, read: await threadRead(env, t, latest) }; }));
      }
      const msgs = [];
      const byName = Object.fromEntries(raw.map((m) => [m.name, m]));
      const nameOf = async (u) => names[u] || (await userName(env, u));
      const photos = new Map();
      const photoOf = (u) => { if (!photos.has(u)) photos.set(u, userPhoto(env, u)); return photos.get(u); };
      for (const m of raw) {
        if (op === "messages" && m.threadReply) continue;
        const u = m.sender?.name || "";
        const text = String(m.text || m.formattedText || "");
        // fmt: הטקסט עם סימוני העיצוב של גוגל (*מודגש*, _נטוי_...), ואזכורים בשמות במקום במזהים
        const fmt = String(m.formattedText || "").replace(/<users\/([\w-]+)>/g, (_, id) => "@" + (id === "all" ? "כולם" : names["users/" + id] || "משתתף"));
        const qn = m.quotedMessageMetadata?.name || "";
        const qm = qn ? byName[qn] : null;
        msgs.push({
          id: m.name || "", mine: u === "users/" + me, who: await nameOf(u), photo: await photoOf(u), uid: /^users\/\d{5,30}$/.test(u || "") ? u : "",
          text, fmt: fmt && fmt !== text ? fmt : "", at: m.createTime || "", upd: m.lastUpdateTime || m.createTime || "",
          toMe: (m.annotations || []).some((a) => a.type === "USER_MENTION" && (a.userMention?.user?.name === "users/" + me || a.userMention?.type === "ALL" || a.userMention?.user?.name === "users/all")),
          quote: qn ? { id: qn, text: qm ? snippet(qm) : "", who: qm ? await nameOf(qm.sender?.name || "") : "" } : null,
          edited: !!(m.lastUpdateTime && m.lastUpdateTime !== m.createTime && !m.deleteTime),
          thread: m.thread?.name || "", replies: replies[m.thread?.name] || 0,
          ...(repBy[m.thread?.name] && !m.threadReply ? { repliers: await Promise.all(repBy[m.thread.name].slice(-3).reverse().map(async (u) => ({ uid: u, who: u === "users/" + me ? "אתה" : await nameOf(u), photo: await photoOf(u) }))) } : {}),
          ...(thRead[m.thread?.name] && !m.threadReply ? { lastRep: thRead[m.thread.name].latest, ...(thRead[m.thread.name].read !== null ? { thNew: others[m.thread.name].filter((x) => tms(x) > tms(thRead[m.thread.name].read)).length } : {}) } : {}),
          reacts: (m.emojiReactionSummaries || []).map((r) => ({ e: r.emoji?.unicode || (r.emoji?.customEmoji ? "🙂" : ""), n: r.reactionCount || 1 })).filter((r) => r.e),
          atts: (m.attachment || []).map((a) => ({ name: a.contentName || "קובץ", type: a.contentType || "", ref: a.attachmentDataRef?.resourceName || "", drive: a.driveDataRef?.driveFileId || "" })),
        });
      }
      // old: שרשורים שההודעה הפותחת שלהם ישנה מדי ולא נטענה, ויש בהם תגובות חדשות
      const old = [];
      if (op === "messages" && !before) {
        const roots = new Set(raw.filter((m) => !m.threadReply).map((m) => m.thread?.name));
        let rb = 4;
        for (const [t, r] of Object.entries(thRead)) {
          if (roots.has(t) || r.read === null) continue;
          const n = others[t].filter((x) => tms(x) > tms(r.read)).length;
          if (!n) continue;
          const root = rb-- > 0 ? await threadRoot(env, space, t).catch(() => null) : null;
          const lastM = raw.filter((m) => m.thread?.name === t && m.threadReply && (m.sender?.name || "") !== "users/" + me).at(-1);
          old.push({ thread: t, n, last: r.latest, root: root ? snippet(root) : "", rootWho: root ? await nameOf(root.sender?.name || "") : "", who: lastM ? await nameOf(lastM.sender?.name || "") : "", text: lastM ? snippet(lastM) : "" });
        }
      }
      // more: יש עוד הודעות ישנות יותר; oldest: מאיפה להמשיך לטעון אחורה
      return J({ messages: msgs, old, more: op === "messages" && raw.length >= PAGE, oldest: raw[0]?.createTime || "", lastRead: lastRead || "" });
    }
    if (op === "file" && req.method === "POST") {
      // Save the original attachment directly to the connected user's Drive.
      const ref = String(body.ref || ""), drive = String(body.drive || "");
      const name = String(body.name || "קובץ").replace(/[\x00-\x1f]/g, " ").trim().slice(0, 200) || "קובץ";
      if ((body.action !== "index" && !ref && !drive) || ref.length > 3000 || /[?#%\\]/.test(ref) || ref.includes("..") || (drive && !/^[\w-]{1,200}$/.test(drive))) return J({error:"קובץ לא תקין"},400);
      const token = await accessToken(env), auth = {Authorization:"Bearer " + token};
      const base = "https://www.googleapis.com/drive/v3/files";
      async function driveRequest(path, opts = {}) {
        const r = await fetch(base + path, {...opts,headers:{...auth,...(opts.body ? {"content-type":"application/json"} : {})}});
        const j = await r.json().catch(()=>({}));
        if (!r.ok) { const e = new Error("Drive " + r.status); e.status = r.status; throw e; }
        return j;
      }
      const find = async (q, fields = "id,name,parents,sha256Checksum,size,appProperties") => {
        const all = []; let page = "";
        do {
          const data = await driveRequest("?" + new URLSearchParams({q,fields:"nextPageToken,files("+fields+")",pageSize:"100",...(page ? {pageToken:page} : {})}));
          all.push(...(data.files || [])); page = data.nextPageToken || "";
        } while (page);
        return all;
      };
      const quote = v => "'" + String(v).replace(/\\/g,"\\\\").replace(/'/g,"\\'") + "'";
      const folderQuery = "trashed = false and 'root' in parents and mimeType = 'application/vnd.google-apps.folder' and name = " + quote("קבצי אתר הצ'אטים");
      if (body.action === "index") {
        const folders = await find(folderQuery, "id");
        const byKey = new Map();
        for (const folder of folders) {
          const files = await find("trashed = false and " + quote(folder.id) + " in parents", "id,name,appProperties");
          for (const f of files) if (f.appProperties?.chatSource && !byKey.has(f.appProperties.chatSource)) {
            byKey.set(f.appProperties.chatSource, {key:f.appProperties.chatSource,id:f.id,name:f.name});
          }
        }
        return J({files:[...byKey.values()]});
      }
      const key = await sha(ref ? "ref:"+ref : "drive:"+drive);
      const marker = "appProperties has { key='chatSource' and value="+quote(key)+" }";
      const existing = (await find("trashed = false and "+marker))[0];
      if (existing) return J({id:existing.id,name:existing.name,reused:true});
      if (body.action === "status") return J({missing:true});
      let folder = (await find(folderQuery,"id,name"))[0];
      if (!folder) folder = await driveRequest("?fields=id,name",{method:"POST",body:JSON.stringify({name:"קבצי אתר הצ'אטים",mimeType:"application/vnd.google-apps.folder",parents:["root"]})});
      const metadata = {name,parents:[folder.id],appProperties:{chatSource:key}};
      let result;
      if (!ref) {
        result = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(drive) + "/copy?fields=id,name,webViewLink", {method:"POST",headers:{...auth,"content-type":"application/json"},body:JSON.stringify(metadata)});
      } else {
        const source = await fetch(CHAT + "media/" + ref + "?alt=media", {headers:auth});
        if (!source.ok || !source.body) return J({error:"לא ניתן לקרוא את הקובץ המקורי"},502);
        const mime = (source.headers.get("content-type") || "application/octet-stream").split(";")[0];
        const length = source.headers.get("content-length");
        // Earlier releases did not tag uploads. Only adopt a unique root file
        // with an exact content checksum, never a filename-only match.
        let payload = source.body;
        if (length && Number(length) <= 32 * 1024 * 1024) {
          const candidate = await find("trashed = false and 'root' in parents and 'me' in owners and createdTime >= '2026-12-10T20:05:00Z' and name = "+quote(name));
          if (candidate.some(f=>f.sha256Checksum && String(f.size)===length)) {
            const bytes = await source.arrayBuffer();
            payload = bytes;
            const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))].map(b=>b.toString(16).padStart(2,"0")).join("");
            const matches = candidate.filter(f=>f.sha256Checksum===digest && String(f.size)===length);
            if (matches.length===1) {
              const f = matches[0];
              const moved = await driveRequest("/"+encodeURIComponent(f.id)+"?"+new URLSearchParams({addParents:folder.id,removeParents:(f.parents||[]).join(","),fields:"id,name"}),{method:"PATCH",body:JSON.stringify({appProperties:{chatSource:key}})});
              return J({id:moved.id,name:moved.name,reused:true,migrated:true});
            }
          }
        }
        const start = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink", {method:"POST",headers:{...auth,"content-type":"application/json","X-Upload-Content-Type":mime,...(length && /^\d+$/.test(length) ? {"X-Upload-Content-Length":length} : {})},body:JSON.stringify(metadata)});
        const location = start.headers.get("location");
        if (!start.ok || !location) { await source.body.cancel().catch(()=>{}); return J({error:"לא ניתן לפתוח העלאה לדרייב ("+start.status+")"},502); }
        const upload = new URL(location);
        if (upload.protocol !== "https:" || upload.hostname !== "www.googleapis.com") { await source.body.cancel().catch(()=>{}); return J({error:"כתובת העלאה לא תקינה"},502); }
        result = await fetch(upload, {method:"PUT",headers:{"content-type":mime},body:payload,redirect:"manual"});
      }
      const saved = await result.json().catch(()=>({}));
      if (!result.ok || !saved.id) return J({error:"העלאה לדרייב נכשלה ("+result.status+")"},502);
      return J({id:saved.id,name:saved.name || name});
    }
    if (op === "file" && url.searchParams.has("drive")) {
      // סרטון מקישור לדרייב (האזור "סרטונים מדרייב" באתר): info=1 מחזיר פרטים, ו-b64=1 מחזיר חלק כטקסט, כמו סרטון מהצאט.
      // קריאה בלבד, רק סרטונים ושמע, ורק מה שהחשבון המחובר רשאי להוריד
      const id = url.searchParams.get("drive") || "", rk = url.searchParams.get("rk") || "";
      if (!/^[\w-]{10,200}$/.test(id) || !/^[\w-]{0,64}$/.test(rk)) return J({ error: "קישור לא תקין" }, 400);
      const auth = { Authorization: "Bearer " + (await accessToken(env)), ...(rk ? { "X-Goog-Drive-Resource-Keys": id + "/" + rk } : {}) };
      const file = "https://www.googleapis.com/drive/v3/files/" + id + "?supportsAllDrives=true&";
      const fail = (r) => r.status === 404 ? J({ error: "הסרטון לא נמצא, או שאין לחשבון שלך הרשאה לצפות בו" }, 404)
        : r.status === 403 ? J({ error: "דרייב לא מאפשר להוריד את הסרטון הזה (אין הרשאה, או שבעל הקובץ חסם הורדה)" }, 403)
        : J({ error: "דרייב לא ענה. נסה שוב." }, 502);
      if (url.searchParams.get("info") === "1") {
        const r = await fetch(file + "fields=id,name,mimeType,size,capabilities(canDownload),shortcutDetails", { headers: auth });
        if (!r.ok) return fail(r);
        const f = await r.json(), to = f.shortcutDetails;
        if (to?.targetId) return J({ shortcut: to.targetId, rk: to.targetResourceKey || "" });
        if (!/^(video|audio)\//.test(f.mimeType || "")) return J({ error: "הקישור הזה לא מוביל לסרטון" }, 415);
        if (f.capabilities?.canDownload === false) return fail({ status: 403 });
        return J({ id: f.id, name: f.name || "סרטון", type: f.mimeType, size: Number(f.size) || 0 });
      }
      const range = url.searchParams.get("range") || "", m = /^bytes=(\d{1,15})-(\d{1,15})$/.exec(range);
      if (url.searchParams.get("b64") !== "1" || !m || +m[2] < +m[1] || +m[2] - +m[1] >= B64_PART) return J({ error: "טווח לא תקין" }, 400);
      const r = await fetch(file + "alt=media", { headers: { ...auth, Range: range } });
      if (r.status === 416) return J({ error: "סוף הקובץ" }, 416);
      if (!r.ok) return fail(r);
      const type = (r.headers.get("content-type") || "").split(";")[0], cr = /\/(\d+)$/.exec(r.headers.get("content-range") || "");
      // בלי תשובה חלקית היינו קוראים סרטון שלם לזיכרון
      if (r.status !== 206 || !cr || !/^(video|audio)\/|^application\/octet-stream$/.test(type)) { await r.body?.cancel(); return J({ error: "אי אפשר לנגן את הקובץ הזה" }, 415); }
      const bytes = new Uint8Array(await r.arrayBuffer());
      return J({ data: toB64(bytes), start: +m[1], size: bytes.length, total: +cr[1], type });
    }
    if (op === "file") {
      // הורדת קובץ שצורף בצאט (דרך ה-API של גוגל, עם אותו חיבור)
      const ref = url.searchParams.get("ref") || "";
      if (!ref || ref.length > 3000 || ref.includes("..")) return J({ error: "קובץ לא תקין" }, 400);
      const name = String(url.searchParams.get("name") || "file").replace(/["\r\n]/g, "").slice(0, 150);
      const tok2 = await accessToken(env);
      const range = url.searchParams.get("range") || "";
      if (range && !/^bytes=\d+-\d+$/.test(range)) return J({error:"טווח לא תקין"},400);
      const r = await fetch(`${CHAT}media/${ref}?alt=media`, { headers: { Authorization: "Bearer " + tok2, ...(range ? {Range:range} : {}) } });
      if (r.status === 416 && range) return J({error:"סוף הקובץ"},416);
      if (!r.ok) return J({ error: "לא הצלחתי להוריד את הקובץ" }, 502);
      // מצב טקסט (b64=1): נטפרי חוסם קבצי וידאו ושמע שמגיעים מהרשת, אבל מעביר טקסט.
      // החלק נשלח כ-JSON עם base64, והדפדפן בונה ממנו את הקובץ בעצמו
      if (url.searchParams.get("b64") === "1") {
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        if (!m || +m[2] - +m[1] >= B64_PART) return J({ error: "טווח לא תקין" }, 400);
        let bytes = new Uint8Array(await r.arrayBuffer()), total = 0, start = +m[1];
        const cr = /\/(\d+)$/.exec(r.headers.get("content-range") || "");
        if (r.status === 206 && cr) total = +cr[1];
        else { total = bytes.length; if (start >= total) return J({ error: "סוף הקובץ" }, 416); bytes = bytes.subarray(start, Math.min(total, +m[2] + 1)); }
        return J({ data: toB64(bytes), start, size: bytes.length, total, type: (r.headers.get("content-type") || "").split(";")[0] });
      }
      // תמונות, שמע, וידאו ו-PDF נפתחים בדפדפן; כל סוג אחר (למשל HTML) יורד כקובץ, כדי שלא ירוץ כדף על כתובת השרת
      const ctype = r.headers.get("content-type") || "application/octet-stream";
      const inline = /^(image\/(png|jpe?g|gif|webp|heic|heif|bmp)|audio\/|video\/|application\/pdf)/i.test(ctype);
      return new Response(r.body, { status:r.status, headers: { ...cors, "content-type": ctype, "x-content-type-options": "nosniff", "content-disposition": (inline ? "inline" : "attachment") + "; filename*=UTF-8''" + encodeURIComponent(name), "cache-control": "no-store" } });
    }
    if (op === "send" && body.uploadAction) {
      if (!spaceOk(body.space)) return J({error:"שיחה לא תקינה"},400);
      const size = Number(body.size);
      if (!Number.isSafeInteger(size) || size < 1 || size > LARGE_UPLOAD) return J({error:"גודל קובץ לא תקין (עד 200 מגה)"},400);
      if (body.uploadAction === "start") {
        const name = cleanName(body.name) || "file";
        const type = /^[\w.+-]+\/[\w.+-]+$/.test(body.type || "") ? body.type : "application/octet-stream";
        const endpoint = "https://chat.googleapis.com/";
        const options = {
          method:"POST",headers:{Authorization:"Bearer " + await accessToken(env),"Content-Type":"application/json; charset=UTF-8","X-Upload-Content-Type":type,"X-Upload-Content-Length":String(size)},body:JSON.stringify({filename:name}),redirect:"manual"
        };
        let r = await fetch(endpoint + "resumable/upload/v1/" + body.space + "/attachments:upload?uploadType=resumable", options);
        if (r.status === 404 || r.status === 405) r = await fetch(endpoint + "upload/v1/" + body.space + "/attachments:upload?uploadType=resumable", options);
        const session = r.headers.get("location");
        if ((!r.ok || !googleUploadUrl(session)) && size <= CHUNK && [400,404,405,501].includes(r.status)) {
          const fallback = "multipart:" + JSON.stringify({name,type});
          return J({session:fallback,proof:await uploadProof(env,tok,body.space,size,fallback)});
        }
        if (!r.ok || !googleUploadUrl(session)) return J({error:"גוגל לא פתחה העלאה (" + r.status + ")"},502);
        return J({session,proof:await uploadProof(env,tok,body.space,size,session)});
      }
      if (body.uploadAction === "chunk" && typeof body.session === "string" && body.session.startsWith("multipart:")) {
        if (size > CHUNK || body.offset !== 0 || body.proof !== await uploadProof(env,tok,body.space,size,body.session)) return J({error:"העלאה לא תקינה"},400);
        const info = JSON.parse(body.session.slice(10));
        const data = String(body.data || "");
        if (data.length > Math.ceil(CHUNK/3)*4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return J({error:"חלק לא תקין"},400);
        const bytes = b64bytes(data);
        if (bytes.length !== size) return J({error:"גודל חלק לא תקין"},400);
        const attachment = await uploadAttachment(env,body.space,bytes,info.name,info.type);
        return J({attachment,proof:await uploadProof(env,tok,body.space,attachment)});
      }
      if (body.uploadAction !== "chunk" || !googleUploadUrl(body.session) || body.proof !== await uploadProof(env,tok,body.space,size,body.session)) return J({error:"העלאה לא תקינה"},400);
      const offset = Number(body.offset), data = String(body.data || "");
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || offset % CHUNK || data.length > Math.ceil(CHUNK/3)*4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return J({error:"חלק לא תקין"},400);
      const bytes = b64bytes(data);
      if (bytes.length !== Math.min(CHUNK,size-offset)) return J({error:"גודל חלק לא תקין"},400);
      const r = await fetch(body.session,{method:"PUT",headers:{"Content-Range":"bytes " + offset + "-" + (offset+bytes.length-1) + "/" + size,"Content-Type":"application/octet-stream"},body:bytes,redirect:"manual"});
      if (r.status === 308) {
        const range = /bytes=0-(\d+)/.exec(r.headers.get("range") || "");
        const received = range ? Number(range[1])+1 : 0;
        if (received !== offset+bytes.length) return J({error:"החלק לא נשמר במלואו, נסה לשלוח שוב"},502);
        return J({next:received});
      }
      const j = await r.json().catch(()=>({}));
      const attachment = j.attachmentDataRef?.attachmentUploadToken || j.attachmentUploadToken;
      if (!r.ok || !attachment || offset+bytes.length !== size) return J({error:"העלאת גוגל נכשלה (" + r.status + ")"},502);
      return J({attachment,proof:await uploadProof(env,tok,body.space,attachment)});
    }
    if (op === "send") {
      const files = (Array.isArray(body.files) ? body.files : body.file ? [body.file] : []).filter((f) => f && typeof f === "object");
      if (!spaceOk(body.space) || (!String(body.text || "").trim() && !files.length)) return J({ error: "חסר טקסט או שיחה" }, 400);
      if (body.thread && !threadOk(body.space, body.thread)) return J({ error: "שרשור לא תקין" }, 400);
      if (files.length > MAX_FILES) return J({ error: "אפשר לצרף עד " + MAX_FILES + " קבצים" }, 400);
      const msg = { text: String(body.text || "").slice(0, 4000) };
      if (files.length) {
        // קבצים מצורפים מגיעים כ-base64 בתוך ה-JSON (כך הם עוברים גם דרך הגשר)
        let total = 0;
        for (const f of files) {
          if (f.attachment && f.proof === await uploadProof(env,tok,body.space,f.attachment)) continue;
          const data = String(f.data || "");
          if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data)) return J({ error: "קובץ לא תקין" }, 400);
          total += data.length;
        }
        if (total > MAX_UPLOAD * 4 / 3 + 8 * files.length) return J({ error: "הקבצים גדולים מדי (עד 8 מגה יחד)" }, 413);
        msg.attachment = [];
        for (const f of files) {
          if (f.attachment && f.proof === await uploadProof(env,tok,body.space,f.attachment)) { msg.attachment.push({attachmentDataRef:{attachmentUploadToken:f.attachment}}); continue; }
          const fname = String(f.name || "file").replace(/[\\/"\r\n\0]/g, "").slice(0, 150) || "file";
          const ftype = /^[\w.+-]+\/[\w.+-]+(;\s*codecs=[\w.,-]+)?$/.test(String(f.type || "")) ? String(f.type).split(";")[0] : "application/octet-stream";
          msg.attachment.push({ attachmentDataRef: { attachmentUploadToken: await uploadAttachment(env, body.space, b64bytes(String(f.data)), fname, ftype) } });
        }
      }
      if (body.thread) msg.thread = { name: body.thread };
      const target = `${CHAT}${body.space}/messages` + (body.thread ? "?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD" : "");
      const q = body.quote && typeof body.quote === "object" ? body.quote : null;
      if (q && !msgOk(body.space, q.id)) return J({ error: "ציטוט לא תקין" }, 400);
      let r;
      if (q && isoOk(q.upd)) {
        // ציטוט אמיתי של גוגל; אם גוגל דוחה אותו – ההודעה נשלחת עם הציטוט כטקסט
        try { r = await gapi(env, target, { body: { ...msg, quotedMessageMetadata: { name: q.id, lastUpdateTime: q.upd } } }); }
        catch (e) { if (e.status !== 400 && e.status !== 403 && e.status !== 404) throw e; }
      }
      if (!r) {
        if (q) msg.text = ("> " + cleanName(q.text || "הודעה") + "\n" + msg.text).slice(0, 4000);
        r = await gapi(env, target, { body: msg });
      }
      await markRead(env, body.space).catch(() => {});
      return J({ ok: true, id: r.name || "" });
    }
    if (op === "react") {
      // לחיצה על אמוג'י: מוסיף תגובה, ואם כבר הגבתי באותו אמוג'י – מסיר אותה
      const emoji = String(body.emoji || "");
      if (!spaceOk(body.space) || !msgOk(body.space, body.id)) return J({ error: "הודעה לא תקינה" }, 400);
      if (!emoji || emoji.length > 16 || /[\w\s"\\]/.test(emoji)) return J({ error: "אמוג'י לא תקין" }, 400);
      try {
        await gapi(env, `${CHAT}${body.id}/reactions`, { body: { emoji: { unicode: emoji } } });
        return J({ ok: true, on: true });
      } catch (e) {
        if (e.status !== 409) throw e;
        const f = encodeURIComponent(`emoji.unicode = "${emoji}" AND user.name = "users/${await myUserId(env)}"`);
        const mine = (await gapi(env, `${CHAT}${body.id}/reactions?filter=${f}`)).reactions || [];
        for (const r of mine) if (r.name) await gapi(env, CHAT + r.name, { method: "DELETE" });
        return J({ ok: true, on: false });
      }
    }
    if (op === "edit" || op === "delete") {
      if (!spaceOk(body.space) || !msgOk(body.space, body.id)) return J({ error: "הודעה לא תקינה" }, 400);
      if (op === "edit" && !String(body.text || "").trim()) return J({ error: "חסר טקסט" }, 400);
      if (!(await ownMessage(env, body.id))) return J({ error: "אפשר לשנות רק הודעה שלך" }, 403);
      if (op === "edit") await gapi(env, `${CHAT}${body.id}?updateMask=text`, { method: "PATCH", body: { text: String(body.text).slice(0, 4000) } });
      else await gapi(env, CHAT + body.id, { method: "DELETE" });
      await logEvent(env, op === "edit" ? "הודעת צאט תוקנה מהאתר" : "הודעת צאט נמחקה מהאתר");
      return J({ ok: true });
    }
    if (op === "people") {
      // חיפוש אדם כדי לפתוח איתו שיחה פרטית
      const q = String(url.searchParams.get("q") || "").trim().slice(0, 60);
      if (q.length < 2) return J({ people: [] });
      return J({ people: await findPeople(env, q) });
    }
    if (op === "dm") {
      // שיחה פרטית עם אדם: הקיימת אם יש, ואם אין – נפתחת חדשה
      const email = String(body.email || "").trim().toLowerCase();
      if (!emailOk(email)) return J({ error: "כתובת לא תקינה" }, 400);
      let space = "";
      try { space = (await gapi(env, `${CHAT}spaces:findDirectMessage?name=${encodeURIComponent("users/" + email)}`)).name || ""; }
      catch (e) { if (e.status !== 404) throw e; }
      if (!space) {
        space = (await gapi(env, `${CHAT}spaces:setup`, { body: { space: { spaceType: "DIRECT_MESSAGE" }, memberships: [{ member: { name: "users/" + email, type: "HUMAN" } }] } })).name || "";
        await logEvent(env, "נפתחה שיחת צאט חדשה מהאתר עם " + email);
      }
      if (!spaceOk(space)) return J({ error: "לא הצלחתי לפתוח שיחה" }, 502);
      // השם שכבר שמור לשיחה קודם; אחרת השם מהחיפוש
      let title = (await env.KV.get("cs:title:" + space)) || "";
      if (!title) {
        title = String(body.name || "").replace(/[\r\n]/g, " ").trim().slice(0, 80) || email.split("@")[0];
        await env.KV.put("cs:title:" + space, title, { expirationTtl: 7 * 86400 });
      }
      return J({ space, title, dm: true });
    }
    if (op === "members") {
      const space = url.searchParams.get("space");
      if (!spaceOk(space)) return J({ error: "שיחה לא תקינה" }, 400);
      const me = await myUserId(env);
      const list = (await membersWithPhotos(env, space)).map((m) => ({ ...m, me: m.uid === "users/" + me }));
      return J({ members: list.sort((a, b) => b.me - a.me || a.name.localeCompare(b.name, "he")) });
    }
    if (op === "reactors") {
      // מי הגיב באיזה אמוג'י
      const space = url.searchParams.get("space"), id = url.searchParams.get("id");
      if (!spaceOk(space) || !msgOk(space, id)) return J({ error: "הודעה לא תקינה" }, 400);
      const [j, names] = await Promise.all([gapi(env, `${CHAT}${id}/reactions?pageSize=200`), members(env, space)]);
      const by = {};
      for (const r of j.reactions || []) {
        const e = r.emoji?.unicode || "🙂", u = r.user?.name || "";
        (by[e] = by[e] || []).push(names[u] || r.user?.displayName || (await userName(env, u)));
      }
      return J({ reactors: Object.entries(by).map(([e, who]) => ({ e, who })) });
    }
    if (op === "group" && (body.kind || body.description || body.external !== undefined)) {
      // מרחב חדש כמו בחלון "יצירת מרחב חדש" של גוגל: שם, תיאור, שיתוף פעולה או הודעות, גישה למי שמחוץ לארגון
      const name = cleanName(body.name);
      const emails = [...new Set((Array.isArray(body.emails) ? body.emails : []).map((e) => String(e || "").trim().toLowerCase()))];
      if (!name) return J({ error: "חסר שם למרחב" }, 400);
      if (emails.length > 20 || !emails.every(emailOk)) return J({ error: "רשימת החברים לא תקינה" }, 400);
      const description = String(body.description || "").replace(/\0/g, "").trim().slice(0, 150);
      const space = { spaceType: "SPACE", displayName: name, externalUserAllowed: !!body.external };
      if (description) space.spaceDetails = { description };
      let sp;
      try { sp = await gapi(env, `${CHAT}spaces`, { body: { ...space, predefinedPermissionSettings: body.kind === "announce" ? "ANNOUNCEMENT_SPACE" : "COLLABORATION_SPACE" } }); }
      catch (e) { if (e.status !== 400) throw e; sp = await gapi(env, `${CHAT}spaces`, { body: space }); }
      if (!spaceOk(sp.name)) return J({ error: "לא הצלחתי ליצור מרחב" }, 502);
      const failed = [];
      for (const e of emails) {
        try { await gapi(env, `${CHAT}${sp.name}/members`, { body: { member: { name: "users/" + e, type: "HUMAN" } } }); }
        catch { failed.push(e); }
      }
      await logEvent(env, "נוצר מרחב צאט חדש מהאתר: " + name);
      return J({ space: sp.name, title: sp.displayName || name, dm: false, failed });
    }
    if (op === "group") {
      // קבוצה חדשה עם שם וחברים
      const name = cleanName(body.name);
      const emails = [...new Set((Array.isArray(body.emails) ? body.emails : []).map((e) => String(e || "").trim().toLowerCase()))];
      if (!name) return J({ error: "חסר שם לקבוצה" }, 400);
      if (!emails.length || emails.length > 20 || !emails.every(emailOk)) return J({ error: "רשימת החברים לא תקינה" }, 400);
      const sp = await gapi(env, `${CHAT}spaces:setup`, { body: { space: { spaceType: "SPACE", displayName: name }, memberships: emails.map((e) => ({ member: { name: "users/" + e, type: "HUMAN" } })) } });
      if (!spaceOk(sp.name)) return J({ error: "לא הצלחתי לפתוח קבוצה" }, 502);
      await logEvent(env, "נפתחה קבוצת צאט חדשה מהאתר: " + name);
      return J({ space: sp.name, title: sp.displayName || name, dm: false });
    }
    if (op === "addmember") {
      const email = String(body.email || "").trim().toLowerCase();
      if (!spaceOk(body.space) || !emailOk(email)) return J({ error: "כתובת לא תקינה" }, 400);
      try {
        await gapi(env, `${CHAT}${body.space}/members`, { body: { member: { name: "users/" + email, type: "HUMAN" } } });
      } catch (e) {
        // גוגל דחתה את ההוספה: מחזירים הסבר ברור במקום "שגיאה בשרת", והסיבה המלאה נשמרת ביומן
        const why = {
          400: "גוגל לא מאפשרת להוסיף את האדם הזה למרחב. ייתכן שהוא מחוץ לארגון, שכבר הוזמן, או שאין לו גוגל צ'אט",
          404: "גוגל לא מצאה את האדם או את המרחב",
          409: "האדם הזה כבר חבר במרחב או הוזמן אליו",
        }[e.status];
        if (!why) throw e;
        await logEvent(env, "גוגל דחתה הוספת חבר מהאתר: " + String(e.message || e).slice(0, 300));
        return J({ error: why }, e.status);
      }
      await logEvent(env, "נוסף חבר לקבוצת צאט מהאתר: " + email);
      return J({ ok: true });
    }
    if (op === "removemember" || op === "leave") {
      if (!spaceOk(body.space)) return J({ error: "שיחה לא תקינה" }, 400);
      let mid = String(body.mid || "");
      if (op === "leave") {
        const me = await myUserId(env);
        mid = (await memberList(env, body.space)).find((m) => m.uid === "users/" + me)?.mid || "";
        if (!mid) return J({ error: "לא מצאתי אותך ברשימת החברים" }, 404);
      } else if (!mid.startsWith(body.space + "/members/") || !/^spaces\/[\w-]+\/members\/[\w.@-]+$/.test(mid)) return J({ error: "חבר לא תקין" }, 400);
      await gapi(env, CHAT + mid, { method: "DELETE" });
      await logEvent(env, op === "leave" ? "יציאה מקבוצת צאט מהאתר" : "הוסר חבר מקבוצת צאט מהאתר");
      return J({ ok: true });
    }
    if (op === "spaceinfo") {
      // פרטי המרחב לדף "פרטי המרחב המשותף"
      const space = url.searchParams.get("space");
      if (!spaceOk(space)) return J({ error: "שיחה לא תקינה" }, 400);
      const s = await gapi(env, CHAT + space);
      return J({
        title: s.displayName || "", description: s.spaceDetails?.description || "", guidelines: s.spaceDetails?.guidelines || "",
        history: s.spaceHistoryState === "HISTORY_OFF" ? "off" : "on", ext: !!s.externalUserAllowed, created: s.createTime || "",
        members: s.membershipCount?.joinedDirectHumanUserCount || 0, dm: s.spaceType === "DIRECT_MESSAGE",
      });
    }
    if (op === "spaceset") {
      // שינוי תיאור, הנחיות או מצב ההיסטוריה של המרחב
      if (!spaceOk(body.space)) return J({ error: "שיחה לא תקינה" }, 400);
      const mask = [], patch = {};
      if (body.description !== undefined || body.guidelines !== undefined) {
        patch.spaceDetails = { description: String(body.description || "").replace(/\0/g, "").slice(0, 150), guidelines: String(body.guidelines || "").replace(/\0/g, "").slice(0, 5000) };
        mask.push("spaceDetails");
      }
      if (body.history === "on" || body.history === "off") { patch.spaceHistoryState = body.history === "off" ? "HISTORY_OFF" : "HISTORY_ON"; mask.push("spaceHistoryState"); }
      if (!mask.length) return J({ error: "אין מה לשנות" }, 400);
      const s = await gapi(env, `${CHAT}${body.space}?updateMask=${mask.join(",")}`, { method: "PATCH", body: patch });
      return J({ ok: true, description: s.spaceDetails?.description || "", guidelines: s.spaceDetails?.guidelines || "", history: s.spaceHistoryState === "HISTORY_OFF" ? "off" : "on" });
    }
    if (op === "setrole") {
      // הפיכת חבר למנהל המרחב, או ביטול הניהול
      const mid = String(body.mid || "");
      if (!spaceOk(body.space) || !mid.startsWith(body.space + "/members/") || !/^spaces\/[\w-]+\/members\/[\w.@-]+$/.test(mid)) return J({ error: "חבר לא תקין" }, 400);
      await gapi(env, `${CHAT}${mid}?updateMask=role`, { method: "PATCH", body: { role: body.manager ? "ROLE_MANAGER" : "ROLE_MEMBER" } });
      await logEvent(env, body.manager ? "חבר הפך למנהל במרחב צאט מהאתר" : "בוטל ניהול של חבר במרחב צאט מהאתר");
      return J({ ok: true });
    }
    if (op === "person") {
      // כרטיס פרופיל: שם, מייל ותמונה
      const uid = String(url.searchParams.get("uid") || "");
      if (!/^users\/\d{5,30}$/.test(uid)) return J({ error: "אדם לא תקין" }, 400);
      const u = await userInfo(env, uid);
      return J({ name: u.name || (await userName(env, uid)), email: u.email, photo: u.photo });
    }
    if (op === "rename") {
      const name = cleanName(body.name);
      if (!spaceOk(body.space) || !name) return J({ error: "חסר שם" }, 400);
      const sp = await gapi(env, `${CHAT}${body.space}?updateMask=displayName`, { method: "PATCH", body: { displayName: name } });
      return J({ ok: true, title: sp.displayName || name });
    }
    if (op === "unread") {
      // סימון כלא נקרא: "קראתי עד" זז לרגע שלפני ההודעה שנבחרה
      if (!spaceOk(body.space) || !isoOk(body.at)) return J({ error: "שיחה לא תקינה" }, 400);
      const t = new Date(new Date(body.at).getTime() - 1000).toISOString();
      if (body.thread) {
        if (!threadOk(body.space, body.thread)) return J({ error: "שרשור לא תקין" }, 400);
        await markThreadRead(env, body.thread, t);
        return J({ ok: true });
      }
      await gapi(env, `${CHAT}users/me/${body.space}/spaceReadState?updateMask=lastReadTime`, { method: "PATCH", body: { lastReadTime: t } });
      return J({ ok: true });
    }
    if (op === "pin") {
      if (!spaceOk(body.space)) return J({ error: "שיחה לא תקינה" }, 400);
      const pins = (await kvJson(env, "cs:pins", [])).filter((x) => x !== body.space);
      if (body.on) pins.push(body.space);
      await env.KV.put("cs:pins", JSON.stringify(pins.slice(-30)));
      return J({ ok: true, pinned: !!body.on });
    }
    if (op === "read") {
      if (!spaceOk(body.space)) return J({ error: "שיחה לא תקינה" }, 400);
      // שרשור: מסמנים כנקרא רק אותו, כמו בגוגל צ'אט
      if (body.thread || Array.isArray(body.threads)) {
        const ts = body.thread ? [body.thread] : body.threads.slice(0, 20);
        if (!ts.length || !ts.every((t) => threadOk(body.space, t))) return J({ error: "שרשור לא תקין" }, 400);
        await Promise.all(ts.map((t) => markThreadRead(env, t)));
        return J({ ok: true });
      }
      await markRead(env, body.space);
      return J({ ok: true });
    }
    if (op === "mute") {
      if (!spaceOk(body.space)) return J({ error: "שיחה לא תקינה" }, 400);
      const mute = (await kvJson(env, "mute", [])).filter((x) => x !== body.space);
      if (body.on) mute.push(body.space);
      await env.KV.put("mute", JSON.stringify(mute));
      return J({ ok: true, muted: !!body.on });
    }
    if (op === "browse") {
      // עיון במרחבים: חיפוש לפי שם, כמו "עיון במרחבים" בגוגל צ'אט, וגם שיחות שאני כבר חבר בהן (כל השיחות, לא רק 40 האחרונות)
      const q = String(url.searchParams.get("q") || "").replace(/["\\\r\n]/g, " ").trim().slice(0, 60);
      if (!q) return J({ results: [], joined: [] });
      const { names: mine, list: all } = await joinedNames(env);
      const low = q.toLowerCase();
      const joined = all.filter((s) => s.spaceType === "SPACE" && String(s.displayName || "").toLowerCase().includes(low)).slice(0, 30).map((s) => ({ space: s.name, title: s.displayName, dm: false }));
      let results = [], note = "";
      try {
        const query = `spaceType = "SPACE" AND displayName:"${q}"`;
        const j = await gapi(env, `${CHAT}spaces:search?pageSize=50&orderBy=${encodeURIComponent("createTime desc")}&query=${encodeURIComponent(query)}`);
        results = (j.spaces || []).map((s) => ({
          space: s.name, title: s.displayName || "מרחב", joined: mine.has(s.name),
          members: s.membershipCount?.joinedDirectHumanUserCount || 0, external: !!s.externalUserAllowed,
          about: String(s.spaceDetails?.description || "").slice(0, 150),
        }));
      } catch (e) { note = gerr(e); }
      return J({ results, joined, note });
    }
    if (op === "join") {
      // הצטרפות למרחב (או אישור הזמנה): יצירת חברות לעצמי
      if (!spaceOk(body.space)) return J({ error: "מרחב לא תקין" }, 400);
      const me = await myUserId(env);
      if (!me) return J({ error: "לא הצלחתי לזהות את החשבון" }, 502);
      const before = await myMembership(env, body.space).catch(() => ({ state: "" }));
      if (before.state === "JOINED") return J({ ok: true, state: "JOINED" });
      try {
        const m = await gapi(env, `${CHAT}${body.space}/members`, { body: { member: { name: "users/" + me, type: "HUMAN" } } });
        await logEvent(env, "הצטרפות למרחב בצאט מהאתר");
        await env.KV.delete("cs:invcache");
        return J({ ok: true, state: m.state || "JOINED" });
      } catch (e) {
        return J({ error: "גוגל לא אישר את ההצטרפות: " + gerr(e) }, e.status && e.status < 500 ? 400 : 502);
      }
    }
    if (op === "invites") {
      // הזמנות למרחבים: גוגל לא נותן רשימת הזמנות, לכן לוקחים את מיילי ההזמנה מ-Gmail ובודקים כל מרחב
      const hidden = await kvJson(env, "cs:hidinv", []);
      if (!url.searchParams.get("force")) { const c = await kvJson(env, "cs:invcache", null); if (c) return J({ invites: c.filter((x) => !hidden.includes(x.space)) }); }
      const mails = (await inviteMails(env)).filter((x) => !hidden.includes("spaces/" + x.id));
      const { names: mine } = await joinedNames(env);
      const out = [];
      await Promise.all(mails.map(async (x) => {
        const space = "spaces/" + x.id;
        if (!spaceIdOk(x.id)) return;
        let st = { state: "" }, title = "", members = 0;
        try { const sp = await gapi(env, `${CHAT}${space}`); title = sp.displayName || ""; members = sp.membershipCount?.joinedDirectHumanUserCount || 0; } catch {}
        try { st = await myMembership(env, space); } catch {}
        // רק הזמנה שגוגל עדיין מחשיבה כפתוחה (INVITED); הזמנה שפגה או בוטלה לא מוצגת, כמו בגוגל צ'אט
        if (st.state !== "INVITED") return;
        out.push({ space, title: title || x.subject.replace(/^.*?["“„](.+?)["”].*$/, "$1") || "מרחב", from: x.from, at: x.at, state: st.state || "UNKNOWN", members });
      }));
      out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
      await env.KV.put("cs:invcache", JSON.stringify(out), { expirationTtl: 300 });
      return J({ invites: out });
    }
    if (op === "decline") {
      // דחיית הזמנה: מחיקת ההזמנה בגוגל אם אפשר, ובכל מקרה הסתרה מהרשימה
      if (!spaceOk(body.space)) return J({ error: "מרחב לא תקין" }, 400);
      let removed = false;
      try { const m = await myMembership(env, body.space); if (m.name && m.state === "INVITED") { await gapi(env, CHAT + m.name, { method: "DELETE" }); removed = true; } } catch {}
      await env.KV.delete("cs:invcache");
      const hidden = (await kvJson(env, "cs:hidinv", [])).filter((x) => x !== body.space);
      hidden.push(body.space);
      await env.KV.put("cs:hidinv", JSON.stringify(hidden.slice(-100)));
      return J({ ok: true, removed });
    }
    if (op === "icons") {
      // סמלי המרחבים (אמוג'י או תמונה) כמו שהם מופיעים בגוגל צ'אט; גוגל לא נותנת אותם דרך ה-API
      const cur = await kvJson(env, "cs:icons", {});
      if (req.method !== "POST") return J({ icons: cur });
      const add = body.icons && typeof body.icons === "object" ? body.icons : {};
      let n = 0;
      for (const [k, v] of Object.entries(add)) if (spaceIdOk(k) && typeof v === "string" && iconOk(v) && n < 300) { cur[k] = v; n++; }
      await env.KV.put("cs:icons", JSON.stringify(cur));
      return J({ ok: true, saved: n, total: Object.keys(cur).length });
    }
    if (op === "summary") {
      if (!spaceOk(body.space)) return J({ error: "שיחה לא תקינה" }, 400);
      const [raw, names] = await Promise.all([lastMessages(env, body.space, 50), members(env, body.space)]);
      const lines = [];
      for (const m of raw) lines.push(`${names[m.sender?.name] || (await userName(env, m.sender?.name))}: ${m.text || (m.attachment?.length ? "(קובץ מצורף)" : "")}`);
      if (!lines.length) return J({ summary: "אין הודעות בשיחה." });
      return J({ summary: await summarize(env, lines.join("\n").slice(-12000)) });
    }
    return J({ error: "unknown" }, 404);
  } catch (e) {
    if (e instanceof NotConnected) return J({ error: "החשבון של גוגל לא מחובר לקו" }, 503);
    if (e.status === 403) return J({ error: "אין הרשאה לפעולה הזו בשיחה הזו" }, 403);
    await logEvent(env, "שגיאה באתר הצאט: " + String(e.message || e).slice(0, 150));
    return J({ error: "שגיאה בשרת" }, 500);
  }
}
