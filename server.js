// لعبة "مين الجوكر؟" — خادم صغير بدون قاعدة بيانات.
// كل الألعاب محفوظة في ذاكرة الخادم وتُحذف بعد 12 ساعة بدون نشاط.
// رسائل اللاعبين تُرسل كمفاتيح حتى يعرضها كل جهاز بلغته.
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
const DEMO_PLAYERS = 6;
const DEMO_DEFENSE_SEC = 8;
const DEMO_BOT_KEYS = ['bot_noura', 'bot_fahad', 'bot_layla', 'bot_yousef', 'bot_sara', 'bot_khalid'];
const DEMO_ROLE_CHOICES = ['random', 'king', 'queen', 'joker', 'citizen', 'judge'];
const DEMO_PLAYER_ROLES = ['king', 'queen', 'joker', 'citizen'];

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

function fail(code, extra) {
  const err = new Error(code);
  err.code = code;
  err.extra = extra || {};
  throw err;
}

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
    night: { jokerVotes: {}, protect: null, kingCheck: null },
    lastProtected: null,
    kingChecks: [],
    result: null,
    winner: null,
    log: [],
    clients: new Set(),
    timer: null,
    demo: false,
    autoJudge: false,
    demoWantedRole: null,
    demoHumanId: null,
    demoFocus: null,
    demoTimer: null,
  };
  rooms.set(code, room);
  return room;
}

