# NOTES — Hourly SOL/USDC Paper Trading Challenge (Dec 21)

Slug: `u-luna-dev-hourly-sol-usdc-paper-94dfa8ca`. Build-only local entry; not
submitted and no GitHub repo created by the builder.

## Guardrails (kit RULES.txt / competition.yaml)
- Harness `bars-replay/v1` (`solana-bars-1h`), $10,000 paper USDC, 7 assets
  (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) despite the SOL/USDC title,
  hourly bars. Dev window 136 bars; final window 3 whole UTC days = 72 bars
  from the 2026-12-23T00:00Z close (result 2027-01-17 per brief).
- Latency 1 bar (decide on close, fill next open), fee 10bps + slippage 5bps +
  constant-product pool impact, min notional $1.
- Caps: max 10 open positions, 16 orders/bar, max weight 2500bps (25%) per
  symbol, no shorts/leverage.
- Minimum bar: **at least 8 trades and max drawdown ≤ 25%**; entries missing
  it rank below every compliant entry.
- Prize only if Net PnL is **above the buy-and-hold baseline** (equal slice of
  all 7 at the first tradable bar, held, flattened at the end) on the final
  window. Paid places 1–5 of the $2 pool ($0.75/$0.50/$0.35/$0.25/$0.15).

## Strategy (main.ts; vendor/makefun-bars.ts = kit SDK verbatim)
1. Opening sleeve bar 0: 10% equity each SOL/JITOSOL/WETH/RAY (40% invested).
2. Early check bar 6: median 6-bar return < −1% → sell sleeve; > +1% → deploy
   top-4 by score early.
3. Rotations bar 9, then every 12 bars: score = 0.5·ret6 + 0.5·ret24 − vol24
   (pstdev of hourly log returns × √window); only ret24 > 0 eligible; median
   ret24 > +1% → top 4, else top 2; equal target min(24%, 96%/n); cash if none
   eligible.
4. No-churn band 2.5% of equity for resizes; entries/exits full size.
5. Hourly stop: sell a position worth ≤ 96% of cost basis.
6. Drawdown breaker: equity < 88% of peak → sell all, next rotation half gross.
7. Buys pro-rata to cash on hand (sells don't fund same-reply buys), remainder
   queued next bar; rejected buys retried ≤2×; slippage cap 300bps.
8. **Compliance fallback:** filled trades counted from harness fills, in-flight
   counted once; pace checkpoints bars 18/30/42/54/60 require 9/11/13/15/16
   filled-or-in-flight, enforced every bar until met via $75 exploration
   round-trips. Target = 16 = 2× the 8-trade minimum.

Distinct from the prior hourly entry: first rotation at bar 9 (not 12),
dual-horizon 6/24 score (not single 12-bar), and a stricter +1% median breadth
bar for holding 4 names (not +0.5%) — chosen from a variant grid, not copied.

## Local test evidence (own replay of kit dataset, kit fill rules)
Scratch harness outside the entry folder: next-open fills, 10+5bps, impact vs
`o_depth`, weight/cash caps, flatten cost at last close; bot run as a real
`node main.ts` subprocess speaking the protocol, buy-and-hold baseline run the
same way from the kit.
- Dev 136 bars, run twice: **PnL −$251.30, 28 trades, max DD 2.56%, order logs
  byte-identical**. Buy-and-hold dev: **−$869.34** (7 trades). Excess **+$618**.
- Rolling 72-bar windows inside dev (17 windows, step 4): median PnL −$155,
  range −$951..+$78, **median excess vs buy-and-hold +$167, beat buy-and-hold
  in 53% (9/17), min trades 16**.
- Flat synthetic (all prices constant, 72 bars): PnL −$15.81, **exactly 16
  trades**, DD 0.16% — the compliance fallback works with no signal at all.
- Block-bootstrap 72-bar stress (joint 6h blocks resampled from dev returns,
  40 seeds per drift, approximate simulator):
  - drift −0.15%/h: median PnL −$218, excess **+$1,180, beat 98%**, min trades 16.
  - drift 0: median −$197, excess **+$244, beat 70%**, min trades 16.
  - drift +0.15%/h: median +$347, excess −$319, beat 18%, min trades 16.
  - drift +0.30%/h: median +$1,238, excess −$590, beat 2%, min trades 17.
- Guardrail margin: stress/rolling/flat min trades = **16 vs the 8 minimum
  (2×)**; worst observed DD 2.56% vs the 25% cap.
- Kit `grade-local --driver process --worktree` (no docker on this machine):
  **net PnL −$251.28, 28 trades, 7 symbols, max DD 2.56%, compliant: true,
  reproduced (l1) true** — matching the own replay to the cent. Eligibility
  flags were only `no_transcripts`/`cost_unpriced` (no bundle supplied locally).

## Variants compared
Grid over rotation cadence/first bar (6/8/9/12), lookbacks (single 8/12,
dual 6/18, 6/24, fast weights 0.4–0.65), opening sleeve (majors 8/10/12/13%,
all-7 at 8%, SOL/WETH), top-k (2/3, 3/3, 3/4), eligibility (−0.5%/−0.3%/0),
volatility penalty (0/0.5/0.7/1/1.3), breadth-scaled gross, stops/trail,
bands, early-check and strong-median thresholds — scored on dev excess,
rolling excess/win-rate, and bootstrap excess across down/flat/up drifts.
Faster rotation (6–8 bars) and single-horizon scores were worse on rolling or
bootstrap excess; the chosen shape was the best compromise of compliance
margin, down/flat excess, and up participation, with round-number parameters.

## Honest assessment / risks
- **Strong broad uptrend is the weak case:** if the final 3 days rally hard,
  this bot will very likely finish below buy-and-hold (beat rate 2–18% at
  +0.15–0.30%/h drift) and cannot take a prize, though absolute PnL would be
  strongly positive. It is built to win in down/flat/choppy windows, where it
  beats buy-and-hold by a wide margin, and to stay compliant everywhere.
- Dev PnL is negative in absolute terms (−$251); the edge is relative to a
  falling buy-and-hold. The dev window is a single downtrend regime, so
  parameters carry regime risk despite being round numbers.
- Rolling beat rate is only 53% — barely better than a coin flip on windows
  drawn from the dev regime; the bootstrap flat/down cases are where the
  excess is convincing.
- Local replay approximates harness fill rounding/impact; slippage cap 300bps
  could reject fills on a >3% hourly gap (retries mitigate).
- Deterministic: no clock/env/random; SDK vendored exactly as baselines do.
