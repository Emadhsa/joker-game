// يحاكي لعبة كاملة: حكم + 7 لاعبين
process.env.PORT = 0;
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
  console.log('ALL OK'); process.exit(0);
});
