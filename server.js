// 시즈니 랜덤 채팅 서버 — 외부 패키지 없이 Node.js(18+)만으로 동작
// 실행: node server.js  (포트는 PORT 환경변수, 기본 3000)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const NONE = '선택안함'; // 알페스/나페스 둘 다 고르고 싶지 않은 사람 → 누구와도 이 칸은 통과
const G1 = ['알페스', '나페스', NONE];
const G2 = ['127', 'DREAM', 'WayV', 'WISH'];
const TAGS = [...G1, ...G2];
const MAX_CLIENTS = 5000;
// public 폴더가 있으면 그 안에서, 없으면(파일을 한 층에 올린 경우) 같은 폴더에서 화면 파일을 찾아요
const PUBLIC = fs.existsSync(path.join(__dirname, 'public')) ? path.join(__dirname, 'public') : __dirname;
const DATA_FILE = path.join(__dirname, 'data', 'board.json');
const SALT = process.env.BOARD_SALT || 'szn-board';

// ───────────── 공통 도우미 ─────────────
function clean(v, n) {
  return typeof v === 'string'
    ? v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]/g, '').trim().slice(0, n)
    : '';
}
function cleanMulti(v, n) { // 줄바꿈은 허용
  return typeof v === 'string'
    ? v.replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, n)
    : '';
}
function send(c, event, data) {
  try { c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) { /* 연결 종료됨 */ }
}
function ipOf(req) {
  const xf = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.socket.remoteAddress || '';
}

// ───────────── 채팅 ─────────────
// id -> { id, res, state, tags, nick, p, since, room, k, times, photoTimes, typeAt }
const clients = new Map();

function has(a, b, list) { if (list === G1 && (a.tags.includes(NONE) || b.tags.includes(NONE))) return true; return list.some(t => a.tags.includes(t) && b.tags.includes(t)); }
// 알페스/나페스 중 겹치는 게 있고, 127/DREAM/WayV/WISH 중에서도 겹치는 게 있어야 매칭
const AGES = ['minor', 'adult', 'hidden'];
// 미성년자는 미성년자끼리, 성인은 성인끼리, 비공개는 비공개끼리만 연결
function cleanWant(age, w) {
  const okSet = [age];
  const out = Array.isArray(w) ? [...new Set(w.filter(x => okSet.includes(x)))] : [];
  return out;
}
function compat(a, b) { return a.want.includes(b.age) && b.want.includes(a.age) && has(a, b, G1) && has(a, b, G2) && !clash(a, b); }
// 한쪽의 최애 씨피가 상대의 지뢰와 같으면(왼·른 방향까지 같아야 함) 충돌
function clash(a, b) {
  return a.cps.some(x => b.mines.some(y => cpOverlap(x, y))) || b.cps.some(x => a.mines.some(y => cpOverlap(x, y)));
}
// 씨피 설정끼리 같은 씨피를 가리킬 수 있는지: 왼 집합과 른 집합이 각각 겹치고, 왼≠른인 짝이 있으면 겹침
function cpOverlap(x, y) {
  const A = parseSet(x), B = parseSet(y);
  if (!A || !B) return false;
  const meet = (p, q) => (p === null ? q : q === null ? p : p.filter(v => q.includes(v)));
  const L = meet(A.L, B.L), R = meet(A.R, B.R);
  if ((L && !L.length) || (R && !R.length)) return false;
  return !(L && R && L.length === 1 && R.length === 1 && L[0] === R[0]);
}
// '0,3|*' (왼 목록|른 목록, '*'는 전체). 옛 형식 '0-3'도 받아요. 잘못되면 null
function parseSet(x) {
  if (typeof x !== 'string') return null;
  let m = /^(\d+|\*)-(\d+|\*)$/.exec(x);
  if (!m) m = /^([\d,]+|\*)\|([\d,]+|\*)$/.exec(x);
  if (!m) return null;
  const side = t => {
    if (t === '*') return null;
    const arr = [...new Set(t.split(',').filter(v => v !== '').map(Number))].sort((p, q) => p - q);
    return arr.length && arr.every(n => Number.isInteger(n) && n >= 0 && n < MEMBERS) ? arr : undefined;
  };
  const L = side(m[1]), R = side(m[2]);
  if (L === undefined || R === undefined || (L === null && R === null)) return null;
  if (L && R && L.length === 1 && R.length === 1 && L[0] === R[0]) return null;
  return { L, R };
}
const setId = o => (o.L ? o.L.join(',') : '*') + '|' + (o.R ? o.R.join(',') : '*');
function overlap(a, b) { return a.tags.filter(t => b.tags.includes(t)).length; }

function waitingCountFor(c) {
  let n = 0;
  for (const o of clients.values()) if (o !== c && o.state === 'wait' && o.mode === c.mode && compat(c, o)) n++;
  return n;
}

