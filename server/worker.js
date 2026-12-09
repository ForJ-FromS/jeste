// Jeste sync server — Cloudflare Worker (KV)
// 기기 간 동기화(대화·메모·설정·사진) + 앱이 꺼져 있어도 캐릭터가 먼저 톡을 보내는 크론 + 웹 푸시.
// 인증: 각 요청의 Authorization: Bearer <동기화 코드>. 코드의 해시가 "방(room)" 이름이 된다.

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,PUT,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "authorization,content-type",
  "access-control-max-age": "86400",
};
const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);
const INITIATIVE = { rare: [15, 40], often: [3, 10] };
const CRON_MINUTES = 15; // wrangler.toml의 크론 주기와 맞출 것
const LONG_ABSENCE_H = 3;
const MAX_BLOB = 6 * 1024 * 1024;

const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", ...CORS, ...extra } });
const text = (body, status = 200, extra = {}) => new Response(body, { status, headers: { ...CORS, ...extra } });
const enc = new TextEncoder();

async function sha256hex(s) { const d = await crypto.subtle.digest("SHA-256", enc.encode(s)); return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function bearer(req) { const h = req.headers.get("authorization") || ""; const m = /^Bearer\s+(.+)$/i.exec(h); return m ? m[1].trim() : ""; }
const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  dec: (s) => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); },
};

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (path === "/") return json({ ok: true, service: "jeste-sync", push: !!env.VAPID_PUBLIC, cron: true });
    if (path === "/v1/vapid") return json({ key: env.VAPID_PUBLIC || null });
    const code = bearer(req);
    if (!code || code.length < 6) return json({ error: "동기화 코드가 필요해요 (6자 이상)" }, 401);
    const room = await sha256hex("jeste:" + code);
    try {
      if (path === "/v1/state") return handleState(req, env, room, url);
      if (path.startsWith("/v1/blob/")) return handleBlob(req, env, room, decodeURIComponent(path.slice("/v1/blob/".length)));
      if (path === "/v1/push") return handlePush(req, env, room);
      if (path === "/v1/push/test" && req.method === "POST") { const n = await notifyRoom(env, room, { title: "Jeste", body: "푸시 알림이 연결됐어요.", tag: "jeste-test" }); return json({ sent: n }); }
      if (path === "/v1/initiative/now" && req.method === "POST") { const r = await runInitiative(env, room, true); return json(r); }
    } catch (e) { return json({ error: String(e && e.message || e) }, 500); }
    return json({ error: "not found" }, 404);
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(runAllInitiatives(env)); },
};

// ---------- state ----------
async function loadState(env, room) { const raw = await env.JESTE.get("room:" + room); return raw ? JSON.parse(raw) : null; }
async function saveState(env, room, st) { await env.JESTE.put("room:" + room, JSON.stringify(st)); }
async function handleState(req, env, room, url) {
  if (req.method === "GET") {
    const st = await loadState(env, room);
    const since = Number(url.searchParams.get("since") || -1);
    if (!st) return json({ rev: 0, data: null });
    if (st.rev === since) return new Response(null, { status: 204, headers: CORS });
    return json({ rev: st.rev, data: st.data, updatedAt: st.updatedAt });
  }
  if (req.method === "PUT") {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || !body.data) return json({ error: "data required" }, 400);
    const cur = await loadState(env, room);
    const curRev = cur ? cur.rev : 0;
    if (Number(body.baseRev || 0) !== curRev) return json({ conflict: true, rev: curRev, data: cur ? cur.data : null }, 409);
    const st = { rev: curRev + 1, data: body.data, updatedAt: Date.now() };
    await saveState(env, room, st);
    return json({ rev: st.rev });
  }
  if (req.method === "DELETE") { await env.JESTE.delete("room:" + room); await env.JESTE.delete("push:" + room); return json({ ok: true }); }
  return json({ error: "method" }, 405);
}

// ---------- blobs (사진·배경 데이터 URL 등 텍스트) ----------
async function handleBlob(req, env, room, id) {
  if (!/^[\w.\-:]{1,80}$/.test(id)) return json({ error: "bad id" }, 400);
  const key = `blob:${room}:${id}`;
  if (req.method === "GET") { const v = await env.JESTE.get(key, "text"); if (v === null) return json({ error: "not found" }, 404); return text(v, 200, { "content-type": "text/plain; charset=utf-8", "cache-control": "private, max-age=31536000" }); }
  if (req.method === "HEAD") { const v = await env.JESTE.get(key, "stream"); return new Response(null, { status: v ? 200 : 404, headers: CORS }); }
  if (req.method === "PUT") { const body = await req.text(); if (!body || body.length > MAX_BLOB) return json({ error: "size" }, 413); await env.JESTE.put(key, body); return json({ ok: true }); }
  if (req.method === "DELETE") { await env.JESTE.delete(key); return json({ ok: true }); }
  return json({ error: "method" }, 405);
}

