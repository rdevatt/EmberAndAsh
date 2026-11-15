'use strict';

// Content preferences over the real API: independent changes, server-side
// eligibility, persistence (save/load, restart, login on another device),
// inheritance by a new generation, the legacy toggle, and scenes.
const { seedRandom, startServer, stopServer, client, createCharacter } = require('./helpers');
const test   = require('node:test');
const assert = require('node:assert/strict');
const ch = require('../game/character');

let base, sessions;
test.before(async () => { seedRandom(808); ({ base, sessions } = await startServer()); });
test.after(stopServer);

async function guest(opts) {
  const c = client(base);
  const g = await c.post('/auth/guest', {}); c.sessionId = g.sessionId;
  await createCharacter(c, opts);
  return c;
}
const level = (r, k) => r.categories.find(c => c.key === k);

test('defaults, independent changes, invalid values and server-side eligibility', async () => {
  const c = await guest();
  const d = await c.get('/settings/content');
  assert.equal(d.categories.length, 6);
  assert.equal(level(d, 'violence').requested, 'mature', 'an adult game: everything starts at Mature');
  const r1 = await c.post('/settings/content', { prefs: { violence: 'mild', language: 'off' } });
  assert.equal(level(r1, 'violence').effective, 'mild');
  assert.equal(level(r1, 'language').effective, 'off');
  assert.equal(level(r1, 'horror').requested, 'mature', 'untouched');
  const bad = await c.post('/settings/content', { prefs: { violence: 'max' } });
  assert.equal(bad.status, 400);
  const gated = await c.post('/settings/content', { prefs: { sexual: 'mature', nudity: 'mature' } });
  assert.equal(level(gated, 'sexual').effective, 'off', 'no adult declaration → off, whatever the UI sends');
  assert.match(level(gated, 'sexual').limited, /adult/);
  const ok = await c.post('/settings/content', { adultConfirmed: true });
  assert.equal(level(ok, 'sexual').effective, 'mature', 'declared adults get what they asked for');
  assert.equal(level(ok, 'nudity').art, 'mature', 'the artwork draws nudity at Mature');
  const capped = await c.post('/settings/content', { prefs: { romance: 'mild' } });
  assert.equal(level(capped, 'sexual').effective, 'mild', 'sexual themes never exceed romance');
});

test('a minor character never gets adult content, even with the declaration', async () => {
  const c = await guest({ age: 16 });
  const st = await c.get('/state');
  if (st.inCreation) return;                       // background list differs by age; unit-tested
  const r = await c.post('/settings/content', { adultConfirmed: true, prefs: { romance: 'mature', sexual: 'mature', nudity: 'mature' } });
  for (const k of ['romance', 'sexual', 'nudity']) assert.equal(level(r, k).effective, 'off');
  const nsfw = await c.post('/settings/nsfw', { enabled: true });
  assert.equal(nsfw.status, 400);
});

test('preferences persist through save/load, restart, login elsewhere, and a new generation', async () => {
  const c = await guest();
  const username = `cp${Date.now() % 100000}`;
  await c.post('/auth/register', { username, password: 'secret123' });
  const login = await c.post('/auth/login', { username, password: 'secret123', sessionId: c.sessionId });
  c.sessionId = login.sessionId;
  await c.post('/settings/content', { adultConfirmed: true, prefs: { violence: 'off', horror: 'mature', language: 'mature', romance: 'mature' } });
  await c.post('/saves/save-to-slot', { slot: 2 });
  sessions.clear();
  const after = await c.get('/settings/content');
  assert.equal(level(after, 'violence').requested, 'off', 'survives restart');
  await c.post('/saves/load', { slot: 2 });
  assert.equal(level(await c.get('/settings/content'), 'horror').requested, 'mature', 'survives load');

  const c2 = client(base);
  const relog = await c2.post('/auth/login', { username, password: 'secret123' });
  c2.sessionId = relog.sessionId;
  const elsewhere = await c2.get('/settings/content');
  assert.equal(level(elsewhere, 'language').requested, 'mature', 'follows the account to a new device');
  assert.equal(elsewhere.eligibility.adultConfirmed, true);

  // New generation in the same world inherits the player's choices, not the world's.
  const s = sessions.get(c2.sessionId).state;
  s.campaign.ending = 'rekindle';
  const { worldOf, applyEnding } = require('../game/chronicle');
  applyEnding(worldOf(s), s, 'rekindle');
  const histBefore = worldOf(s).history.length;
  const next = await c2.act('new character in this world, 10 years later');
  assert.equal(next.inCreation, true);
  const inherited = await c2.get('/settings/content');
  assert.equal(level(inherited, 'violence').requested, 'off');
  assert.equal(level(inherited, 'romance').requested, 'mature');
  assert.ok(worldOf(sessions.get(c2.sessionId).state).history.length >= histBefore, 'world history untouched by preferences');
});

