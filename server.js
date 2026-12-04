'use strict';
// FONIX Game Server: akun + database (SQLite), lobby/room, matchmaking, sinkronisasi real-time (WebSocket)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { DatabaseSync } = require('node:sqlite');
const makeHub = require('./hub');

const PORT = +process.env.PORT || 8080, WEB = __dirname, PUBLIC = ['index.html', 'manifest.json'];
const db = new DatabaseSync(process.env.DB || path.join(__dirname, 'fonix.db'));
db.exec(`CREATE TABLE IF NOT EXISTS accounts(name TEXT PRIMARY KEY COLLATE NOCASE, salt TEXT, hash TEXT, token TEXT, created INTEGER,
  kills INTEGER DEFAULT 0, wins INTEGER DEFAULT 0, matches INTEGER DEFAULT 0, rk INTEGER DEFAULT 0, hn INTEGER DEFAULT 0, rd TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS matches(id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, room TEXT, winner TEXT, players INTEGER);
CREATE TABLE IF NOT EXISTS match_players(match_id INTEGER, name TEXT, kills INTEGER, won INTEGER);`);

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const row = n => db.prepare('SELECT * FROM accounts WHERE name=?').get(n);
const profile = r => r && { name: r.name, level: 1 + Math.floor(r.kills / 10), kills: r.kills, wins: r.wins, matches: r.matches, rk: r.rk, hn: r.hn };
const online = new Map(); // nama akun -> socket
const chatLog = [];
// ---- Lobi bersama: daftar pemain online + room terbuka, dikirim ke semua yang login saat ada perubahan ----
const lobPayload = () => ({
  ps: [...online.values()].map(k => { const rm = k.data.room && hub.rooms.get(k.data.room); return { n: k.user, lv: 1 + Math.floor(row(k.user).kills / 10), s: rm ? (rm.state === 'play' ? 'main' : 'room') : Q.some(q => q.k === k) ? 'cari' : 'lobi' }; }),
  rooms: [...hub.rooms.values()].filter(r => r.state !== 'play' && r.players.size < 8).map(r => { const h = r.players.get(r.host); return { code: r.code, n: r.players.size, host: h ? h.name : '?' }; })
});
let lastLob = '';
setInterval(() => { const p = JSON.stringify(lobPayload()); if (p === lastLob) return; lastLob = p; online.forEach(k => k.send('lob', JSON.parse(p))); }, 1000);

const hub = makeHub({
  onFinish(r, w, ranks) { // simpan hasil match ke database
    const m = db.prepare('INSERT INTO matches(t,room,winner,players) VALUES(?,?,?,?)').run(Date.now(), r.code, w ? w.name : null, r.players.size);
    for (const p of r.players.values()) {
      if (!p.key.startsWith('s:')) continue;
      const nm = p.key.slice(2), won = w === p ? 1 : 0, s = ranks[p.key] || {};
      db.prepare('UPDATE accounts SET kills=kills+?,wins=wins+?,matches=matches+1,rk=?,hn=?,rd=? WHERE name=?').run(p.kills | 0, won, s.rk | 0, s.hn | 0, String(s.rd || ''), nm);
      db.prepare('INSERT INTO match_players VALUES(?,?,?,?)').run(m.lastInsertRowid, nm, p.kills | 0, won);
      const k = online.get(nm); if (k) k.send('prof', profile(row(nm)));
    }
  }
});

// ---- Matchmaking: antrian, mulai bila 8 pemain / >=2 pemain 5 dtk / sendiri 15 dtk (sisa slot diisi bot) ----
const Q = [];
const unq = k => { const i = Q.findIndex(q => q.k === k); if (i >= 0) Q.splice(i, 1); };
const ident = k => { const r = row(k.user); return { name: k.user, uid: 's:' + k.user, rank: { rk: r.rk, hn: r.hn, rd: r.rd } }; };
function matchUp(g) {
  const [h, ...rest] = g;
  h.recv('create', ident(h), r => {
    if (!r || !r.ok) return;
    rest.forEach(o => o.recv('join', Object.assign(ident(o), { code: r.code }), () => {}));
    g.forEach(x => x.send('matched', { n: g.length, code: r.code }));
    h.recv('start');
  });
}
setInterval(() => {
  const now = Date.now();
  Q.forEach(q => q.k.send('mmq', { n: Q.length }));
  while (Q.length) {
    const old = now - Q[0].t;
    if (!(Q.length >= 8 || (Q.length >= 2 && old > 5000) || old > 15000)) break;
    matchUp(Q.splice(0, 8).map(q => q.k));
  }
}, 1000);