function createRoom(members) {
  const used = new Set();
  members.forEach((m, i) => {
    m.state = 'chat'; m.k = i; m.room = { members };
    let dn = m.nick;
    if (used.has(dn)) dn = dn + '·' + (i + 1);
    used.add(dn); m.dn = dn;
  });
  const room = { members: members.slice() };
  members.forEach(m => { m.room = room; });
  for (const m of room.members) recordName(m);
  for (const m of room.members) {
    send(m, 'matched', {
      me: m.k,
      others: room.members.filter(o => o !== m).map(o => ({ k: o.k, nick: o.dn, tags: o.tags, p: o.p }))
    });
  }
}

function tryMatch(c) {
  const pool = [...clients.values()].filter(o => o !== c && o.state === 'wait' && o.mode === c.mode && compat(c, o));
  if (!pool.length) return false;
  if (c.mode === 2) {
    pool.sort((a, b) => overlap(c, b) - overlap(c, a) || a.since - b.since);
    createRoom([pool[0], c]);
    return true;
  }
  // 4명: 새로 온 사람과 모두 서로 매칭 가능한 3명을, 오래 기다린 순서로 찾아요
  pool.sort((a, b) => a.since - b.since);
  const cand = pool.slice(0, 40);
  const pick = [];
  const dfs = start => {
    if (pick.length === 3) return true;
    for (let i = start; i < cand.length; i++) {
      if (pick.every(p => compat(p, cand[i]))) {
        pick.push(cand[i]);
        if (dfs(i + 1)) return true;
        pick.pop();
      }
    }
    return false;
  };
  if (!dfs(0)) return false;
  createRoom([...pick, c]);
  return true;
}

function leaveRoom(c, reason) {
  const room = c.room;
  c.room = null; c.state = 'idle';
  if (!room) return;
  room.members = room.members.filter(m => m !== c);
  if (room.members.length < 2) { // 한 명만 남으면 대화 종료
    for (const r of room.members) { r.room = null; r.state = 'idle'; send(r, 'ended', { reason }); }
    room.members = [];
  } else {
    for (const r of room.members) send(r, 'left', { k: c.k, nick: c.dn, remain: room.members.length });
  }
}

function dropClient(c) {
  if (!clients.has(c.id)) return;
  if (c.state === 'chat') leaveRoom(c, 'left');
  leaveGroup(c);
  clients.delete(c.id);
}

function cleanTags(v) { return Array.isArray(v) ? [...new Set(v.filter(t => TAGS.includes(t)))] : []; }
const MEMBERS = 23;
// 씨피 설정은 '왼 목록|른 목록'만 받아요. 번호는 멤버 순서이고, 비운 쪽은 '*'(전체)
function cleanCps(v, max) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const x of v) {
    const o = parseSet(x);
    if (!o) continue;
    const id = setId(o);
    if (out.includes(id)) continue;
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}
function applyProfile(c, body, tags) {
  const p = body.p && typeof body.p === 'object' ? body.p : {};
  c.tags = tags;
  c.nick = clean(body.nick, 24) || '익명';
  c.p = { a: clean(p.a, 20), b: clean(p.b, 20), c: clean(p.c, 20), cps: [], mines: [], mine: '' };
  if (tags.includes('알페스')) { // 알페스를 고른 사람만 씨피·지뢰 정보를 가져요
    c.p.cps = cleanCps(p.cps, 6);
    c.p.mines = cleanCps(p.mines, 6);
    c.p.mine = clean(p.mine, 40);
  }
  c.cps = c.p.cps; c.mines = c.p.mines;
}

function others(c) { return c.room ? c.room.members.filter(m => m !== c) : []; }

function broadcastStats() {
  const online = clients.size;
  for (const c of clients.values()) {
    send(c, 'stats', { online, waiting: c.state === 'wait' ? waitingCountFor(c) : 0 });
  }
}
setInterval(broadcastStats, 4000);
setInterval(() => { for (const c of clients.values()) { try { c.res.write(': ping\n\n'); } catch (e) {} } }, 20000);

// ───────────── 사찾 공간 (익명 게시판) ─────────────
let board = { posts: [], requests: [] };
try { board = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); if (!Array.isArray(board.posts)) board = { posts: [], requests: [] }; } catch (e) { /* 새로 시작 */ }
if (!Array.isArray(board.requests)) board.requests = [];
const REQ_TTL = 48 * 3600 * 1000; // 대화 요청은 48시간 동안 유효
const fresh = r => Date.now() - r.t < REQ_TTL;
// 나에게 온, 아직 답하지 않은 대화 요청
function pendingFor(tok) {
  return board.requests.filter(r => r.to === tok && r.status === 'pending' && fresh(r) && board.posts.some(p => p.id === r.postId && !p.hidden));
}
function pushInbox(tok) {
  const n = pendingFor(tok).length;
  for (const c of clients.values()) if (c.tok === tok) send(c, 'inbox', { n });
}
let saveT = null;
function saveBoard() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    try { fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE, JSON.stringify(board)); } catch (e) { /* 저장 실패해도 계속 동작 */ }
  }, 2000);
}
const tokOf = uid => crypto.createHash('sha256').update(SALT + uid).digest('hex').slice(0, 24);
const rid = () => crypto.randomBytes(6).toString('hex');
const lastAct = new Map(); // 'post:tok' -> time
function limited(key, ms) {
  const now = Date.now();
  if (now - (lastAct.get(key) || 0) < ms) return true;
  lastAct.set(key, now);
  return false;
}
setInterval(() => { const now = Date.now(); for (const [k, t] of lastAct) if (now - t > 120000) lastAct.delete(k); }, 60000);

