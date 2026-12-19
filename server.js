/* =====================================================================
   Kinesiology 2 · Bone Lab Arcade — LIVE ROOM SERVER
   Zero dependencies. Needs Node 18+.  Run:  node server.js
   - serves the game from ./public
   - keeps live rooms in memory (teams, players, scores)
   - pushes updates to every phone with Server-Sent Events (SSE)
   ===================================================================== */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MAX_ROOMS = 300, MAX_PLAYERS = 80, MAX_TEAMS = 8;
const ROOM_IDLE_MS = 6 * 3600 * 1000;
const COUNTDOWN_MS = 6000;      // from "Start" to the first game second
const GRACE_MS = 3500;          // scores are still accepted this long after the end
const GAMES = ['runner', 'maze', 'defender', 'tower', 'xray', 'clash'];
const MINUTES = [3, 5, 10, 15, 20, 30];
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const rooms = new Map();
const now = () => Date.now();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const rid = n => crypto.randomBytes(n).toString('hex');

function newCode() {
  for (;;) {
    let c = ''; for (let i = 0; i < 5; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

/* ------------------------------------------------------------ rooms */
function makeRoom(minutes, teamMode) {
  const code = newCode();
  const room = {
    code, hostKey: rid(12), created: now(), touched: now(), phase: 'lobby', minutes, teamMode,
    startsAt: 0, endsAt: 0, teams: [], players: new Map(), clients: new Set(), hostPid: null,
    flushTimer: null, endTimer: null, v: 0
  };
  rooms.set(code, room);
  return room;
}

function snapshot(room) {
  return {
    code: room.code, phase: room.phase, minutes: room.minutes, teamMode: room.teamMode,
    now: now(), startsAt: room.startsAt, endsAt: room.endsAt, hostPid: room.hostPid, v: ++room.v,
    teams: room.teams.map(t => ({ id: t.id, name: t.name, ci: t.ci })),
    players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, team: p.teamId, score: p.score, per: p.per, a: p.answered, c: p.correct, b: p.best,
      on: (p.conn > 0 || now() - p.lastSeen < 4500) ? 1 : 0, r: p.ready ? 1 : 0, g: p.game, h: p.host ? 1 : 0, s: p.spectator ? 1 : 0
    }))
  };
}

function sendAll(room, event, data) {
  const msg = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const c of room.clients) { try { c.res.write(msg); } catch (e) { /* closed */ } }
}
function flush(room) {
  clearTimeout(room.flushTimer); room.flushTimer = null;
  if (!room.clients.size) return;
  sendAll(room, 'snap', snapshot(room));
}
function schedule(room, delay = 350) {   // coalesce bursts of score updates
  if (room.flushTimer) return;
  room.flushTimer = setTimeout(() => flush(room), delay);
}
function touch(room) { room.touched = now(); }

function pruneTeams(room) {
  if (room.phase !== 'lobby') return;
  room.teams = room.teams.filter(t => [...room.players.values()].some(p => p.teamId === t.id));
}
function pickColor(room) {
  const used = room.teams.map(t => t.ci);
  for (let i = 0; i < MAX_TEAMS; i++) if (!used.includes(i)) return i;
  return 0;
}
function addTeam(room, name) {
  name = clean(name, 22);
  if (!name) return { err: 'Please type a team name.' };
  const ex = room.teams.find(t => t.name.toLowerCase() === name.toLowerCase());
  if (ex) return { team: ex, existing: true };
  if (room.teams.length >= MAX_TEAMS) return { err: 'This room already has ' + MAX_TEAMS + ' teams. Join one of them.' };
  const team = { id: 't' + rid(3), name, ci: pickColor(room) };
  room.teams.push(team);
  return { team };
}
function uniqueName(room, name) {
  const taken = new Set([...room.players.values()].map(p => p.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; i < 99; i++) { const n = (name.slice(0, 16) + ' ' + i); if (!taken.has(n.toLowerCase())) return n; }
  return name + ' ' + rid(1);
}
function blankPer() { const o = {}; GAMES.forEach(g => { o[g] = 0; }); return o; }
function resetScores(room) {
  room.players.forEach(p => { p.score = 0; p.per = blankPer(); p.answered = 0; p.correct = 0; p.best = 0; p.ready = false; p.lastScoreAt = 0; });
}
function finish(room) {
  clearTimeout(room.endTimer); room.endTimer = null;
  if (room.phase !== 'playing') return;
  room.phase = 'ended'; flush(room);
}
function ensureHost(room) {
  const h = room.players.get(room.hostPid);
  if (h && (h.conn > 0 || now() - h.lastSeen < 90000)) return;
  const next = [...room.players.values()].find(p => p.conn > 0 && !p.spectator) || [...room.players.values()].find(p => p.conn > 0);
  if (next && next !== h) { if (h) h.host = false; next.host = true; room.hostPid = next.id; schedule(room, 50); }
}

/* ------------------------------------------------------------ http helpers */
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
const fail = (res, code, msg) => send(res, code, { ok: false, error: msg });
function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const b = [];
    req.on('data', c => { n += c.length; if (n > 16384) { reject(new Error('Request too large')); req.destroy(); } else b.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(b).toString() || '{}')); } catch (e) { reject(new Error('Bad request')); } });
    req.on('error', reject);
  });
}
function getRoom(code) { return rooms.get(String(code || '').toUpperCase().trim()); }
function auth(room, body) {
  const p = room && room.players.get(String(body.pid || ''));
  return p && p.token === String(body.token || '') ? p : null;
}

