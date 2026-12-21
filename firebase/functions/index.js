// Jeste 서버 쪽 코드 — Firebase Cloud Functions (2세대)
// 1) jesteInitiative: 15분마다, 앱이 꺼져 있어도 캐릭터가 먼저 톡을 보내고 푸시(FCM)로 알림
// 2) jesteCall: 앱에서 부르는 테스트용 호출 (푸시 테스트 / 지금 한 번 먼저 톡 보내기)
// 데이터는 앱이 Firestore에 직접 읽고 써요: users/<uid>/sync (대화·설정), blobs (사진), push (푸시 토큰)

const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");

initializeApp();
const db = getFirestore();

const API_URL = process.env.JESTE_API_URL || "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);
// Gemini (Interactions API). 앱이 server.provider = "gemini" 으로 알려 주면 이쪽으로 보내요.
const G_URL = process.env.JESTE_GEMINI_URL || "https://generativelanguage.googleapis.com/v1beta/interactions";
const INITIATIVE = { slow: [120, 180], rare: [15, 40], often: [3, 10] };
const CRON_MINUTES = 15; // 아래 schedule과 같은 값
const LONG_ABSENCE_H = 3;
const CHUNK = 250000; // 앱(index.html)의 SYNC_CHUNK와 같은 값. 문서 하나가 1MB를 넘지 않게 나눠 저장

// ---------- 상태 읽기/쓰기 (앱과 같은 형식: head 문서 + <gen>_<i> 조각들) ----------
function splitText(s) {
  const out = [];
  for (let i = 0; i < s.length; ) {
    let end = Math.min(i + CHUNK, s.length);
    const c = s.charCodeAt(end - 1);
    if (end < s.length && c >= 0xd800 && c <= 0xdbff) end--; // 이모지 중간에서 자르지 않기
    out.push(s.slice(i, end));
    i = end;
  }
  return out.length ? out : [""];
}
async function readState(uid) {
  const col = db.collection(`users/${uid}/sync`);
  const head = await col.doc("head").get();
  if (!head.exists) return null;
  const h = head.data();
  const snaps = await db.getAll(...Array.from({ length: h.n }, (_, i) => col.doc(`${h.gen}_${i}`)));
  if (snaps.some((s) => !s.exists)) return null; // 앱이 막 다시 쓰는 중. 다음 차례에
  return { rev: h.rev, gen: h.gen, n: h.n, data: JSON.parse(snaps.map((s) => s.data().d).join("")) };
}
async function writeState(uid, prev, data) {
  const col = db.collection(`users/${uid}/sync`);
  const parts = splitText(JSON.stringify(data));
  const gen = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await Promise.all(parts.map((d, i) => col.doc(`${gen}_${i}`).set({ d })));
  const ok = await db.runTransaction(async (tx) => {
    const h = await tx.get(col.doc("head"));
    if (!h.exists || h.data().rev !== prev.rev) return false; // 그 사이 앱이 썼으면 포기 (다음 차례에 다시)
    tx.set(col.doc("head"), { rev: prev.rev + 1, gen, n: parts.length, t: Date.now() });
    return true;
  });
  const dead = ok ? { gen: prev.gen, n: prev.n } : { gen, n: parts.length };
  await Promise.all(Array.from({ length: dead.n }, (_, i) => col.doc(`${dead.gen}_${i}`).delete().catch(() => {})));
  return ok;
}

// ---------- 푸시 (FCM 웹 푸시, 데이터 메시지 → sw.js가 알림으로 띄움) ----------
async function notifyUser(uid, payload) {
  const snap = await db.collection(`users/${uid}/push`).get();
  if (snap.empty) return 0;
  const data = {};
  Object.entries(payload).forEach(([k, v]) => { data[k] = String(v); });
  let sent = 0;
  await Promise.all(snap.docs.map(async (d) => {
    try {
      await getMessaging().send({ token: d.data().token, data, webpush: { headers: { Urgency: "high", TTL: "86400" } } });
      sent++;
    } catch (e) {
      const gone = ["messaging/registration-token-not-registered", "messaging/invalid-registration-token"];
      if (gone.includes(e && e.code)) await d.ref.delete().catch(() => {});
    }
  }));
  return sent;
}

