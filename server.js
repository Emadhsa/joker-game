// لعبة "مين الجوكر؟" — خادم صغير بدون قاعدة بيانات.
// كل الألعاب محفوظة في ذاكرة الخادم وتُحذف بعد 12 ساعة بدون نشاط.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const MIN_PLAYERS = 5;
const MAX_PLAYERS = 30;
const DEFENSE_MS = Number(process.env.DEFENSE_MS) || 60 * 1000;
const ROOM_IDLE_MS = 12 * 60 * 60 * 1000;

const rooms = new Map(); // code -> room

// ---------- أدوات صغيرة ----------
const token = () => crypto.randomBytes(16).toString('hex');
const pid = () => crypto.randomBytes(4).toString('hex');
function newCode() {
  for (let i = 0; i < 1000; i++) {
    const c = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(c)) return c;
  }
  throw new Error('no codes left');
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function cleanName(n) {
  return String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
}
function autoJokers(n) {
  if (n <= 6) return 1;
  if (n <= 9) return 2;
  if (n <= 12) return 3;
  if (n <= 16) return 4;
  return Math.floor(n / 4);
}
const ROLE_AR = { king: 'الملك', queen: 'الملكة', joker: 'جوكر', citizen: 'مواطن' };

// ---------- منطق اللعبة ----------
function createRoom(judgeName) {
  const code = newCode();
  const room = {
    code,
    lastActive: Date.now(),
    judge: { token: token(), name: judgeName },
    players: [],
    phase: 'lobby',
    jokersSetting: 0, // 0 = تلقائي
    defenseSec: 60,
    day: 0,
    nominate: {},
    tie: [],
    accused: null,
    defenseEndsAt: 0,
    verdict: {},
    night: { jokerVotes: {}, protect: null },
    lastProtected: null,
    result: null,
    winner: null,
    log: [],
    clients: new Set(),
    timer: null,
  };
  rooms.set(code, room);
  return room;
}

const alive = (room) => room.players.filter((p) => p.alive);
const byId = (room, id) => room.players.find((p) => p.id === id);
function jokerCount(room) {
  const n = room.players.length;
  const auto = autoJokers(Math.max(n, MIN_PLAYERS));
  const want = room.jokersSetting || auto;
  return Math.max(1, Math.min(want, Math.max(1, n - 3)));
}

function addLog(room, text) {
  room.log.push(text);
  if (room.log.length > 60) room.log.shift();
}