/* ------------------------------------------------------------ API */
async function api(req, res, u) {
  const route = u.pathname;
  if (route === '/api/ping') return send(res, 200, { ok: true, now: now(), rooms: rooms.size });

  if (route === '/api/room' && req.method === 'GET') {
    const room = getRoom(u.searchParams.get('code'));
    if (!room) return fail(res, 404, 'Room not found. Check the code and try again.');
    return send(res, 200, {
      ok: true, code: room.code, phase: room.phase, minutes: room.minutes, teamMode: room.teamMode,
      players: room.players.size, teams: room.teams.map(t => ({ id: t.id, name: t.name, ci: t.ci, n: [...room.players.values()].filter(p => p.teamId === t.id).length }))
    });
  }

  if (route === '/api/events' && req.method === 'GET') {
    const room = getRoom(u.searchParams.get('code'));
    const p = auth(room, { pid: u.searchParams.get('pid'), token: u.searchParams.get('token') });
    if (!room || !p) return fail(res, 404, 'Session not found');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const client = { res, pid: p.id };
    room.clients.add(client); p.conn++; p.lastSeen = now(); touch(room);
    res.write('event: snap\ndata: ' + JSON.stringify(snapshot(room)) + '\n\n');
    schedule(room, 80);
    req.on('close', () => {
      room.clients.delete(client); p.conn = Math.max(0, p.conn - 1); p.lastSeen = now();
      setTimeout(() => schedule(room, 50), 4800);
    });
    return;
  }

  if (req.method !== 'POST') return fail(res, 405, 'Method not allowed');
  let body; try { body = await readBody(req); } catch (e) { return fail(res, 400, e.message); }

  if (route === '/api/rooms') {
    if (rooms.size >= MAX_ROOMS) return fail(res, 503, 'The server is full right now. Try again later.');
    const minutes = MINUTES.includes(+body.minutes) ? +body.minutes : 10;
    const room = makeRoom(minutes, body.teamMode === 'avg' ? 'avg' : 'sum');
    return send(res, 200, { ok: true, code: room.code, hostKey: room.hostKey });
  }

  const room = getRoom(body.code);
  if (!room) return fail(res, 404, 'Room not found. It may have been closed.');
  touch(room);

  if (route === '/api/join') {
    let p = auth(room, body);
    if (p) { p.lastSeen = now(); return send(res, 200, { ok: true, pid: p.id, token: p.token, host: p.host, snap: snapshot(room) }); }
    if (body.pid) return fail(res, 410, 'Your session in this room has ended. Join again.');
    if (room.players.size >= MAX_PLAYERS) return fail(res, 403, 'This room is full.');
    const name = clean(body.name, 18);
    if (!name) return fail(res, 400, 'Please type your name.');
    const isHostKey = body.hostKey && body.hostKey === room.hostKey;
    const spectator = !!(body.spectator && isHostKey);
    let team = null, existing = false;
    if (!spectator) {
      if (body.teamId) team = room.teams.find(t => t.id === body.teamId);
      else if (body.newTeam) { const r = addTeam(room, body.newTeam); if (r.err) return fail(res, 400, r.err); team = r.team; existing = !!r.existing; }
      if (!team) return fail(res, 400, 'Pick a team or create one.');
    }
    p = {
      id: 'p' + rid(3), token: rid(12), name: uniqueName(room, name), teamId: team ? team.id : null, score: 0, per: blankPer(), answered: 0, correct: 0, best: 0,
      ready: false, game: 'runner', spectator, host: false, conn: 0, lastSeen: now(), lastScoreAt: 0, joinedAt: now()
    };
    room.players.set(p.id, p);
    if (isHostKey) { const old = room.players.get(room.hostPid); if (old) old.host = false; p.host = true; room.hostPid = p.id; }
    else if (!room.hostPid) { p.host = true; room.hostPid = p.id; }
    flush(room);
    return send(res, 200, { ok: true, pid: p.id, token: p.token, host: p.host, existingTeam: existing, snap: snapshot(room) });
  }

  const me = auth(room, body);
  if (!me) return fail(res, 410, 'Your session in this room has ended. Join again.');
  me.lastSeen = now();

  if (route === '/api/team') {
    if (room.phase !== 'lobby') return fail(res, 409, 'Teams are locked while a match is running.');
    if (me.spectator) return fail(res, 409, 'Spectators do not have a team.');
    let team = null, existing = false;
    if (body.teamId) team = room.teams.find(t => t.id === body.teamId);
    else if (body.newTeam) { const r = addTeam(room, body.newTeam); if (r.err) return fail(res, 400, r.err); team = r.team; existing = !!r.existing; }
    if (!team) return fail(res, 400, 'Pick a team or create one.');
    me.teamId = team.id; pruneTeams(room); flush(room);
    return send(res, 200, { ok: true, existingTeam: existing });
  }

  if (route === '/api/ready') {
    if (room.phase === 'lobby') { me.ready = !!body.ready; if (GAMES.includes(body.game)) me.game = body.game; schedule(room, 120); }
    return send(res, 200, { ok: true });
  }

  if (route === '/api/score') {
    const t = now();
    if (room.phase !== 'playing' || t < room.startsAt - 800 || t > room.endsAt + GRACE_MS || me.spectator) return send(res, 200, { ok: true, ignored: true });
    const st = body.state || {};
    const per = blankPer(); let total = 0;
    GAMES.forEach(g => { const v = Math.round(Number(st.per && st.per[g]) || 0); per[g] = clamp(v, -2000, 50000); total += per[g]; });
    const dt = Math.max(1, (t - (me.lastScoreAt || room.startsAt || t - 1000)) / 1000);
    const maxGain = 400 + 50 * dt;                       // generous: real play is a few points per second
    const elapsed = Math.max(0, (Math.min(t, room.endsAt + GRACE_MS) - room.startsAt) / 1000);
    total = clamp(total, 0, Math.min(me.score + maxGain, 600 + 45 * elapsed));
    me.score = Math.round(total); me.per = per; me.lastScoreAt = t;
    me.answered = clamp(Math.round(+st.a || 0), 0, 9999); me.correct = clamp(Math.round(+st.c || 0), 0, me.answered); me.best = clamp(Math.round(+st.b || 0), 0, me.correct);
    schedule(room, t > room.endsAt ? 60 : 350);
    return send(res, 200, { ok: true });
  }

  if (route === '/api/leave') {
    if (room.phase === 'lobby') room.players.delete(me.id); else { me.conn = 0; me.lastSeen = 0; }
    if (room.hostPid === me.id) { room.hostPid = null; ensureHostNow(room); }
    pruneTeams(room); flush(room);
    return send(res, 200, { ok: true });
  }

  if (route === '/api/host') {
    if (!me.host) return fail(res, 403, 'Only the host can do that.');
    const act = body.action;
    if (act === 'settings') {
      if (room.phase !== 'lobby') return fail(res, 409, 'Settings are locked after the match starts.');
      if (MINUTES.includes(+body.minutes)) room.minutes = +body.minutes;
      if (body.teamMode === 'sum' || body.teamMode === 'avg') room.teamMode = body.teamMode;
      flush(room); return send(res, 200, { ok: true });
    }
    if (act === 'start') {
      if (room.phase !== 'lobby') return fail(res, 409, 'The match already started.');
      const players = [...room.players.values()].filter(p => !p.spectator && p.teamId);
      if (!players.length) return fail(res, 409, 'At least one player with a team is needed.');
      room.phase = 'playing'; room.startsAt = now() + COUNTDOWN_MS; room.endsAt = room.startsAt + room.minutes * 60000;
      resetScoresOnly(room);
      clearTimeout(room.endTimer); room.endTimer = setTimeout(() => finish(room), room.endsAt - now() + GRACE_MS);
      flush(room); return send(res, 200, { ok: true });
    }
    if (act === 'end') {
      if (room.phase !== 'playing') return fail(res, 409, 'No match is running.');
      room.endsAt = Math.min(room.endsAt, now() + 300);
      clearTimeout(room.endTimer); room.endTimer = setTimeout(() => finish(room), 300 + GRACE_MS);
      flush(room); return send(res, 200, { ok: true });
    }
    if (act === 'again') {
      if (room.phase === 'playing') return fail(res, 409, 'End the match first.');
      clearTimeout(room.endTimer); room.phase = 'lobby'; room.startsAt = room.endsAt = 0; resetScores(room);
      flush(room); return send(res, 200, { ok: true });
    }
    if (act === 'kick') {
      const v = room.players.get(String(body.target || ''));
      if (!v || v.id === me.id) return fail(res, 400, 'Cannot remove that player.');
      for (const c of [...room.clients]) if (c.pid === v.id) { try { c.res.write('event: kicked\ndata: {}\n\n'); c.res.end(); } catch (e) { /* closed */ } room.clients.delete(c); }
      room.players.delete(v.id); pruneTeams(room); flush(room); return send(res, 200, { ok: true });
    }
    if (act === 'close') {
      sendAll(room, 'closed', {}); for (const c of room.clients) { try { c.res.end(); } catch (e) { /* closed */ } }
      clearTimeout(room.endTimer); clearTimeout(room.flushTimer); rooms.delete(room.code);
      return send(res, 200, { ok: true });
    }
    return fail(res, 400, 'Unknown action');
  }

  return fail(res, 404, 'Not found');
}
function resetScoresOnly(room) {
  room.players.forEach(p => { p.score = 0; p.per = blankPer(); p.answered = 0; p.correct = 0; p.best = 0; p.lastScoreAt = 0; });
}
function ensureHostNow(room) {
  const next = [...room.players.values()].find(p => !p.spectator && p.conn > 0) || [...room.players.values()][0];
  if (next) { next.host = true; room.hostPid = next.id; }
}

