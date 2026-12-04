'use strict';
// Logika room, sinkronisasi & tembakan: diambil dari game, dijalankan di server sungguhan.
module.exports = function (hooks) {
hooks = hooks || {};
 // dibungkus supaya nama fungsinya (shoot, damage, dll) tidak menimpa fungsi game
const SLOTS = 8;
const DMG = { 0: [22, 1], 1: [14, 2] }, DEF = [20, 1]; // nomor senjata -> [damage, jumlah peluru]; senjata lain pakai DEF

const ranks={};
const socks=new Map();let connFn;
const io={on(e,f){connFn=f},to(t){const ex=[],o={except(i){ex.push(i);return o},emit(e,d){socks.forEach(k=>{if((k.id===t||k.rm===t)&&!ex.includes(k.id))k.send(e,d)})}};return o}};
function mkSock(id,send){const h={},k={id,data:{},rm:null,on(e,f){h[e]=f},join(x){k.rm=x},leave(){k.rm=null},send,recv(e,d,a){h[e]&&h[e](d,a)}};socks.set(id,k);connFn(k);return k}
function rankOf(p) {
  let s = ranks[p.key];
  if (!s) s = ranks[p.key] = { rk: Math.max(0, Math.min(2, p.seed.rk | 0)), hn: p.seed.hn | 0, rd: p.today };
  if (s.rd !== p.today) { s.rk = Math.min(s.rk, 1); s.rd = p.today; }
  return s;
}
function rankWin(p) {
  const s = rankOf(p);
  if (s.rk < 2) { s.rk++; if (s.rk === 2) s.hn++; }
  return s;
}

// ---- Room ----
const rooms = new Map();
const newCode = () => { let c; do { c = Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.random() * 32 | 0]).join(''); } while (rooms.has(c)); return c; };
const num3 = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);
const lobby = r => io.to(r.code).emit('lobby', { code: r.code, host: r.host, max: SLOTS, players: [...r.players.values()].map(p => ({ id: p.id, name: p.name })) });

function addPlayer(s, r, d) {
  const p = {
    id: s.id, name: String(d.name || 'Tamu').slice(0, 14), key: String(d.uid || s.id).slice(0, 40),
    today: String(d.today || '').slice(0, 12), seed: d.rank || {},
    x: 0, y: 0, z: 0, ry: 0, hp: 100, alive: false, kills: 0, t: Date.now(), ls: 0, bw: 0, bc: 0
  };
  r.players.set(s.id, p); s.join(r.code); s.data.room = r.code;
  return p;
}

function damage(r, v, d, by) {
  if (r.state !== 'play' || !v.alive) return;
  v.hp = Math.max(0, v.hp - d);
  io.to(v.id).emit('hp', { hp: v.hp });
  io.to(r.code).except(v.id).emit('hit', { id: v.id });
  if (v.hp > 0) return;
  v.alive = false;
  if (by) by.kills++;
  io.to(r.code).emit('kill', { by: by ? by.name : 'Bot', to: v.name, id: v.id });
  io.to(v.id).emit('dead');
  check(r);
}

function check(r) {
  if (r.state !== 'play') return;
  const all = [...r.players.values()], alive = all.filter(p => p.alive);
  if (all.length >= 2 ? alive.length <= 1 : alive.length === 0) finish(r, all.length >= 2 ? alive[0] : null);
}

function finish(r, w) {
  r.state = 'over';
  if (w) io.to(w.id).emit('rank', rankWin(w));
  io.to(r.code).emit('over', { win: w ? w.id : null, name: w ? w.name : null });
  hooks.onFinish && hooks.onFinish(r, w, ranks);
}

