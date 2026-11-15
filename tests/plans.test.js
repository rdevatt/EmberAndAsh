'use strict';

// Narration plans: what they cost and sell for, which plan fits a player,
// and the metering itself — an account's AI narration stops when its
// allowance is spent, the game carries on with its own narrator, and a
// paid plan, a new day or a new period brings the AI back. A fake AI
// client is used throughout: no network, no real tokens.
const { seedRandom, startServer, stopServer, client, createCharacter } = require('./helpers');
const test   = require('node:test');
const assert = require('node:assert/strict');
const plans  = require('../game/plans');

let base, sessions, db, meter, narrative;
const calls = [];
let serial = 0;
// Fresh prose every call (a repeated reply would be regenerated), with the
// provider's token counts attached as Groq reports them.
function fakeGroq() {
  const places = ['the well', 'the mill race', 'the lych gate', 'the smithy door', 'the low field', 'the bridge', 'the tithe barn', 'the old oak'];
  const things = ['a crow', 'a dog', 'a carter', 'a child', 'a pedlar', 'a goose', 'a tinker', 'a shepherd'];
  return { chat: { completions: { create: async (req) => {
    calls.push(req);
    const n = serial++;
    const text = `Mist number ${n} lies over ${places[n % 8]}. ${things[(n * 3) % 8]} passes ${places[(n + 3) % 8]} and is gone, ${n} breaths later. The air smells of rain and turned earth, as it did not a moment ago.`;
    return { choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 3000, completion_tokens: 400, total_tokens: 3400 } };
  } } } };
}

const ENV = ['NARRATIVE_OFFLINE', 'GROQ_API_KEY', 'GROQ_MODEL', 'EMBER_FREE_DAILY_TOKENS', 'EMBER_GUEST_DAILY_TOKENS', 'EMBER_TIER_SOVEREIGN_DAILY_TOKENS', 'EMBER_TIER_ADVENTURER_TOKENS'];
const saved = {};
test.before(async () => {
  seedRandom(909);
  for (const k of ENV) saved[k] = process.env[k];
  ({ base, sessions } = await startServer());
  db = require('../db/database');
  meter = require('../server/app').narrationMeter;
  narrative = require('../game/narrative/core');
});
test.after(async () => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  process.env.NARRATIVE_OFFLINE = '1';
  meter._setClock(null);
  await stopServer();
});

function aiOn() {
  process.env.NARRATIVE_OFFLINE = '0';
  process.env.GROQ_API_KEY = 'test-key';
  narrative.__setGroqClientForTests(fakeGroq());
}
const uniq = (p) => `${p}${Date.now() % 1000000}${Math.floor(Math.random() * 100000)}`;
async function guest() { const c = client(base); c.sessionId = (await c.post('/auth/guest', {})).sessionId; return c; }
async function account(name) {
  const c = await guest();
  const username = uniq(name);
  await c.post('/auth/register', { username, password: 'a-decent-pass' });
  const login = await c.post('/auth/login', { username, password: 'a-decent-pass', sessionId: c.sessionId });
  c.sessionId = login.sessionId;
  return { c, username, playerId: sessions.get(c.sessionId).playerId };
}
const today = () => new Date().toISOString().slice(0, 10);
const used = (key) => (db.getAiUsage(key, '0000-00-00')).reduce((n, r) => n + r.tokens, 0);

