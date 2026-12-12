// 시즈니 랜덤 채팅 서버 — 외부 패키지 없이 Node.js(18+)만으로 동작
// 실행: node server.js  (포트는 PORT 환경변수, 기본 3000)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const TAGS = ['알페스', '나페스', '127', 'DREAM', 'WayV', 'WISH'];
const MAX_CLIENTS = 5000;
// public 폴더가 있으면 그 안에서, 없으면(파일을 한 층에 올린 경우) 같은 폴더에서 화면 파일을 찾아요
const PUBLIC = fs.existsSync(path.join(__dirname, 'public')) ? path.join(__dirname, 'public') : __dirname;

// id -> { id, res, state: 'idle'|'wait'|'chat', tags, nick, p, since, partner, times }
const clients = new Map();

function clean(v, n) {
  return typeof v === 'string'
    ? v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]/g, '').trim().slice(0, n)
    : '';
}
function send(c, event, data) {
  try { c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) { /* 연결 종료됨 */ }
}
function overlap(a, b) { return a.tags.filter(t => b.tags.includes(t)).length; }

function waitingCountFor(c) {
  let n = 0;
  for (const o of clients.values()) if (o !== c && o.state === 'wait' && overlap(c, o) > 0) n++;
  return n;
}

function tryMatch(c) {
  let best = null, bestOv = 0;
  for (const o of clients.values()) {
    if (o === c || o.state !== 'wait') continue;
    const ov = overlap(c, o);
    if (ov === 0) continue;
    if (ov > bestOv || (ov === bestOv && o.since < best.since)) { best = o; bestOv = ov; }
  }
  if (!best) return false;
  c.state = best.state = 'chat';
  c.partner = best; best.partner = c;
  send(c, 'matched', { nick: best.nick, tags: best.tags, p: best.p });
  send(best, 'matched', { nick: c.nick, tags: c.tags, p: c.p });
  return true;
}

function endChat(c, reason) {
  const o = c.partner;
  c.partner = null; c.state = 'idle';
  if (o) {
    o.partner = null; o.state = 'idle';
    send(o, 'ended', { reason });
  }
}

function dropClient(c) {
  if (!clients.has(c.id)) return;
  if (c.state === 'chat') endChat(c, 'left');
  clients.delete(c.id);
}

function broadcastStats() {
  const online = clients.size;
  for (const c of clients.values()) {
    send(c, 'stats', { online, waiting: c.state === 'wait' ? waitingCountFor(c) : 0 });
  }
}
setInterval(broadcastStats, 4000);
setInterval(() => { for (const c of clients.values()) { try { c.res.write(': ping\n\n'); } catch (e) {} } }, 20000);

function readJSON(req, res, cb) {
  let size = 0; const chunks = [];
  req.on('data', d => {
    size += d.length;
    if (size > 4096) { res.writeHead(413).end(); req.destroy(); return; }
    chunks.push(d);
  });
  req.on('end', () => {
    try { cb(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
    catch (e) { res.writeHead(400).end(); }
  });
}

const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'"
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

  // 같은 출처에서 온 요청만 허용
  if (req.method === 'POST') {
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
    const c = { id: crypto.randomBytes(16).toString('hex'), res, state: 'idle', tags: [], nick: '', p: {}, since: 0, partner: null, times: [] };
    clients.set(c.id, c);
    res.write('retry: 2000\n\n');
    send(c, 'hello', { id: c.id, online: clients.size });
    req.on('close', () => dropClient(c));
    return;
  }

  if (req.method === 'POST' && url.startsWith('/api/')) {
    return readJSON(req, res, body => {
      const c = clients.get(clean(body && body.id, 64));
      if (!c) return res.writeHead(410).end();
      const ok = () => res.writeHead(204).end();

      if (url === '/api/search') {
        if (c.state === 'chat') return res.writeHead(409).end();
        const tags = Array.isArray(body.tags) ? [...new Set(body.tags.filter(t => TAGS.includes(t)))] : [];
        if (!tags.length) return res.writeHead(400).end();
        const p = body.p || {};
        c.tags = tags;
        c.nick = clean(body.nick, 24) || '익명';
        c.p = { a: clean(p.a, 20), b: clean(p.b, 20), c: clean(p.c, 20), cp: '', mine: '' };
        if (tags.includes('알페스')) { c.p.cp = clean(p.cp, 30); c.p.mine = clean(p.mine, 40); }
        if (c.state !== 'wait') c.since = Date.now();
        c.state = 'wait';
        if (!tryMatch(c)) send(c, 'stats', { online: clients.size, waiting: waitingCountFor(c) });
        return ok();
      }
      if (url === '/api/cancel') {
        if (c.state === 'wait') c.state = 'idle';
        return ok();
      }
      if (url === '/api/send') {
        if (c.state !== 'chat' || !c.partner) return res.writeHead(409).end();
        const now = Date.now();
        c.times = c.times.filter(t => now - t < 10000);
        if (c.times.length >= 20) return res.writeHead(429).end();
        c.times.push(now);
        const t = clean(body.t, 500);
        if (!t) return res.writeHead(400).end();
        send(c.partner, 'msg', { t });
        return ok();
      }
      if (url === '/api/end') {
        if (c.state === 'chat') endChat(c, 'bye');
        else if (c.state === 'wait') c.state = 'idle';
        return ok();
      }
      res.writeHead(404).end();
    });
  }
  res.writeHead(404).end();
});

server.listen(PORT, () => console.log(`시즈니 랜덤 채팅 서버 실행 중: http://localhost:${PORT}`));