// Tembakan dihitung server: sinar dari moncong ke target, dicek ke tiap pemain hidup (silinder r=.55, tinggi 1.8)
function shoot(r, sh, d) {
  const now = Date.now();
  if (!num3(d.m) || !num3(d.t) || now - sh.ls < 70) return;
  if (Math.hypot(d.m[0] - sh.x, d.m[2] - sh.z) > 6) return; // moncong harus dekat posisi penembak
  sh.ls = now;
  const [dmg, pel] = DMG[d.w] || DEF;
  io.to(r.code).except(sh.id).emit('sh', { id: sh.id, m: d.m, t: d.t, w: pel > 1 ? 1 : 0 });
  const foes = [...r.players.values()].filter(p => p.alive && p !== sh);
  for (let i = 0; i < pel; i++) {
    const sp = pel > 1 ? .8 : 0, j = () => (Math.random() * 2 - 1) * sp;
    const v = [d.t[0] + j() - d.m[0], d.t[1] + j() - d.m[1], d.t[2] + j() - d.m[2]], L = Math.hypot(...v) || 1;
    scan: for (let s = 0; s < 110; s += .3) {
      const x = d.m[0] + v[0] / L * s, y = d.m[1] + v[1] / L * s, z = d.m[2] + v[2] / L * s;
      for (const f of foes) if (Math.hypot(f.x - x, f.z - z) < .55 && y >= f.y && y <= f.y + 1.8) { damage(r, f, dmg, sh); break scan; }
    }
  }
}

function leave(s) {
  const r = rooms.get(s.data.room); if (!r) return;
  r.players.delete(s.id); s.leave(r.code); delete s.data.room;
  if (!r.players.size) return void rooms.delete(r.code);
  if (r.host === s.id) r.host = r.players.keys().next().value;
  if (r.state === 'play') check(r);
  lobby(r);
}

