'use strict';

// =============================================================
// EMBER AND ASH — SERVER
// Express API. Handles sessions, auth, and the game loop.
// One route does one thing. No game logic lives here.
// =============================================================

require('dotenv').config();

const express  = require('express');
const security = require('./security');
const path     = require('path');
const { randomUUID: uuidv4 } = require('crypto');
const bcrypt   = require('bcryptjs');
const { REGIONS } = require('../game/constants');
// Game modules
const { createFreshState, validateState, isInCreation, isReady, isDead } = require('../game/state');
const { processCreationInput, buildCharacterPanelData, getPlayerLevel, spendFreePoint, recalculateResources } = require('../game/character');
const { detectCombatIntent, detectFleeIntent, isPassiveAction, applyCombatRound, applyFleeAttempt, checkAmbientEncounter, spawnEnemy, buildEnemyInspectData, updateActionProgress, buildEnemyPanelData } = require('../game/combat');
const { resolveProfessionTask, processPendingProgressEvents, processClassOfferResponse, processProfessionOfferResponse, buildProgressionPanelData } = require('../game/professions');
const { 
  addCoin, detectCoinIntent, processPendingCoinEvents, tryOpenShop, tryCloseShop, checkShopCustomerEvent, 
  recoverGear, saveGearAtDeath, buildEconomyPanelData, checkIntimacyAvailable, changeReputation, 
  formatCoin, equipCraftedItem, sellCraftedItem,
  // NEW: Equipment and companion functions
  detectEquipIntent, processEquipCommand, 
  addCompanion, removeCompanion, detectCompanionIntent, getCompanionsDisplay,
  buildBackpackSummary,
  addItem,
  removeItem,
  findInventoryItem,
  hasItem
} = require('../game/economy');
const { processNarrative, buildRightPanelData, buildEventAnnouncements } = require('../game/narrative');
const { detectBoardIntent, detectQuestAccept, refreshBoard, getBoardQuests, acceptQuestByIndex, acceptQuest, buildBoardDisplayData, buildBoardInspectHint, checkQuestProgress, processQuestCompletions, buildActiveQuestContext } = require('../game/quests');
const { calculateEnemyXP } = require('../game/combat');
const registerAuthRoutes = require('./routes/auth');
const registerSaveRoutes = require('./routes/saves');
const registerQuestRoutes = require('./routes/quests');
const registerSettingsRoutes = require('./routes/settings');
const registerStateRoutes = require('./routes/state');
const registerGameplayRoutes = require('./routes/gameplay');

// Database
const db = require('../db/database');


// =============================================
// APP SETUP
// =============================================
const app  = express();
const PORT = process.env.PORT || 3000;

// Behind a proxy (Railway, nginx) set TRUST_PROXY=1 so HTTPS and client
// IPs are seen correctly (HSTS, rate limits).
if (process.env.TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);
app.disable('x-powered-by');
app.use(security.securityHeaders);
app.use(security.corsPolicy());
app.use('/api/', ...security.limits.api);
// The body is parsed before the per-route limiters: the login limiter keys
// on the username in the body, and without a parsed body every account
// shared one bucket (eight bad logins locked everybody out).
app.use(express.json({ limit: '64kb' }));
// From here on, any AI narration made while serving a request is charged to
// that request's account (see narration-meter.js). Mounted after the body is
// read so the request's context is not lost across the body stream.
const narrationMeter = require('./narration-meter')(db, { clientIp: security.clientIp });
require('../game/narrative/core').setUsageGate(narrationMeter.gate);
app.use('/api/', narrationMeter.middleware);
// App-store builds name their platform on every request (X-Ember-Platform:
// ios | android) and are served the non-explicit version of the game.
require('../game/content-prefs').setCeilingProvider(() => {
  const req = narrationMeter.currentRequest();
  const platform = req && String(req.headers['x-ember-platform'] || '').toLowerCase();
  return platform === 'ios' || platform === 'android' ? 'store' : null;
});
app.use('/api/auth/login', ...security.limits.login);
app.use('/api/auth/register', ...security.limits.register);
app.use('/api/auth/auto-login', ...security.limits.autoLogin);
app.use('/api/auth/guest', ...security.limits.guest);
app.use(['/api/auth/change-password', '/api/auth/logout-all'], ...security.limits.account);
app.use(['/api/action', '/api/edit-action', '/api/retry-narrative', '/api/undo'], ...security.limits.action);
app.use(express.static(path.join(__dirname, '..', 'public')));