/* ------------------------------------------------------------ static files */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const gzCache = new Map();
// Flat mode: if there is no public/ folder, serve the index.html that sits next to server.js
// (handy when files are uploaded from a phone, where folders cannot be uploaded). Nothing else is exposed.
const FLAT = !fs.existsSync(path.join(PUBLIC, 'index.html')) && fs.existsSync(path.join(__dirname, 'index.html'));
function serveStatic(req, res, pathname) {
  if (pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  let rel = decodeURIComponent(pathname); if (rel.endsWith('/')) rel += 'index.html'; if (rel === '') rel = '/index.html';
  if (FLAT && rel !== '/index.html') { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
  const file = FLAT ? path.join(__dirname, 'index.html') : path.normalize(path.join(PUBLIC, rel));
  if (!FLAT && !file.startsWith(PUBLIC + path.sep) && file !== PUBLIC) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    const ext = path.extname(file).toLowerCase();
    const headers = { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600' };
    const wantsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '') && /^(\.html|\.js|\.css|\.json|\.svg)$/.test(ext);
    fs.readFile(file, (e2, buf) => {
      if (e2) { res.writeHead(500); return res.end('Error'); }
      if (wantsGzip) {
        const key = file + ':' + st.mtimeMs; let gz = gzCache.get(key);
        if (!gz) { gz = zlib.gzipSync(buf, { level: 9 }); gzCache.set(key, gz); }
        headers['Content-Encoding'] = 'gzip'; headers['Vary'] = 'Accept-Encoding'; res.writeHead(200, headers); return res.end(gz);
      }
      res.writeHead(200, headers); res.end(buf);
    });
  });
}