io.on('connection', s => {
  const enter = (r, d, cb) => { const p = addPlayer(s, r, d); lobby(r); cb && cb({ ok: true, code: r.code, rank: rankOf(p) }); };
  s.on('create', (d, cb) => { leave(s); const r = { code: (d && d.code) || newCode(), host: s.id, state: 'lobby', players: new Map() }; rooms.set(r.code, r); enter(r, d || {}, cb); });
  s.on('join', (d, cb) => {
    d = d || {}; const r = rooms.get(String(d.code || '').toUpperCase());
    if (!r) return cb && cb({ err: 'Kode room tidak ditemukan' });
    if (r.players.size >= SLOTS) return cb && cb({ err: 'Room penuh' });
    leave(s); if (r.state === 'over') r.state = 'lobby'; enter(r, d, cb);
    if (r.state === 'play') { const p = r.players.get(s.id), g = Math.random() * 6.28; p.hp = 100; p.alive = true; p.kills = 0; p.med = 3; p.mt = 0; p.x = Math.cos(g) * 12; p.z = Math.sin(g) * 12; p.y = 0; s.send('start', { bots: Math.max(0, SLOTS - r.players.size), spawns: { [s.id]: [p.x, p.z] } }); } // masuk di tengah game
  });
  s.on('start', () => {
    const r = rooms.get(s.data.room); if (!r || r.host !== s.id || r.state === 'play') return;
    r.state = 'play'; const ps = [...r.players.values()], spawns = {};
    ps.forEach((p, i) => { const a = i / ps.length * Math.PI * 2; p.hp = 100; p.alive = true; p.kills = 0; p.med = 3; p.mt = 0; p.x = Math.cos(a) * 12; p.z = Math.sin(a) * 12; p.y = 0; p.vi = -1; p.vs = -1; spawns[p.id] = [p.x, p.z]; });
    io.to(r.code).emit('start', { bots: SLOTS - ps.length, spawns }); // slot kosong diisi bot
  });
  s.on('enter', d => { // naik kendaraan: yang naik duluan jadi pengemudi (kursi 0), berikutnya penumpang
    const r = rooms.get(s.data.room), p = r && r.players.get(s.id); if (!p || r.state !== 'play' || !p.alive || !d) return;
    const vi = d.vi | 0, cap = Math.max(1, Math.min(4, d.cap | 0)), used = [...r.players.values()].filter(q => q !== p && q.alive && q.vi === vi).map(q => q.vs);
    let seat = -1; for (let i = 0; i < cap; i++) if (!used.includes(i)) { seat = i; break; }
    if (seat < 0) { p.vi = -1; p.vs = -1; return s.send('seat', { vi: -1 }); }
    p.vi = vi; p.vs = seat; s.send('seat', { vi, vs: seat });
  });
  s.on('exitv', () => { const r = rooms.get(s.data.room), p = r && r.players.get(s.id); if (p) { p.vi = -1; p.vs = -1; } });
  s.on('st', d => {
    const r = rooms.get(s.data.room), p = r && r.players.get(s.id);
    if (!p || r.state !== 'play' || !p.alive || !d || !Number.isFinite(d.x + d.y + d.z)) return;
    const now = Date.now(), lim = Math.max(.3, (now - p.t) / 1000) * 60 + 2, dx = d.x - p.x, dz = d.z - p.z, L = Math.hypot(dx, dz), k = L > lim ? lim / L : 1;
    p.t = now; p.x += dx * k; p.z += dz * k; p.y = Math.max(0, Math.min(60, d.y)); p.ry = Number(d.ry) || 0; p.w = d.w | 0; p.es = d.es | 0; p.er = Number.isFinite(d.er) ? d.er | 0 : -1;
    const o = Math.hypot(p.x, p.z); if (o > 172) { p.x *= 172 / o; p.z *= 172 / o; }
  });
  s.on('heal', () => {
    const r = rooms.get(s.data.room), p = r && r.players.get(s.id), now = Date.now();
    if (!p || !p.alive || r.state !== 'play' || p.hp >= 100 || now - p.mt < 2400) return;
    p.mt = now; p.hp = Math.min(100, p.hp + 40);
    io.to(p.id).emit('hp', { hp: p.hp }); io.to(p.id).emit('med', { n: p.med });
  });
  s.on('gw', d => { // gloo wall yang dilempar pemain diteruskan ke pemain lain di room
    const r = rooms.get(s.data.room), p = r && r.players.get(s.id), now = Date.now();
    if (!p || !p.alive || r.state !== 'play' || !d || !Number.isFinite(d.x + d.z + d.r) || now - (p.gt || 0) < 80) return;
    p.gt = now; io.to(r.code).except(s.id).emit('gw', { x: d.x, z: d.z, r: d.r, y: Number(d.y) || 0, s: Number.isInteger(d.s) ? d.s : -1 });
  });
  s.on('shoot', d => { const r = rooms.get(s.data.room), p = r && r.players.get(s.id); if (p && p.alive && r.state === 'play' && d) shoot(r, p, d); });
  s.on('bot', d => { // damage dari bot (bot jalan di klien); server batasi besar & frekuensinya
    const r = rooms.get(s.data.room), p = r && r.players.get(s.id), now = Date.now();
    if (!p || !d) return;
    if (now - p.bw > 1000) { p.bw = now; p.bc = 0; }
    if (++p.bc > 12) return;
    damage(r, p, Math.min(5, Math.max(0, Number(d.d) || 0)), null);
  });
  s.on('solowin', () => { const r = rooms.get(s.data.room), p = r && r.players.get(s.id); if (r && r.state === 'play' && r.players.size === 1 && p.alive) finish(r, p); });
  s.on('again', () => { const r = rooms.get(s.data.room); if (r && r.state === 'over') { r.state = 'lobby'; lobby(r); } });
  s.on('leave', () => leave(s));
  s.on('disconnect', () => leave(s));
});

setInterval(() => { // snapshot posisi pemain hidup 10x/detik
  for (const r of rooms.values()) if (r.state === 'play') {
    const al = [...r.players.values()].filter(p => p.alive), by = {};
    al.forEach(p => { if (p.vi >= 0) (by[p.vi] = by[p.vi] || []).push(p); });
    for (const k in by) { const g = by[k]; if (!g.some(p => p.vs === 0)) { g.sort((a, b) => a.vs - b.vs); g[0].vs = 0; } } // pengemudi turun: penumpang kursi terdepan jadi pengemudi
    io.to(r.code).emit('ps', al.map(p => [p.id, p.name, +p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2), +p.ry.toFixed(2), p.w | 0, p.es | 0, p.er === undefined ? -1 : p.er, p.vi >= 0 ? p.vi : -1, p.vi >= 0 ? p.vs : -1]));
  }
}, 100);



return { mkSock, socks, rooms, ranks };
};
