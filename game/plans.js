'use strict';

// =============================================================
// Narration plans: how much AI narration an account may use, what each
// plan costs to provide, and what it should sell for.
//
// The AI provider (Groq) bills the game, not the player: its limits are
// per organisation and its prices are per token. So the allowance is the
// game's own. Every account has a free daily allowance; a paid plan adds
// a monthly pool. When an allowance is used up the game goes on with its
// own narrator — nothing about play changes, only who writes the prose.
//
// Pure functions only: no database, no network. Everything that is a
// business decision is a number in config() and can be set by environment
// variable without touching code.
// =============================================================

// USD per million tokens, from Groq's published model table
// (console.groq.com/docs/models, read 2026-11-14). Prices change: set
// EMBER_PRICE_IN_PER_M / EMBER_PRICE_OUT_PER_M to override.
const MODEL_PRICES = {
  'openai/gpt-oss-120b': { in: 0.15,  out: 0.60 },
  'openai/gpt-oss-20b':  { in: 0.075, out: 0.30 },
  'qwen/qwen3.8-27b':    { in: 0.80,  out: 4.00 }
};
// Used only for its price when the model in use has no published price.
const DEFAULT_PLAN_MODEL = 'openai/gpt-oss-120b';
const { defaultModel } = require('./narrative/models');

const num = (v, d) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : d; };

function config(env = process.env) {
  // Plans are priced for the model the narrator actually uses.
  const model = env.EMBER_PLAN_MODEL || defaultModel(env);
  const known = MODEL_PRICES[model] || MODEL_PRICES[DEFAULT_PLAN_MODEL];
  return {
    model,
    priceKnown: !!MODEL_PRICES[model] || (env.EMBER_PRICE_IN_PER_M !== undefined && env.EMBER_PRICE_OUT_PER_M !== undefined),
    priceInPerM:  num(env.EMBER_PRICE_IN_PER_M,  known.in),
    priceOutPerM: num(env.EMBER_PRICE_OUT_PER_M, known.out),
    // Measured on this game: about 3,000 prompt tokens and up to 600 reply
    // tokens per call, a little over one call per narrated turn.
    outputShare:   num(env.EMBER_OUTPUT_SHARE, 0.15),
    tokensPerTurn: num(env.EMBER_TOKENS_PER_TURN, 3500),
    // The owner's profit on every paid plan, on top of what the tokens cost.
    marginUsd: num(env.EMBER_PLAN_MARGIN_USD, 3),
    // What the seller keeps back. Web: a card processor's usual rate.
    // Stores: the small-business commission. Check your own agreements.
    fees: {
      web:     { pct: num(env.EMBER_FEE_WEB_PCT, 0.029),     fixed: num(env.EMBER_FEE_WEB_FIXED, 0.30) },
      ios:     { pct: num(env.EMBER_FEE_IOS_PCT, 0.15),      fixed: 0 },
      android: { pct: num(env.EMBER_FEE_ANDROID_PCT, 0.15),  fixed: 0 }
    },
    freeDailyTokens:  num(env.EMBER_FREE_DAILY_TOKENS, 75000),
    guestDailyTokens: num(env.EMBER_GUEST_DAILY_TOKENS, 30000),
    // Headroom when suggesting a plan from someone's actual use.
    leeway: num(env.EMBER_PLAN_LEEWAY, 1.25),
    periodDays: 30
  };
}

// The ladder. Allowances are tokens (prompt + reply) — the unit Groq bills.
// "sovereign" has no monthly pool; its daily ceiling is far beyond what a
// person can play (about 700 narrated turns a day) and exists so that one
// script cannot run up an unbounded bill.
function tiers(cfg = config()) {
  const env = process.env;
  return [
    { id: 'peasant',    name: 'Peasant',    paid: false, dailyTokens: cfg.freeDailyTokens, monthlyTokens: 0,
      blurb: 'Free. A daily measure of AI narration; when it is spent, the game\'s own narrator carries on until tomorrow.' },
    { id: 'adventurer', name: 'Adventurer', paid: true, dailyTokens: cfg.freeDailyTokens, monthlyTokens: num(env.EMBER_TIER_ADVENTURER_TOKENS, 6000000),
      blurb: 'For an hour or so most days.' },
    { id: 'knight',     name: 'Knight',     paid: true, dailyTokens: cfg.freeDailyTokens, monthlyTokens: num(env.EMBER_TIER_KNIGHT_TOKENS, 15000000),
      blurb: 'For long evenings and whole weekends.' },
    { id: 'champion',   name: 'Champion',   paid: true, dailyTokens: cfg.freeDailyTokens, monthlyTokens: num(env.EMBER_TIER_CHAMPION_TOKENS, 40000000),
      blurb: 'For those who all but live here.' },
    { id: 'sovereign',  name: 'Sovereign',  paid: true, unlimited: true, dailyTokens: cfg.freeDailyTokens, monthlyTokens: Infinity,
      fairUseDailyTokens: num(env.EMBER_TIER_SOVEREIGN_DAILY_TOKENS, 2500000),
      blurb: 'No monthly limit. Play as much as you like.' }
  ];
}
function tierById(id, cfg = config()) { return tiers(cfg).find(t => t.id === id) || null; }

// What a number of tokens costs the game, in USD.
function costOfTokens(tokens, cfg = config()) {
  const perM = cfg.priceInPerM * (1 - cfg.outputShare) + cfg.priceOutPerM * cfg.outputShare;
  return (tokens / 1e6) * perM;
}
// What a metered call actually cost, from the provider's own counts.
function costOfUsage(tokensIn, tokensOut, cfg = config()) {
  return (tokensIn / 1e6) * cfg.priceInPerM + (tokensOut / 1e6) * cfg.priceOutPerM;
}