function checkWinner(room) {
  const a = alive(room);
  const king = room.players.find((p) => p.role === 'king');
  const jokers = a.filter((p) => p.role === 'joker').length;
  const others = a.length - jokers;
  if (king && !king.alive) return { side: 'jokers', why: 'قُتل الملك' };
  if (jokers === 0) return { side: 'town', why: 'خرج كل الجوكرية' };
  if (jokers >= others) return { side: 'jokers', why: 'صار عدد الجوكرية مثل عدد الباقين أو أكثر' };
  return null;
}
function endIfWon(room) {
  const w = checkWinner(room);
  if (!w) return false;
  room.winner = w;
  room.phase = 'ended';
  clearTimer(room);
  addLog(room, w.side === 'jokers' ? `فاز الجوكرية: ${w.why}` : `فاز الملك وجماعته: ${w.why}`);
  return true;
}
function clearTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
}
function topVoted(votes) {
  const counts = {};
  for (const t of Object.values(votes)) if (t) counts[t] = (counts[t] || 0) + 1;
  let max = 0;
  for (const c of Object.values(counts)) max = Math.max(max, c);
  if (!max) return [];
  return Object.keys(counts).filter((k) => counts[k] === max);
}
function startDefense(room, accusedId) {
  room.accused = accusedId;
  room.tie = [];
  room.phase = 'defense';
  const ms = process.env.DEFENSE_MS ? DEFENSE_MS : room.defenseSec * 1000;
  room.defenseEndsAt = Date.now() + ms;
  addLog(room, `${byId(room, accusedId).name} متهم، ومعه ${room.defenseSec} ثانية يدافع عن نفسه`);
  clearTimer(room);
  room.timer = setTimeout(() => {
    if (room.phase === 'defense') {
      openVerdict(room);
      broadcast(room);
    }
  }, ms + 300);
}
function openVerdict(room) {
  clearTimer(room);
  room.phase = 'verdict';
  room.verdict = {};
}
function verdictVoters(room) {
  return alive(room).filter((p) => p.id !== room.accused);
}
function closeVerdict(room) {
  const voters = verdictVoters(room);
  const outVotes = voters.filter((p) => room.verdict[p.id] === 'out').length;
  const stayVotes = voters.length - outVotes;
  const acc = byId(room, room.accused);
  const out = outVotes > voters.length / 2;
  room.result = {
    kind: 'verdict',
    name: acc.name,
    out,
    outVotes,
    stayVotes,
    total: voters.length,
    role: out ? acc.role : null,
  };
  if (out) {
    acc.alive = false;
    addLog(room, `${acc.name} طلع من اللعبة بالتصويت (${outVotes} من ${voters.length}) وكان ${ROLE_AR[acc.role]}`);
  } else {
    addLog(room, `${acc.name} بقي في اللعبة (${outVotes} فقط صوّتوا لإخراجه من ${voters.length})`);
  }
  room.accused = null;
  room.phase = 'day_result';
  endIfWon(room);
}
function closeNight(room) {
  const a = alive(room);
  const jokerIds = new Set(a.filter((p) => p.role === 'joker').map((p) => p.id));
  const votes = {};
  for (const [k, v] of Object.entries(room.night.jokerVotes)) if (jokerIds.has(k)) votes[k] = v;
  const top = topVoted(votes);
  const target = top.length ? top[crypto.randomInt(top.length)] : null;
  const queenAlive = a.some((p) => p.role === 'queen');
  const protect = queenAlive ? room.night.protect : null;
  room.lastProtected = protect;
  let killed = null;
  if (target && target !== protect) {
    const t = byId(room, target);
    if (t && t.alive) {
      t.alive = false;
      killed = t;
    }
  }
  room.result = killed
    ? { kind: 'night', killed: killed.name, role: killed.role }
    : { kind: 'night', killed: null };
  addLog(
    room,
    killed ? `في الليل قتل الجوكرية ${killed.name} وكان ${ROLE_AR[killed.role]}` : 'مرّت الليلة ولم يُقتل أحد'
  );
  room.phase = 'dawn';
  room.night = { jokerVotes: {}, protect: null };
  endIfWon(room);
}

