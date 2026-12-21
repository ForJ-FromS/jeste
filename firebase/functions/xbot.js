// 트위터(X) 봇 — 개인용 부가 기능. index.js가 이 파일이 있을 때만 불러요.
// jesteXbot: 15분마다 (1) 봇을 멘션한 글에 답하고 (2) 내 새 트윗을 보고 나에게 말을 걸고 (3) 가끔 혼자 트윗을 올려요.
// 트위터는 2026년 2월부터 API로 다는 답글을 "글쓴이가 봇을 멘션했거나 봇의 글을 인용한 경우"로만 받아 줘요.
// 그래서 (2)는 답글이 아니라 @내아이디 로 시작하는 새 트윗(또는 인용)으로 올려요.
// 캐릭터 설정과 AI 키는 앱이 동기화해 둔 것(server)을 그대로 쓰고, 트위터 키 네 개는 Secret Manager에 넣어요.
// 봇이 어디까지 읽었는지는 users/<uid>/xbot/state 문서에 적어 둬요.

const crypto = require("crypto");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret, defineString, defineInt } = require("firebase-functions/params");

const X_API_KEY = defineSecret("X_API_KEY"), X_API_SECRET = defineSecret("X_API_SECRET");
const X_ACCESS_TOKEN = defineSecret("X_ACCESS_TOKEN"), X_ACCESS_SECRET = defineSecret("X_ACCESS_SECRET");
// 처음 올릴 때 물어봐요. 나머지는 기본값이 있고, functions/.env.<프로젝트ID> 파일에 적으면 바뀌어요.
const OWNER = defineString("XBOT_OWNER", { description: "내 트위터 아이디 (@ 없이). 봇이 이 계정의 새 트윗을 보고 말을 걸어요." });
const POSTS_PER_DAY = defineInt("XBOT_POSTS_PER_DAY", { default: 2, description: "봇이 혼자 올리는 트윗 수 (하루). 0이면 안 올려요." });
const OWNER_PER_DAY = defineInt("XBOT_OWNER_PER_DAY", { default: 6, description: "내 트윗을 보고 말을 거는 횟수 한도 (하루). 0이면 안 해요." });
const OWNER_STYLE = defineString("XBOT_OWNER_STYLE", { default: "mention", description: "내 트윗에 반응하는 방식. mention: @내아이디 로 시작하는 새 트윗. quote: 내 트윗을 인용 (안 되면 mention으로)." });
const MAX_REPLIES_PER_DAY = defineInt("XBOT_MAX_REPLIES_PER_DAY", { default: 40, description: "멘션에 다는 답글 수 한도 (하루, 전체)." });
const REPLY_TO = defineString("XBOT_REPLY_TO", { default: "all", description: "all: 누구의 멘션에나 답해요. owner: 내 멘션에만 답해요." });
const USE_CHAT = defineString("XBOT_USE_CHAT", { default: "yes", description: "yes: 앱에서 나눈 최근 대화를 참고해요 (나에게 답할 때와 혼자 올릴 때만)." });
const DRY_RUN = defineString("XBOT_DRY_RUN", { default: "no", description: "yes: 글을 만들기만 하고 올리지 않아요 (로그로만 확인)." });

const X_URL = process.env.JESTE_X_URL || "https://api.x.com";
const PER_RUN = 4; // 한 번 돌 때 올리는 글 수 한도 (시간 제한 안에 끝나도록)
const STRANGER_PER_DAY = 3; // 내가 아닌 한 사람에게 하루에 답하는 한도
const THREAD_PER_DAY = 8; // 한 타래에서 하루에 답하는 한도 (봇끼리 끝없이 주고받지 않게)
const POST_GAP_MIN = 90; // 혼자 올리는 트윗 사이 최소 간격(분)
const CRON_MINUTES = 15; // 아래 schedule과 같은 값