// =============================================
// IN-MEMORY SESSION STORE
// Keeps active game states in memory for speed.
// Persisted to DB on every action and on shutdown.
// sessionId -> { state, playerId, saveSlot, saveId, lastActive }
// =============================================
const sessions = new Map();

function getSession(sessionId) {
  return sessions.get(sessionId) || null;
}

function setSession(sessionId, data) {
  data.lastActive = Date.now();
  // Whenever a session is tied to a save slot (login, load, restore, a slot
  // change), it notes the revision of that save as it stands. From then on
  // the session only writes if the save is still at the revision it knows.
  if (data.playerId && data.saveSlot && data.revSlot !== data.saveSlot) {
    data.saveRev = db.getSaveRev(data.playerId, data.saveSlot);
    data.revSlot = data.saveSlot;
  }
  sessions.set(sessionId, data);
}

// Persist session to DB
const worldStore = require('./world-store')(db);

async function persistSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  try { worldStore.persist(session.state, session, sessionId); } catch (e) { console.error('[World] persist failed:', e.message); }

  if (session.playerId && session.saveSlot) {
    const expectedRev = session.revSlot === session.saveSlot ? session.saveRev : null;
    const result = db.saveGame(session.playerId, session.saveSlot, session.state, { expectedRev });
    if (result && result.success) {
      if (result.saveId) session.saveId = result.saveId;
      session.saveRev = result.rev; session.revSlot = session.saveSlot;
    } else if (result && result.conflict) {
      // Another tab or device saved this character first. Its progress
      // stands; this session is brought up to date on its next request.
      console.warn(`[Save] Stale write refused for player ${session.playerId} slot ${session.saveSlot} (had rev ${expectedRev}, save is at ${result.rev}).`);
    }
    db.storePlayerSession(sessionId, session.playerId, session.saveSlot);
    return result;
  } else {
    db.saveGuestSession(sessionId, session.state);
  }
}

// Rebuild an in-memory session from the database after a restart or
// idle eviction. Logged-in sessions map to their account + slot; guests
// map to their guest_sessions row.
function restoreSession(sessionId) {
  const playerSession = db.getPlayerSession(sessionId);
  if (playerSession) {
    const save  = db.loadGame(playerSession.player_id, playerSession.slot);
    const state = save ? save.state : newCreationState();
    const data  = { state, playerId: playerSession.player_id, saveSlot: playerSession.slot, saveId: save ? save.saveId : null };
    setSession(sessionId, data);
    return data;
  }
  const guest = db.loadGuestSession(sessionId);
  if (guest) {
    const data = { state: guest.state, playerId: null, saveSlot: null, saveId: null };
    setSession(sessionId, data);
    return data;
  }
  return null;
}

// A fresh state positioned at the first creation question.
function newCreationState() {
  const state = createFreshState();
  state.creation.phase = 1;
  state.creationPrompt = buildOpeningPrompt();
  return state;
}

// Optional scheduled backups of the real database (EMBER_BACKUP_HOURS=24).
if (Number(process.env.EMBER_BACKUP_HOURS) > 0 && !process.env.NODE_TEST_CONTEXT) {
  setInterval(() => {
    require('../scripts/db-backup').backup(require('../db/path').resolveDbPath())
      .then(r => console.log(`[Backup] ${r.file}`)).catch(e => console.error('[Backup] failed:', e.message));
  }, Number(process.env.EMBER_BACKUP_HOURS) * 3600 * 1000).unref();
}

// Clean idle sessions from memory every 30 minutes
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, session] of sessions.entries()) {
    if (session.lastActive < cutoff) {
      persistSession(id);
      sessions.delete(id);
    }
  }
}, 30 * 60 * 1000).unref();