// ---------- 먼저 톡 보내기 ----------
const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""));
function inQuiet(quiet, tzMin) {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(quiet || "");
  if (!m) return false;
  const a = Number(m[1]) % 24, b = Number(m[2]) % 24;
  const h = new Date(Date.now() + (tzMin || 0) * 60000).getUTCHours();
  return a <= b ? h >= a && h < b : h >= a || h < b;
}
// ---------- Gemini ----------
// 같은 쪽 말이 이어지면 한 단계로 합쳐요.
function gSteps(messages) {
  const out = [];
  for (const m of messages) {
    const type = m.role === "assistant" ? "model_output" : "user_input";
    const part = { type: "text", text: m.content || "…" };
    const last = out[out.length - 1];
    if (last && last.type === type) last.content.push(part); else out.push({ type, content: [part] });
  }
  return out;
}
// 단계 목록을 받아 주지 않을 때 쓰는 가장 단순한 형태: 대화 전체를 글 하나로.
function gFlatten(messages, srv) {
  const me = srv.user || "상대", them = srv.name || "캐릭터";
  const prev = messages.slice(0, -1), last = messages[messages.length - 1];
  const head = prev.length ? `[지금까지의 대화]\n${prev.map((m) => `${m.role === "assistant" ? them : me}: ${m.content}`).join("\n")}\n\n` : "";
  return head + last.content;
}
function gText(j) {
  const steps = Array.isArray(j.steps) ? j.steps : Array.isArray(j.outputs) ? j.outputs.map((c) => ({ type: "model_output", content: [c] })) : [];
  return steps.filter((x) => x && x.type === "model_output").map((x) => (x.content || []).filter((c) => c && c.type === "text").map((c) => c.text || "").join("")).join("").trim();
}
async function askGemini(srv, messages) {
  const headers = { "content-type": "application/json", "x-goog-api-key": srv.apiKey }; // 앱(브라우저)과 똑같은 요청을 보내요
  // mode 0: 단계 목록 + 생각 깊이 · 1: 글 하나 + 생각 깊이 · 2: 글 하나만. 형식 문제(400)면 다음 형태로 한 번씩 더 보내요.
  const call = async (mode) => {
    const body = { model: srv.model || "gemini-4-hydrogen", store: false, system_instruction: srv.system, input: mode ? gFlatten(messages, srv) : gSteps(messages), generation_config: { max_output_tokens: 8192 } }; // 생각 토큰도 이 한도에 들어가요
    if (mode < 2) body.generation_config.thinking_level = srv.effort || "low"; // 안 보내면 모델 기본 깊이로 생각해서 느려져요
    const res = await fetch(G_URL, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) return { status: res.status, error: `api ${res.status}: ${(await res.text()).slice(0, 200)}` };
    return { text: gText(await res.json()) };
  };
  let r;
  for (let mode = 0; mode < 3; mode++) {
    r = await call(mode);
    if (!(r.status === 400 && !/API key|safety|blocked|prohibited/i.test(r.error))) break;
  }
  return r;
}
// 설정된 AI(Claude 또는 Gemini)에 물어보고 { text } 또는 { error }를 돌려줘요.
async function askModel(srv, messages) {
  if (srv.provider === "gemini") return askGemini(srv, messages);
  const body = { model: srv.model || "claude-opus-5-5", max_tokens: 1200, system: srv.system, messages, output_config: { effort: srv.effort || "low" } };
  const headers = { "content-type": "application/json", "x-api-key": srv.apiKey, "anthropic-version": API_VERSION };
  if (FALLBACK_MODELS.has(body.model)) { body.fallbacks = "default"; headers["anthropic-beta"] = FALLBACK_BETA; }
  const res = await fetch(API_URL, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) return { error: `api ${res.status}: ${(await res.text()).slice(0, 200)}` };
  const j = await res.json();
  return { text: (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim() };
}
if (process.env.JESTE_TEST) exports._test = { gSteps, gFlatten, gText, askGemini, runInitiative: (...a) => runInitiative(...a) }; // 테스트에서만

async function runInitiative(uid, force) {
  const st = await readState(uid);
  if (!st || !st.data) return { skip: "no state" };
  const d = st.data, srv = d.server || {};
  const chat = d.chat || { messages: [] };
  if (!srv.enabled && !force) return { skip: "off" };
  if (!srv.apiKey) return { skip: "no api key" };
  if (!srv.system) return { skip: "no system prompt" };
  if (chat.awaitingUser && !force) return { skip: "awaiting user" };
  const real = chat.messages.filter((m) => m.role === "user" || m.role === "assistant");
  const last = real[real.length - 1];
  const mins = last ? (Date.now() - last.ts) / 60000 : 24 * 60;
  // 앱이 보낸 범위(분)를 우선 쓴다. 없으면 단계 이름으로 찾는다.
  const okRange = Array.isArray(srv.range) && srv.range.length === 2 && srv.range.every((n) => Number.isFinite(n) && n > 0) && srv.range[0] <= srv.range[1];
  const lvl = srv.initiative === "off" ? null : okRange ? srv.range : INITIATIVE[srv.initiative];
  if (!lvl && !force) return { skip: "initiative off" };
  if (!force) {
    if (inQuiet(srv.quiet, srv.tz)) return { skip: "quiet hours" };
    const [lo, hi] = lvl;
    if (mins < lo) return { skip: `too soon (${Math.round(mins)}m)` };
    if (mins < hi && Math.random() > CRON_MINUTES / (hi - lo)) return { skip: "dice" };
  }
  // 앱의 initiate()와 같은 문구
  const user = srv.user || "상대";
  const now = new Date(Date.now() + (srv.tz || 0) * 60000);
  const clock = `${now.getUTCHours()}시 ${now.getUTCMinutes()}분`;
  const gap = mins >= 60 * 24 ? `${Math.round(mins / 1440)}일` : mins >= 60 ? `${Math.round(mins / 60)}시간` : `${Math.max(Math.round(mins), 1)}분`;
  const note = mins >= LONG_ABSENCE_H * 60
    ? `(시스템 안내: 마지막 대화 후 ${gap}이 지났다. 지금 ${clock}. ${user}는 지금 폰을 보고 있지 않을 수도 있다. 네가 먼저 톡을 보낸다. 그동안 뭐 했는지, 지금 뭐 하는지 같은 자연스러운 한두 마디. 캐릭터답게.)`
    : `(시스템 안내: ${user}가 ${gap} 동안 답이 없다. 지금 ${clock}. 네가 먼저 짧게 톡을 보낸다. 재촉일 수도, 딴 얘기일 수도, 그냥 생각난 말일 수도 있다. 한두 마디만.)`;
  const history = real.slice(-40).map((m) => ({ role: m.role, content: (textOf(m) || (m.imgs && m.imgs.length ? "(사진을 보냄)" : "…")).slice(0, 4000) }));
  while (history.length && history[0].role !== "user") history.shift();
  const r = await askModel(srv, [...history, { role: "user", content: note }]);
  if (r.error) return { error: r.error };
  const out = r.text;
  if (!out) return { skip: "empty" };
  const ts = Date.now();
  chat.messages.push({ role: "user", content: note, ts, hidden: true });
  chat.messages.push({ role: "assistant", content: [{ type: "text", text: out }], ts: ts + 1, unread: true, viaServer: true });
  chat.unread = (chat.unread || 0) + 1;
  chat.awaitingUser = true;
  d.chat = chat;
  d.t = ts + 1;
  if (!(await writeState(uid, st, d))) return { skip: "rev moved" };
  const push = await notifyUser(uid, { title: srv.name || "메시지", body: out.split(/\n\s*\n/)[0].slice(0, 180), tag: "jeste-" + ts, ts });
  return { sent: true, push, text: out.slice(0, 80) };
}

exports.jesteInitiative = onSchedule({ schedule: "every 15 minutes", timeoutSeconds: 300, memory: "512MiB" }, async () => {
  const users = await db.collection("users").where("serverEnabled", "==", true).get();
  for (const u of users.docs) {
    try { console.log(u.id.slice(0, 6), JSON.stringify(await runInitiative(u.id, false))); }
    catch (e) { console.error(u.id.slice(0, 6), String((e && e.message) || e)); }
  }
});

exports.jesteCall = onCall({ timeoutSeconds: 120, memory: "512MiB" }, async (req) => {
  if (!req.auth) throw new HttpsError("unauthenticated", "로그인이 필요해요");
  const uid = req.auth.uid;
  const action = req.data && req.data.action;
  if (action === "pushTest") return { sent: await notifyUser(uid, { title: "Jeste", body: "푸시 알림이 연결됐어요.", tag: "jeste-test", ts: Date.now() }) };
  if (action === "initiativeNow") return runInitiative(uid, true);
  throw new HttpsError("invalid-argument", "unknown action");
});

// 부가 기능: 같은 폴더에 xbot.js가 있을 때만(개인용 저장소에만 있어요) 트위터 봇 함수를 같이 올려요.
const addon = require("path").join(__dirname, "xbot.js");
if (require("fs").existsSync(addon)) Object.assign(exports, require(addon)({ db, readState, askModel, textOf, inQuiet }));