// كل الإجراءات. ترجع رسالة خطأ بالعربي أو null.
function act(room, who, a) {
  const isJudge = who.isJudge;
  const me = who.player;
  const P = room.phase;
  const need = (cond, msg) => {
    if (!cond) throw new Error(msg);
  };
  switch (a.type) {
    // ---- اللوبي ----
    case 'ready':
      need(me && P === 'lobby', 'غير متاح');
      me.ready = !!a.value;
      return;
    case 'rename':
      need(me && P === 'lobby', 'غير متاح');
      need(cleanName(a.name), 'اكتب اسمك');
      me.name = cleanName(a.name);
      return;
    case 'kick':
      need(isJudge && P === 'lobby', 'فقط الحَكَم');
      room.players = room.players.filter((p) => p.id !== a.id);
      return;
    case 'setJokers':
      need(isJudge && P === 'lobby', 'فقط الحَكَم');
      room.jokersSetting = Math.max(0, Math.min(10, parseInt(a.value, 10) || 0));
      return;
    case 'setDefense':
      need(isJudge && P === 'lobby', 'فقط الحَكَم');
      room.defenseSec = Math.max(15, Math.min(300, parseInt(a.value, 10) || 60));
      return;
    case 'start': {
      need(isJudge && P === 'lobby', 'فقط الحَكَم');
      const n = room.players.length;
      need(n >= MIN_PLAYERS, `لازم ${MIN_PLAYERS} لاعبين على الأقل`);
      const j = jokerCount(room);
      const roles = ['king', 'queen'];
      for (let i = 0; i < j; i++) roles.push('joker');
      while (roles.length < n) roles.push('citizen');
      shuffle(roles);
      room.players.forEach((p, i) => {
        p.role = roles[i];
        p.alive = true;
        p.ready = false;
      });
      room.day = 1;
      room.phase = 'day';
      room.log = [];
      room.result = null;
      room.winner = null;
      room.lastProtected = null;
      room.night = { jokerVotes: {}, protect: null };
      addLog(room, `بدأت اللعبة: ${n} لاعبين، منهم ${j} جوكر`);
      return;
    }
    // ---- النهار ----
    case 'startDay':
      need(isJudge && P === 'dawn', 'غير متاح');
      room.day++;
      room.phase = 'day';
      return;
    case 'openNominate':
      need(isJudge && P === 'day', 'غير متاح');
      room.phase = 'nominate';
      room.nominate = {};
      room.result = null;
      return;
    case 'nominate':
      need(me && me.alive && P === 'nominate', 'غير متاح');
      need(a.id !== me.id, 'ما تقدر تصوّت على نفسك');
      need(a.id === null || (byId(room, a.id) && byId(room, a.id).alive), 'اختيار غير صحيح');
      room.nominate[me.id] = a.id;
      return;
    case 'closeNominate': {
      need(isJudge && P === 'nominate', 'غير متاح');
      const top = topVoted(room.nominate);
      need(top.length, 'ما أحد صوّت بعد');
      if (top.length === 1) startDefense(room, top[0]);
      else {
        room.tie = top;
        room.phase = 'tie';
      }
      return;
    }
    case 'pickAccused':
      need(isJudge && P === 'tie' && room.tie.includes(a.id), 'غير متاح');
      startDefense(room, a.id);
      return;
    case 'endDefense':
      need(isJudge && P === 'defense', 'غير متاح');
      openVerdict(room);
      return;
    case 'verdict':
      need(me && me.alive && P === 'verdict' && me.id !== room.accused, 'غير متاح');
      need(a.value === 'out' || a.value === 'stay', 'اختيار غير صحيح');
      room.verdict[me.id] = a.value;
      if (verdictVoters(room).every((p) => room.verdict[p.id])) closeVerdict(room);
      return;
    case 'closeVerdict':
      need(isJudge && P === 'verdict', 'غير متاح');
      closeVerdict(room);
      return;
    case 'cancelVote':
      need(isJudge && ['nominate', 'tie', 'defense', 'verdict'].includes(P), 'غير متاح');
      clearTimer(room);
      room.accused = null;
      room.tie = [];
      room.phase = 'day';
      return;
    // ---- الليل ----
    case 'startNight':
      need(isJudge && ['day', 'day_result'].includes(P), 'غير متاح');
      room.phase = 'night';
      room.night = { jokerVotes: {}, protect: null };
      room.result = null;
      return;
    case 'jokerTarget':
      need(me && me.alive && me.role === 'joker' && P === 'night', 'غير متاح');
      need(byId(room, a.id) && byId(room, a.id).alive && byId(room, a.id).role !== 'joker', 'اختيار غير صحيح');
      room.night.jokerVotes[me.id] = a.id;
      return;
    case 'protect':
      need(me && me.alive && me.role === 'queen' && P === 'night', 'غير متاح');
      need(byId(room, a.id) && byId(room, a.id).alive, 'اختيار غير صحيح');
      need(a.id !== room.lastProtected, 'ما تقدرين تحمين نفس الشخص ليلتين ورا بعض');
      room.night.protect = a.id;
      return;
    case 'endNight':
      need(isJudge && P === 'night', 'غير متاح');
      closeNight(room);
      return;
    // ---- النهاية ----
    case 'playAgain':
      need(isJudge && P === 'ended', 'غير متاح');
      room.phase = 'lobby';
      room.players.forEach((p) => {
        p.role = null;
        p.alive = true;
        p.ready = false;
      });
      room.day = 0;
      room.result = null;
      room.winner = null;
      room.log = [];
      return;
    case 'endGame':
      need(isJudge && P !== 'lobby' && P !== 'ended', 'غير متاح');
      clearTimer(room);
      room.winner = { side: 'none', why: 'أنهى الحَكَم اللعبة' };
      room.phase = 'ended';
      return;
    default:
      throw new Error('طلب غير معروف');
  }
}