// ---------------------------------------------------------------
// Prices
// ---------------------------------------------------------------
test('prices: every paid plan sells for what its tokens cost plus the margin, and keeps the margin after fees', () => {
  const cfg = plans.config({ GROQ_MODEL: 'openai/gpt-oss-120b' });
  assert.equal(cfg.priceInPerM, 0.15); assert.equal(cfg.priceOutPerM, 0.60); assert.equal(cfg.marginUsd, 3);
  // 85% prompt, 15% reply: (0.85 x 0.15 + 0.15 x 0.60) = $0.2175 a million.
  assert.ok(Math.abs(plans.costOfTokens(1e6, cfg) - 0.2175) < 1e-9);
  assert.ok(Math.abs(plans.costOfUsage(3000, 400, cfg) - (3000 * 0.15 + 400 * 0.60) / 1e6) < 1e-12);

  for (const channel of ['web', 'ios', 'android']) {
    let last = 0;
    for (const t of plans.tiers(cfg).filter(x => x.paid)) {
      const p = plans.tierPrice(t, channel, cfg);
      assert.ok(Math.abs(p.base - (p.cost + 3)) < 0.011, `${t.id}: base is cost + $3`);
      assert.ok(p.list >= p.exact - 1e-9, `${t.id}/${channel}: the list price covers the fees`);
      assert.ok(p.net >= 3 - 0.011, `${t.id}/${channel}: at least $3 is left at full use (${p.net})`);
      assert.ok(p.net < 4, `${t.id}/${channel}: and not much more (${p.net})`);
      assert.match(p.list.toFixed(2), /\.(49|99)$/);
      assert.ok(p.list > last, 'bigger plans cost more'); last = p.list;
    }
  }
  const free = plans.tierPrice(plans.tierById('peasant', cfg), 'web', cfg);
  assert.equal(free.list, 0);

  // The unlimited plan is priced for its daily ceiling, so it cannot lose money.
  const sov = plans.tierById('sovereign', cfg);
  assert.equal(sov.unlimited, true);
  assert.ok(Math.abs(plans.tierCost(sov, cfg) - plans.costOfTokens(sov.fairUseDailyTokens * 30, cfg)) < 1e-9);

  // A dearer model makes dearer plans: prices follow the model in use.
  const qwen = plans.config({ GROQ_MODEL: 'qwen/qwen3.8-27b' });
  assert.ok(plans.tierPrice(plans.tierById('adventurer', qwen), 'web', qwen).list > 2 * plans.tierPrice(plans.tierById('adventurer', cfg), 'web', cfg).list);
  assert.equal(plans.config({}).model, require('../game/narrative/models').defaultModel({}), 'priced for the model the narrator uses');
  // Everything is adjustable without code.
  assert.equal(plans.config({ EMBER_PLAN_MARGIN_USD: '5', EMBER_FREE_DAILY_TOKENS: '1000' }).marginUsd, 5);
  assert.equal(plans.listPrice(4.31), 4.49); assert.equal(plans.listPrice(4.50), 4.99); assert.equal(plans.listPrice(5.00), 5.49);
});

// ---------------------------------------------------------------
// Which plan fits
// ---------------------------------------------------------------
test('suggestion: a player a little over the free measure is pointed at the first paid plan, with headroom', () => {
  const cfg = plans.config({ GROQ_MODEL: 'openai/gpt-oss-120b' });
  const day = (tokens, denied = 0) => ({ tokens, calls: Math.round(tokens / 3400), denied });
  const fourteen = (d) => Array.from({ length: 14 }, () => d);

  // Uses the whole free measure every day and is turned away twice (about 10% over).
  const over = plans.recommend(fourteen(day(cfg.freeDailyTokens, 2)), 'peasant', cfg);
  assert.equal(over.tier, 'adventurer');
  assert.equal(over.change, 'upgrade');
  assert.ok(over.monthlyDemand > cfg.freeDailyTokens * 30 && over.monthlyDemand < cfg.freeDailyTokens * 30 * 1.2, 'demand is about 10% over');
  assert.ok(plans.tierById('adventurer', cfg).monthlyTokens >= over.neededMonthly, 'with the headroom included');

  // Well inside the free measure: no change.
  assert.equal(plans.recommend(fourteen(day(20000)), 'peasant', cfg).change, 'none');
  assert.equal(plans.recommend([], 'peasant', cfg).change, 'none');
  // Heavier players are pointed higher, the heaviest at the unlimited plan.
  assert.equal(plans.recommend(fourteen(day(400000)), 'peasant', cfg).tier, 'knight');
  assert.equal(plans.recommend(fourteen(day(1000000)), 'adventurer', cfg).tier, 'champion');
  assert.equal(plans.recommend(fourteen(day(2000000)), 'knight', cfg).tier, 'sovereign');
  // Paying for more than is used: a cheaper plan is suggested.
  const less = plans.recommend(fourteen(day(100000)), 'champion', cfg);
  assert.equal(less.tier, 'adventurer'); assert.equal(less.change, 'downgrade');
  // Someone who plays two days in fourteen is judged on their month, not their best day.
  const weekend = [...Array.from({ length: 12 }, () => day(0)), day(300000), day(300000)];
  assert.equal(plans.recommend(weekend, 'peasant', cfg).tier, 'adventurer');
});