function boardApi(url, body, req, res) {
  const uid = typeof body.uid === 'string' && /^[a-f0-9]{32}$/.test(body.uid) ? body.uid : null;
  if (!uid) return res.writeHead(400).end();
  const tok = tokOf(uid), ip = ipOf(req);
  const json = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const findPost = id => board.posts.find(p => p.id === id && !p.hidden);

  if (url === '/board/list') {
    const posts = board.posts.filter(p => !p.hidden).sort((a, b) => b.t - a.t).slice(0, 50).map(p => ({
      id: p.id, title: p.title, nick: p.nick, t: p.t, preview: p.body.slice(0, 60),
      n: p.comments.filter(c => !c.hidden).length, mine: p.tok === tok
    }));
    return json({ posts });
  }
  if (url === '/board/get') {
    const p = findPost(clean(body.id, 20));
    if (!p) return json({ error: 'gone' }, 404);
    const anon = new Map();
    const comments = p.comments.filter(c => !c.hidden).map(c => {
      let label = '글쓴이';
      if (c.tok !== p.tok) { if (!anon.has(c.tok)) anon.set(c.tok, anon.size + 1); label = '익명' + anon.get(c.tok); }
      const out = { id: c.id, body: c.body, t: c.t, label, mine: c.tok === tok };
      if (p.tok === tok && c.tok !== p.tok) {
        const rq = [...board.requests].reverse().find(r => r.postId === p.id && r.cid === c.id && r.from === tok);
        out.req = rq ? (rq.status === 'pending' && !fresh(rq) ? 'expired' : rq.status) : null;
      }
      return out;
    });
    return json({ post: { id: p.id, title: p.title, body: p.body, nick: p.nick, t: p.t, mine: p.tok === tok }, comments });
  }
  if (url === '/board/post') {
    const title = clean(body.title, 40), text = cleanMulti(body.body, 500), nick = clean(body.nick, 24);
    if (!title || !text) return res.writeHead(400).end();
    if (limited('post:' + tok, 20000) || limited('postip:' + ip, 8000)) return res.writeHead(429).end();
    const post = { id: rid(), tok, title, body: text, nick: nick || '익명', t: Date.now(), reports: [], hidden: false, comments: [] };
    board.posts.push(post);
    if (board.posts.length > 500) board.posts.sort((a, b) => b.t - a.t), board.posts.length = 500;
    saveBoard();
    return json({ id: post.id });
  }
  if (url === '/board/comment') {
    const p = findPost(clean(body.id, 20));
    const text = cleanMulti(body.body, 200);
    if (!p || !text) return res.writeHead(p ? 400 : 404).end();
    if (p.comments.length >= 200) return res.writeHead(409).end();
    if (limited('cmt:' + tok, 4000) || limited('cmtip:' + ip, 2000)) return res.writeHead(429).end();
    p.comments.push({ id: rid(), tok, body: text, t: Date.now(), reports: [], hidden: false });
    saveBoard();
    return json({ ok: 1 });
  }
  if (url === '/board/request') { // 글쓴이가 댓글 단 사람 한 명에게 대화 요청
    const p = findPost(clean(body.id, 20));
    if (!p || p.tok !== tok) return res.writeHead(403).end();
    const cm = p.comments.find(c => c.id === clean(body.cid, 20) && !c.hidden);
    if (!cm || cm.tok === p.tok) return res.writeHead(404).end();
    if (board.requests.some(r => r.postId === p.id && r.from === tok && r.to === cm.tok && r.status === 'pending' && fresh(r))) return json({ ok: 1, dup: 1 });
    if (board.requests.filter(r => r.from === tok && r.status === 'pending' && fresh(r)).length >= 20) return res.writeHead(429).end();
    if (limited('req:' + tok, 3000)) return res.writeHead(429).end();
    board.requests.push({ id: rid(), postId: p.id, cid: cm.id, from: tok, to: cm.tok, t: Date.now(), status: 'pending' });
    board.requests = board.requests.filter(r => fresh(r) || r.status !== 'pending').slice(-2000);
    saveBoard();
    pushInbox(cm.tok);
    return json({ ok: 1 });
  }
  if (url === '/board/inbox') {
    const requests = pendingFor(tok).sort((a, b) => b.t - a.t).map(r => {
      const p = board.posts.find(x => x.id === r.postId);
      return { rid: r.id, title: p.title, t: r.t };
    });
    return json({ requests });
  }
  if (url === '/board/decline') {
    const r = board.requests.find(x => x.id === clean(body.rid, 20) && x.to === tok && x.status === 'pending');
    if (!r) return res.writeHead(404).end();
    r.status = 'declined';
    saveBoard();
    pushInbox(tok);
    return json({ ok: 1 });
  }
  if (url === '/board/delete') {
    const id = clean(body.id, 20), cid = clean(body.cid, 20);
    const idx = board.posts.findIndex(p => p.id === id);
    if (idx < 0) return res.writeHead(404).end();
    const p = board.posts[idx];
    if (cid) {
      const ci = p.comments.findIndex(c => c.id === cid && c.tok === tok);
      if (ci < 0) return res.writeHead(403).end();
      p.comments.splice(ci, 1);
    } else {
      if (p.tok !== tok) return res.writeHead(403).end();
      board.posts.splice(idx, 1);
      board.requests = board.requests.filter(r => r.postId !== id);
    }
    saveBoard();
    return json({ ok: 1 });
  }
  if (url === '/board/report') {
    const p = findPost(clean(body.id, 20));
    if (!p) return res.writeHead(404).end();
    const cid = clean(body.cid, 20);
    const target = cid ? p.comments.find(c => c.id === cid) : p;
    if (!target) return res.writeHead(404).end();
    if (!target.reports.includes(tok)) target.reports.push(tok);
    if (target.reports.length >= 3) target.hidden = true; // 서로 다른 3명이 신고하면 숨김
    saveBoard();
    return json({ ok: 1 });
  }
  res.writeHead(404).end();
}

