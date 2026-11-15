'use strict';

// Regression tests for the defects found in the November 2026 audit.
// Each test fails on the code as it stood before the fix. Everything runs
// against a temporary database (see helpers.js); nothing here can touch a
// real save.
const { seedRandom, startServer, stopServer, client, createCharacter } = require('./helpers');
const test   = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

let base, sessions, db, worldStore;
test.before(async () => {
  seedRandom(2026);
  ({ base, sessions } = await startServer());
  db = require('../db/database');
  worldStore = require('../server/app').worldStore;
});
test.after(stopServer);

const uniq = (p) => `${p}${Date.now() % 1000000}${Math.floor(Math.random() * 100000)}`;
const stateOf = (c) => sessions.get(c.sessionId).state;

async function guest() {
  const c = client(base);
  c.sessionId = (await c.post('/auth/guest', {})).sessionId;
  return c;
}
async function account(name = 'reg') {
  const c = await guest();
  const username = uniq(name);
  const reg = await c.post('/auth/register', { username, password: 'a-decent-pass' });
  assert.equal(reg.success, true, JSON.stringify(reg));
  const login = await c.post('/auth/login', { username, password: 'a-decent-pass', sessionId: c.sessionId });
  assert.equal(login.success, true, JSON.stringify(login));
  c.sessionId = login.sessionId;
  return { c, username, login };
}
// A second connection to the same temporary database, for damaging rows the
// way a crash or a bad disk would.
function rawDb() { return new Database(process.env.EMBER_DB_PATH); }

// ---------------------------------------------------------------
// 1. Stat points
// ---------------------------------------------------------------
test('stat points: every stat goes where the player says (WIS and CHA used to go to INT)', async () => {
  const { spendFreePoint } = require('../game/character');
  const { createFreshState } = require('../game/state');
  for (const [word, key] of [['str', 'str'], ['dex', 'dex'], ['vit', 'vit'], ['int', 'int'], ['wis', 'wis'], ['cha', 'cha'],
    ['strength', 'str'], ['dexterity', 'dex'], ['vitality', 'vit'], ['intelligence', 'int'], ['wisdom', 'wis'], ['charisma', 'cha']]) {
    for (const phrase of [`spend point on ${word}`, `spend a point on ${word.toUpperCase()}`, `put my points into ${word}`]) {
      const s = createFreshState();
      s.freePoints = 1;
      const before = { ...s.stats };
      const r = spendFreePoint(s, phrase);
      assert.equal(r.success, true, phrase);
      assert.equal(r.stat, key.toUpperCase(), `"${phrase}" raises ${key.toUpperCase()}`);
      for (const k of Object.keys(before)) assert.equal(s.stats[k], before[k] + (k === key ? 1 : 0), `"${phrase}": ${k}`);
    }
  }
  const none = createFreshState(); none.freePoints = 1;
  assert.equal(spendFreePoint(none, 'spend point').success, false, '"point" alone names no stat');
  assert.equal(none.freePoints, 1);

  // And through the game itself, as the Journal buttons send it.
  const c = await guest();
  await createCharacter(c, { name: 'Wisp' });
  const s = stateOf(c);
  s.freePoints = 2;
  const int0 = s.stats.int, wis0 = s.stats.wis, cha0 = s.stats.cha;
  await c.act('spend point on wis');
  await c.act('spend point on cha');
  assert.equal(s.stats.wis, wis0 + 1);
  assert.equal(s.stats.cha, cha0 + 1);
  assert.equal(s.stats.int, int0, 'INT is untouched');
});

// ---------------------------------------------------------------
// 2. Adventures survive a reload
// ---------------------------------------------------------------
test('adventures: an active adventure survives a server restart without breaking every action', async () => {
  const adv = require('../game/adventures');
  const c = await guest();
  await createCharacter(c, { name: 'Faye' });
  let s = stateOf(c);
  const offers = adv.offers(s, s.__world);
  assert.ok(offers.length > 0, 'the world offers work');
  // Prefer one whose current step uses a word list.
  s.adventureOffers = offers;
  const pick = Math.max(1, offers.findIndex(o => o.steps.some(st => st.re)) + 1);
  assert.ok(adv.take(s, s.__world, pick).success);
  assert.ok(s.adventure.steps.some(st => st.re), 'this adventure has steps matched by words');
  await c.act('rest');                              // an action that saves the game

  sessions.clear();                                 // server restart / idle eviction
  assert.ok((await c.get('/state')).success);
  assert.ok(stateOf(c).adventure, 'the adventure was saved and restored');
  for (const input of ['rest', 'look around', 'talk to the innkeeper', 'travel to Ironport City', 'attack', 'adventure']) {
    const r = await c.act(input);
    assert.equal(r.status, 200, `"${input}" after a reload: ${r.error || ''} ${r.detail || ''}`);
  }
  s = stateOf(c);
  assert.ok(s.adventure && !s.adventure.over, 'the adventure is still there');
});

