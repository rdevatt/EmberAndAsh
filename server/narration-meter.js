'use strict';

// =============================================================
// AI narration metering.
//
// Groq bills and rate-limits the game as a whole, so the game keeps its
// own account of who used what. Every AI call made while serving a request
// is charged to that request's account (or, for a guest, to the network it
// came from), and a call is only made while the account has allowance left:
//
//   - everyone has a free daily measure (smaller for guests);
//   - a paid plan adds a monthly pool, used first;
//   - the unlimited plan has no pool, only a daily ceiling far beyond what
//     a person can play.
//
// Out of allowance is never an error. The narrator (game/narrative/core.js)
// is told "not this turn" and the game's own narrator writes it instead.
//
// The request is carried by AsyncLocalStorage, so nothing between the route
// and the Groq call has to pass it along. Calls made outside a request
// (scripts, unit tests) are not metered.
// =============================================================

const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const plans = require('../game/plans');

module.exports = function createNarrationMeter(db, { clientIp }) {
  const als = new AsyncLocalStorage();
  let clock = () => new Date();
  // Guests are counted per network address, stored only as a keyed hash.
  // Without EMBER_USAGE_SALT the key is new on each start, which simply
  // resets guest counts on a restart.
  const salt = process.env.EMBER_USAGE_SALT || crypto.randomBytes(16).toString('hex');

  const told = new Set();                           // accounts already told their AI narration has stopped
  const dayOf = (d) => d.toISOString().slice(0, 10);
  const nextMidnight = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
  const addDays = (d, n) => new Date(d.getTime() + n * 86400000);

  function ownerOf(req) {
    const s = req && req.session;
    if (s && s.playerId) return { key: `player:${s.playerId}`, playerId: s.playerId, guest: false };
    const ip = req ? clientIp(req) : 'unknown';
    return { key: `guest:${crypto.createHmac('sha256', salt).update(String(ip)).digest('hex').slice(0, 32)}`, playerId: null, guest: true };
  }

  // Where an account stands right now. No side effects.
  function status(owner, at = clock()) {
    const cfg = plans.config();
    const today = dayOf(at);
    const row = db.getAiUsage(owner.key, today, today)[0] || { tokens: 0, calls: 0, denied: 0 };
    const ent = owner.playerId ? db.getActiveEntitlement(owner.playerId, at.toISOString()) : null;
    const free = plans.tierById('peasant', cfg);
    const tier = (ent && plans.tierById(ent.tier, cfg)) || free;
    const dailyAllowance = owner.guest ? cfg.guestDailyTokens : cfg.freeDailyTokens;

    let allowed, reason = null, pool = null, monthly = null;
    if (ent && tier.paid) {
      const used = db.sumAiTokens(owner.key, String(ent.startsAt).slice(0, 10));
      if (tier.unlimited) {
        monthly = { used, allowance: null, periodEnd: ent.expiresAt, fairUseDaily: tier.fairUseDailyTokens };
        allowed = row.tokens < tier.fairUseDailyTokens; pool = 'plan';
        if (!allowed) reason = 'fair-use';
      } else {
        monthly = { used, allowance: tier.monthlyTokens, periodEnd: ent.expiresAt };
        if (used < tier.monthlyTokens) { allowed = true; pool = 'plan'; }
      }
    }
    if (allowed === undefined) {
      // The free daily measure — also what a paid account falls back to once
      // its monthly pool is spent.
      allowed = row.tokens < dailyAllowance; pool = 'daily';
      if (!allowed) reason = monthly ? 'plan-used' : 'daily-used';
    }
    return {
      tier: tier.id, tierName: tier.name, paid: !!(ent && tier.paid), guest: owner.guest,
      allowed, reason, pool,
      daily: { used: row.tokens, allowance: dailyAllowance, remaining: Math.max(0, dailyAllowance - row.tokens), resetsAt: nextMidnight(at) },
      monthly: monthly && { ...monthly, remaining: monthly.allowance == null ? null : Math.max(0, monthly.allowance - monthly.used) },
      deniedToday: row.denied || 0, callsToday: row.calls || 0
    };
  }

  // What to tell the player when the AI is not narrating because of an allowance.
  function explain(st) {
    if (!st || st.allowed) return null;
    const hours = Math.max(1, Math.ceil((new Date(st.daily.resetsAt) - clock()) / 3600000));
    const refill = `It refills in about ${hours} hour${hours === 1 ? '' : 's'}.`;
    if (st.reason === 'fair-use') return `You have reached today's ceiling for AI narration. ${refill}`;
    if (st.reason === 'plan-used') return `This month's ${st.tierName} narration is used up. Your daily measure still refills: ${refill.toLowerCase()} A larger plan covers more.`;
    if (st.guest) return `Today's AI narration for guests is used up. ${refill} A free account has a larger daily measure.`;
    return `Today's AI narration is used up. ${refill} A plan gives you more.`;
  }

  // ---- hooks used by the narrator ----
  const gate = {
    // May this request make an AI call now?
    check() {
      const ctx = als.getStore();
      if (!ctx || !ctx.req) return { allow: true };
      const owner = ownerOf(ctx.req);
      const st = status(owner);
      if (st.allowed) return { allow: true };
      if (!ctx.deniedCounted) {                      // one denied turn, however many calls it wanted
        ctx.deniedCounted = true;
        // Tell the player on the turn the AI stops, not on every turn after.
        ctx.firstToday = !told.has(owner.key);
        told.add(owner.key);
        db.recordAiDenied(owner.key, dayOf(clock()));
      }
      return { allow: false, reason: st.reason, firstToday: !!ctx.firstToday, message: explain(st) };
    },
    // The provider's own token counts for a call that was made.
    record(usage) {
      const ctx = als.getStore();
      if (!ctx || !ctx.req) return;
      const u = usage || {};
      const tokensIn = Number(u.prompt_tokens) || 0;
      const tokensOut = Number(u.completion_tokens) || Math.max(0, (Number(u.total_tokens) || 0) - tokensIn);
      const key = ownerOf(ctx.req).key;
      told.delete(key);                              // narrating again: the next stop is news
      db.recordAiUsage(key, dayOf(clock()), { calls: 1, tokensIn, tokensOut });
    },
    // For status displays: is the AI withheld from this request's account?
    peek() {
      const ctx = als.getStore();
      if (!ctx || !ctx.req || !ctx.req.session) return null;
      const st = status(ownerOf(ctx.req));
      return st.allowed ? null : { reason: st.reason, message: explain(st), resetsAt: st.daily.resetsAt };
    }
  };

  // Everything the plans screen needs for one account.
  function overview(req, channel = 'web') {
    const cfg = plans.config();
    const owner = ownerOf(req);
    const at = clock();
    const st = status(owner, at);
    const windowDays = 14;
    const rows = db.getAiUsage(owner.key, dayOf(addDays(at, -(windowDays - 1))), dayOf(at));
    const byDay = new Map(rows.map(r => [r.day, r]));
    const days = [];
    for (let i = windowDays - 1; i >= 0; i--) {
      const day = dayOf(addDays(at, -i));
      const r = byDay.get(day);
      days.push({ day, tokens: r ? r.tokens : 0, calls: r ? r.calls : 0, denied: r ? r.denied : 0 });
    }
    return {
      status: { ...st, message: explain(st) },
      tiers: plans.catalogue(channel, cfg),
      recommendation: plans.recommend(days, st.tier, cfg),
      recent: days,
      tokensPerTurn: cfg.tokensPerTurn,
      model: cfg.model,
      canBuy: false                                   // no payment provider is connected yet
    };
  }

  // A plan for a period (default: one month from now). Used by the admin
  // tool today and by payment notifications once a provider is connected.
  function grant(playerId, tierId, { days = plans.config().periodDays, source = 'admin', externalRef = null, from = clock() } = {}) {
    const tier = plans.tierById(tierId);
    if (!tier || !tier.paid) return { success: false, error: `Unknown paid plan "${tierId}".` };
    const r = db.grantEntitlement(playerId, tier.id, { startsAt: from.toISOString(), expiresAt: addDays(from, days).toISOString(), source, externalRef });
    return r.success ? { ...r, tier: tier.id, expiresAt: addDays(from, days).toISOString() } : r;
  }

  return {
    middleware: (req, res, next) => als.run({ req }, next),
    // The request being served right now, if any (also used to tell whether
    // it comes from an app-store build).
    currentRequest: () => { const ctx = als.getStore(); return ctx ? ctx.req : null; },
    gate, status, ownerOf, overview, grant, explain,
    _setClock(fn) { clock = fn || (() => new Date()); },
    _run: (req, fn) => als.run({ req }, fn)
  };
};