function demoDelay(kind) {
  const raw = kind === 'bot' ? process.env.DEMO_BOT_MS : process.env.DEMO_JUDGE_MS;
  if (raw === undefined || raw === '') return kind === 'bot' ? 450 : 1400;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, n) : kind === 'bot' ? 450 : 1400;
}
function demoInstant() {
  return demoDelay('bot') <= 0 && demoDelay('judge') <= 0;
}
function makePlayer(name, bot) {
  return { id: pid(), token: token(), name, role: null, alive: true, ready: !!bot, bot: !!bot };
}
function createDemoRoom(opts) {
  let wanted = String((opts && opts.role) || 'random');
  if (!DEMO_ROLE_CHOICES.includes(wanted)) wanted = 'random';
  const asJudge = wanted === 'judge';
  let assigned = wanted;
  if (wanted === 'random') assigned = DEMO_PLAYER_ROLES[crypto.randomInt(DEMO_PLAYER_ROLES.length)];
  const humanName = cleanName(opts && opts.name) || 'demo_you';
  const room = createRoom(asJudge ? humanName : 'demo_judge');
  room.demo = true;
  room.autoJudge = !asJudge;
  room.demoWantedRole = asJudge ? 'judge' : assigned;
  room.defenseSec = DEMO_DEFENSE_SEC;
  const botCount = asJudge ? DEMO_PLAYERS : DEMO_PLAYERS - 1;
  for (let i = 0; i < botCount; i++) room.players.push(makePlayer(DEMO_BOT_KEYS[i], true));
  if (!asJudge) {
    const human = makePlayer(humanName, false);
    human.ready = true;
    room.players.push(human);
    shuffle(room.players);
    room.demoHumanId = human.id;
  }
  kickDemo(room);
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

function addLog(room, key, params) {
  room.log.push({ key, params: params || {} });
  if (room.log.length > 60) room.log.shift();
}

function checkWinner(room) {
  const a = alive(room);
  const king = room.players.find((p) => p.role === 'king');
  const jokers = a.filter((p) => p.role === 'joker').length;
  const others = a.length - jokers;
  if (king && !king.alive) return { side: 'jokers', why: 'king_killed' };
  if (jokers === 0) return { side: 'town', why: 'all_jokers_out' };
  if (jokers >= others) return { side: 'jokers', why: 'jokers_majority' };
  return null;
}
function endIfWon(room) {
  const w = checkWinner(room);
  if (!w) return false;
  room.winner = w;
  room.phase = 'ended';
  clearTimer(room);
  addLog(room, w.side === 'jokers' ? 'jokers_won' : 'town_won', { why: w.why });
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
  const ms = room.demo ? room.defenseSec * 1000 : process.env.DEFENSE_MS ? DEFENSE_MS : room.defenseSec * 1000;
  room.defenseEndsAt = Date.now() + ms;
  addLog(room, 'accused_defense', { name: byId(room, accusedId).name, sec: room.defenseSec });
  clearTimer(room);
  room.timer = setTimeout(() => {
    if (room.phase === 'defense') {
      openVerdict(room);
      broadcast(room);
      kickDemo(room);
    }
  }, ms + 300);
}
function dealRoles(room) {
  const n = room.players.length;
  const j = jokerCount(room);
  const roles = ['king', 'queen'];
  for (let i = 0; i < j; i++) roles.push('joker');
  while (roles.length < n) roles.push('citizen');
  const human = room.demo && room.demoHumanId ? byId(room, room.demoHumanId) : null;
  if (human && DEMO_PLAYER_ROLES.includes(room.demoWantedRole)) {
    const idx = roles.indexOf(room.demoWantedRole);
    if (idx >= 0) roles.splice(idx, 1);
    shuffle(roles);
    let k = 0;
    for (const p of room.players) {
      p.role = p.id === human.id ? room.demoWantedRole : roles[k++];
      p.alive = true;
      p.ready = false;
    }
  } else {
    shuffle(roles);
    room.players.forEach((p, i) => {
      p.role = roles[i];
      p.alive = true;
      p.ready = false;
    });
  }
  return j;
}
function clearDemoTimer(room) {
  if (room.demoTimer) clearTimeout(room.demoTimer);
  room.demoTimer = null;
}
function botAct(room, player, action) {
  try {
    act(room, { isJudge: false, player }, action);
  } catch {
    /* bots never stall the demo on a rejected action */
  }
}
function judgeAct(room, action) {
  try {
    act(room, { isJudge: true, player: null }, action);
    return true;
  } catch {
    return false;
  }
}
function pickOne(list) {
  return list.length ? list[crypto.randomInt(list.length)] : null;
}
function humanPlayer(room) {
  return room.demoHumanId ? byId(room, room.demoHumanId) : null;
}
function humanBlocking(room) {
  const me = humanPlayer(room);
  if (!me || !me.alive) return false;
  if (room.phase === 'nominate') return !room.nominate[me.id];
  if (room.phase === 'verdict') return me.id !== room.accused && !room.verdict[me.id];
  if (room.phase === 'night') {
    if (me.role === 'joker') return !room.night.jokerVotes[me.id];
    if (me.role === 'queen') return !room.night.protect;
    if (me.role === 'king') return !room.night.kingCheck;
  }
  return false;
}
function botsNeedAct(room) {
  if (!room.demo) return false;
  if (room.phase === 'lobby') return room.players.some((p) => p.bot && !p.ready);
  const bots = room.players.filter((p) => p.bot && p.alive);
  if (room.phase === 'nominate') return bots.some((p) => !room.nominate[p.id]);
  if (room.phase === 'verdict') return bots.some((p) => p.id !== room.accused && !room.verdict[p.id]);
  if (room.phase === 'night') {
    if (bots.some((p) => p.role === 'joker' && !room.night.jokerVotes[p.id])) return true;
    const queen = bots.find((p) => p.role === 'queen');
    if (queen && !room.night.protect) return true;
    const king = bots.find((p) => p.role === 'king');
    if (king && !room.night.kingCheck) return true;
  }
  return false;
}
function judgeCanAdvance(room) {
  if (!room.autoJudge) return false;
  if (humanBlocking(room) || botsNeedAct(room)) return false;
  switch (room.phase) {
    case 'lobby':
    case 'day':
    case 'tie':
    case 'defense':
    case 'day_result':
    case 'dawn':
      return true;
    case 'nominate':
      return Object.keys(room.nominate).length >= alive(room).length;
    case 'verdict':
      return verdictVoters(room).every((p) => room.verdict[p.id]);
    case 'night':
      return true;
    default:
      return false;
  }
}
function runBots(room) {
  if (!room.demo) return;
  if (room.phase === 'lobby') {
    for (const p of room.players) if (p.bot) p.ready = true;
    return;
  }
  const bots = room.players.filter((p) => p.bot && p.alive);
  if (room.phase === 'nominate') {
    if (!room.demoFocus || !byId(room, room.demoFocus) || !byId(room, room.demoFocus).alive) {
      const pool = alive(room);
      room.demoFocus = pool.length ? pickOne(pool).id : null;
    }
    for (const bot of bots) {
      if (room.nominate[bot.id]) continue;
      let target = room.demoFocus;
      if (!target || target === bot.id) {
        const others = alive(room).filter((p) => p.id !== bot.id);
        const pool = bot.role === 'joker' ? others.filter((p) => p.role !== 'joker') : others;
        target = (pickOne(pool.length ? pool : others) || {}).id;
      }
      if (target) botAct(room, bot, { type: 'nominate', id: target });
    }
    return;
  }
  if (room.phase === 'verdict') {
    const acc = byId(room, room.accused);
    for (const bot of bots) {
      if (bot.id === room.accused || room.verdict[bot.id]) continue;
      const value = bot.role === 'joker' && acc && acc.role === 'joker' ? 'stay' : 'out';
      botAct(room, bot, { type: 'verdict', value });
    }
    return;
  }
  if (room.phase === 'night') {
    for (const bot of bots.filter((p) => p.role === 'joker')) {
      if (room.night.jokerVotes[bot.id]) continue;
      const targets = alive(room).filter((p) => p.role !== 'joker');
      const king = targets.find((p) => p.role === 'king');
      const target = king && crypto.randomInt(2) === 0 ? king : pickOne(targets);
      if (target) botAct(room, bot, { type: 'jokerTarget', id: target.id });
    }
    const queen = bots.find((p) => p.role === 'queen');
    if (queen && !room.night.protect) {
      const opts = alive(room).filter((p) => p.id !== room.lastProtected);
      const target = pickOne(opts.length ? opts : alive(room));
      if (target) botAct(room, queen, { type: 'protect', id: target.id });
    }
    const king = bots.find((p) => p.role === 'king');
    if (king && !room.night.kingCheck) {
      const checked = new Set((room.kingChecks || []).map((c) => c.target));
      let opts = alive(room).filter((p) => p.id !== king.id && !checked.has(p.id));
      if (!opts.length) opts = alive(room).filter((p) => p.id !== king.id);
      const target = pickOne(opts);
      if (target) botAct(room, king, { type: 'kingCheck', id: target.id });
    }
  }
}
function autoJudgeAdvance(room) {
  if (!judgeCanAdvance(room)) return false;
  switch (room.phase) {
    case 'lobby':
      return judgeAct(room, { type: 'start' });
    case 'day':
      return judgeAct(room, { type: 'openNominate' });
    case 'nominate':
      return judgeAct(room, { type: 'closeNominate' });
    case 'tie':
      return judgeAct(room, { type: 'pickAccused', id: room.tie[0] });
    case 'defense':
      return judgeAct(room, { type: 'endDefense' });
    case 'verdict':
      return judgeAct(room, { type: 'closeVerdict' });
    case 'day_result':
      return judgeAct(room, { type: 'startNight' });
    case 'night':
      return judgeAct(room, { type: 'endNight' });
    case 'dawn':
      return judgeAct(room, { type: 'startDay' });
    default:
      return false;
  }
}
function cascadeDemo(room) {
  for (let i = 0; i < 40; i++) {
    runBots(room);
    if (!room.autoJudge) break;
    if (humanBlocking(room) || botsNeedAct(room)) break;
    if (!autoJudgeAdvance(room)) break;
  }
}
function demoTick(room) {
  room.demoTimer = null;
  if (!rooms.has(room.code) || !room.demo) return;
  runBots(room);
  broadcast(room);
  if (botsNeedAct(room)) {
    room.demoTimer = setTimeout(() => demoTick(room), demoDelay('bot'));
    return;
  }
  if (room.autoJudge && judgeCanAdvance(room)) {
    room.demoTimer = setTimeout(() => {
      room.demoTimer = null;
      if (!rooms.has(room.code) || !room.demo) return;
      autoJudgeAdvance(room);
      broadcast(room);
      kickDemo(room);
    }, demoDelay('judge'));
  }
}
function kickDemo(room) {
  if (!room || !room.demo) return;
  clearDemoTimer(room);
  if (demoInstant()) {
    cascadeDemo(room);
    broadcast(room);
    return;
  }
  room.demoTimer = setTimeout(() => demoTick(room), demoDelay('bot'));
}
function resetDemoRound(room, role) {
  clearTimer(room);
  clearDemoTimer(room);
  if (role) {
    let wanted = String(role);
    if (!DEMO_ROLE_CHOICES.includes(wanted)) wanted = room.demoWantedRole || 'random';
    if (wanted === 'random') wanted = DEMO_PLAYER_ROLES[crypto.randomInt(DEMO_PLAYER_ROLES.length)];
    room.demoWantedRole = wanted;
  }
  room.phase = 'lobby';
  room.players.forEach((p) => {
    p.role = null;
    p.alive = true;
    p.ready = !!p.bot;
  });
  const human = humanPlayer(room);
  if (human) human.ready = true;
  room.day = 0;
  room.result = null;
  room.winner = null;
  room.log = [];
  room.kingChecks = [];
  room.lastProtected = null;
  room.night = { jokerVotes: {}, protect: null, kingCheck: null };
  room.nominate = {};
  room.verdict = {};
  room.accused = null;
  room.tie = [];
  room.demoFocus = null;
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
    addLog(room, 'voted_out', { name: acc.name, outVotes, total: voters.length, role: acc.role });
  } else {
    addLog(room, 'voted_stay', { name: acc.name, outVotes, total: voters.length });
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
    killed ? 'night_kill' : 'night_safe',
    killed ? { name: killed.name, role: killed.role } : {}
  );
  room.phase = 'dawn';
  room.night = { jokerVotes: {}, protect: null, kingCheck: null };
  endIfWon(room);
}