// ما يشوفه كل شخص (الحَكَم يشوف كل شيء، اللاعب يشوف بطاقته فقط)
function viewFor(room, who) {
  const me = who.player;
  const ended = room.phase === 'ended';
  const canSeeRole = (p) => {
    if (!p.role) return false;
    if (who.isJudge || ended || !p.alive) return true;
    if (!me) return false;
    if (p.id === me.id) return true;
    if (me.role === 'joker' && p.role === 'joker') return true;
    if (me.role === 'queen' && p.role === 'king') return true;
    if (me.role === 'king' && p.role === 'queen') return true;
    return false;
  };
  const players = room.players.map((p) => ({
    id: p.id,
    name: p.name,
    alive: p.alive,
    ready: !!p.ready,
    online: [...room.clients].some((c) => c.playerId === p.id),
    role: canSeeRole(p) ? p.role : null,
  }));
  const v = {
    code: room.code,
    now: Date.now(),
    phase: room.phase,
    day: room.day,
    judgeName: room.judge.name,
    judgeOnline: [...room.clients].some((c) => c.isJudge),
    isJudge: who.isJudge,
    me: me ? { id: me.id, name: me.name, role: me.role, alive: me.alive, ready: !!me.ready } : null,
    players,
    minPlayers: MIN_PLAYERS,
    jokers: jokerCount(room),
    jokersSetting: room.jokersSetting,
    defenseSec: room.defenseSec,
    accused: room.accused,
    defenseEndsAt: room.defenseEndsAt,
    tie: room.tie,
    result: room.result,
    winner: room.winner,
    log: room.log,
    lastProtected: me && me.role === 'queen' ? room.lastProtected : undefined,
  };
  // التصويت على المتهم: الأعداد للجميع، ومن صوّت لمن يظهر للحَكَم
  if (room.phase === 'nominate') {
    const counts = {};
    for (const t of Object.values(room.nominate)) if (t) counts[t] = (counts[t] || 0) + 1;
    v.nominate = {
      counts,
      voted: Object.keys(room.nominate).length,
      total: alive(room).length,
      mine: me ? room.nominate[me.id] || null : null,
      who: who.isJudge ? room.nominate : undefined,
    };
  }
  if (room.phase === 'verdict') {
    const voters = verdictVoters(room);
    v.verdict = {
      voted: voters.filter((p) => room.verdict[p.id]).length,
      total: voters.length,
      mine: me ? room.verdict[me.id] || null : null,
      who: who.isJudge ? room.verdict : undefined,
    };
  }
  if (room.phase === 'night') {
    v.night = {};
    if (who.isJudge) {
      v.night.jokerVotes = room.night.jokerVotes;
      v.night.protect = room.night.protect;
    } else if (me && me.alive && me.role === 'joker') {
      v.night.jokerVotes = room.night.jokerVotes; // الجوكرية يشوفون اختيارات بعض
    } else if (me && me.alive && me.role === 'queen') {
      v.night.protect = room.night.protect;
    }
  }
  return v;
}

function whoFrom(room, tok) {
  if (!tok) return null;
  if (tok === room.judge.token) return { isJudge: true, player: null };
  const p = room.players.find((x) => x.token === tok);
  return p ? { isJudge: false, player: p } : null;
}

function broadcast(room) {
  room.lastActive = Date.now();
  for (const c of room.clients) {
    const who = whoFrom(room, c.token);
    if (!who) {
      c.res.write(`event: kicked\ndata: {}\n\n`);
      c.res.end();
      room.clients.delete(c);
      continue;
    }
    c.res.write(`data: ${JSON.stringify(viewFor(room, who))}\n\n`);
  }
}