// ---- Akun ----
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
function login(k, r, cb) {
  const tok = crypto.randomBytes(24).toString('hex');
  db.prepare('UPDATE accounts SET token=? WHERE name=?').run(sha(tok), r.name);
  const old = online.get(r.name); if (old && old !== k) { unq(old); old.send('kicked', {}); }
  k.user = r.name; online.set(r.name, k);
  cb({ ok: true, token: tok, profile: profile(row(r.name)) });
  k.send('lob', lobPayload()); chatLog.forEach(c => k.send('chat', c));
}
const AUTH = {
  register(k, d, cb) {
    const n = String(d.name || ''), pw = String(d.pass || '');
    if (!/^[A-Za-z0-9_]{3,14}$/.test(n)) return cb({ err: 'Nama 3-14 huruf/angka/_' });
    if (pw.length < 6) return cb({ err: 'Kata sandi minimal 6 karakter' });
    if (row(n)) return cb({ err: 'Nama sudah dipakai' });
    const salt = crypto.randomBytes(16).toString('hex');
    db.prepare('INSERT INTO accounts(name,salt,hash,created) VALUES(?,?,?,?)').run(n, salt, hashPw(pw, salt), Date.now());
    login(k, row(n), cb);
  },
  login(k, d, cb) {
    const r = row(String(d.name || ''));
    if (!r || !crypto.timingSafeEqual(Buffer.from(hashPw(String(d.pass || ''), r.salt)), Buffer.from(r.hash))) return cb({ err: 'Nama atau kata sandi salah' });
    login(k, r, cb);
  },
  resume(k, d, cb) {
    const r = db.prepare('SELECT * FROM accounts WHERE name=? AND token=?').get(String(d.name || ''), sha(String(d.token || '')));
    if (!r) return cb({ err: 'Sesi habis, masuk lagi' });
    login(k, r, cb);
  },
  top(k, d, cb) { cb({ ok: true, list: db.prepare('SELECT name,wins,kills,matches FROM accounts ORDER BY wins DESC,kills DESC LIMIT 10').all().map(r => ({ ...r, level: 1 + Math.floor(r.kills / 10) })) }); }
};

// ---- HTTP (sajikan klien) + WebSocket ----
const MIME = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml' };
const httpSrv = http.createServer((q, s) => {
  let p = decodeURIComponent(q.url.split('?')[0]);
  if (p === '/health') { s.writeHead(200, { 'Content-Type': 'application/json' }); return s.end(JSON.stringify({ ok: 1, online: online.size, queue: Q.length, rooms: hub.rooms.size })); }
  if (p === '/') p = '/index.html';
  if (!PUBLIC.includes(p.slice(1))) { s.writeHead(404); return s.end('404'); }
  const f = path.join(WEB, p);
  fs.readFile(f, (e, b) => { if (e) { s.writeHead(404); return s.end('404'); } s.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }); s.end(b); });
});
const wss = new WebSocketServer({ server: httpSrv, maxPayload: 8192 });
wss.on('connection', ws => {
  const id = 'p' + crypto.randomBytes(5).toString('hex'), tx = o => ws.readyState === 1 && ws.send(JSON.stringify(o));
  const k = hub.mkSock(id, (e, d) => tx({ e, d }));
  k.user = null; let n = 0, t0 = Date.now();
  ws.alive = true;
  tx({ e: 'hello', d: { id } });
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', buf => {
    const now = Date.now(); if (now - t0 > 1000) { t0 = now; n = 0; } if (++n > 200) return; // batas laju pesan
    let m; try { m = JSON.parse(buf); } catch { return; }
    if (!m || typeof m.e !== 'string') return;
    const cb = m.a ? r => tx({ a: m.a, r }) : () => {}, d = m.d && typeof m.d === 'object' ? m.d : {};
    if (AUTH[m.e]) return AUTH[m.e](k, d, cb);
    if (!k.user) return cb({ err: 'Masuk akun dulu' });
    if (m.e === 'chat') { // chat lobi
      const t = String(d.t || '').trim().slice(0, 120), now2 = Date.now();
      if (!t || now2 - (k.ct || 0) < 600) return; k.ct = now2;
      const c = { n: k.user, t }; chatLog.push(c); if (chatLog.length > 30) chatLog.shift(); online.forEach(o => o.send('chat', c)); return;
    }
    if (m.e === 'invite') { // undang pemain lobi ke room kita
      const o = online.get(String(d.to || '')), rm = k.data.room;
      if (!rm) return cb({ err: 'Buat room dulu' }); if (!o || o === k) return cb({ err: 'Pemain tidak online' });
      if (o.data.room) return cb({ err: 'Dia sedang di room' });
      o.send('inv', { from: k.user, code: rm }); return cb({ ok: true });
    }
    if (m.e === 'mm') { // matchmaking
      if (k.data.room) return cb({ err: 'Keluar room dulu' });
      if (Q.some(q => q.k === k)) { unq(k); return cb({ ok: true, q: 0 }); }
      Q.push({ k, t: Date.now() }); return cb({ ok: true, q: 1 });
    }
    if (m.e === 'create' || m.e === 'join') { unq(k); const c = String(d.code || ''); Object.assign(d, ident(k)); if (m.e === 'create') delete d.code; else d.code = c; }
    k.recv(m.e, d, cb);
  });
  ws.on('close', () => { unq(k); k.recv('disconnect'); hub.socks.delete(id); if (k.user && online.get(k.user) === k) online.delete(k.user); });
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); }), 20000);
httpSrv.listen(PORT, () => console.log('FONIX server jalan di http://localhost:' + PORT));