/* ------------------------------------------------------------ boot */
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname.startsWith('/api/')) return await api(req, res, u);
    return serveStatic(req, res, u.pathname);
  } catch (e) {
    console.error('request error', e && e.message);
    try { if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('Server error'); } catch (_) { /* ignore */ }
  }
});
server.keepAliveTimeout = 65000;

setInterval(() => {                       // keep-alive pings for SSE + housekeeping
  for (const room of rooms.values()) {
    for (const c of room.clients) { try { c.res.write(': ka\n\n'); } catch (e) { /* closed */ } }
    if (room.phase === 'lobby' || room.phase === 'ended') ensureHost(room);
    if (now() - room.touched > ROOM_IDLE_MS && !room.clients.size) { clearTimeout(room.endTimer); rooms.delete(room.code); }
  }
}, 15000).unref();

process.on('uncaughtException', e => console.error('uncaught', e));
process.on('unhandledRejection', e => console.error('unhandled', e));

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('Bone Lab Live server running on port ' + PORT);
    console.log('Open http://localhost:' + PORT + ' on this computer.');
    try {
      const nets = require('os').networkInterfaces();
      Object.values(nets).flat().filter(n => n && n.family === 'IPv4' && !n.internal).forEach(n => console.log('Same Wi-Fi phones can use http://' + n.address + ':' + PORT));
    } catch (e) { /* ignore */ }
  });
}
module.exports = { server, rooms };