// ---------- الخادم ----------
const PUBLIC = path.join(__dirname, 'public');
const INDEX = fs.readFileSync(path.join(PUBLIC, 'index.html'));

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => {
      d += c;
      if (d.length > 10000) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(d || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}
function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p.startsWith('/j/') || p.startsWith('/g/'))) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(INDEX);
    }
    if (req.method === 'GET' && p === '/api/qr') {
      const code = String(url.searchParams.get('code') || '').replace(/\D/g, '').slice(0, 4);
      const svg = await QRCode.toString(`${baseUrl(req)}/j/${code}`, { type: 'svg', margin: 1, width: 320 });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      return res.end(svg);
    }
    if (req.method === 'GET' && p === '/api/room') {
      const room = rooms.get(url.searchParams.get('code'));
      if (!room) return send(res, 404, { error: 'ما في لعبة بهذا الرمز' });
      return send(res, 200, { code: room.code, phase: room.phase, judgeName: room.judge.name, count: room.players.length });
    }
    if (req.method === 'POST' && p === '/api/create') {
      const b = await readBody(req);
      const name = cleanName(b.name) || 'الحَكَم';
      const room = createRoom(name);
      return send(res, 200, { code: room.code, token: room.judge.token });
    }
    if (req.method === 'POST' && p === '/api/join') {
      const b = await readBody(req);
      const room = rooms.get(String(b.code || ''));
      if (!room) return send(res, 404, { error: 'ما في لعبة بهذا الرمز' });
      const name = cleanName(b.name);
      if (!name) return send(res, 400, { error: 'اكتب اسمك' });
      if (room.phase !== 'lobby') return send(res, 400, { error: 'اللعبة بدأت، انتظر الجولة الجاية' });
      if (room.players.length >= MAX_PLAYERS) return send(res, 400, { error: 'اللعبة ممتلئة' });
      if (room.players.some((x) => x.name === name)) return send(res, 400, { error: 'هذا الاسم مستخدم، اختر اسم ثاني' });
      const player = { id: pid(), token: token(), name, role: null, alive: true, ready: false };
      room.players.push(player);
      broadcast(room);
      return send(res, 200, { code: room.code, token: player.token });
    }
    if (req.method === 'GET' && p === '/api/state') {
      const room = rooms.get(url.searchParams.get('code'));
      const who = room && whoFrom(room, url.searchParams.get('token'));
      if (!who) return send(res, 404, { error: 'gone' });
      return send(res, 200, viewFor(room, who));
    }
    if (req.method === 'GET' && p === '/api/events') {
      const room = rooms.get(url.searchParams.get('code'));
      const tok = url.searchParams.get('token');
      const who = room && whoFrom(room, tok);
      if (!who) return send(res, 404, { error: 'gone' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      const client = { res, token: tok, isJudge: who.isJudge, playerId: who.player && who.player.id };
      room.clients.add(client);
      broadcast(room);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => {
        clearInterval(ping);
        room.clients.delete(client);
        broadcast(room);
      });
      return;
    }
    if (req.method === 'POST' && p === '/api/action') {
      const b = await readBody(req);
      const room = rooms.get(String(b.code || ''));
      const who = room && whoFrom(room, b.token);
      if (!who) return send(res, 404, { error: 'انتهت الجلسة' });
      try {
        act(room, who, b.action || {});
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
      broadcast(room);
      return send(res, 200, { ok: true });
    }
    res.writeHead(404);
    res.end('Not found');
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'خطأ في الخادم' });
  }
});

// تنظيف الألعاب القديمة
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.lastActive > ROOM_IDLE_MS && room.clients.size === 0) {
      clearTimer(room);
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000).unref();

if (require.main === module) server.listen(PORT, () => console.log(`Game running on http://localhost:${PORT}`));
module.exports = { server, rooms, autoJokers };