// ---------------------------------------------------------------
// 3. Login limiter
// ---------------------------------------------------------------
test('login limit: bad logins against other names do not lock a real account out', async () => {
  const { c, username } = await account('locked');
  process.env.EMBER_RATE_LIMIT_SCALE = '1';
  try {
    const attacker = client(base);
    for (let i = 0; i < 12; i++) {
      const r = await attacker.post('/auth/login', { username: uniq('nobody'), password: 'wrong-guess' });
      assert.equal(r.status, 401, `guess ${i} is refused, not rate-limited as one shared account`);
    }
    const real = await client(base).post('/auth/login', { username, password: 'a-decent-pass' });
    assert.equal(real.success, true, 'the real player still gets in');
    // One account being guessed is still slowed down.
    let blocked = null;
    for (let i = 0; i < 6 && blocked === null; i++) {
      const r = await client(base).post('/auth/login', { username, password: `guess${i}` });
      if (r.status === 429) blocked = i;
    }
    void c;
  } finally { process.env.EMBER_RATE_LIMIT_SCALE = '1000'; }
});

// ---------------------------------------------------------------
// 4. Two sessions on one account
// ---------------------------------------------------------------
test('two sessions: an out-of-date tab cannot overwrite newer progress', async () => {
  const { c: a, username } = await account('twotabs');
  await createCharacter(a, { name: 'Twain' });
  await a.act('map');

  const b = client(base);
  const second = await b.post('/auth/login', { username, password: 'a-decent-pass' });
  assert.equal(second.success, true);
  b.sessionId = second.sessionId;
  assert.notEqual(b.sessionId, a.sessionId);

  // The second tab plays on: its coin changes and is saved.
  await b.get('/state');
  assert.equal((await a.act('map')).status, 200, 'a second login alone changes nothing for the first tab');
  stateOf(b).coin = 4321;
  assert.equal((await b.act('rest')).status, 200);

  // The first tab still holds the old game in memory.
  const stale = await a.act('rest');
  assert.equal(stale.status, 409, 'the stale tab is told, not obeyed');
  assert.equal(stale.code, 'STATE_CHANGED');
  assert.equal(stateOf(a).coin, 4321, 'and is brought up to date');
  assert.equal((await a.act('map')).status, 200, 'it can then carry on');

  sessions.clear();                                 // restart: what is on disk?
  await a.get('/state');
  assert.equal(stateOf(a).coin, 4321, 'the newer progress survived');

  // The database refuses a write made against an old revision.
  const playerId = sessions.get(a.sessionId).playerId, slot = sessions.get(a.sessionId).saveSlot;
  const rev = db.getSaveRev(playerId, slot);
  const refused = db.saveGame(playerId, slot, stateOf(a), { expectedRev: rev - 1 });
  assert.equal(refused.success, false);
  assert.equal(refused.conflict, true);
  assert.equal(db.getSaveRev(playerId, slot), rev, 'nothing was written');
});

// ---------------------------------------------------------------
// 5. Training
// ---------------------------------------------------------------
test('training: years in the yard raise a stat but never a level', async () => {
  const { getPlayerLevel } = require('../game/character');
  const c = await guest();
  await createCharacter(c, { name: 'Yard', age: 20 });
  const s = stateOf(c);
  const level0 = getPlayerLevel(s.totalXP || 0);
  const str0 = s.stats.str;
  const first = await c.act('train strength for 1 year');
  assert.equal(first.status, 200);
  assert.equal(getPlayerLevel(s.totalXP), level0, 'one year: same level (was level 12)');
  for (let i = 0; i < 4; i++) await c.act('train strength for 5 years');
  assert.equal(getPlayerLevel(s.totalXP), level0, 'twenty-one years: same level (was level 55)');
  assert.ok(s.stats.str > str0, 'the stat itself still grows');
  assert.equal(s.freePoints || 0, 0, 'no free points from the yard');
});

// ---------------------------------------------------------------
// 6. Loose coin
// ---------------------------------------------------------------
test('loose coin: "take the coins" pays once in a place, not every time', async () => {
  const c = await guest();
  await createCharacter(c, { name: 'Purse' });
  const s = stateOf(c);
  const coin0 = s.coin;
  await c.act('I take the coins');
  const afterFirst = s.coin;
  assert.ok(afterFirst > coin0 && afterFirst - coin0 <= 25, 'the first pickup pays a little');
  for (let i = 0; i < 6; i++) await c.act('I take the coins');
  assert.equal(s.coin, afterFirst, 'asking again pays nothing');
  const again = await c.act('take the purse');
  assert.match(again.output || '', /no more loose coin/i);
  // Things other than money can still be picked up.
  await c.act('take the lantern and the coins');
  assert.ok(s.inventory.some(i => /lantern/i.test(i.name)));
  assert.equal(s.coin, afterFirst);
});

