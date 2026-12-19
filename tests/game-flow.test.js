// يحاكي لعبة كاملة: حكم + 7 لاعبين
process.env.PORT = 0;
process.env.DEMO_BOT_MS = '0';
process.env.DEMO_JUDGE_MS = '0';
const { server, rooms } = require('../server.js');
const assert = require('assert');
server.listen(0, async () => {
  const base = 'http://localhost:' + server.address().port;
  const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(b) }); return { status: r.status, j: await r.json() }; };
  const state = async (code, tok) => (await fetch(`${base}/api/state?code=${code}&token=${tok}`)).json();
  const { j: c } = await post('/api/create', { name: 'عماد' });
  const code = c.code, J = c.token;
  const A = (tok, action) => post('/api/action', { code, token: tok, action });
  // SSE check
  const ctrl = new AbortController(); let sseGot = 0;
  fetch(`${base}/api/events?code=${code}&token=${J}`, { signal: ctrl.signal }).then(async r => { for await (const ch of r.body) sseGot++; }).catch(()=>{});
  const names = ['أحمد','سارة','خالد','نورة','فهد','ليلى','يوسف'];
  const toks = {};
  for (const n of names) { const r = await post('/api/join', { code, name: n }); assert.equal(r.status, 200); toks[n] = r.j.token; }
  const dup = await post('/api/join', { code, name: 'أحمد' });
  assert.equal(dup.status, 400); // duplicate name
  assert.equal(dup.j.error, 'name_taken');
  const missing = await post('/api/join', { code: '0000', name: 'x' });
  assert.equal(missing.status, 404);
  assert.equal(missing.j.error, 'no_room');
  const roomInfo = await fetch(`${base}/api/room?code=0000`).then(r => r.json());
  assert.equal(roomInfo.error, 'no_room');
  assert.equal((await A(toks['أحمد'], { type: 'start' })).status, 400); // non-judge
  const qr = await fetch(`${base}/api/qr?code=${code}`); assert.ok((await qr.text()).startsWith('<svg'));
  assert.equal((await A(J, { type: 'start' })).status, 200);
  let js = await state(code, J);
  const roles = Object.fromEntries(js.players.map(p => [p.name, p.role]));
  console.log('roles', roles, 'jokers', js.jokers);
  assert.equal(js.jokers, 2);
  // privacy: citizen sees only own card
  const cit = names.find(n => roles[n] === 'citizen');
  const cs = await state(code, toks[cit]);
  assert.equal(cs.players.filter(p => p.role).length, 1);
  const jk = names.filter(n => roles[n] === 'joker');
  const jkS = await state(code, toks[jk[0]]);
  assert.equal(jkS.players.filter(p => p.role).length, 2);
  const queen = names.find(n => roles[n] === 'queen'), king = names.find(n => roles[n] === 'king');
  const qs = await state(code, toks[queen]);
  const ks = await state(code, toks[king]);
  // (a) King and Queen cannot see each other's roles
  assert.equal(qs.players.find(p => p.name === king).role, null);
  assert.equal(ks.players.find(p => p.name === queen).role, null);
  assert.equal(qs.players.filter(p => p.role).length, 1);
  assert.equal(ks.players.filter(p => p.role).length, 1);
  assert.equal(qs.kingChecks, undefined);
  assert.equal(cs.kingChecks, undefined);
  const id = (n) => js.players.find(p => p.name === n).id;
  // Day 1: everyone accuses joker[0]
  await A(J, { type: 'openNominate' });
  assert.equal((await A(toks[jk[0]], { type: 'nominate', id: id(jk[0]) })).status, 400); // self vote
  for (const n of names) if (n !== jk[0]) await A(toks[n], { type: 'nominate', id: id(jk[0]) });
  await A(toks[jk[0]], { type: 'nominate', id: id(cit) });
  await A(J, { type: 'closeNominate' });
  js = await state(code, J); assert.equal(js.phase, 'defense'); assert.equal(js.accused, id(jk[0]));
  assert.ok(js.defenseEndsAt - js.now > 58000);
  await A(J, { type: 'endDefense' });
  // verdict: all 6 others vote out -> auto close
  for (const n of names) if (n !== jk[0]) await A(toks[n], { type: 'verdict', value: 'out' });
  js = await state(code, J); assert.equal(js.phase, 'day_result'); assert.equal(js.result.out, true);
  assert.equal(js.log.at(-1).key, 'voted_out');
  console.log('day1:', js.log.at(-1));
  // Night 1: remaining joker targets king, queen protects king -> saved
  await A(J, { type: 'startNight' });
  assert.equal((await A(toks[jk[1]], { type: 'jokerTarget', id: id(jk[0]) })).status, 400); // dead/joker
  // (c) King cannot inspect themselves
  const selfCheck = await A(toks[king], { type: 'kingCheck', id: id(king) });
  assert.equal(selfCheck.status, 400);
  assert.equal(selfCheck.j.error, 'king_check_self');
  // non-king cannot inspect
  assert.equal((await A(toks[queen], { type: 'kingCheck', id: id(cit) })).status, 400);
  assert.equal((await A(toks[cit], { type: 'kingCheck', id: id(jk[1]) })).status, 400);
  // (b) King inspects one player and learns strictly Joker vs not-Joker
  const checkJoker = await A(toks[king], { type: 'kingCheck', id: id(jk[1]) });
  assert.equal(checkJoker.status, 200);
  let kingNight = await state(code, toks[king]);
  assert.equal(kingNight.night.kingCheck.target, id(jk[1]));
  assert.equal(kingNight.night.kingCheck.isJoker, true);
  assert.equal(Object.keys(kingNight.night.kingCheck).sort().join(','), 'isJoker,target');
  assert.equal(kingNight.kingChecks.length, 1);
  assert.equal(kingNight.kingChecks[0].isJoker, true);
  assert.equal(kingNight.kingChecks[0].name, jk[1]);
  assert.equal(kingNight.players.find(p => p.name === jk[1]).role, null); // still no full role leak
  // (c) King cannot inspect a second player in the same night
  const secondCheck = await A(toks[king], { type: 'kingCheck', id: id(cit) });
  assert.equal(secondCheck.status, 400);
  assert.equal(secondCheck.j.error, 'king_check_locked');
  kingNight = await state(code, toks[king]);
  assert.equal(kingNight.night.kingCheck.target, id(jk[1]));
  assert.equal(kingNight.kingChecks.length, 1);
  // Judge sees who the King checked, without needing the private yes/no payload shape of the King
  js = await state(code, J);
  assert.equal(js.night.kingCheck, id(jk[1]));
  assert.equal(js.kingChecks, undefined);
  // (d) other players cannot see the King's inspection results
  for (const n of names) {
    if (n === king || n === jk[0]) continue;
    const other = await state(code, toks[n]);
    assert.equal(other.kingChecks, undefined);
    assert.equal(other.night && other.night.kingCheck, undefined);
  }
  await A(toks[jk[1]], { type: 'jokerTarget', id: id(king) });
  await A(toks[queen], { type: 'protect', id: id(king) });
  await A(J, { type: 'endNight' });
  js = await state(code, J); assert.equal(js.phase, 'dawn'); assert.equal(js.result.killed, null);
  assert.equal(js.log.at(-1).key, 'night_safe');
  const kingDawn = await state(code, toks[king]);
  assert.equal(kingDawn.kingChecks.length, 1);
  assert.equal(kingDawn.kingChecks[0].isJoker, true);
  const queenDawn = await state(code, toks[queen]);
  assert.equal(queenDawn.kingChecks, undefined);
  console.log('night1:', js.log.at(-1));
  // Day 2: vote a citizen, 3 of 5 say stay -> stays
  await A(J, { type: 'startDay' }); await A(J, { type: 'openNominate' });
  for (const n of names) if (n !== jk[0] && n !== cit) await A(toks[n], { type: 'nominate', id: id(cit) });
  await A(J, { type: 'closeNominate' }); await A(J, { type: 'endDefense' });
  const voters = names.filter(n => n !== jk[0] && n !== cit);
  for (const [i, n] of voters.entries()) await A(toks[n], { type: 'verdict', value: i < 2 ? 'out' : 'stay' });
  js = await state(code, J); assert.equal(js.result.out, false); assert.equal(js.log.at(-1).key, 'voted_stay'); console.log('day2:', js.log.at(-1));
  // Night 2: queen can't protect king twice; king can check again and gets not-Joker for the Queen
  await A(J, { type: 'startNight' });
  assert.equal((await A(toks[queen], { type: 'protect', id: id(king) })).status, 400);
  await A(toks[queen], { type: 'protect', id: id(queen) });
  const checkQueen = await A(toks[king], { type: 'kingCheck', id: id(queen) });
  assert.equal(checkQueen.status, 200);
  kingNight = await state(code, toks[king]);
  assert.equal(kingNight.night.kingCheck.target, id(queen));
  assert.equal(kingNight.night.kingCheck.isJoker, false);
  assert.equal(kingNight.players.find(p => p.name === queen).role, null);
  assert.equal(kingNight.kingChecks.length, 2);
  assert.equal(kingNight.kingChecks[1].isJoker, false);
  const citNight2 = await state(code, toks[cit]);
  assert.equal(citNight2.kingChecks, undefined);
  assert.equal(citNight2.night.kingCheck, undefined);
  await A(toks[jk[1]], { type: 'jokerTarget', id: id(king) });
  await A(J, { type: 'endNight' });
  js = await state(code, J); assert.equal(js.phase, 'ended'); assert.equal(js.winner.side, 'jokers'); assert.equal(js.winner.why, 'king_killed');
  console.log('night2:', js.log.slice(-2));
  const cEnd = await state(code, toks[cit]); assert.equal(cEnd.players.filter(p=>p.role).length, 7);
  // play again
  await A(J, { type: 'playAgain' }); js = await state(code, J); assert.equal(js.phase, 'lobby'); assert.equal(js.players.length, 7);
  const kingLobby = await state(code, toks[king]);
  assert.equal(kingLobby.kingChecks, undefined); // roles cleared, history reset
  // Town-win game: start again, vote out both jokers
  await A(J, { type: 'start' }); js = await state(code, J);
  const r2 = Object.fromEntries(js.players.map(p => [p.name, p.role])); const jj = names.filter(n => r2[n]==='joker');
  for (const target of jj) {
    if (js.phase !== 'day') { await A(J, { type: 'startNight' }); await A(J, { type: 'endNight' }); await A(J, { type: 'startDay' }); }
    await A(J, { type: 'openNominate' });
    for (const n of names) { const p = js.players.find(x=>x.name===n); if (n!==target) await A(toks[n], { type: 'nominate', id: id(target) }); }
    await A(J, { type: 'closeNominate' }); await A(J, { type: 'endDefense' });
    for (const n of names) if (n!==target) await A(toks[n], { type: 'verdict', value: 'out' });
    js = await state(code, J); console.log('  ', js.log.at(-1));
    if (js.phase === 'verdict' || js.result?.out === false) {}
  }
  console.log('game2:', js.phase, js.winner); assert.equal(js.winner.side,'town'); assert.equal(js.winner.why, 'all_jokers_out');
  ctrl.abort(); console.log('SSE chunks received:', sseGot);
  assert.ok(sseGot > 5);

  const waitPhase = async (code, tok, phases, ms = 2000) => {
    const want = new Set(Array.isArray(phases) ? phases : [phases]);
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const s = await state(code, tok);
      if (want.has(s.phase)) return s;
      await new Promise(r => setTimeout(r, 20));
    }
    const s = await state(code, tok);
    throw new Error('timeout waiting for ' + [...want] + ' got ' + s.phase);
  };
  const otherAlive = (s) => s.players.find(p => p.alive && (!s.me || p.id !== s.me.id));

  // Demo Mode: King can test the nightly check with bots
  const kingDemo = await post('/api/demo', { role: 'king' });
  assert.equal(kingDemo.status, 200);
  assert.equal(kingDemo.j.demo, true);
  const KC = kingDemo.j.code, KT = kingDemo.j.token;
  let kingView = await state(KC, KT);
  assert.equal(kingView.demo, true);
  assert.equal(kingView.autoJudge, true);
  assert.equal(kingView.isJudge, false);
  assert.equal(kingView.players.length, 6);
  assert.equal(kingView.players.filter(p => p.bot).length, 5);
  assert.equal(kingView.me.role, 'king');
  assert.equal(kingView.jokers, 1);
  const joinDemo = await post('/api/join', { code: KC, name: 'ضيف' });
  assert.equal(joinDemo.status, 400);
  assert.equal(joinDemo.j.error, 'demo_no_join');
  const playUntilNight = async (code, tok) => {
    for (let i = 0; i < 24; i++) {
      let s = await state(code, tok);
      if (s.phase === 'night' || s.phase === 'ended') return s;
      if (s.phase === 'day' || s.phase === 'defense' || s.phase === 'day_result' || s.phase === 'dawn' || s.phase === 'tie') {
        await post('/api/action', { code, token: tok, action: { type: 'demoContinue' } });
      } else if (s.phase === 'nominate' && s.me && s.me.alive && !s.nominate.mine) {
        assert.ok(s.nominate.voted >= 1); // bots nominated without getting stuck
        const t = otherAlive(s); if (t) await post('/api/action', { code, token: tok, action: { type: 'nominate', id: t.id } });
      } else if (s.phase === 'verdict' && s.me && s.me.alive && s.accused !== s.me.id && !s.verdict.mine) {
        await post('/api/action', { code, token: tok, action: { type: 'verdict', value: 'out' } });
      } else {
        await new Promise(r => setTimeout(r, 20));
      }
    }
    return state(code, tok);
  };
  kingView = await playUntilNight(KC, KT);
  if (kingView.phase === 'night' && kingView.me.alive) {
    const checkTarget = otherAlive(kingView);
    const checked = await post('/api/action', { code: KC, token: KT, action: { type: 'kingCheck', id: checkTarget.id } });
    assert.equal(checked.status, 200);
    kingView = await state(KC, KT);
    assert.equal(kingView.kingChecks.length, 1);
    assert.equal(typeof kingView.kingChecks[0].isJoker, 'boolean');
    if (kingView.phase === 'night') {
      assert.equal(kingView.night.kingCheck.target, checkTarget.id);
      assert.equal(typeof kingView.night.kingCheck.isJoker, 'boolean');
    }
    kingView = await waitPhase(KC, KT, ['dawn', 'day', 'nominate', 'ended']);
  }
  const restart = await post('/api/action', { code: KC, token: KT, action: { type: 'demoRestart' } });
  assert.equal(restart.status, 200);
  kingView = await state(KC, KT);
  assert.equal(kingView.demo, true);
  assert.equal(kingView.me.role, 'king');
  assert.ok(['day', 'nominate'].includes(kingView.phase));
  console.log('demo king:', kingView.phase, 'checks ok');

  // Demo Mode: Queen cannot repeat last night's protection
  const queenDemo = await post('/api/demo', { role: 'queen' });
  const QC = queenDemo.j.code, QT = queenDemo.j.token;
  let queenView = await state(QC, QT);
  assert.equal(queenView.me.role, 'queen');
  queenView = await playUntilNight(QC, QT);
  if (queenView.phase === 'night' && queenView.me.alive) {
    const first = queenView.players.find(p => p.alive);
    assert.equal((await post('/api/action', { code: QC, token: QT, action: { type: 'protect', id: first.id } })).status, 200);
    await post('/api/action', { code: QC, token: QT, action: { type: 'demoContinue' } });
    queenView = await playUntilNight(QC, QT);
    if (queenView.phase === 'night' && queenView.me.alive && queenView.lastProtected) {
      const repeat = await post('/api/action', { code: QC, token: QT, action: { type: 'protect', id: queenView.lastProtected } });
      assert.equal(repeat.status, 400);
      assert.equal(repeat.j.error, 'queen_protect_repeat');
    }
  }
  console.log('demo queen: protect rules ok');

  // Demo Mode: Judge controls with bots filling every player action
  const judgeDemo = await post('/api/demo', { role: 'judge' });
  assert.equal(judgeDemo.status, 200);
  const JC = judgeDemo.j.code, JT = judgeDemo.j.token;
  let judgeView = await state(JC, JT);
  assert.equal(judgeView.demo, true);
  assert.equal(judgeView.isJudge, true);
  assert.equal(judgeView.autoJudge, false);
  assert.equal(judgeView.phase, 'lobby');
  assert.equal(judgeView.players.length, 6);
  assert.ok(judgeView.players.every(p => p.bot && p.ready));
  const JA = (action) => post('/api/action', { code: JC, token: JT, action });
  assert.equal((await JA({ type: 'start' })).status, 200);
  judgeView = await state(JC, JT);
  assert.equal(judgeView.phase, 'day');
  assert.equal(judgeView.players.filter(p => p.role).length, 6);
  assert.equal((await JA({ type: 'openNominate' })).status, 200);
  judgeView = await waitPhase(JC, JT, 'nominate');
  assert.equal(judgeView.nominate.voted, 6);
  assert.equal((await JA({ type: 'closeNominate' })).status, 200);
  judgeView = await state(JC, JT);
  if (judgeView.phase === 'tie') assert.equal((await JA({ type: 'pickAccused', id: judgeView.tie[0] })).status, 200);
  judgeView = await state(JC, JT);
  assert.equal(judgeView.phase, 'defense');
  assert.ok(judgeView.defenseSec <= 8);
  assert.equal((await JA({ type: 'endDefense' })).status, 200);
  judgeView = await waitPhase(JC, JT, ['verdict', 'day_result', 'ended']);
  if (judgeView.phase === 'verdict') {
    assert.ok(judgeView.verdict.voted >= 1);
    if (judgeView.verdict.voted < judgeView.verdict.total) assert.equal((await JA({ type: 'closeVerdict' })).status, 200);
    else judgeView = await waitPhase(JC, JT, ['day_result', 'ended']);
  }
  judgeView = await state(JC, JT);
  if (judgeView.phase === 'verdict') assert.equal((await JA({ type: 'closeVerdict' })).status, 200);
  judgeView = await state(JC, JT);
  if (judgeView.phase === 'day_result') {
    assert.equal((await JA({ type: 'startNight' })).status, 200);
    judgeView = await waitPhase(JC, JT, ['night', 'ended']);
  }
  if (judgeView.phase === 'night') {
    const jokersAlive = judgeView.players.filter(p => p.alive && p.role === 'joker');
    assert.ok(jokersAlive.every(j => judgeView.night.jokerVotes[j.id]));
    const queenAlive = judgeView.players.some(p => p.alive && p.role === 'queen');
    if (queenAlive) assert.ok(judgeView.night.protect);
    const kingAlive = judgeView.players.some(p => p.alive && p.role === 'king');
    if (kingAlive) assert.ok(judgeView.night.kingCheck);
    assert.equal((await JA({ type: 'endNight' })).status, 200);
    judgeView = await state(JC, JT);
    assert.ok(['dawn', 'ended'].includes(judgeView.phase));
  }
  const html = await fetch(base + '/').then(r => r.text());
  assert.ok(html.includes('جرّب لعبة تجريبية'));
  assert.ok(html.includes('Try Demo Game'));
  const normal = await post('/api/create', { name: 'مضيف' });
  const normalState = await state(normal.j.code, normal.j.token);
  assert.equal(normalState.demo, false);
  assert.equal(normalState.defenseSec, 60);
  console.log('demo judge: bots completed phases');

  console.log('ALL OK'); process.exit(0);
});