// The most a plan can cost to provide in one period.
function tierCost(tier, cfg = config()) {
  if (!tier.paid) return costOfTokens(tier.dailyTokens * cfg.periodDays, cfg);
  if (tier.unlimited) return costOfTokens(tier.fairUseDailyTokens * cfg.periodDays, cfg);
  return costOfTokens(tier.monthlyTokens, cfg);
}

// Rounds up to the next price ending in .49 or .99 (what stores expect).
function listPrice(usd) {
  const cents = Math.ceil(usd * 100 - 1e-9);
  const whole = Math.floor(cents / 100), rest = cents % 100;
  if (rest <= 49) return whole + 0.49;
  return whole + 0.99;
}

// Price of a tier on a channel. The rule is "what the tokens cost, plus the
// margin". To make the margin real after the seller's cut, the price is
// grossed up for that cut: price = (cost + margin + fixed fee) / (1 - pct).
function tierPrice(tier, channel = 'web', cfg = config()) {
  if (!tier.paid) return { cost: tierCost(tier, cfg), base: 0, exact: 0, list: 0, net: -tierCost(tier, cfg), channel };
  const cost = tierCost(tier, cfg);
  const fee = cfg.fees[channel] || cfg.fees.web;
  const base = cost + cfg.marginUsd;                              // cost + $3, before anyone's cut
  const exact = (base + fee.fixed) / (1 - fee.pct);               // what must be charged to keep the margin
  const list = listPrice(exact);
  const net = list * (1 - fee.pct) - fee.fixed - cost;            // profit at the list price, at full use
  const r2 = (x) => Math.round(x * 100) / 100;
  return { cost: r2(cost), base: r2(base), exact: r2(exact), list, net: r2(net), channel };
}

function catalogue(channel = 'web', cfg = config()) {
  return tiers(cfg).map(t => ({
    id: t.id, name: t.name, paid: t.paid, unlimited: !!t.unlimited, blurb: t.blurb,
    dailyTokens: t.dailyTokens,
    monthlyTokens: Number.isFinite(t.monthlyTokens) ? t.monthlyTokens : null,
    fairUseDailyTokens: t.fairUseDailyTokens || null,
    turnsPerDay: Math.floor(t.dailyTokens / cfg.tokensPerTurn),
    turnsPerMonth: t.unlimited ? null : t.paid ? Math.floor(t.monthlyTokens / cfg.tokensPerTurn) : Math.floor(t.dailyTokens * cfg.periodDays / cfg.tokensPerTurn),
    price: tierPrice(t, channel, cfg)
  }));
}

// Suggests a plan from what someone actually tried to use.
//   days: [{ tokens, denied }] — one entry per day in the window, where
//   tokens is what was narrated by the AI and denied is the number of turns
//   that fell back to the game's narrator because an allowance had run out.
// Demand is use plus an estimate of what the denied turns would have used.
// The suggestion is the cheapest plan that covers a month of that demand
// with headroom (cfg.leeway). Someone 10% over the free daily measure is
// pointed at the first paid plan, not the largest.
function recommend(days, currentTierId = 'peasant', cfg = config()) {
  const list = tiers(cfg);
  const current = list.find(t => t.id === currentTierId) || list[0];
  const window = Array.isArray(days) ? days : [];
  const active = window.filter(d => (d.tokens || 0) > 0 || (d.denied || 0) > 0);
  if (!active.length) return { tier: current.id, change: 'none', reason: 'No AI narration used yet.', monthlyDemand: 0, dailyDemand: 0 };

  const calls = active.reduce((n, d) => n + (d.calls || 0), 0);
  const tokens = active.reduce((n, d) => n + (d.tokens || 0), 0);
  const perTurn = calls > 0 ? Math.max(500, tokens / calls) : cfg.tokensPerTurn;
  const demandOf = (d) => (d.tokens || 0) + (d.denied || 0) * perTurn;
  // A month at the pace of the days they actually played.
  const dailyDemand = active.reduce((n, d) => n + demandOf(d), 0) / active.length;
  const playShare = Math.min(1, active.length / Math.max(1, window.length));
  const monthlyDemand = dailyDemand * cfg.periodDays * playShare;
  const needMonthly = monthlyDemand * cfg.leeway;
  const peakDay = Math.max(...active.map(demandOf));
  const wasDenied = active.some(d => (d.denied || 0) > 0);

  const fits = (t) => {
    if (t.unlimited) return true;
    if (!t.paid) return peakDay * cfg.leeway <= t.dailyTokens && !wasDenied;
    return needMonthly <= t.monthlyTokens;
  };
  const best = list.find(fits) || list[list.length - 1];
  const order = list.map(t => t.id);
  const change = order.indexOf(best.id) > order.indexOf(current.id) ? 'upgrade' : order.indexOf(best.id) < order.indexOf(current.id) ? 'downgrade' : 'none';
  const turns = Math.round(dailyDemand / cfg.tokensPerTurn);
  const reason = change === 'upgrade'
    ? `On the days you play you ask for about ${turns} narrated turns, more than ${current.name} covers. ${best.name} covers that with room to spare.`
    : change === 'downgrade'
      ? `Your play fits within ${best.name}, with room to spare.`
      : `${current.name} covers the way you play.`;
  return { tier: best.id, change, reason, dailyDemand: Math.round(dailyDemand), monthlyDemand: Math.round(monthlyDemand), neededMonthly: Math.round(needMonthly) };
}

module.exports = { MODEL_PRICES, DEFAULT_PLAN_MODEL, config, tiers, tierById, costOfTokens, costOfUsage, tierCost, tierPrice, listPrice, catalogue, recommend };