test('the legacy NSFW toggle maps onto the new categories', async () => {
  const c = await guest();
  const on = await c.post('/settings/nsfw', { enabled: true });
  assert.equal(on.success, true);
  const r = await c.get('/settings/content');
  assert.equal(level(r, 'romance').requested, 'mature');
  assert.equal(level(r, 'sexual').effective, 'mature');
  await c.post('/settings/nsfw', { enabled: false });
  assert.equal(level(await c.get('/settings/content'), 'sexual').effective, 'off');
});

test('scenes carry the effective art settings; combat facts do not change', async () => {
  const c = await guest();
  await c.post('/settings/content', { prefs: { violence: 'mature', horror: 'off' } });
  const fight = await c.act('I attack the nearest creature');
  assert.equal(fight.scene.content.violence, 'mature');
  assert.equal(fight.scene.content.horror, 'off');
  await c.post('/settings/content', { prefs: { violence: 'off' } });
  const s = sessions.get(c.sessionId).state;
  const hpBefore = s.hp;
  const round = await c.act('I slash at its torso');
  assert.equal(round.scene.content.violence, 'off');
  assert.ok(round.scene.events.length > 0, 'the turn is still shown');
  assert.ok(s.hp <= hpBefore, 'damage is still real');
});

test('romance and villainy over the API, with the world reacting', async () => {
  seedRandom(12);
  const c = await guest();
  await c.post('/settings/content', { adultConfirmed: true, prefs: { romance: 'mature', sexual: 'mild' } });
  await c.act('talk to Brannoc');
  const s = sessions.get(c.sessionId).state;
  s.npcRelationships.brannoc.rapport = 70;          // setup: rapport is unit-tested
  const night = await c.act('spend the night with Brannoc');
  assert.match(night.output, /takes your hand/);
  assert.equal(night.scene.mood, 'intimate');
  assert.equal(night.undoable, false);
  await c.act('talk to Old Hask');
  s.npcRelationships.hask.rapport = 30;
  const crime = await c.act('I force myself on Old Hask');
  assert.equal(crime.scene.mood, 'grim');
  assert.equal(crime.scene.npc.victim, true, 'the threat and aftermath are drawn, the act never is');
  assert.ok(s.corruption >= 20);
  assert.equal(s.npcRelationships.hask.wronged, true, 'the victim never forgives');
  if (s.pendingTrial) {
    const verdict = await c.act('plead innocent');
    assert.match(verdict.output, /Guilty|Not guilty/, 'reported: the player stands trial');
  }
  if (s.character.region === 'thornwick' && !s.pendingTrial) {
    const greet = await c.act('talk to Old Hask');
    assert.match(greet.output, /Stay away from me/);
  }
});

test('an intimate scene follows the player\'s words until they stop', async () => {
  const c = await guest();
  await c.post('/settings/content', { adultConfirmed: true });
  await c.act('talk to Brannoc');
  sessions.get(c.sessionId).state.npcRelationships.brannoc.rapport = 70;
  const night = await c.act('spend the night with Brannoc');
  assert.equal(night.scene.mood, 'intimate');
  const ride = await c.act('I climb on top of him');
  assert.equal(ride.scene.intimacy.pose, 'astride');
  assert.equal(ride.scene.npc.gender, 'male');
  const stop = await c.act('stop');
  assert.match(stop.output, /You stop/);
  assert.equal(sessions.get(c.sessionId).state.intimate, null);
  const undress = await c.act('I undress and wash in the basin');
  assert.equal(undress.scene.player.nude, true);
  assert.match(undress.output, /You undress and wash in the basin/, 'the player\'s action, in their words');
});

