#!/usr/bin/env node
'use strict';

// =============================================================
// Narration plans — the owner's tool.
//
//   node scripts/plan-admin.js prices [web|ios|android]     what each plan costs and should sell for
//   node scripts/plan-admin.js show   USERNAME              plan, usage and suggestion for one account
//   node scripts/plan-admin.js grant  USERNAME TIER [--days 30] [--ref PAYMENT_ID]
//   node scripts/plan-admin.js end    USERNAME              end the account's current plan now
//
// It works on the game's own database (EMBER_DB_PATH, else /data, else
// ./data). `prices` reads no database at all.
// =============================================================

const plans = require('../game/plans');
const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (name, def) => { const i = argv.indexOf(name); return i > 0 ? argv[i + 1] : def; };
const usd = (n) => `$${Number(n).toFixed(2)}`;
const mil = (n) => n == null ? 'no limit' : n < 1e6 ? `${Math.round(n / 1000)}k` : `${(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M`;

function prices(channel = 'web') {
  const cfg = plans.config();
  console.log(`Model: ${cfg.model}${cfg.priceKnown ? '' : '  (no published price for this model: using gpt-oss-120b rates; set EMBER_PRICE_IN_PER_M and EMBER_PRICE_OUT_PER_M)'}`);
  console.log(`Rates: ${usd(cfg.priceInPerM)} in / ${usd(cfg.priceOutPerM)} out per million tokens; about ${cfg.tokensPerTurn} tokens a narrated turn; margin ${usd(cfg.marginUsd)}; channel ${channel}.`);
  console.log('');
  console.log('plan         allowance        turns          cost at full use   cost + margin   list price   profit at full use');
  for (const t of plans.catalogue(channel, cfg)) {
    const allowance = t.paid ? (t.unlimited ? `${mil(t.fairUseDailyTokens)}/day max` : `${mil(t.monthlyTokens)}/month`) : `${mil(t.dailyTokens)}/day`;
    const turns = t.unlimited ? `${Math.floor(t.fairUseDailyTokens / cfg.tokensPerTurn)}/day max` : t.paid ? `${t.turnsPerMonth}/month` : `${t.turnsPerDay}/day`;
    console.log([t.name.padEnd(12), allowance.padEnd(16), turns.padEnd(14), usd(t.price.cost).padEnd(18), (t.paid ? usd(t.price.base) : 'n/a').padEnd(15), (t.paid ? usd(t.price.list) : 'free').padEnd(12), t.paid ? usd(t.price.net) : `-${usd(t.price.cost)}`].join(' '));
  }
}

async function main() {
  if (cmd === 'prices') return prices(argv[1] || 'web');
  if (!['show', 'grant', 'end'].includes(cmd) || !argv[1]) {
    console.log('Usage: plan-admin.js prices [channel] | show USERNAME | grant USERNAME TIER [--days N] [--ref ID] | end USERNAME');
    process.exitCode = 1; return;
  }
  const db = require('../db/database');
  const meter = require('../server/narration-meter')(db, { clientIp: () => 'admin' });
  const player = db.getPlayerByUsername(argv[1]);
  if (!player) { console.error(`No account named "${argv[1]}".`); process.exitCode = 1; return; }

  if (cmd === 'grant') {
    const r = meter.grant(player.id, argv[2], { days: Number(opt('--days', plans.config().periodDays)), source: 'admin', externalRef: opt('--ref', null) });
    if (!r.success) { console.error(r.error); process.exitCode = 1; return; }
    console.log(r.duplicate ? 'That payment reference was already granted; nothing changed.' : `${argv[1]} is on ${r.tier} until ${r.expiresAt}.`);
  }
  if (cmd === 'end') console.log(`Ended ${db.cancelEntitlements(player.id, new Date().toISOString())} plan(s) for ${argv[1]}.`);

  const o = meter.overview({ session: { playerId: player.id } });
  const s = o.status;
  console.log(`${argv[1]}: ${s.tierName}${s.paid ? ` (until ${s.monthly.periodEnd})` : ''}`);
  console.log(`  today: ${s.daily.used} tokens${s.paid ? '' : ` of ${s.daily.allowance}`}; turns that fell back today: ${s.deniedToday}`);
  if (s.monthly) console.log(`  this period: ${s.monthly.used} of ${s.monthly.allowance == null ? 'no limit' : s.monthly.allowance}`);
  console.log(`  suggestion: ${o.recommendation.tier} (${o.recommendation.change}): ${o.recommendation.reason}`);
}

main().catch(e => { console.error(e.message); process.exitCode = 1; });