// ---------- push subscriptions ----------
async function loadSubs(env, room) { const raw = await env.JESTE.get("push:" + room); return raw ? JSON.parse(raw) : []; }
async function handlePush(req, env, room) {
  if (req.method === "POST") {
    const sub = await req.json().catch(() => null);
    if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return json({ error: "subscription required" }, 400);
    const subs = (await loadSubs(env, room)).filter((s) => s.endpoint !== sub.endpoint); subs.push({ endpoint: sub.endpoint, keys: sub.keys, ts: Date.now() });
    await env.JESTE.put("push:" + room, JSON.stringify(subs.slice(-10)));
    return json({ ok: true, count: subs.length });
  }
  if (req.method === "DELETE") {
    const body = await req.json().catch(() => ({}));
    const subs = (await loadSubs(env, room)).filter((s) => s.endpoint !== body.endpoint);
    await env.JESTE.put("push:" + room, JSON.stringify(subs)); return json({ ok: true, count: subs.length });
  }
  if (req.method === "GET") return json({ count: (await loadSubs(env, room)).length });
  return json({ error: "method" }, 405);
}
async function notifyRoom(env, room, payload) {
  if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE) return 0;
  const subs = await loadSubs(env, room); if (!subs.length) return 0;
  const keep = []; let sent = 0;
  for (const s of subs) {
    try { const res = await sendWebPush(s, JSON.stringify(payload), env); if (res.status === 404 || res.status === 410) continue; keep.push(s); if (res.ok) sent++; }
    catch { keep.push(s); }
  }
  if (keep.length !== subs.length) await env.JESTE.put("push:" + room, JSON.stringify(keep));
  return sent;
}

// ---------- Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID), WebCrypto만 사용 ----------
async function vapidJWT(aud, env) {
  const pub = b64u.dec(env.VAPID_PUBLIC); if (pub.length !== 65) throw new Error("VAPID_PUBLIC must be a 65-byte uncompressed P-256 key");
  const jwk = { kty: "EC", crv: "P-256", x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), d: env.VAPID_PRIVATE };
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = b64u.enc(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u.enc(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || "mailto:jeste@example.com" })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${header}.${claims}`));
  return `${header}.${claims}.${b64u.enc(sig)}`;
}
function concat(...arrs) { const n = arrs.reduce((a, b) => a + b.length, 0); const out = new Uint8Array(n); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; }
async function hkdf(ikm, salt, info, bits) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bits));
}
export async function encryptPush(plaintext, p256dh, auth) {
  const uaPub = b64u.dec(p256dh), authSecret = b64u.dec(auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPub, asPub);
  const ikm = await hkdf(ecdh, authSecret, keyInfo, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 128);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 96);
  const data = concat(typeof plaintext === "string" ? enc.encode(plaintext) : plaintext, new Uint8Array([2]));
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, data));
  const rs = new Uint8Array(4); new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function sendWebPush(sub, payload, env) {
  const aud = new URL(sub.endpoint).origin;
  const jwt = await vapidJWT(aud, env);
  const body = await encryptPush(payload, sub.keys.p256dh, sub.keys.auth);
  return fetch(sub.endpoint, { method: "POST", headers: { TTL: "86400", Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC}` }, body });
}

