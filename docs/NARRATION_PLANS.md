# Narration plans

How AI narration is rationed and priced. Written 2026-11-14.

## The idea

Groq bills the game, not the player. Its rate limits apply to the whole
organisation and its prices are per token. So the game keeps its own account
of who used what, and gives each account an allowance:

- **Everyone** has a free daily measure of AI narration. It refills at
  00:00 UTC.
- **A paid plan** adds a monthly pool, used first. When the pool is spent the
  account falls back to the free daily measure.
- **Out of allowance is never an error.** The game's own narrator tells the
  turn instead. Nothing else about play changes. The player is told once, on
  the turn it happens, and the status line by the story says so from then on.

Guests get a smaller daily measure, counted per network address (stored only
as a keyed hash), so a new guest session is not a refill.

## The plans

Allowances are in tokens, the unit Groq bills. A narrated turn uses about
3,500 (measured: about 3,000 sent, up to 600 back, a little over one call a
turn).

| Plan | Allowance | About |
|---|---|---|
| Peasant (free) | 75,000 a day | 21 narrated turns a day |
| Adventurer | 6 million a month | 1,700 turns a month |
| Knight | 15 million a month | 4,300 turns a month |
| Champion | 40 million a month | 11,400 turns a month |
| Sovereign | no monthly limit | daily ceiling of 2.5 million (about 700 turns) |

Sovereign's ceiling is beyond what a person can play in a day. It exists so
one script cannot run up an unbounded bill, and it is what the plan is priced
on, so the plan cannot lose money.

## Prices

The rule is: what the tokens cost, plus the margin (default $3). To keep the
margin after the seller's cut, the price is grossed up for that cut and then
rounded up to the next .49 or .99:

    price = (token cost + margin + fixed fee) / (1 - percentage fee)

Prices follow the model in `GROQ_MODEL`, because the model decides the cost.
See them for any channel with:

    node scripts/plan-admin.js prices web
    node scripts/plan-admin.js prices ios

With Groq's published rates on 2026-11-14 (web channel):

| Plan | `openai/gpt-oss-120b` ($0.15 in / $0.60 out) | `qwen/qwen3.8-27b` ($0.80 in / $4.00 out) |
|---|---|---|
| Adventurer | $4.99 | $11.49 |
| Knight | $6.99 | $23.49 |
| Champion | $12.49 | $56.49 |
| Sovereign | $20.49 | $102.49 |

The fee defaults are assumptions (card processor 2.9% + $0.30; stores 15%).
Check your own agreements and set `EMBER_FEE_*`.

## Which plan fits

`GET /api/plan` returns the account's plan, what is left, the plans with
prices, and a suggestion. The suggestion looks at the last 14 days: what was
narrated by the AI plus an estimate for turns that were turned away. It picks
the cheapest plan that covers a month at that pace with 25% headroom. Someone
10% over the free measure is pointed at Adventurer, not at the largest plan.
It also suggests a cheaper plan to someone paying for more than they use.

## The cap on one turn

One AI call may send at most `EMBER_MAX_PROMPT_CHARS` characters (default
24,000, about 6,000 tokens) and receive at most 600 tokens. Older exchanges
are dropped first to fit.

## Granting a plan

There is no payment provider connected yet, so nothing is sold in the game.
A plan is granted by the owner:

    node scripts/plan-admin.js grant  USERNAME knight --days 30 --ref PAYMENT_ID
    node scripts/plan-admin.js show   USERNAME
    node scripts/plan-admin.js end    USERNAME

`--ref` makes a grant idempotent: the same payment reported twice grants
once. A payment provider's verified notification will call the same function
(`narrationMeter.grant`) when one is connected.

## App-store builds

A store build sends `X-Ember-Platform: ios` or `android` on every request.
Those requests are served the non-explicit version: sexual content and nudity
are held to "mild" in narration and "off" in artwork, whatever the account
asks for. The account's own settings are kept and apply in full on the web.
Setting `EMBER_CONTENT_CEILING=store` does the same for a whole deployment.

## What limits the whole game

Groq's own limits are per organisation. The base limits in its documentation
(30 requests a minute, 1,000 requests a day, 8,000 tokens a minute, 200,000
tokens a day for the models this game uses) are far below what paying players
need: 200,000 tokens a day is about 57 narrated turns for everyone together.
Check the limits page in the Groq console and raise them before selling
plans. When Groq refuses a call for its own limit, the game narrates that
turn itself and does not charge the player's allowance.