// ───────────── 계정 (이메일 / 구글 / 트위터) ─────────────
const ACCT_FILE = path.join(__dirname, 'data', 'accounts.json');
let accts = { users: {}, sessions: {} };
try { const a = JSON.parse(fs.readFileSync(ACCT_FILE, 'utf8')); if (a && a.users && a.sessions) accts = a; } catch (e) { /* 처음이면 비어 있어요 */ }
const keyIdx = new Map(Object.values(accts.users).map(u => [u.key, u.id]));
let acctT = null;
function saveAccts() {
  if (acctT) return;
  acctT = setTimeout(() => {
    acctT = null;
    try { fs.mkdirSync(path.dirname(ACCT_FILE), { recursive: true }); fs.writeFileSync(ACCT_FILE, JSON.stringify(accts)); } catch (e) { /* 저장 실패해도 계속 동작 */ }
  }, 1000);
}
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const SESSION_MS = 60 * 24 * 3600 * 1000;
function newSession(uid) {
  const sid = crypto.randomBytes(16).toString('hex');
  const now = Date.now();
  for (const h in accts.sessions) if (now - accts.sessions[h].t > SESSION_MS) delete accts.sessions[h];
  accts.sessions[sha(sid)] = { uid, t: now };
  saveAccts();
  return sid;
}
function userOf(s) {
  if (typeof s !== 'string' || !/^[a-f0-9]{32}$/.test(s)) return null;
  const e = accts.sessions[sha(s)];
  if (!e || Date.now() - e.t > SESSION_MS) return null;
  return accts.users[e.uid] || null;
}
function recordName(c, name) { // 로그인한 사람이 랜덤 채팅에서 쓴 익명 이름을 계정에 남겨요
  const u = c.user && accts.users[c.user];
  const nm = name || c.dn;
  if (!u || !nm) return;
  u.names = (u.names || []).filter(x => x.n !== nm);
  u.names.unshift({ n: nm, t: Date.now() });
  u.names = u.names.slice(0, 30);
  saveAccts();
}
const maskEmail = e => { const [a, d] = e.split('@'); return a.slice(0, 1) + '***@' + d; };
function findOrCreate(key, provider, label, extra) {
  let id = keyIdx.get(key);
  if (!id) {
    id = crypto.randomBytes(8).toString('hex');
    accts.users[id] = Object.assign({ id, key, provider, label, names: [], created: Date.now() }, extra || {});
    keyIdx.set(key, id);
  } else if (label) accts.users[id].label = label;
  saveAccts();
  return accts.users[id];
}
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 32, (e, k) => e ? rej(e) : res(k)));
const hits = new Map(); // 'kind:ip' -> [times]
function limited(kind, ip, max, ms) {
  const k = kind + ':' + ip, now = Date.now();
  const a = (hits.get(k) || []).filter(t => now - t < ms);
  a.push(now); hits.set(k, a);
  return a.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.some(t => now - t < 3600000)) hits.delete(k); }, 600000);
const sendJson = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };

async function acctApi(url, body, req, res) {
  const ip = ipOf(req);
  const me = u => ({ label: u.label, provider: u.provider, names: u.names || [] });
  if (url === '/acct/signup' || url === '/acct/login') {
    if (limited('auth', ip, url === '/acct/signup' ? 8 : 15, 60000)) return sendJson(res, 429, { err: '잠시 후 다시 시도해 주세요' });
    const email = clean(body.email, 254).toLowerCase();
    const pw = typeof body.pw === 'string' ? body.pw : '';
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(email)) return sendJson(res, 400, { err: '이메일 주소를 확인해 주세요' });
    if (pw.length < 8 || pw.length > 72) return sendJson(res, 400, { err: '비밀번호는 8~72자로 적어 주세요' });
    const key = 'email:' + email;
    if (url === '/acct/signup') {
      if (keyIdx.has(key)) return sendJson(res, 409, { err: '이미 가입된 이메일이에요' });
      if (Object.keys(accts.users).length >= 50000) return sendJson(res, 503, { err: '지금은 가입할 수 없어요' });
      const salt = crypto.randomBytes(16);
      const hash = await scrypt(pw, salt);
      const u = findOrCreate(key, 'email', maskEmail(email), { salt: salt.toString('hex'), hash: hash.toString('hex') });
      return sendJson(res, 200, { s: newSession(u.id), ...me(u) });
    }
    const uid = keyIdx.get(key), u = uid && accts.users[uid];
    const bad = () => sendJson(res, 401, { err: '이메일이나 비밀번호가 맞지 않아요' });
    if (!u || !u.hash) { await scrypt(pw, Buffer.alloc(16)); return bad(); }
    const hash = await scrypt(pw, Buffer.from(u.salt, 'hex'));
    if (!crypto.timingSafeEqual(hash, Buffer.from(u.hash, 'hex'))) return bad();
    return sendJson(res, 200, { s: newSession(u.id), ...me(u) });
  }
  if (url === '/acct/me') {
    const u = userOf(body.s);
    return u ? sendJson(res, 200, me(u)) : sendJson(res, 401, { err: 'expired' });
  }
  if (url === '/acct/logout') {
    if (typeof body.s === 'string') { delete accts.sessions[sha(body.s)]; saveAccts(); }
    return sendJson(res, 200, { ok: 1 });
  }
  res.writeHead(404).end();
}

