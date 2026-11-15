'use strict';

// The narration plan for the current account: which plan it is on, what it
// has used today and this period, the plans on offer with their prices, and
// a suggestion based on how the player actually plays.
//
// There is deliberately no "buy" route here. A plan is granted by
// narrationMeter.grant(), which the admin tool calls today and which a
// payment provider's verified notification will call once one is connected.
const CHANNELS = new Set(['web', 'ios', 'android']);

module.exports = function registerPlanRoutes(app, { requireSession, narrationMeter }) {
  app.get('/api/plan', requireSession, (req, res) => {
    const channel = CHANNELS.has(String(req.query.channel)) ? String(req.query.channel) : 'web';
    res.json({ success: true, isLoggedIn: !!req.session.playerId, channel, ...narrationMeter.overview(req, channel) });
  });
};
