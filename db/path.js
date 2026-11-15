'use strict';

// Where the game's database lives. One rule, shared by the server, the
// scheduled backup and the backup script, so a backup can never look in a
// different place from the database it is meant to copy.
//   1. EMBER_DB_PATH, when set (tests and local experiments)
//   2. /data/emberandash.db when a /data volume exists (Railway)
//   3. ./data/emberandash.db in the repository
const fs = require('fs');
const path = require('path');

function resolveDbPath(env = process.env, exists = fs.existsSync) {
  if (env.EMBER_DB_PATH) return path.resolve(env.EMBER_DB_PATH);
  return path.join(exists('/data') ? '/data' : path.join(__dirname, '..', 'data'), 'emberandash.db');
}

module.exports = { resolveDbPath };