// ---------------------------------------------------------------
// The cap on a single turn
// ---------------------------------------------------------------
test('per-turn cap: a call never sends more than the budget; old exchanges are dropped first', () => {
  const sys = 'S'.repeat(6000);
  const history = Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i}`.repeat(1500) }));
  const small = narrative.fitToBudget(sys, history, 'P'.repeat(3000), 24000);
  assert.equal(small.history.length, 8, 'within budget: untouched');
  const tight = narrative.fitToBudget(sys, history, 'P'.repeat(3000), 14000);
  const size = sys.length + tight.history.reduce((n, m) => n + m.content.length, 0) + tight.prompt.length;
  assert.ok(size <= 14000, `fits (${size})`);
  assert.ok(tight.history.length < 8 && tight.history.length % 2 === 0, 'whole exchanges dropped, oldest first');
  assert.equal(tight.history[tight.history.length - 1].content, history[7].content, 'the newest is kept');
  assert.equal(tight.prompt.length, 3000, 'the turn itself is whole');
  const huge = narrative.fitToBudget(sys, history, 'P'.repeat(60000), 14000);
  assert.equal(huge.history.length, 0);
  assert.ok(huge.prompt.length <= 8000 + 60 && /trimmed for length/.test(huge.prompt));
});

// ---------------------------------------------------------------
// Metering through the real server
// ---------------------------------------------------------------
test('free plan: AI narration stops when the daily measure is spent, play goes on, and tomorrow it is back', async () => {
  process.env.EMBER_FREE_DAILY_TOKENS = '10000';
  aiOn();
  const { c, playerId } = await account('free');
  await createCharacter(c, { name: 'Tally' });
  const key = `player:${playerId}`;

  // Play until the measure is spent.
  let turns = 0;
  while (used(key) < 10000 && turns < 12) { const r = await c.act(`I walk on and look about me, step ${turns++}`); assert.equal(r.status, 200); }
  assert.ok(used(key) >= 10000, 'the measure is spent');
  const row = db.getAiUsage(key, today(), today())[0];
  assert.equal(row.tokensIn, row.calls * 3000, 'prompt tokens are the provider\'s own count');
  assert.equal(row.tokensOut, row.calls * 400);
  assert.equal(row.denied, 0);

  // The next turn is told by the game's narrator, says why once, and costs nothing.
  const before = calls.length;
  const hp = sessions.get(c.sessionId).state.hp;
  const first = await c.act('I sit by the road and watch the carts');
  assert.equal(first.status, 200);
  assert.equal(calls.length, before, 'no AI call was made');
  assert.ok((first.output || '').length > 40, 'the turn is still told');
  assert.match(first.output, /AI narration is used up/);
  assert.match(first.output, /refills in about \d+ hours?/);
  assert.equal(first.narration, 'offline');
  assert.match(first.narrationNote || '', /used up/);
  assert.equal(sessions.get(c.sessionId).state.hp, hp, 'play is unchanged');
  const second = await c.act('I get up and walk on');
  assert.doesNotMatch(second.output, /AI narration is used up/, 'said once, not every turn');
  assert.equal(calls.length, before);
  assert.equal(db.getAiUsage(key, today(), today())[0].denied, 2, 'turned-away turns are counted (one per turn)');
  assert.equal(used(key), row.tokens, 'and cost nothing');

  // The plan screen says where the account stands and what would fit.
  const plan = await c.get('/plan');
  assert.equal(plan.success, true);
  assert.equal(plan.status.tier, 'peasant'); assert.equal(plan.status.allowed, false); assert.equal(plan.status.reason, 'daily-used');
  assert.equal(plan.status.daily.remaining, 0);
  assert.equal(plan.recommendation.change, 'upgrade');
  assert.deepEqual(plan.tiers.map(t => t.id), ['peasant', 'adventurer', 'knight', 'champion', 'sovereign']);
  assert.equal(plan.canBuy, false, 'nothing is sold until a payment provider is connected');
  assert.equal((await c.get('/plan?channel=ios')).channel, 'ios');
  assert.equal((await c.get('/plan?channel=evil')).channel, 'web');

  // Tomorrow the measure is whole again.
  meter._setClock(() => new Date(Date.now() + 24 * 3600 * 1000));
  try {
    const next = await c.act('I walk to the well at first light');
    assert.equal(calls.length > before, true, 'the AI narrates again');
    assert.equal(next.narration, 'ai');
    assert.doesNotMatch(next.output, /used up/);
  } finally { meter._setClock(null); }
});

test('paid plans: a grant brings the AI back at once; the pool, its end and a refund are all honoured', async () => {
  process.env.EMBER_FREE_DAILY_TOKENS = '3000';
  process.env.EMBER_TIER_ADVENTURER_TOKENS = '20000';
  aiOn();
  const { c, playerId } = await account('paid');
  await createCharacter(c, { name: 'Coin' });
  const key = `player:${playerId}`;
  while (used(key) < 3000) await c.act('I look around the square');
  let before = calls.length;
  await c.act('I wait');
  assert.equal(calls.length, before, 'free measure spent');

  // Paid: the monthly pool is used first.
  assert.equal(meter.grant(playerId, 'nonsense').success, false);
  assert.equal(meter.grant(playerId, 'peasant').success, false, 'the free plan is not something to grant');
  const g = meter.grant(playerId, 'adventurer', { source: 'test', externalRef: 'pay_123' });
  assert.equal(g.success, true);
  assert.equal(meter.grant(playerId, 'adventurer', { source: 'test', externalRef: 'pay_123' }).duplicate, true, 'the same payment grants once');
  assert.equal(db.listEntitlements(playerId).length, 1);
  await c.act('I walk to the market');
  assert.ok(calls.length > before, 'the AI narrates again');
  let plan = await c.get('/plan');
  assert.equal(plan.status.tier, 'adventurer'); assert.equal(plan.status.paid, true); assert.equal(plan.status.pool, 'plan');
  assert.equal(plan.status.monthly.allowance, 20000);
  assert.equal(plan.status.monthly.used, used(key), 'the period counts what was used since it began');

  // Pool spent: back to the daily measure (already spent today), so the game narrates.
  while (used(key) < 20000) await c.act('I walk on through the stalls');
  before = calls.length;
  const out = await c.act('I buy nothing and move along');
  assert.equal(calls.length, before);
  assert.match(out.output, /Adventurer narration is used up/);
  plan = await c.get('/plan');
  assert.equal(plan.status.reason, 'plan-used');
  assert.equal(plan.recommendation.change, 'upgrade');

  // A bigger plan covers it. Then a refund ends it.
  assert.equal(meter.grant(playerId, 'sovereign', { source: 'test', externalRef: 'pay_124' }).success, true);
  await c.act('I climb the hill');
  assert.ok(calls.length > before, 'the larger plan narrates');
  assert.equal((await c.get('/plan')).status.tier, 'sovereign');
  assert.equal(db.cancelEntitlements(playerId, new Date().toISOString(), { externalRef: 'pay_124' }), 1);
  assert.equal((await c.get('/plan')).status.tier, 'adventurer', 'the earlier plan is still in force');
  assert.equal(db.cancelEntitlements(playerId, new Date().toISOString()), 1);
  assert.equal((await c.get('/plan')).status.tier, 'peasant');

  // A plan that has run its month is over: no payment, no AI beyond the free measure.
  const other = await account('lapsed');
  const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
  assert.equal(meter.grant(other.playerId, 'knight', { from: old }).success, true);
  assert.equal(meter.status({ key: `player:${other.playerId}`, playerId: other.playerId, guest: false }).tier, 'peasant');
});

test('unlimited plan: no monthly limit, but a daily ceiling stops a runaway bill', async () => {
  process.env.EMBER_FREE_DAILY_TOKENS = '3000';
  process.env.EMBER_TIER_SOVEREIGN_DAILY_TOKENS = '9000';
  aiOn();
  const { c, playerId } = await account('sov');
  await createCharacter(c, { name: 'Crown' });
  meter.grant(playerId, 'sovereign', { source: 'test' });
  const key = `player:${playerId}`;
  let guard = 0;
  while (used(key) < 9000 && guard++ < 12) await c.act(`I pace the hall, turn ${guard}`);
  assert.ok(used(key) >= 9000 && used(key) > 3000, 'well past the free measure, up to the ceiling');
  const before = calls.length;
  const r = await c.act('I pace the hall once more');
  assert.equal(calls.length, before);
  assert.match(r.output, /today's ceiling/);
  const plan = await c.get('/plan');
  assert.equal(plan.status.reason, 'fair-use');
  assert.equal(plan.status.monthly.allowance, null);
});

test('guests: a smaller measure, counted per network so a new guest session is not a refill', async () => {
  process.env.EMBER_GUEST_DAILY_TOKENS = '3000';
  aiOn();
  const g1 = await guest();
  await createCharacter(g1, { name: 'Drift' });
  const key = meter.ownerOf({ session: { playerId: null }, ip: '127.0.0.1' }).key;
  assert.match(key, /^guest:[0-9a-f]{32}$/, 'the address is stored only as a keyed hash');
  let guard = 0;
  while ((await g1.get('/plan')).status.allowed && guard++ < 12) await g1.act(`I wander, ${guard}`);
  const st = (await g1.get('/plan')).status;
  assert.equal(st.guest, true); assert.equal(st.allowed, false); assert.equal(st.daily.allowance, 3000);
  assert.match(st.message, /free account/);

  const g2 = await guest();                         // a brand new guest, same network
  await createCharacter(g2, { name: 'Drift Two' });
  const before = calls.length;
  await g2.act('I wander again');
  assert.equal(calls.length, before, 'no fresh allowance');
});

test('no metering outside a request, and none when the AI is off anyway', async () => {
  aiOn();
  const { createFreshState } = require('../game/state');
  const ch = require('../game/character');
  const s = createFreshState();
  s.creation.phase = 5;
  s.character = { name: 'Script', age: 25, gender: 'female', background: 'farmer', region: 'thornwick' };
  s.stats = ch.calculateStats(25, 'farmer', 'average'); ch.recalculateResources(s); s.hp = s.maxHp;
  const before = calls.length;
  const r = await narrative.processNarrative(s, 'I walk on', []);
  assert.equal(r.aiSuccess, true, 'a script or unit test is not gated');
  assert.ok(calls.length > before);

  process.env.NARRATIVE_OFFLINE = '1';
  const { c, playerId } = await account('off');
  await createCharacter(c, { name: 'Quiet' });
  await c.act('I walk on');
  assert.equal(used(`player:${playerId}`), 0);
  assert.equal(db.getAiUsage(`player:${playerId}`, today(), today()).length, 0, 'offline turns are neither charged nor counted as turned away');
});