// ───────────── 문의 · 개발자 ─────────────
// 개발자 아이디/비밀번호는 서버 환경변수(DEV_ID, DEV_PW)로만 정해요. 없으면 개발자 로그인은 꺼져 있어요.
const DEV_ID = process.env.DEV_ID || '', DEV_PW = process.env.DEV_PW || '';
const devOn = () => DEV_ID.length >= 3 && DEV_PW.length >= 8;
const DEV_KEY = crypto.createHash('sha256').update('szn-dev|' + DEV_ID + '|' + DEV_PW).digest();
const SITE_FILE = path.join(__dirname, 'data', 'site.json');
let site = { threads: {} };
try { const s = JSON.parse(fs.readFileSync(SITE_FILE, 'utf8')); if (s && s.threads) site = { threads: s.threads }; } catch (e) { /* 처음이면 비어 있어요 */ }
let siteT = null;
function saveSite() {
  if (siteT) return;
  siteT = setTimeout(() => {
    siteT = null;
    try { fs.mkdirSync(path.dirname(SITE_FILE), { recursive: true }); fs.writeFileSync(SITE_FILE, JSON.stringify(site)); } catch (e) { /* 저장 실패해도 계속 동작 */ }
  }, 1000);
}
const safeEq = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
function devToken() {
  const exp = String(Date.now() + 12 * 3600 * 1000);
  return exp + '.' + crypto.createHmac('sha256', DEV_KEY).update(exp).digest('hex');
}
function devOk(t) {
  if (!devOn() || typeof t !== 'string') return false;
  const [exp, mac] = t.split('.');
  if (!/^\d+$/.test(exp || '') || Number(exp) < Date.now() || typeof mac !== 'string') return false;
  const want = crypto.createHmac('sha256', DEV_KEY).update(exp).digest('hex');
  return mac.length === want.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want));
}
function pushInq(tok) {
  const th = site.threads[tok];
  for (const c of clients.values()) if (c.tok === tok) send(c, 'inq', { unread: !!(th && th.unreadUser) });
}
function siteApi(url, body, req, res) {
  const ip = ipOf(req);
  if (url === '/site/dev/login') {
    if (!devOn()) return sendJson(res, 403, { err: '개발자 로그인이 꺼져 있어요' });
    if (limited('dev', ip, 6, 60000)) return sendJson(res, 429, { err: '잠시 후 다시 시도해 주세요' });
    if (!safeEq(clean(body.id, 64), DEV_ID) | !safeEq(typeof body.pw === 'string' ? body.pw.slice(0, 128) : '', DEV_PW)) return sendJson(res, 401, { err: '아이디나 비밀번호가 맞지 않아요' });
    return sendJson(res, 200, { d: devToken() });
  }
  if (url === '/site/inq/send' || url === '/site/inq/get') {
    const u = typeof body.uid === 'string' && /^[a-f0-9]{32}$/.test(body.uid) ? body.uid : null;
    if (!u) return res.writeHead(400).end();
    const tok = tokOf(u);
    let th = site.threads[tok];
    if (url === '/site/inq/get') {
      if (th && th.unreadUser) { th.unreadUser = false; saveSite(); }
      return sendJson(res, 200, { msgs: th ? th.msgs : [] });
    }
    const t = cleanMulti(body.t, 500);
    if (!t) return res.writeHead(400).end();
    if (limited('inq', ip, 8, 60000)) return sendJson(res, 429, { err: '잠시 후 다시 보내 주세요' });
    if (!th) {
      if (Object.keys(site.threads).length >= 5000) return sendJson(res, 503, { err: '지금은 문의를 받을 수 없어요' });
      th = site.threads[tok] = { tok, msgs: [], lastAt: 0, unreadDev: false, unreadUser: false };
    }
    th.msgs.push({ f: 'u', t, at: Date.now() });
    if (th.msgs.length > 200) th.msgs.splice(0, th.msgs.length - 200);
    th.lastAt = Date.now(); th.unreadDev = true;
    saveSite();
    return sendJson(res, 200, { ok: 1 });
  }
  if (url.startsWith('/site/dev/')) {
    if (!devOk(body.d)) return sendJson(res, 401, { err: 'expired' });
    if (url === '/site/dev/threads') {
      const list = Object.values(site.threads).sort((a, b) => b.lastAt - a.lastAt).slice(0, 200)
        .map(x => ({ tok: x.tok, at: x.lastAt, unread: !!x.unreadDev, last: x.msgs.length ? x.msgs[x.msgs.length - 1].t.slice(0, 60) : '' }));
      return sendJson(res, 200, { list });
    }
    const th = site.threads[clean(body.tok, 40)];
    if (url === '/site/dev/thread') {
      if (!th) return res.writeHead(404).end();
      if (th.unreadDev) { th.unreadDev = false; saveSite(); }
      return sendJson(res, 200, { msgs: th.msgs });
    }
    if (url === '/site/dev/reply') {
      const t = cleanMulti(body.t, 500);
      if (!th || !t) return res.writeHead(400).end();
      th.msgs.push({ f: 'd', t, at: Date.now() });
      if (th.msgs.length > 200) th.msgs.splice(0, th.msgs.length - 200);
      th.lastAt = Date.now(); th.unreadUser = true;
      saveSite(); pushInq(th.tok);
      return sendJson(res, 200, { ok: 1 });
    }
  }
  res.writeHead(404).end();
}

// ───────────── 단체방 (2~10명, 제목·인원 정하기) ─────────────
const groups = new Map(); // id -> room { group:true, id, title, cap, age, members, nextK }
const groupInfo = r => ({ id: r.id, title: r.title, cap: r.cap, n: r.members.length });
function joinGroup(c, r) { // 단체방은 1:1 채팅과 따로 동시에 유지돼요 (c.group)
  const k = r.nextK++;
  c.gk = k; c.group = r;
  const used = new Set(r.members.map(m => m.gdn));
  c.gdn = used.has(c.gnick) ? c.gnick + '·' + (k + 1) : c.gnick;
  const before = r.members.slice();
  r.members.push(c);
  for (const o of before) send(o, 'gjoined', { k, nick: c.gdn, remain: r.members.length });
  send(c, 'gmatched', { me: k, group: groupInfo(r), others: before.map(o => ({ k: o.gk, nick: o.gdn })) });
  recordName(c, c.gdn);
}
function leaveGroup(c) {
  const r = c.group;
  c.group = null;
  if (!r) return;
  r.members = r.members.filter(m => m !== c);
  if (!r.members.length) groups.delete(r.id);
  else for (const o of r.members) send(o, 'gleft', { k: c.gk, nick: c.gdn, remain: r.members.length });
}

// ───────────── HTTP ─────────────
function readJSON(req, res, limit, cb) {
  let size = 0; const chunks = [];
  req.on('data', d => {
    size += d.length;
    if (size > limit) { res.writeHead(413).end(); req.destroy(); return; }
    chunks.push(d);
  });
  req.on('end', () => {
    let o;
    try { o = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return res.writeHead(400).end(); }
    if (!o || typeof o !== 'object') return res.writeHead(400).end();
    cb(o);
  });
}