// ---------- OAuth 1.0a (계정 자신의 Access Token으로 서명) ----------
const enc = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
function oauthHeader(method, url, params, k, fixed) {
  const o = { oauth_consumer_key: k.key, oauth_nonce: crypto.randomBytes(16).toString("hex"), oauth_signature_method: "HMAC-SHA1", oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_token: k.token, oauth_version: "1.0", ...(fixed || {}) };
  const all = Object.entries({ ...params, ...o }).map(([n, v]) => [enc(n), enc(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
  const base = [method.toUpperCase(), enc(url), enc(all.map((p) => p.join("=")).join("&"))].join("&");
  o.oauth_signature = crypto.createHmac("sha1", `${enc(k.secret)}&${enc(k.tokenSecret)}`).update(base).digest("base64");
  return "OAuth " + Object.keys(o).sort().map((n) => `${enc(n)}="${enc(o[n])}"`).join(", ");
}
async function xCall(k, method, path, query, body) {
  const url = X_URL + path, q = query || {};
  const qs = Object.entries(q).map(([n, v]) => `${enc(n)}=${enc(v)}`).join("&");
  const headers = { authorization: oauthHeader(method, url, q, k) }; // JSON 본문은 서명에 들어가지 않아요
  if (body) headers["content-type"] = "application/json";
  const res = await fetch(qs ? `${url}?${qs}` : url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let j = null; const raw = await res.text(); try { j = JSON.parse(raw); } catch {}
  return { ok: res.ok, status: res.status, json: j || {}, err: res.ok ? "" : `x ${res.status}: ${raw.slice(0, 240)}` };
}

// ---------- 글 다듬기 ----------
// 트위터 글자 수: 한글·한자·이모지 등은 2, 영문·숫자·기본 문장부호는 1. 합이 280까지.
const weightOf = (cp) => (cp <= 0x10ff || (cp >= 0x2000 && cp <= 0x200d) || (cp >= 0x2010 && cp <= 0x201f) || (cp >= 0x2032 && cp <= 0x2037) ? 1 : 2);
const xLength = (s) => [...s].reduce((n, ch) => n + weightOf(ch.codePointAt(0)), 0);
function tidy(text, limit = 280) {
  let s = String(text || "").replace(/\r/g, "");
  s = s.replace(/\*[^*\n]{1,200}\*/g, " "); // *행동 묘사*
  s = s.replace(/https?:\/\/\S+/g, " ").replace(/(^|\s)#[^\s#]+/g, "$1"); // 링크(요금이 더 나가요)와 해시태그
  s = s.split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean).slice(0, 3).join("\n");
  s = s.replace(/^(?:@\w{1,15}\s+)+/, ""); // 맨 앞의 @아이디 (답글에는 자동으로 붙어요)
  s = s.replace(/^["“”'‘’「『]+|["“”'‘’」』]+$/g, "").trim();
  if (xLength(s) <= limit) return s;
  let out = "", n = 0;
  for (const ch of s) { const w = weightOf(ch.codePointAt(0)); if (n + w > limit - 2) break; out += ch; n += w; }
  return out.trim() + "…";
}
const stripMentions = (t) => String(t || "").replace(/^(?:@\w{1,15}\s+)+/, "").trim();
const fullText = (t) => (t.note_tweet && t.note_tweet.text) || t.text || "";
const newer = (a, b) => { try { return BigInt(a) > BigInt(b); } catch { return false; } };
const localDay = (tzMin) => new Date(Date.now() + (tzMin || 0) * 60000).toISOString().slice(0, 10);

module.exports = ({ db, readState, askModel, textOf, inQuiet }) => {
  const stateRef = (uid) => db.collection(`users/${uid}/xbot`).doc("state");

  const rules = (bot, extra) => [
    "", "[트위터(X) 규칙 — 지금은 채팅방이 아니라 트위터입니다. 아래 규칙이 위의 채팅 규칙보다 우선합니다]",
    `- 지금은 트위터 계정 @${bot} 으로 글을 씁니다. 누구나 볼 수 있는 공개된 곳입니다.`,
    "- 트윗 하나만 씁니다. 한글 기준 110자 이내로 짧게. 줄바꿈은 많아야 한 번.",
    "- 행동 묘사(*…*), 해시태그, 링크는 쓰지 않습니다. 말풍선을 나누듯 빈 줄로 끊지 않습니다.",
    "- 상대를 @아이디로 부르지 않습니다. 답글에는 자동으로 붙습니다.",
    "- 둘만 아는 사적인 일은 분위기만 이어 가고, 실명·주소·연락처·은밀한 내용은 공개 글에 옮기지 않습니다.",
    "- 트윗 본문만 출력합니다. 설명, 머리말, 따옴표를 붙이지 않습니다.",
    ...(extra || []),
  ].join("\n");

  // 앱에서 나눈 최근 대화 (나에게 답할 때와 혼자 올릴 때만 넣어요)
  function chatHistory(d) {
    const real = ((d.chat && d.chat.messages) || []).filter((m) => (m.role === "user" || m.role === "assistant") && !m.hidden);
    const h = real.slice(-20).map((m) => ({ role: m.role, content: (textOf(m) || (m.imgs && m.imgs.length ? "(사진을 보냄)" : "…")).slice(0, 1500) }));
    while (h.length && h[0].role !== "user") h.shift();
    return h;
  }
  const recentLog = (state, n = 8) => { const l = (state.log || []).slice(-n); return l.length ? `[최근 트위터에서 오간 글]\n${l.map((e) => `${e.who}: ${e.text}`).join("\n")}\n\n` : ""; };

  async function runXbot(uid, opts = {}) {
    const k = { key: X_API_KEY.value(), secret: X_API_SECRET.value(), token: X_ACCESS_TOKEN.value(), tokenSecret: X_ACCESS_SECRET.value() };
    if (!k.key || !k.secret || !k.token || !k.tokenSecret) return { skip: "no x keys" };
    const st = await readState(uid);
    if (!st || !st.data) return { skip: "no state" };
    const d = st.data, srv = d.server || {};
    if (!srv.apiKey) return { skip: "no api key" };
    if (!srv.system) return { skip: "no system prompt" };
    const ownerName = String(OWNER.value() || "").replace(/^@/, "").trim();
    const dry = /^y/i.test(DRY_RUN.value() || ""), useChat = /^y/i.test(USE_CHAT.value() || ""), ownerOnly = /^owner/i.test(REPLY_TO.value() || "");
    const snap = await stateRef(uid).get();
    const state = snap.exists ? snap.data() : {};
    const out = { replied: 0, spoke: 0, posted: 0, skipped: 0, notes: [] };
    const save = async () => { state.log = (state.log || []).slice(-30); state.mine = (state.mine || []).slice(-60); state.t = Date.now(); await stateRef(uid).set(state); };

    // 계정 확인 (처음 한 번, 그리고 내 아이디를 바꿨을 때)
    if (!state.botId) {
      const r = await xCall(k, "GET", "/2/users/me");
      if (!r.ok || !r.json.data) return { error: r.err || "x: /2/users/me gave no account" };
      state.botId = r.json.data.id; state.bot = r.json.data.username;
    }
    if (ownerName && (state.owner || "").toLowerCase() !== ownerName.toLowerCase()) {
      const r = await xCall(k, "GET", `/2/users/by/username/${ownerName}`);
      if (!r.ok || !r.json.data) { out.notes.push(`owner @${ownerName} not found: ${r.err}`); state.ownerId = ""; state.owner = ""; }
      else { state.ownerId = r.json.data.id; state.owner = r.json.data.username; state.ownerSince = ""; }
    }
    // 맨 처음에는 "지금부터"만 표시하고 끝내요. 예전 글에는 답하지 않아요.
    if (!state.bootAt) { state.bootAt = new Date().toISOString().replace(/\.\d+Z$/, "Z"); await save(); return { boot: true, bot: state.bot, owner: state.owner || null }; }

    const day = localDay(srv.tz);
    if (state.day !== day) { state.day = day; state.n = { post: 0, owner: 0, reply: 0, by: {}, thread: {} }; }
    const n = state.n; n.by = n.by || {}; n.thread = n.thread || {};
    const user = srv.user || "상대", me = srv.name || "캐릭터";
    const now = new Date(Date.now() + (srv.tz || 0) * 60000), clock = `${now.getUTCHours()}시 ${now.getUTCMinutes()}분`;
    const history = useChat ? chatHistory(d) : [];
    const mine = new Map((state.mine || []).map((m) => [m.id, m.text]));
    const done = new Set(state.done || []);
    let budget = PER_RUN;

    const say = async (system, messages, limit) => { const r = await askModel({ ...srv, system }, messages); return r.error ? { error: r.error } : { text: tidy(r.text, limit) }; };
    const post = async (text, to = {}) => {
      if (dry) return { id: "dry-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6) };
      const r = await xCall(k, "POST", "/2/tweets", null, to.reply ? { text, reply: { in_reply_to_tweet_id: to.reply } } : to.quote ? { text, quote_tweet_id: to.quote } : { text });
      return r.ok && r.json.data ? { id: r.json.data.id } : { error: r.err || "x: no id" };
    };
    const remember = (id, text) => { state.mine = [...(state.mine || []), { id, text }]; mine.set(id, text); state.log = [...(state.log || []), { who: "나", text }]; };
    const from = (since) => (since ? { since_id: since } : { start_time: state.bootAt });

    // ---------- 1) 멘션에 답하기 ----------
    {
      const r = await xCall(k, "GET", `/2/users/${state.botId}/mentions`, { max_results: 20, "tweet.fields": "author_id,conversation_id,created_at,referenced_tweets,note_tweet", expansions: "author_id", "user.fields": "username,name", ...from(state.mentionSince) });
      if (!r.ok) { if (r.status === 429) out.notes.push("mentions: rate limit"); else { await save(); return { error: r.err, ...out }; } }
      else {
        const users = new Map(((r.json.includes && r.json.includes.users) || []).map((u) => [u.id, u]));
        const list = (r.json.data || []).slice().sort((a, b) => (newer(a.id, b.id) ? 1 : -1)); // 오래된 것부터
        const handle1 = async (t) => {
          if (t.author_id === state.botId || done.has(t.id)) return;
          const isOwner = !!state.ownerId && t.author_id === state.ownerId;
          const who = users.get(t.author_id) || {}, handle = who.username || "someone";
          const conv = t.conversation_id || t.id;
          if ((ownerOnly && !isOwner) || n.reply >= MAX_REPLIES_PER_DAY.value() || (!isOwner && (n.by[t.author_id] || 0) >= STRANGER_PER_DAY) || (n.thread[conv] || 0) >= THREAD_PER_DAY) { out.skipped++; return; }
          const said = stripMentions(fullText(t)); if (!said) { out.skipped++; return; }
          const parentId = ((t.referenced_tweets || []).find((x) => x.type === "replied_to") || {}).id, parent = parentId && mine.get(parentId);
          const whoLine = isOwner ? `${user}(@${handle})` : `모르는 사람(@${handle}${who.name ? `, 이름 "${who.name}"` : ""})`;
          const note = `(시스템 안내: 지금은 트위터다. 지금 ${clock}.\n${isOwner ? recentLog(state) : ""}${parent ? `네가 올린 트윗: "${parent}"\n그 글에 ` : ""}${whoLine}가 ${parent ? "답글을 달았다" : "너를 멘션했다"}:\n"${said.slice(0, 600)}"\n\n네가 그 글에 답글을 단다. 답글 본문만 써라.)`;
          const sys = srv.system + rules(state.bot, isOwner ? [] : [`- 지금 말을 건 사람은 ${user}가 아니라 처음 보는 사람입니다. ${user}와의 사적인 일이나 둘이 나눈 대화는 꺼내지 않습니다. 캐릭터답게 짧게 받아 줍니다.`]);
          const a = await say(sys, [...(isOwner ? history : []), { role: "user", content: note }]);
          if (a.error) { out.notes.push(`ai: ${a.error}`); return "stop"; }
          if (!a.text) { out.skipped++; return; }
          const p = await post(a.text, { reply: t.id });
          if (p.error) { out.notes.push(p.error); return "stop"; }
          budget--; n.reply++; n.by[t.author_id] = (n.by[t.author_id] || 0) + 1; n.thread[conv] = (n.thread[conv] || 0) + 1; out.replied++; done.add(t.id);
          state.log = [...(state.log || []), { who: isOwner ? user : `@${handle}`, text: said.slice(0, 200) }]; remember(p.id, a.text);
          console.log("xbot reply", dry ? "(dry)" : "", `@${handle}`, JSON.stringify(a.text));
        };
        for (const t of list) {
          if (budget <= 0 || (await handle1(t)) === "stop") break; // 남은 건 다음 차례에: 어디까지 읽었는지는 끝낸 글까지만 올려요
          state.mentionSince = t.id;
        }
      }
    }

    // ---------- 2) 내 새 트윗을 보고 말 걸기 (답글은 트위터가 막아서, 새 트윗이나 인용으로) ----------
    if (state.ownerId && OWNER_PER_DAY.value() > 0) {
      const r = await xCall(k, "GET", `/2/users/${state.ownerId}/tweets`, { max_results: 10, exclude: "retweets,replies", "tweet.fields": "created_at,referenced_tweets,note_tweet", ...from(state.ownerSince) });
      if (!r.ok) out.notes.push(r.status === 429 ? "owner tweets: rate limit" : `owner tweets: ${r.err} (계정이 비공개라면 봇이 나를 팔로우하고 내가 수락해야 읽을 수 있어요)`);
      else {
        const list = (r.json.data || []).slice().sort((a, b) => (newer(a.id, b.id) ? 1 : -1));
        const quiet = inQuiet(srv.quiet, srv.tz);
        const handle2 = async (t) => {
          if (done.has(t.id)) return; // 봇을 멘션한 글은 위에서 이미 답했어요
          if (quiet || n.owner >= OWNER_PER_DAY.value()) { out.skipped++; return; }
          const said = fullText(t).replace(/https?:\/\/\S+/g, "").trim(); if (!said) { out.skipped++; return; } // 사진·링크만 있는 글
          const quote = /^q/i.test(OWNER_STYLE.value() || ""), prefix = `@${state.owner} `, room = 280 - xLength(prefix);
          const note = `(시스템 안내: 지금은 트위터다. 지금 ${clock}.\n${recentLog(state)}${user}(@${state.owner})가 방금 트위터에 이런 글을 올렸다. 너에게 한 말이 아니라 혼자 올린 글이다:\n"${said.slice(0, 600)}"\n\n네가 그 글을 보고 ${quote ? "그 글을 인용해서 한마디 한다" : `${user}에게 말을 건다. 답글이 아니라 새 트윗이고, 맨 앞에 @${state.owner} 는 자동으로 붙는다. 무슨 글을 보고 하는 말인지 드러나게 쓴다`}. 트윗 본문만 써라.)`;
          const a = await say(srv.system + rules(state.bot), [...history, { role: "user", content: note }], room);
          if (a.error) { out.notes.push(`ai: ${a.error}`); return "stop"; }
          if (!a.text) { out.skipped++; return; }
          let p = quote ? await post(a.text, { quote: t.id }) : null;
          if (p && p.error) { out.notes.push(`quote refused, sent as a mention instead: ${p.error}`); p = null; }
          if (!p) p = await post(prefix + a.text);
          if (p.error) { out.notes.push(p.error); return "stop"; }
          budget--; n.owner++; out.spoke++; done.add(t.id);
          state.log = [...(state.log || []), { who: user, text: said.slice(0, 200) }]; remember(p.id, a.text);
          console.log("xbot to-owner", dry ? "(dry)" : "", JSON.stringify(a.text));
        };
        for (const t of list) {
          if (budget <= 0 || (await handle2(t)) === "stop") break;
          state.ownerSince = t.id;
        }
      }
    }

    // ---------- 3) 가끔 혼자 올리기 ----------
    const perDay = POSTS_PER_DAY.value();
    if (budget > 0 && perDay > 0 && n.post < perDay && !inQuiet(srv.quiet, srv.tz) && Date.now() - (state.lastPost || 0) >= POST_GAP_MIN * 60000) {
      const awakeRuns = Math.max(1, Math.round((16 * 60) / CRON_MINUTES)); // 깨어 있는 16시간 동안 고르게
      if (opts.force || Math.random() < perDay / awakeRuns) {
        const before = (state.mine || []).slice(-6).map((m) => `- ${m.text}`).join("\n");
        const note = `(시스템 안내: 지금은 트위터다. 지금 ${clock}.\n${before ? `[최근에 네가 올린 글 — 겹치지 않게]\n${before}\n\n` : ""}누구에게 하는 말이 아니라, 혼잣말처럼 트윗 하나를 올린다. 지금 하는 일, 문득 든 생각, ${user} 생각 같은 것. 트윗 본문만 써라.)`;
        const a = await say(srv.system + rules(state.bot), [...history, { role: "user", content: note }]);
        if (a.error) out.notes.push(`ai: ${a.error}`);
        else if (a.text) {
          const p = await post(a.text);
          if (p.error) out.notes.push(p.error);
          else { n.post++; state.lastPost = Date.now(); out.posted++; remember(p.id, a.text); console.log("xbot post", dry ? "(dry)" : "", JSON.stringify(a.text)); }
        }
      }
    }

    state.done = [...done].slice(-200);
    await save();
    if (!out.notes.length) delete out.notes;
    return { ...out, dry: dry || undefined, me };
  }

  const fns = {
    jesteXbot: onSchedule({ schedule: `every ${CRON_MINUTES} minutes`, timeoutSeconds: 300, memory: "512MiB", secrets: [X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET] }, async () => {
      // 봇 계정은 하나라서, "앱이 꺼져 있어도 먼저 톡"을 켠 첫 번째 사용자의 캐릭터로 움직여요.
      const users = await db.collection("users").where("serverEnabled", "==", true).limit(1).get();
      for (const u of users.docs) {
        try { console.log("xbot", u.id.slice(0, 6), JSON.stringify(await runXbot(u.id))); }
        catch (e) { console.error("xbot", u.id.slice(0, 6), String((e && e.message) || e)); }
      }
    }),
  };
  if (process.env.JESTE_TEST) fns._xtest = { runXbot, tidy, xLength, oauthHeader };
  return fns;
};