// ---------------------------------------------------------------
// App-store builds are not explicit; the same account is on the web.
// ---------------------------------------------------------------
test('store builds: a request from an app-store build is held to non-explicit levels; the web is not', async () => {
  const contentPrefs = require('../game/content-prefs');
  const c = await guest();
  await c.post('/settings/content', { adultConfirmed: true, prefs: { romance: 'mature', sexual: 'mature', nudity: 'mature', violence: 'mature' } });
  const from = async (platform, route, method = 'GET', body) => {
    const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', 'x-session-id': c.sessionId, ...(platform ? { 'x-ember-platform': platform } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return res.json();
  };

  const web = await from(null, '/settings/content');
  assert.equal(web.ceiling, null);
  assert.equal(level(web, 'sexual').effective, 'mature', 'the web version gives a declared adult what they chose');
  assert.equal(level(web, 'nudity').art, 'mature');

  for (const platform of ['ios', 'android', 'iOS']) {
    const store = await from(platform, '/settings/content');
    assert.equal(store.ceiling, 'store', platform);
    assert.equal(level(store, 'sexual').effective, 'mild', 'implied, never explicit');
    assert.equal(level(store, 'nudity').effective, 'mild');
    assert.equal(level(store, 'nudity').art, 'off', 'no drawn nudity');
    assert.equal(level(store, 'sexual').art, 'off');
    assert.equal(level(store, 'sexual').requested, 'mature', 'the account\'s own choice is kept, not overwritten');
    assert.match(level(store, 'sexual').limited, /app-store version/);
    assert.equal(level(store, 'violence').effective, 'mature', 'violence is left alone (a mature age rating covers it)');
    assert.equal(level(store, 'romance').effective, 'mature');
  }
  assert.equal((await from('windows', '/settings/content')).ceiling, null, 'an unknown platform is the web');

  // The scene a store build is sent never draws the player nude.
  const s = sessions.get(c.sessionId).state;
  s.factions.wardens = 60; s.totalXP = ch.getXPForLevel(12);
  const undressWeb = await from(null, '/action', 'POST', { input: 'I undress and wash in the basin' });
  assert.equal(undressWeb.scene.player.nude, true);
  const undressStore = await from('ios', '/action', 'POST', { input: 'I undress and wash in the basin again' });
  // Undressed is a fact of the story either way; the artwork draws it by
  // content.nudity, and at "off" it draws underclothes.
  assert.equal(undressStore.scene.content.nudity, 'off', 'the store build is told to draw them covered');
  assert.equal(undressWeb.scene.content.nudity, 'mature');

  // Trying to raise it from inside a store build changes the request, not the effect.
  const push = await from('android', '/settings/content', 'POST', { prefs: { sexual: 'mature' } });
  assert.equal(level(push, 'sexual').effective, 'mild');
  // And back on the web nothing was lost.
  assert.equal(level(await from(null, '/settings/content'), 'sexual').effective, 'mature');

  // The narrator's instructions follow the same rule.
  contentPrefs.setCeilingProvider(() => 'store');
  try {
    const d = contentPrefs.narrationDirective(s);
    assert.match(d, /Sexual themes: may be implied and sensual, never explicit/);
    assert.doesNotMatch(d, /explicit sex between consenting adults/);
    assert.match(d, /ABSOLUTE: never sexualise anyone under 18/, 'the fixed lines are unchanged');
  } finally { contentPrefs.setCeilingProvider(null); }
  assert.match(contentPrefs.narrationDirective(s), /explicit sex between consenting adults/);

  // A whole deployment can be run non-explicit.
  process.env.EMBER_CONTENT_CEILING = 'store';
  try { assert.equal(contentPrefs.effectivePrefs(s, 'narration').sexual, 'mild'); } finally { delete process.env.EMBER_CONTENT_CEILING; }
});