const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'"
};
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  '/index.html': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  '/font.woff': ['font.woff', 'font/woff', 'public, max-age=604800']
};

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  for (const k in HEADERS) res.setHeader(k, HEADERS[k]);

  if (req.method === 'GET' && STATIC[url]) {
    const [file, type, cache] = STATIC[url];
    return fs.readFile(path.join(PUBLIC, file), (err, buf) => {
      if (err) return res.writeHead(500).end();
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
      res.end(buf);
    });
  }
  if (req.method === 'GET' && url === '/healthz') return res.writeHead(200).end('ok');

  if (req.method === 'POST') { // 같은 출처에서 온 요청만 허용
    const origin = req.headers.origin;
    if (origin) { try { if (new URL(origin).host !== req.headers.host) return res.writeHead(403).end(); } catch (e) { return res.writeHead(403).end(); } }
  }

  if (req.method === 'GET' && url === '/events') {
    if (clients.size >= MAX_CLIENTS) return res.writeHead(503).end();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const c = { id: crypto.randomBytes(16).toString('hex'), res, state: 'idle', mode: 2, tok: null, identAt: 0, cps: [], mines: [], tags: [], nick: '', p: {}, since: 0, room: null, k: 0, group: null, gk: 0, gdn: '', gnick: '', user: null, times: [], photoTimes: [], typeAt: 0 };
    clients.set(c.id, c);
    res.write('retry: 2000\n\n');
    send(c, 'hello', { id: c.id, online: clients.size });
    req.on('close', () => dropClient(c));
    return;
  }

  if (req.method === 'POST' && url.startsWith('/site/')) return readJSON(req, res, 4096, body => siteApi(url, body, req, res));
  if (req.method === 'POST' && url.startsWith('/acct/')) {
    return readJSON(req, res, 2048, body => acctApi(url, body, req, res).catch(() => res.headersSent || res.writeHead(500).end()));
  }

  if (req.method === 'POST' && url.startsWith('/board/')) {
    return readJSON(req, res, 4096, body => boardApi(url, body, req, res));
  }

  if (req.method === 'POST' && url.startsWith('/api/')) {
    return readJSON(req, res, url === '/api/photo' ? 460000 : 4096, body => {
      const c = clients.get(clean(body.id, 64));
      if (!c) return res.writeHead(410).end();
      const ok = () => res.writeHead(204).end();
      if (typeof body.s === 'string') { const u = userOf(body.s); c.user = u ? u.id : null; }

      if (url === '/api/glist') {
        const list = [...groups.values()].sort((a, b) => b.id.localeCompare(a.id)).slice(0, 100).map(r => ({ ...groupInfo(r), age: r.age })); // 모두 보여 주되, 입장은 같은 나이대만
        return sendJson(res, 200, { list });
      }
      if (url === '/api/gcreate') {
        if (c.group) return res.writeHead(409).end();
        if (!AGES.includes(body.age)) return res.writeHead(400).end();
        const title = clean(body.title, 24), cap = Number(body.cap);
        if (!title || !Number.isInteger(cap) || cap < 2 || cap > 10) return res.writeHead(400).end();
        if (Date.now() - (c.gcAt || 0) < 5000 || groups.size >= 300) return res.writeHead(429).end();
        c.gcAt = Date.now();
        c.gnick = clean(body.nick, 24) || '익명';
        const r = { group: true, id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), title, cap, age: body.age, members: [], nextK: 0 };
        groups.set(r.id, r);
        joinGroup(c, r);
        return ok();
      }
      if (url === '/api/gjoin') {
        if (c.group) return res.writeHead(409).end();
        const r = groups.get(clean(body.gid, 40));
        if (!r) return res.writeHead(404).end();
        if (r.age !== body.age) return res.writeHead(403).end();
        if (r.members.length >= r.cap) return res.writeHead(409).end();
        c.gnick = clean(body.nick, 24) || '익명';
        joinGroup(c, r);
        return ok();
      }
      if (url === '/api/gsend' || url === '/api/gtyping' || url === '/api/gphoto' || url === '/api/gend') {
        const r = c.group;
        if (!r) return res.writeHead(409).end();
        const peers = r.members.filter(m => m !== c);
        const now = Date.now();
        if (url === '/api/gend') { leaveGroup(c); return ok(); }
        if (url === '/api/gtyping') {
          if (now - c.typeAt < 1000) return ok();
          c.typeAt = now;
          for (const o of peers) send(o, 'gtyping', { k: c.gk });
          return ok();
        }
        if (url === '/api/gsend') {
          c.times = c.times.filter(t => now - t < 10000);
          if (c.times.length >= 20) return res.writeHead(429).end();
          c.times.push(now);
          const t = clean(body.t, 500);
          if (!t) return res.writeHead(400).end();
          for (const o of peers) send(o, 'gmsg', { k: c.gk, t });
          return ok();
        }
        c.photoTimes = c.photoTimes.filter(t => now - t < 60000);
        if (c.photoTimes.length >= 6) return res.writeHead(429).end();
        const img = body.img, pre = 'data:image/jpeg;base64,';
        if (typeof img !== 'string' || !img.startsWith(pre) || img.length > 350000) return res.writeHead(400).end();
        const raw = Buffer.from(img.slice(pre.length), 'base64');
        if (raw.length < 100 || raw.length > 262144 || raw[0] !== 0xff || raw[1] !== 0xd8 || raw[2] !== 0xff) return res.writeHead(400).end();
        c.photoTimes.push(now);
        for (const o of peers) send(o, 'gphoto', { k: c.gk, img: pre + raw.toString('base64') });
        return ok();
      }

      if (url === '/api/search') {
        if (c.state === 'chat') return res.writeHead(409).end();
        const tags = Array.isArray(body.tags) ? [...new Set(body.tags.filter(t => TAGS.includes(t)))] : [];
        if (!tags.some(t => G1.includes(t)) || !tags.some(t => G2.includes(t))) return res.writeHead(400).end();
        if (!AGES.includes(body.age)) return res.writeHead(400).end();
        const want = cleanWant(body.age, body.want);
        if (!want.length) return res.writeHead(400).end();
        c.age = body.age; c.want = want;
        applyProfile(c, body, tags);
        c.mode = body.mode === 4 ? 4 : 2;
        if (c.state !== 'wait') c.since = Date.now();
        c.state = 'wait';
        if (!tryMatch(c)) send(c, 'stats', { online: clients.size, waiting: waitingCountFor(c) });
        return ok();
      }
      if (url === '/api/identify') { // 이 접속이 어느 사찾 사용자인지 알려줌 (받은 요청 알림용)
        const u = typeof body.uid === 'string' && /^[a-f0-9]{32}$/.test(body.uid) ? body.uid : null;
        if (!u) return res.writeHead(400).end();
        c.tok = tokOf(u); c.identAt = Date.now();
        { const th = site.threads[c.tok]; if (th && th.unreadUser) send(c, 'inq', { unread: true }); }
        if (c.state !== 'chat') applyProfile(c, body, cleanTags(body.tags));
        send(c, 'inbox', { n: pendingFor(c.tok).length });
        return ok();
      }
      if (url === '/api/accept') { // 받은 대화 요청 수락 → 1:1 채팅 시작
        if (!c.tok) return res.writeHead(400).end();
        const r = board.requests.find(x => x.id === clean(body.rid, 20) && x.to === c.tok && x.status === 'pending' && fresh(x));
        if (!r) return res.writeHead(404).end();
        if (c.state === 'chat') return res.writeHead(409).end();
        applyProfile(c, body, cleanTags(body.tags));
        let author = null;
        for (const o of clients.values()) if (o !== c && o.tok === r.from && o.state !== 'chat' && (!author || o.identAt > author.identAt)) author = o;
        if (!author) return res.writeHead(409).end(); // 글쓴이가 접속 중이 아니거나 다른 대화 중
        r.status = 'accepted';
        saveBoard();
        createRoom([author, c]);
        pushInbox(c.tok);
        return ok();
      }
      if (url === '/api/cancel') {
        if (c.state === 'wait') c.state = 'idle';
        return ok();
      }
      if (url === '/api/end') {
        if (c.state === 'chat') leaveRoom(c, 'bye');
        else if (c.state === 'wait') c.state = 'idle';
        return ok();
      }
      if (c.state !== 'chat' || !c.room) return res.writeHead(409).end();

      if (url === '/api/send') {
        const now = Date.now();
        c.times = c.times.filter(t => now - t < 10000);
        if (c.times.length >= 20) return res.writeHead(429).end();
        c.times.push(now);
        const t = clean(body.t, 500);
        if (!t) return res.writeHead(400).end();
        for (const o of others(c)) send(o, 'msg', { k: c.k, t });
        return ok();
      }
      if (url === '/api/typing') {
        const now = Date.now();
        if (now - c.typeAt < 1000) return ok();
        c.typeAt = now;
        for (const o of others(c)) send(o, 'typing', { k: c.k });
        return ok();
      }
      if (url === '/api/photo') {
        const now = Date.now();
        c.photoTimes = c.photoTimes.filter(t => now - t < 60000);
        if (c.photoTimes.length >= 6) return res.writeHead(429).end();
        const img = body.img;
        const pre = 'data:image/jpeg;base64,';
        if (typeof img !== 'string' || !img.startsWith(pre) || img.length > 350000) return res.writeHead(400).end();
        const raw = Buffer.from(img.slice(pre.length), 'base64');
        if (raw.length < 100 || raw.length > 262144 || raw[0] !== 0xff || raw[1] !== 0xd8 || raw[2] !== 0xff) return res.writeHead(400).end();
        c.photoTimes.push(now);
        for (const o of others(c)) send(o, 'photo', { k: c.k, img: pre + raw.toString('base64') });
        return ok();
      }
      res.writeHead(404).end();
    });
  }
  res.writeHead(404).end();
});

server.listen(PORT, () => console.log(`시즈니 랜덤 채팅 서버 실행 중: http://localhost:${PORT}`));