// =============================================
// AUTH HELPERS
// Simple bcrypt password hashing.
// No JWT — session ID in header is sufficient for now.
// =============================================
const BCRYPT_ROUNDS = 12;
async function hashPassword(password) {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}
// Older accounts were hashed with fewer rounds; they are upgraded on login.
function needsRehash(hash) {
  try { return bcrypt.getRounds(hash) < BCRYPT_ROUNDS; } catch (e) { return false; }
}

async function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

const STATE_CHANGING = /^\/api\/(action|edit-action|retry-narrative|undo)$/;
function requireSession(req, res, next) {
  const sessionId = req.headers['x-session-id'];
  if (!sessionId) return res.status(401).json({ error: 'No session ID provided.' });
  if (!security.validSessionId(sessionId)) return res.status(401).json({ error: 'Session not found or expired.', code: 'SESSION_EXPIRED' });

  const session = getSession(sessionId) || restoreSession(sessionId);
  if (!session) return res.status(401).json({ error: 'Session not found or expired.', code: 'SESSION_EXPIRED' });

  // The same account open in two tabs or on two devices: if the save has
  // moved on since this session last read or wrote it, take the newer game
  // rather than letting this session's older copy overwrite it.
  if (session.playerId && session.saveSlot && session.revSlot === session.saveSlot && session.saveRev != null) {
    const current = db.getSaveRev(session.playerId, session.saveSlot);
    if (current != null && current !== session.saveRev) {
      const save = db.loadGame(session.playerId, session.saveSlot);
      if (save) {
        session.state = save.state; session.saveId = save.saveId; session.saveRev = save.rev;
        session.stateSnapshot = null; session.lastInput = null; session.lastOutput = null; session.lastEvents = null; session.lastCombatLog = null;
        if (req.method === 'POST' && STATE_CHANGING.test(req.path)) {
          return res.status(409).json({ error: 'This character was played in another tab or on another device. Your game here has been brought up to date; look it over and try again.', code: 'STATE_CHANGED' });
        }
      }
    }
  }

  req.sessionId = sessionId;
  req.session   = session;
  try { worldStore.bind(session.state, session, sessionId); } catch (e) { console.error('[World] bind failed:', e.message); }
  next();
}


// =============================================
// INSTALL BCRYPTJS
// better-sqlite3 is already installed.
// We need bcryptjs for password hashing.
// =============================================


registerAuthRoutes(app, {
  db,
  worldStore,
  uuidv4,
  hashPassword,
  verifyPassword,
  needsRehash,
  security,
  sessions,
  setSession,
  getSession,
  persistSession,
  newCreationState,
  isReady,
  isInCreation,
  buildOpeningPrompt,
  buildCharacterPanelData,
  buildProgressionPanelData,
  buildEconomyPanelData,
  buildRightPanelData,
  buildBoardDisplayData
});

registerSaveRoutes(app, {
  db,
  worldStore,
  requireSession,
  setSession,
  persistSession,
  newCreationState,
  isInCreation,
  buildProgressionPanelData,
  buildBoardDisplayData,
  getPlayerLevel,
  createFreshState,
  buildOpeningPrompt,
  buildCharacterPanelData,
  buildRightPanelData,
  buildEconomyPanelData,
  equipCraftedItem,
  sellCraftedItem
});

registerQuestRoutes(app, {
  requireSession,
  setSession,
  persistSession,
  refreshBoard,
  acceptQuest,
  acceptQuestByIndex,
  buildBoardDisplayData
});

registerSettingsRoutes(app, {
  db,
  worldStore,
  requireSession,
  setSession,
  persistSession
});

registerStateRoutes(app, {
  db,
  worldStore,
  requireSession,
  buildCharacterPanelData,
  buildProgressionPanelData,
  buildEconomyPanelData,
  buildRightPanelData,
  buildBoardDisplayData,
  isInCreation,
  isReady
});

require('./routes/journal')(app, { requireSession, isInCreation });
require('./routes/plan')(app, { requireSession, narrationMeter });

const worldRoutes = require('./routes/world/register')(app, {
  db, worldStore, requireSession, setSession, persistSession, newCreationState,
  buildCharacterPanelData, buildProgressionPanelData, buildEconomyPanelData, buildRightPanelData, buildBoardDisplayData,
  isInCreation, getPlayerLevel
});