// كل الإجراءات. ترجع رمز خطأ أو null.
function act(room, who, a) {
  const isJudge = who.isJudge;
  const me = who.player;
  const P = room.phase;
  const need = (cond, code, extra) => {
    if (!cond) fail(code, extra);
  };
  switch (a.type) {
    // ---- اللوبي ----
    case 'ready':
      need(me && P === 'lobby', 'unavailable');
      me.ready = !!a.value;
      return;
    case 'rename':
      need(me && P === 'lobby', 'unavailable');
      need(cleanName(a.name), 'need_name');
      me.name = cleanName(a.name);
      return;
    case 'kick':
      need(isJudge && P === 'lobby' && !room.demo, 'judge_only');
      room.players = room.players.filter((p) => p.id !== a.id);
      return;
    case 'setJokers':
      need(isJudge && P === 'lobby', 'judge_only');
      room.jokersSetting = Math.max(0, Math.min(10, parseInt(a.value, 10) || 0));
      return;
    case 'setDefense':
      need(isJudge && P === 'lobby', 'judge_only');
      room.defenseSec = Math.max(15, Math.min(300, parseInt(a.value, 10) || 60));
      return;
    case 'start': {
      need(isJudge && P === 'lobby', 'judge_only');
      const n = room.players.length;
      need(n >= MIN_PLAYERS, 'min_players', { n: MIN_PLAYERS });
      const j = dealRoles(room);
      room.day = 1;
      room.phase = 'day';
      room.log = [];
      room.result = null;
      room.winner = null;
      room.lastProtected = null;
      room.kingChecks = [];
      room.night = { jokerVotes: {}, protect: null, kingCheck: null };
      addLog(room, 'game_started', { n, jokers: j });
      return;
    }
    // ---- النهار ----
    case 'startDay':
      need(isJudge && P === 'dawn', 'unavailable');
      room.day++;
      room.phase = 'day';
      return;
    case 'openNominate':
      need(isJudge && P === 'day', 'unavailable');
      room.phase = 'nominate';
      room.nominate = {};
      room.result = null;
      room.demoFocus = null;
      return;
    case 'nominate':
      need(me && me.alive && P === 'nominate', 'unavailable');
      need(a.id !== me.id, 'self_vote');
      need(a.id === null || (byId(room, a.id) && byId(room, a.id).alive), 'bad_choice');
      room.nominate[me.id] = a.id;
      return;
    case 'closeNominate': {
      need(isJudge && P === 'nominate', 'unavailable');
      const top = topVoted(room.nominate);
      need(top.length, 'no_votes');
      if (top.length === 1) startDefense(room, top[0]);
      else {
        room.tie = top;
        room.phase = 'tie';
      }
      return;
    }
    case 'pickAccused':
      need(isJudge && P === 'tie' && room.tie.includes(a.id), 'unavailable');
      startDefense(room, a.id);
      return;
    case 'endDefense':
      need(isJudge && P === 'defense', 'unavailable');
      openVerdict(room);
      return;
    case 'verdict':
      need(me && me.alive && P === 'verdict' && me.id !== room.accused, 'unavailable');
      need(a.value === 'out' || a.value === 'stay', 'bad_choice');
      room.verdict[me.id] = a.value;
      if (verdictVoters(room).every((p) => room.verdict[p.id])) closeVerdict(room);
      return;
    case 'closeVerdict':
      need(isJudge && P === 'verdict', 'unavailable');
      closeVerdict(room);
      return;
    case 'cancelVote':
      need(isJudge && ['nominate', 'tie', 'defense', 'verdict'].includes(P), 'unavailable');
      clearTimer(room);
      room.accused = null;
      room.tie = [];
      room.phase = 'day';
      return;
    // ---- الليل ----
    case 'startNight':
      need(isJudge && ['day', 'day_result'].includes(P), 'unavailable');
      room.phase = 'night';
      room.night = { jokerVotes: {}, protect: null, kingCheck: null };
      room.result = null;
      return;
    case 'jokerTarget':
      need(me && me.alive && me.role === 'joker' && P === 'night', 'unavailable');
      need(byId(room, a.id) && byId(room, a.id).alive && byId(room, a.id).role !== 'joker', 'bad_choice');
      room.night.jokerVotes[me.id] = a.id;
      return;
    case 'protect':
      need(me && me.alive && me.role === 'queen' && P === 'night', 'unavailable');
      need(byId(room, a.id) && byId(room, a.id).alive, 'bad_choice');
      need(a.id !== room.lastProtected, 'queen_protect_repeat');
      room.night.protect = a.id;
      return;
    case 'kingCheck': {
      need(me && me.alive && me.role === 'king' && P === 'night', 'unavailable');
      need(!room.night.kingCheck, 'king_check_locked');
      need(a.id !== me.id, 'king_check_self');
      const target = byId(room, a.id);
      need(target && target.alive, 'bad_choice');
      const isJoker = target.role === 'joker';
      room.night.kingCheck = { target: target.id, isJoker };
      room.kingChecks.push({ night: room.day, target: target.id, name: target.name, isJoker });
      return;
    }
    case 'endNight':
      need(isJudge && P === 'night', 'unavailable');
      closeNight(room);
      return;
    // ---- النهاية ----
    case 'playAgain':
      need(isJudge && P === 'ended', 'unavailable');
      room.phase = 'lobby';
      room.players.forEach((p) => {
        p.role = null;
        p.alive = true;
        p.ready = room.demo ? !!p.bot : false;
      });
      room.day = 0;
      room.result = null;
      room.winner = null;
      room.log = [];
      room.kingChecks = [];
      room.lastProtected = null;
      room.night = { jokerVotes: {}, protect: null, kingCheck: null };
      room.demoFocus = null;
      return;
    case 'endGame':
      need(isJudge && P !== 'lobby' && P !== 'ended', 'unavailable');
      clearTimer(room);
      clearDemoTimer(room);
      room.winner = { side: 'none', why: 'judge_ended' };
      room.phase = 'ended';
      return;
    case 'demoContinue': {
      need(room.demo && room.autoJudge, 'unavailable');
      need(me && me.id === room.demoHumanId, 'unavailable');
      if (P === 'day') return judgeAct(room, { type: 'openNominate' }) || fail('unavailable');
      if (P === 'defense') return judgeAct(room, { type: 'endDefense' }) || fail('unavailable');
      if (P === 'day_result') return judgeAct(room, { type: 'startNight' }) || fail('unavailable');
      if (P === 'dawn') return judgeAct(room, { type: 'startDay' }) || fail('unavailable');
      if (P === 'tie') return judgeAct(room, { type: 'pickAccused', id: room.tie[0] }) || fail('unavailable');
      if (P === 'nominate' && Object.keys(room.nominate).length) return judgeAct(room, { type: 'closeNominate' }) || fail('unavailable');
      if (P === 'night') return judgeAct(room, { type: 'endNight' }) || fail('unavailable');
      fail('unavailable');
      return;
    }
    case 'demoRestart': {
      need(room.demo, 'unavailable');
      const human = humanPlayer(room);
      need((isJudge && !room.autoJudge) || (me && human && me.id === human.id), 'unavailable');
      resetDemoRound(room);
      if (room.autoJudge) judgeAct(room, { type: 'start' });
      return;
    }
    default:
      fail('unknown_request');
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
    return false;
  };
  const players = room.players.map((p) => ({
    id: p.id,
    name: p.name,
    alive: p.alive,
    ready: !!p.ready,
    online: !!p.bot || [...room.clients].some((c) => c.playerId === p.id),
    bot: !!p.bot,
    role: canSeeRole(p) ? p.role : null,
  }));
  const v = {
    code: room.code,
    now: Date.now(),
    phase: room.phase,
    day: room.day,
    judgeName: room.judge.name,
    judgeOnline: !!room.autoJudge || [...room.clients].some((c) => c.isJudge),
    isJudge: who.isJudge,
    demo: !!room.demo,
    autoJudge: !!room.autoJudge,
    demoRole: room.demo ? room.demoWantedRole : undefined,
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
    kingChecks: me && me.role === 'king' ? room.kingChecks : undefined,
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
      v.night.kingCheck = room.night.kingCheck ? room.night.kingCheck.target : null;
    } else if (me && me.alive && me.role === 'joker') {
      v.night.jokerVotes = room.night.jokerVotes; // الجوكرية يشوفون اختيارات بعض
    } else if (me && me.alive && me.role === 'queen') {
      v.night.protect = room.night.protect;
    } else if (me && me.alive && me.role === 'king') {
      v.night.kingCheck = room.night.kingCheck;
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
function sendErr(res, status, code, extra) {
  send(res, status, { error: code, ...(extra || {}) });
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
    if (req.method === 'GET' && (p === '/' || p === '/demo' || p.startsWith('/j/') || p.startsWith('/g/'))) {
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
      if (!room) return sendErr(res, 404, 'no_room');
      return send(res, 200, { code: room.code, phase: room.phase, judgeName: room.judge.name, count: room.players.length, demo: !!room.demo });
    }
    if (req.method === 'POST' && p === '/api/create') {
      const b = await readBody(req);
      const name = cleanName(b.name);
      const room = createRoom(name);
      return send(res, 200, { code: room.code, token: room.judge.token });
    }
    if (req.method === 'POST' && p === '/api/demo') {
      const b = await readBody(req);
      const room = createDemoRoom({ role: b.role, name: b.name });
      const tokenOut = room.autoJudge ? byId(room, room.demoHumanId).token : room.judge.token;
      return send(res, 200, { code: room.code, token: tokenOut, demo: true, role: room.demoWantedRole });
    }
    if (req.method === 'POST' && p === '/api/join') {
      const b = await readBody(req);
      const room = rooms.get(String(b.code || ''));
      if (!room) return sendErr(res, 404, 'no_room');
      if (room.demo) return sendErr(res, 400, 'demo_no_join');
      const name = cleanName(b.name);
      if (!name) return sendErr(res, 400, 'need_name');
      if (room.phase !== 'lobby') return sendErr(res, 400, 'game_started');
      if (room.players.length >= MAX_PLAYERS) return sendErr(res, 400, 'room_full');
      if (room.players.some((x) => x.name === name)) return sendErr(res, 400, 'name_taken');
      const player = { id: pid(), token: token(), name, role: null, alive: true, ready: false };
      room.players.push(player);
      broadcast(room);
      return send(res, 200, { code: room.code, token: player.token });
    }
    if (req.method === 'GET' && p === '/api/state') {
      const room = rooms.get(url.searchParams.get('code'));
      const who = room && whoFrom(room, url.searchParams.get('token'));
      if (!who) return sendErr(res, 404, 'gone');
      return send(res, 200, viewFor(room, who));
    }
    if (req.method === 'GET' && p === '/api/events') {
      const room = rooms.get(url.searchParams.get('code'));
      const tok = url.searchParams.get('token');
      const who = room && whoFrom(room, tok);
      if (!who) return sendErr(res, 404, 'gone');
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
      if (!who) return sendErr(res, 404, 'session_ended');
      try {
        act(room, who, b.action || {});
      } catch (e) {
        return sendErr(res, 400, e.code || 'generic_error', e.extra);
      }
      broadcast(room);
      kickDemo(room);
      return send(res, 200, { ok: true });
    }
    res.writeHead(404);
    res.end('Not found');
  } catch (e) {
    console.error(e);
    sendErr(res, 500, 'server_error');
  }
});

// تنظيف الألعاب القديمة
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.lastActive > ROOM_IDLE_MS && room.clients.size === 0) {
      clearTimer(room);
      clearDemoTimer(room);
      rooms.delete(code);
    }
  }
}, 10 * 60 * 1000).unref();

if (require.main === module) server.listen(PORT, () => console.log(`Game running on http://localhost:${PORT}`));
module.exports = { server, rooms, autoJokers };