// ---------- 먼저 톡 보내기 (크론) ----------
async function runAllInitiatives(env) {
  let cursor; const out = [];
  do {
    const page = await env.JESTE.list({ prefix: "room:", cursor });
    for (const k of page.keys) { const room = k.name.slice(5); try { out.push(await runInitiative(env, room, false)); } catch (e) { out.push({ room: room.slice(0, 6), error: String(e && e.message || e) }); } }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}
const textOf = (m) => typeof m.content === "string" ? m.content : (m.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
function inQuiet(quiet, tzMin) {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(quiet || ""); if (!m) return false;
  const [a, b] = [Number(m[1]) % 24, Number(m[2]) % 24]; const h = new Date(Date.now() + (tzMin || 0) * 60000).getUTCHours();
  return a <= b ? h >= a && h < b : h >= a || h < b;
}
async function runInitiative(env, room, force) {
  const st = await loadState(env, room); if (!st || !st.data) return { skip: "no state" };
  const d = st.data, srv = d.server || {}; const chat = d.chat || { messages: [] };
  if (!srv.enabled && !force) return { skip: "off" };
  if (!srv.apiKey) return { skip: "no api key" };
  if (!srv.system) return { skip: "no system prompt" };
  if (chat.awaitingUser && !force) return { skip: "awaiting user" };
  const real = chat.messages.filter((m) => m.role === "user" || m.role === "assistant");
  const last = real[real.length - 1]; const mins = last ? (Date.now() - last.ts) / 60000 : 24 * 60;
  const lvl = INITIATIVE[srv.initiative]; if (!lvl && !force) return { skip: "initiative off" };
  if (!force) {
    if (inQuiet(srv.quiet, srv.tz)) return { skip: "quiet hours" };
    const [lo, hi] = lvl; if (mins < lo) return { skip: `too soon (${Math.round(mins)}m)` };
    if (mins < hi && Math.random() > CRON_MINUTES / (hi - lo)) return { skip: "dice" };
  }
  // nudge, 앱의 initiate()와 같은 문구
  const user = srv.user || "상대"; const tzMin = srv.tz || 0; const now = new Date(Date.now() + tzMin * 60000);
  const clock = `${now.getUTCHours()}시 ${now.getUTCMinutes()}분`;
  const gap = mins >= 60 * 24 ? `${Math.round(mins / 1440)}일` : mins >= 60 ? `${Math.round(mins / 60)}시간` : `${Math.max(Math.round(mins), 1)}분`;
  const note = mins >= LONG_ABSENCE_H * 60
    ? `(시스템 안내: 마지막 대화 후 ${gap}이 지났다. 지금 ${clock}. ${user}는 지금 폰을 보고 있지 않을 수도 있다. 네가 먼저 톡을 보낸다. 그동안 뭐 했는지, 지금 뭐 하는지 같은 자연스러운 한두 마디. 캐릭터답게.)`
    : `(시스템 안내: ${user}가 ${gap} 동안 답이 없다. 지금 ${clock}. 네가 먼저 짧게 톡을 보낸다. 재촉일 수도, 딴 얘기일 수도, 그냥 생각난 말일 수도 있다. 한두 마디만.)`;
  const history = real.slice(-40).map((m) => ({ role: m.role, content: (textOf(m) || (m.imgs && m.imgs.length ? "(사진을 보냄)" : "…")).slice(0, 4000) }));
  while (history.length && history[0].role !== "user") history.shift();
  const messages = [...history, { role: "user", content: note }];
  const body = { model: srv.model || "claude-opus-5-5", max_tokens: 1200, system: srv.system, messages, output_config: { effort: srv.effort || "low" } };
  const headers = { "content-type": "application/json", "x-api-key": srv.apiKey, "anthropic-version": API_VERSION };
  if (FALLBACK_MODELS.has(body.model)) { body.fallbacks = "default"; headers["anthropic-beta"] = FALLBACK_BETA; }
  const res = await fetch(env.API_URL || API_URL, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) { const t = await res.text(); return { error: `api ${res.status}: ${t.slice(0, 200)}` }; }
  const j = await res.json(); const out = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
  if (!out) return { skip: "empty" };
  const ts = Date.now();
  chat.messages.push({ role: "user", content: note, ts, hidden: true });
  chat.messages.push({ role: "assistant", content: [{ type: "text", text: out }], ts: ts + 1, unread: true, viaServer: true });
  chat.unread = (chat.unread || 0) + 1; chat.awaitingUser = true; d.chat = chat; d.t = ts + 1;
  // 다시 읽어 충돌 최소화: 그 사이 rev가 바뀌었으면 포기 (다음 크론에 재시도)
  const cur = await loadState(env, room); if (!cur || cur.rev !== st.rev) return { skip: "rev moved" };
  await saveState(env, room, { rev: st.rev + 1, data: d, updatedAt: ts });
  const sent = await notifyRoom(env, room, { title: srv.name || "메시지", body: out.split(/\n\s*\n/)[0].slice(0, 180), tag: "jeste-" + ts, ts });
  return { sent: true, push: sent, text: out.slice(0, 80) };
}
