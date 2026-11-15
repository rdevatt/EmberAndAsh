'use strict';

// The narration models, in the order they are tried. Kept on its own so the
// narrator and the plan prices (game/plans.js) always agree on which model
// is in use: a plan priced for one model and served by a dearer one loses
// money on every turn.
const FALLBACK_MODELS = ['qwen/qwen3.8-27b', 'qwen/qwen3.6-27b', 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile'];

function modelCandidates(env = process.env) { return [env.GROQ_MODEL, ...FALLBACK_MODELS].filter(Boolean); }
function defaultModel(env = process.env) { return modelCandidates(env)[0]; }

module.exports = { FALLBACK_MODELS, modelCandidates, defaultModel };