registerGameplayRoutes(app, {
  db,
  worldStore,
  worldRoutes,
  REGIONS,
  requireSession,
  persistSession,
  setSession,
  isInCreation,
  isDead,
  isReady,
  createFreshState,
  processCreationInput,
  buildCharacterPanelData,
  getPlayerLevel,
  spendFreePoint,
  recalculateResources,
  detectCombatIntent,
  detectFleeIntent,
  isPassiveAction,
  applyCombatRound,
  applyFleeAttempt,
  checkAmbientEncounter,
  spawnEnemy,
  buildEnemyInspectData,
  updateActionProgress,
  buildEnemyPanelData,
  resolveProfessionTask,
  processPendingProgressEvents,
  processClassOfferResponse,
  processProfessionOfferResponse,
  buildProgressionPanelData,
  detectCoinIntent,
  addCoin,
  processPendingCoinEvents,
  tryOpenShop,
  tryCloseShop,
  checkShopCustomerEvent,
  recoverGear,
  saveGearAtDeath,
  buildEconomyPanelData,
  checkIntimacyAvailable,
  changeReputation,
  formatCoin,
  equipCraftedItem,
  sellCraftedItem,
  detectEquipIntent,
  processEquipCommand,
  addCompanion,
  removeCompanion,
  detectCompanionIntent,
  getCompanionsDisplay,
  buildBackpackSummary,
  addItem,
  removeItem,
  findInventoryItem,
  hasItem,
  processNarrative,
  buildRightPanelData,
  detectBoardIntent,
  detectQuestAccept,
  refreshBoard,
  getBoardQuests,
  acceptQuestByIndex,
  acceptQuest,
  buildBoardDisplayData,
  buildBoardInspectHint,
  checkQuestProgress,
  processQuestCompletions,
  buildActiveQuestContext
});


// =============================================
// OPENING PROMPT BUILDER
// =============================================
function buildOpeningPrompt() {
  return (
    'The world did not send for you.\n\n' +
    'No prophecy. No destiny. No ancient blood stirring in your veins at midnight. ' +
    'You are alive because you kept breathing when it was hard, and that is the whole of your story so far.\n\n' +
    'Something changed today. You watched something die — something that should have killed you first — ' +
    'and felt a warmth move through your chest like a coal catching air. Small. Unfamiliar. Real.\n\n' +
    'You don\'t know what it means yet.\n\n' +
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n' +
    'Before this story goes further — who are you?\n\n' +
    'How old are you, and what is your gender?\n' +
    'Answer naturally:\n' +
    '  "I am 25 years old and male"\n' +
    '  "19, female"\n' +
    '  "32 and other"'
  );
}


// =============================================
// HEALTH CHECK
// =============================================
// Public: liveness only. Counts of players and sessions are not published.
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', uptime: Math.round(process.uptime()) });
});


// =============================================
// CATCH-ALL — serve frontend
// =============================================
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.get('/{*path}', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});
app.use(security.errorHandler);


// =============================================
// START SERVER
// =============================================
// Exported for tests: start only when run directly (node server.js) or
// when EMBER_AUTOSTART isn't disabled.
let server = null;
function start(port = PORT) {
  server = app.listen(port, () => {
    console.log(`[Server] Ember and Ash running on http://localhost:${server.address().port}`);
  });
  return server;
}
if (process.env.EMBER_NO_AUTOSTART !== '1') start();


// =============================================
// GRACEFUL SHUTDOWN
// Persist all active sessions before closing.
// =============================================
async function shutdown() {
  console.log('[Server] Shutting down — persisting sessions...');
  const persistPromises = [];
  for (const sessionId of sessions.keys()) {
    persistPromises.push(persistSession(sessionId));
  }
  await Promise.all(persistPromises);
  db.closeDatabase();
  if (!server) process.exit(0);
  server.close(() => {
    console.log('[Server] Closed cleanly.');
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT',  shutdown);

module.exports = { app, start, sessions, persistSession, worldStore, narrationMeter };