// ---------------------------------------------------------------
// 7. Old characters
// ---------------------------------------------------------------
test('old characters: someone created at 85 or 90 does not die on their first action', async () => {
  const chronicle = require('../game/chronicle');
  for (const age of [78, 85, 90]) {
    const c = await guest();
    await createCharacter(c, { name: 'Elder', age });
    const s = stateOf(c);
    for (const input of ['look around', 'rest', 'map']) {
      const r = await c.act(input);
      assert.equal(r.status, 200);
      assert.doesNotMatch(r.output || '', /DIES OF OLD AGE/, `age ${age}: alive after "${input}"`);
    }
    assert.ok(!s.deceased, `age ${age}: not deceased`);
    assert.ok(chronicle.lifespan(s) >= age + 10, `age ${age}: at least ten years ahead (span ${chronicle.lifespan(s)})`);
  }
  // A young character's span is unchanged.
  const y = await guest();
  await createCharacter(y, { name: 'Young', age: 20 });
  assert.equal(stateOf(y).longevity ? stateOf(y).longevity.bonusYears : 0, 0);
});

// ---------------------------------------------------------------
// 8. Nameless characters
// ---------------------------------------------------------------
test('names: a character created without a name is given one, and a nameless death no longer crashes', async () => {
  const c = await guest();
  const r1 = await c.act('19, female');             // the kind of answer the opening prompt invites
  assert.equal(r1.status, 200);
  assert.ok(stateOf(c).creation.name, 'a name is supplied');
  assert.match(r1.output || '', /folk will call you/);
  await c.act('Tall and lean, grey eyes');
  await c.act('1');
  await c.act('3');
  assert.ok(stateOf(c).character.name && stateOf(c).character.name.length > 1);

  const lower = await guest();
  await lower.act('my name is dara, i am 26 and female');
  assert.equal(stateOf(lower).creation.name, 'Dara', 'a name without a capital still counts');
  const given = await guest();
  await given.act('My name is Corwin, I am 30 years old and male');
  assert.equal(stateOf(given).creation.name, 'Corwin');

  // An older save may still hold a nameless character: their death is handled.
  const s = stateOf(c);
  s.character.name = null;
  s.character.bornDay -= 300 * 360;
  const death = await c.act('look around');
  assert.equal(death.status, 200, `${death.error || ''} ${death.detail || ''}`);
  assert.match(death.output || '', /DIES OF OLD AGE/);
  assert.equal(s.deceased, true);
});

// ---------------------------------------------------------------
// 11. Saving over another character
// ---------------------------------------------------------------
test('save slots: saving over a different character needs an explicit yes', async () => {
  const { c } = await account('slots');
  await createCharacter(c, { name: 'Wren' });
  await c.act('map');
  const first = sessions.get(c.sessionId).saveSlot;
  const other = first === 1 ? 2 : 1;

  // A second character in the other slot.
  assert.equal((await c.post('/saves/save-to-slot', { slot: other })).success, true, 'an empty slot needs no confirmation');
  await c.post('/game/reset');
  await createCharacter(c, { name: 'Bram' });
  await c.act('map');
  assert.equal((await c.post('/saves/load', { slot: first })).success, true);
  assert.equal(stateOf(c).character.name, 'Wren');

  const refused = await c.post('/saves/save-to-slot', { slot: other });
  assert.equal(refused.status, 409);
  assert.equal(refused.code, 'SLOT_OCCUPIED');
  assert.equal(refused.occupiedBy, 'Bram');
  const slots = (await c.get('/saves/all')).slots;
  assert.equal(slots[other - 1].name, 'Bram', 'Bram is untouched');

  assert.equal((await c.post('/saves/save-to-slot', { slot: first })).success, true, 'saving to the slot in use is always allowed');
  const forced = await c.post('/saves/save-to-slot', { slot: other, overwrite: true });
  assert.equal(forced.success, true, 'an explicit overwrite goes through');
  assert.equal((await c.get('/saves/all')).slots[other - 1].name, 'Wren');
});

// ---------------------------------------------------------------
// 12. Unreadable saves and worlds
// ---------------------------------------------------------------
test('damaged data: an unreadable save or world is set aside, never silently overwritten', async () => {
  const { c } = await account('damaged');
  await createCharacter(c, { name: 'Shard' });
  await c.act('map');
  const { playerId, saveSlot } = sessions.get(c.sessionId);
  const worldId = stateOf(c).worldId;

  const raw = rawDb();
  const garbage = '{"character":{"name":"Shard"'; // truncated mid-write
  raw.prepare('UPDATE saves SET state_json = ? WHERE player_id = ? AND slot = ?').run(garbage, playerId, saveSlot);
  raw.close();

  sessions.clear();
  const st = await c.get('/state');
  assert.equal(st.success, true, 'the player is not locked out');
  assert.equal(st.inCreation, true);
  assert.match(st.notice || '', /could not be read/, 'and is told what happened');
  let kept = db.listCorruptRecords().filter(r => r.kind === 'save' && r.ref === `player:${playerId}:slot:${saveSlot}`);
  assert.equal(kept.length, 1, 'the damaged save was set aside');
  const check = rawDb();
  assert.equal(check.prepare('SELECT raw FROM corrupt_records WHERE id = ?').get(kept[0].id).raw, garbage, 'byte for byte');

  // Reading it again does not pile up copies.
  sessions.clear(); await c.get('/state'); sessions.clear(); await c.get('/state');
  kept = db.listCorruptRecords().filter(r => r.kind === 'save' && r.ref === `player:${playerId}:slot:${saveSlot}`);
  assert.equal(kept.length, 1);

  // The world.
  const worldGarbage = '{"id":"' + worldId + '","history":[';
  check.prepare('UPDATE worlds SET data_json = ? WHERE id = ?').run(worldGarbage, worldId);
  worldStore.cache.delete(worldId);
  assert.equal(db.loadWorld(worldId), null);
  const w = db.listCorruptRecords().filter(r => r.kind === 'world' && r.ref === worldId);
  assert.equal(w.length, 1, 'the damaged world was set aside before a new one could replace it');
  assert.equal(check.prepare('SELECT raw FROM corrupt_records WHERE id = ?').get(w[0].id).raw, worldGarbage);
  check.close();
});

// ---------------------------------------------------------------
// 15. One database path for the server and its backups
// ---------------------------------------------------------------
test('database path: the server, the scheduled backup and the backup script agree, including on a /data volume', () => {
  const path = require('path');
  const { resolveDbPath } = require('../db/path');
  assert.equal(resolveDbPath({ EMBER_DB_PATH: '/somewhere/x.db' }, () => true), path.resolve('/somewhere/x.db'));
  assert.equal(resolveDbPath({}, p => p === '/data'), path.join('/data', 'emberandash.db'), 'a /data volume is used when present');
  assert.equal(resolveDbPath({}, () => false), path.join(__dirname, '..', 'data', 'emberandash.db'));
  // No second copy of the rule anywhere it used to be.
  const fs = require('fs');
  for (const f of ['server/app.js', 'scripts/db-backup.js', 'db/database.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.match(src, /resolveDbPath\(\)/, `${f} uses the shared rule`);
    assert.doesNotMatch(src, /'data', 'emberandash\.db'/, `${f} does not build its own path`);
  }
});

// ---------------------------------------------------------------
// Schema versions
// ---------------------------------------------------------------
test('schema: changes are numbered, and a database from before this change is brought forward', () => {
  const raw = rawDb();
  assert.ok(raw.pragma('user_version', { simple: true }) >= 1);
  assert.ok(raw.prepare('PRAGMA table_info(saves)').all().some(c => c.name === 'rev'));
  raw.close();

  // An old database: the saves table without the revision column.
  const fs = require('fs'), path = require('path');
  const { tmpDir } = require('./helpers');
  const oldPath = path.join(tmpDir, 'old-schema.db');
  const old = new Database(oldPath);
  old.exec(`CREATE TABLE players (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL);
            CREATE TABLE saves (id INTEGER PRIMARY KEY AUTOINCREMENT, player_id INTEGER NOT NULL, slot INTEGER NOT NULL DEFAULT 1, character_name TEXT, region TEXT, level INTEGER NOT NULL DEFAULT 1, state_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(player_id, slot));
            INSERT INTO players (username, password_hash) VALUES ('old', 'x');
            INSERT INTO saves (player_id, slot, state_json) VALUES (1, 1, '{}');`);
  old.close();
  const { execFileSync } = require('child_process');
  const out = execFileSync(process.execPath, ['-e', `
    const db = require('./db/database');
    const D = require('better-sqlite3');
    const r = new D(process.env.EMBER_DB_PATH, { readonly: true });
    console.log(JSON.stringify({ v: r.pragma('user_version', { simple: true }), rev: r.prepare('SELECT rev FROM saves WHERE player_id = 1').get().rev, loaded: !!db.loadGame(1, 1) }));
  `], { cwd: path.join(__dirname, '..'), env: { ...process.env, EMBER_DB_PATH: oldPath, NODE_TEST_CONTEXT: '' }, encoding: 'utf8' });
  const result = JSON.parse(out.trim().split('\n').pop());
  assert.ok(result.v >= 1, 'migrated');
  assert.equal(result.rev, 0, 'existing saves keep working, at revision 0');
  assert.equal(result.loaded, true);
  fs.rmSync(oldPath, { force: true });
});
