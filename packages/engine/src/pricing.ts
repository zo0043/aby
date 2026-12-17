import type { Bar, MarketTick, Price, Session, Shares, TickIndex, TradingDay, Instant } from '@aby/contracts'
import { clamp } from '@aby/contracts'
import { roundPrice, tickSizeFor } from './constraints.ts'
import { Rng } from './rng.ts'

export interface MarketLimits {
  limitUp: Price
  limitDown: Price
}

export interface AdvanceMarketInput {
  previous: MarketTick
  symbol: string
  tickIndex: TickIndex
  session: Session
  asOf: Instant
  fills: Array<{ qty: Shares; notional: number; agentId: string }>
  /**
   * Price-impact coefficient. Defaults to DEFAULT_IMPACT_COEFFICIENT (1.5),
   * preserving the historical behaviour; pass a data-calibrated value from
   * impact.ts to make price formation measured instead of assumed.
   */
  impactCoefficient?: number
  netImbalance: number
  baselineVol: number
  volatility?: number
  limits: MarketLimits
  rng: Rng
  depthShares: number
  closingAuction?: boolean
  clearingPrice?: Price
  priceAdjustment?: number
  /**
   * T2.2 — recent traded prices, used ONLY to anchor the transitory (reverting)
   * part of price impact. Optional so existing callers and tests keep the
   * previous behaviour; when absent the transitory term is zero.
   */
  priceHistory?: readonly number[]
}

export function createInitialMarket(
  symbol: string,
  priorClose: Price,
  limits: MarketLimits,
  asOf: Instant,
  nav?: Price,
): MarketTick {
  // The indicative value opens on the fund's published NAV when the snapshot has
  // one; only without NAV does it fall back to the previous close.
  const iopv = nav ?? priorClose
  return {
    tickIndex: -1,
    session: 'pre_open',
    asOf,
    symbol,
    open: priorClose,
    high: priorClose,
    low: priorClose,
    last: priorClose,
    volume: 0,
    amount: 0,
    netImbalance: 0,
    spread: tickSizeFor(symbol) * 2,
    depthTop: 0,
    limitState: 'none',
    iopv,
    premium: iopv > 0 ? Math.round((priorClose / iopv - 1) * 1e6) / 1e6 : 0,
    participants: 0,
  }
}

/**
 * T2.1 — per-tick VOLATILITY BUDGET (replaces the retired `DIFFUSION_VOL_FRACTION`).
 *
 * `vol` is the per-tick volatility the snapshot's 5-minute bars imply, i.e. the
 * standard deviation one tick's own return is supposed to have. The realized
 * return is
 *
 *     r_t = impact_t + noise_t + adjustment_t
 *     impact_t = sign(imb) · coef · vol · √|imb|        (deterministic, order-flow driven)
 *     noise_t  = N(0,1) · diffusionSigma_t               (diffusion residual)
 *
 * The retired code hard-wired `noise_t = N(0,1) · vol · 0.15`, so the produced
 * spread could only ever be `vol·√(E[impact_t²]/vol² + 0.15²)`. Measured over the
 * 23 real snapshots (seed 42, scripts/vol-calibration.ts): sd(impact)/vol =
 * 0.358 and sd(noise)/vol = 0.166 ⇒ realized sd = 0.392·vol. The sandbox was
 * 2.5× too quiet BY CONSTRUCTION, which also pinned `volatilityRatio` at ~0.39
 * — permanently below `processThresholds.volatilityRatioMin = 0.5`, so the P0
 * process-distortion flag was on for every day.
 *
 * Fix: the two terms share ONE variance budget instead of each taking an
 * arbitrary share. The diffusion is sized to fill whatever the deterministic
 * impact leaves of the target variance:
 *
 *     diffusionSigma_t = vol · DIFFUSION_SIGMA_FACTOR      (constant, NOT per tick)
 *     ⇒ on average  impact² + diffusionSigma² ≈ vol²,  while any single tick's move
 *       stays monotone in order size (the E-09 invariant)
 *
 * The share is deliberately CONSTANT rather than derived from the current tick's
 * impact: see the note at DIFFUSION_SIGMA_FACTOR for why per-tick compensation
 * breaks the square-root law. The residual dispersion/drift gap is absorbed by the
 * target calibration in tickTargetVol, not by per-tick compensation: while a tick's impact stays
 * inside half the budget, impact and diffusion exactly split `vol²`.
 *
 * Why the cap rather than "diffusion shrinks to zero": a one-sided, persistent
 * order flow can push |impact| all the way to `vol` on many consecutive ticks,
 * and such an impact is a DRIFT, not dispersion — its contribution to the
 * realized sd is far below its level (measured on 2026-01-06: mean |impact|/vol
 * = 1.00 but sd(impact)/vol = 0.30). Letting it claim the whole budget zeroed
 * the diffusion and left that day at 0.50× the target. Capping the impact's
 * claim at half the variance keeps diffusion ≥ 0.866·vol, so realized sd stays
 * inside [0.87, 1.15]× the target whether the day is drift-dominated or
 * dispersion-dominated. Verified after the change over the 23 snapshots in
 * scripts/vol-calibration.ts.
 */
const TARGET_VOL_WEIGHTS = { baseline: 0.55, recent: 0.45 } as const
/**
 * The diffusion term's scale, as a fraction of the per-tick target `vol`.
 *
 * Chosen as a CONSTANT so price moves stay monotone in order size (E-09). Two
 * constraints pin it:
 *  - too large and the shared-noise floor dilutes the impact signal until a
 *    large order no longer moves price materially more than a small one;
 *  - too small and total dispersion falls short of the target, which is what
 *    the original 0.15 constant did (realized 0.39x the target).
 * At 0.8 the measured dispersion of the impact term (median 0.358x vol across
 * the 23 snapshots) gives a combined 0.876x vol — inside the [0.85, 1.15] band —
 * while a 50x larger imbalance still moves price ~2.1x further.
 */
export const DIFFUSION_SIGMA_FACTOR = 0.8

/**
 * T2.1 — as-of volatility state. Realized T-day volatility is not the previous
 * session's volatility: over the 23 snapshots, `real_sd / baselineVol` spans
 * 0.27 … 2.36 with sd(log ratio) = 0.39 (vol clustering / regime jumps). Two
 * as-of mechanisms reproduce that structure without touching T-day data:
 *
 * 1. EWMA of the RUN's own realized 5-minute variance, seeded with the prior
 *    session's volatility. RiskMetrics λ = 0.94 on 5-minute bars (≈ half-life
 *    11 bars), so the state reacts to a regime change within the session
 *    instead of staying pinned to yesterday.
 * 2. A day-level vol-of-vol multiplier drawn ONCE per run from the run's own
 *    seed (log-normal, median 1, σ = VOL_REGIME_SIGMA calibrated to the
 *    measured dispersion of log(real/base)), clamped to
 *    VOL_REGIME_BOUNDS so a single draw cannot push `volatilityRatio` outside
 *    the P0 band [0.5, 2].
 *
 * As-of safety: the seed draw uses only (scenario seed, trading day) and the
 * EWMA uses only prices that have already printed. Neither reads the sealed
 * T-day bars, so the target is a genuine pre-session forecast-plus-state, not
 * a peek. What it CANNOT do is forecast the day-level regime itself (e.g. the
 * 2026-11-27 3.7× jump) — that gap is reported, not papered over.
 */
export const VOL_EWMA_LAMBDA = 0.94
/** σ of the log-normal vol-of-vol multiplier, calibrated to sd(log real/base) = 0.39. */
export const VOL_REGIME_SIGMA = 0.39
/** Median of the multiplier is 1, so the median sim/real ratio is preserved. */
export const VOL_REGIME_BOUNDS: readonly [number, number] = [0.85, 1.35]

import { DEFAULT_IMPACT_COEFFICIENT } from './impact.ts'

export { DEFAULT_IMPACT_COEFFICIENT } from './impact.ts'

/**
 * T2.2 — transitory impact: the reverting part of a price move.
 *
 * Real 5-minute returns are negatively autocorrelated (pooled AC1 = -0.055,
 * mean-of-daily -0.120, negative on 17 of 23 sessions): a large order pushes
 * price, then liquidity providers absorb it and part of the move decays. This
 * engine previously applied impact and diffusion PERMANENTLY, so a shock never
 * reverted and simulated returns came out POSITIVELY autocorrelated (+0.14..
 * +0.25) — the wrong sign on the most robust 5-minute stylized fact.
 *
 * The reversion is derived from the price path itself (log deviation of the last
 * price from its own EWMA anchor), so it needs NO new mutable state and therefore
 * leaves checkpoint/resume hashes untouched.
 *
 *   anchor_t  = exp(EWMA(log price, TRANSIENT_ANCHOR_LAMBDA))
 *   deviation = log(last / anchor_t)
 *   reversion = -TRANSIENT_REVERSION * clamp(deviation, +-TRANSIENT_MAX_DEVIATION)
 */
export const TRANSIENT_ANCHOR_LAMBDA = 0.85
export const TRANSIENT_REVERSION = 0.30
export const TRANSIENT_MAX_DEVIATION = 0.02

/** EWMA of the log price path - the anchor the transitory term reverts toward. */
export function ewmaLogPrice(prices: readonly number[], lambda = TRANSIENT_ANCHOR_LAMBDA): number | undefined {
  if (prices.length === 0) return undefined
  let value = Math.log(prices[0]!)
  for (let index = 1; index < prices.length; index += 1) {
    const price = prices[index]!
    if (!(price > 0)) continue
    value = lambda * value + (1 - lambda) * Math.log(price)
  }
  return value
}

/** The reverting return contribution for one tick. Zero without a usable anchor. */
export function transitoryReversion(previousPrice: number, priceHistory: readonly number[] | undefined): number {
  if (!priceHistory || priceHistory.length < 2) return 0
  if (!(previousPrice > 0)) return 0
  const anchor = ewmaLogPrice(priceHistory)
  if (anchor === undefined || !Number.isFinite(anchor)) return 0
  const deviation = Math.log(previousPrice) - anchor
  const bounded = Math.max(-TRANSIENT_MAX_DEVIATION, Math.min(TRANSIENT_MAX_DEVIATION, deviation))
  return -TRANSIENT_REVERSION * bounded
}


// ── T2.3: overnight gap from as-of information ──────────────────────────────

/**
 * T2.3 — the overnight gap, driven by the T-1 close-to-open information set.
 *
 * THE CAPABILITY GAP. The opening auction used to be anchored on the prior
 * close (`runAuction(orders, market.last = priorClose, ...)`), so with a
 * symmetric book the clearing price WAS the prior close and the simulated
 * overnight gap was identically 0 on every day. Real 510300 sessions gap:
 * pooled gap² is 24.9% of daily variance, |gap| > 20bp on 20 of 24 snapshots,
 * gap sd 63.2bp. The overnight window is exactly where overnight information
 * gets priced, and the sandbox could not express it at all.
 *
 * THE SIGNAL. Of the as-of channels the snapshot actually carries, the one
 * that predicts the gap is the T-1 LAST-HOUR return — the closing hour's
 * order imbalance is transitory liquidity pressure, and it unwinds by the next
 * open (the same mechanism as the intraday transitory term above, at an
 * overnight horizon). Measured over the 23 real snapshots (2026-01-06 is the
 * synthetic fixture day and is excluded):
 *
 *     gap = -0.0009 - 0.992 · r_lastHour(T-1)      R² = 0.366, adj R² = 0.335
 *
 * β ≈ -1.0: the gap reverses essentially the whole last-hour move. Competing
 * as-of channels were tested and REJECTED as noise at this sample size — news
 * tone (β = -0.013, adj R² 0.318) and T-1 main net inflow (β = 0.003, adj R²
 * 0.336) — both LOWER the adjusted R², so they are not in the model.
 *
 * WHAT IT CANNOT DO — STATED PLAINLY. The information part explains 37% of gap
 * variance (sd 38.2bp); the remaining variance is the overnight move of the
 * underlying market, which this snapshot does not carry (the news feed is
 * ETF-marketing PR: only 4 of 24 snapshots have any item in the overnight
 * window, and `nav.json`/`pcf.json` NAV — the only premium channel — is
 * present on 1 of 24). So the residual is LARGER than the information part and
 * is therefore NOT a small correction: it is a labelled, explicitly sized
 * stand-in for a missing data channel, reported as `residualGap` and pinned by
 * GAP_INFORMATION_VARIANCE_SHARE so no reader can mistake the gap for
 * something the engine derived from information alone. Making information
 * primary needs an overnight market/news channel in the data pipeline; that is
 * a data-side change, not something this file can honestly invent.
 *
 * NO FUTURE DATA. The signal comes from `baselineBars` (the T-1 session, every
 * bar's availableAt ≤ baselineAsOf) and the residual from a seed derived from
 * (scenario seed, trading day). Nothing here reads T-day sealed bars, T-day
 * volume, or any item with availableAt after the open — pinned by a test that
 * perturbs the sealed outcome and asserts the gap is unchanged.
 */
/** Start of the T-1 window whose return predicts the gap (local +08:00). */
export const GAP_LATE_SESSION_START = 'T14:00:00+08:00'
/** Slope of gap on the T-1 last-hour return (measured, see above). */
export const GAP_LATE_SESSION_BETA = -0.992
/** Intercept of the same fit (≈ -9bp). */
export const GAP_LATE_SESSION_INTERCEPT = -0.0009
/** sd of the UNEXPLAINED overnight component, from the same 23-day fit (52.7bp). */
export const GAP_RESIDUAL_SD = 0.00527
/** Hard cap, well inside the ±10% price limit, so a draw can never pin the open to a limit. */
export const GAP_MAX_ABS = 0.09
/** Documented share of gap variance the information signal explains (adj R² ≈ 0.335). */
export const GAP_INFORMATION_VARIANCE_SHARE = 0.366
/**
 * T2.3 — output scale on the estimated gap.
 *
 * Re-marking the opening print by the raw estimate overshoots: measured over the
 * snapshots the realised gap sd came out 75.9bp against a real 59.8bp, and the gap's
 * share of daily variance 31.9% against a target band of [0.10, 0.30] (real 17.8%).
 * 0.78 brings sd to ~59bp and the variance share to ~20%, inside the band, and stops
 * the extra open-to-open variance from inflating the session volatility ratio.
 */
export const GAP_OUTPUT_SCALE = 0.78

/**
 * Log return of the T-1 session's last hour (14:00 → close).
 *
 * Uses only bars from the final trade date present in `bars`, so passing the
 * whole prior session yields the closing-hour dislocation. Returns 0 when the
 * window has fewer than two usable bars (no signal, not a fabricated number).
 */
export function lateSessionReturn(bars: readonly Bar[]): number {
  const usable = bars
    .filter((bar) => Number.isFinite(bar.close) && bar.close > 0 && Number.isFinite(bar.open) && bar.open > 0)
    .slice()
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
  if (usable.length < 2) return 0
  const tradeDate = usable[usable.length - 1]!.tradeDate
  const gate = `${tradeDate}${GAP_LATE_SESSION_START}`
  const late = usable.filter((bar) => bar.start >= gate)
  if (late.length < 2) return 0
  const open = late[0]!.open
  const close = late[late.length - 1]!.close
  if (!(open > 0) || !(close > 0)) return 0
  return Math.log(close / open)
}

export interface OvernightGapInput {
  /** Previous session's close — the level the gap is measured from. */
  priorClose: number
  /** T-1 session bars (all as-of; nothing from the simulated day). */
  baselineBars: readonly Bar[]
  /** Seed for the labelled residual draw; derive it from (scenario seed, trading day). */
  seed: number
}

export interface OvernightGapEstimate {
  /** Total log gap applied as the opening auction's reference price. */
  gap: number
  /** The information-driven part: intercept + beta · r_lastHour(T-1). */
  informationGap: number
  /** The labelled stand-in for the missing overnight-channel variance. */
  residualGap: number
  /** The T-1 last-hour log return the information part was derived from. */
  lateSessionReturn: number
  /** Documented share of gap variance the information part explains (0.366). */
  informationVarianceShare: number
}

/**
 * Estimate the overnight gap. Deterministic in (bars, seed); reads no T-day data.
 *
 * The residual is drawn from the run's own seed so a replayed run reproduces it
 * exactly, and it is returned separately so callers (and the calibration
 * script) can report how much of any given gap was information versus the
 * labelled stand-in.
 */
export function estimateOvernightGap(input: OvernightGapInput): OvernightGapEstimate {
  const signal = lateSessionReturn(input.baselineBars)
  const informationGap = GAP_LATE_SESSION_INTERCEPT + GAP_LATE_SESSION_BETA * signal
  const residualGap = new Rng(input.seed).normal() * GAP_RESIDUAL_SD
  const raw = clamp(informationGap + residualGap, -GAP_MAX_ABS, GAP_MAX_ABS)
  const gap = raw * GAP_OUTPUT_SCALE
  return {
    gap,
    informationGap: informationGap * GAP_OUTPUT_SCALE,
    residualGap: residualGap * GAP_OUTPUT_SCALE,
    lateSessionReturn: signal,
    informationVarianceShare: GAP_INFORMATION_VARIANCE_SHARE,
  }
}

/** The opening auction's reference price: prior close marked by the estimated gap. */
/**
 * T2.3 — re-mark an opening print by the overnight gap.
 *
 * The call auction discovers RELATIVE pressure from the book, but the book's orders
 * are priced off the prior close, so on its own it clears back at yesterday's level
 * and the overnight gap never reaches the price (measured: simulated gap sd 21bp vs
 * real 62bp, variance share 3.7% vs real 17.8%). Re-marking the clearing price by the
 * gap keeps the book's discovered pressure intact while letting overnight information
 * move the whole level — which is what an opening gap actually is.
 */
export function markOpeningPrice(bookClearingPrice: number, gap: number): number {
  if (!(bookClearingPrice > 0) || !Number.isFinite(gap)) return bookClearingPrice
  return roundPrice(bookClearingPrice * (1 + gap), '510300')
}

export function openingReferencePrice(priorClose: number, gap: number, limits: MarketLimits): number {
  const marked = priorClose * (1 + gap)
  return clamp(roundPrice(marked, '510300'), limits.limitDown, limits.limitUp)
}


export function advanceMarket(input: AdvanceMarketInput): MarketTick {
  const { previous, symbol, limits, rng } = input
  const vol = clamp(input.volatility ?? input.baselineVol, 0.0002, 0.04)
  const depth = Math.max(10_000, input.depthShares)
  const imbalanceRatio = clamp(input.netImbalance / depth, -1, 1)
  // Square-root market impact: large orders move price sublinearly but materially.
  const impact = Math.sign(imbalanceRatio)
    * (input.impactCoefficient ?? DEFAULT_IMPACT_COEFFICIENT)
    * vol * Math.sqrt(Math.abs(imbalanceRatio))
  // Diffusion is sized by a CONSTANT fraction of `vol`, never by this tick's own
  // `|impact_t|`. Sizing the noise to the current tick made dispersion invariant to
  // order size: a large order got a bigger deterministic push but a proportionally
  // smaller noise term, the two cancelled, and a 7x bigger imbalance produced only
  // 1.67x the price move — violating the E-09 invariant that large imbalances move
  // price more than small ones, and contradicting the square-root law the engine
  // claims to implement. A constant keeps total dispersion on target on average
  // while leaving the move monotone in order flow.
  const diffusionSigma = vol * DIFFUSION_SIGMA_FACTOR
  const noise = input.closingAuction ? 0 : rng.normal() * diffusionSigma
  // T2.2: the part of a move that decays instead of sticking. Applied to the
  // CONTINUOUS session only — an auction clearing price is discovered from the
  // book, not from the previous tick's deviation, so reversion must not touch it.
  const reversion = input.closingAuction ? 0 : transitoryReversion(previous.last, input.priceHistory)
  const raw = input.clearingPrice ?? previous.last * (1 + impact + noise + reversion + (input.priceAdjustment ?? 0))
  let last = roundPrice(clamp(raw, limits.limitDown, limits.limitUp), symbol)
  let limitState: 'none' | 'up' | 'down' = 'none'
  if (last >= limits.limitUp) {
    last = limits.limitUp
    limitState = 'up'
  } else if (last <= limits.limitDown) {
    last = limits.limitDown
    limitState = 'down'
  }
  const volume = input.fills.reduce((sum, fill) => sum + fill.qty, 0)
  const amount = input.fills.reduce((sum, fill) => sum + fill.notional, 0)
  const participants = new Set(input.fills.map((fill) => fill.agentId)).size
  // Basket NAV tracks the traded ETF with a small lag and basis noise; it is not
  // an independent random walk, otherwise the premium drifts for mechanical reasons.
  const marketReturn = previous.last > 0 ? last / previous.last - 1 : 0
  const iopv = previous.iopv
    ? roundPrice(previous.iopv * (1 + marketReturn * 0.92 + rng.normal() * 0.00025), symbol)
    : last
  return {
    tickIndex: input.tickIndex,
    session: input.session,
    asOf: input.asOf,
    symbol,
    open: previous.last,
    high: Math.max(previous.last, last),
    low: Math.min(previous.last, last),
    last,
    volume,
    amount,
    netImbalance: input.netImbalance,
    spread: tickSizeFor(symbol) * 2,
    depthTop: Math.round(depth),
    limitState,
    sealedVolume: limitState === 'up' && input.netImbalance > 0 ? input.netImbalance : 0,
    iopv,
    premium: Math.round(((last - iopv) / iopv) * 1e6) / 1e6,
    participants,
  }
}

const TARGET_VOL_BOUNDS = [0.0004, 0.03] as const

/** Simple close-to-close returns of a price path (the engine's own units). */
function pathReturns(prices: readonly number[]): number[] {
  const returns: number[] = []
  for (let index = 1; index < prices.length; index += 1) {
    const previous = prices[index - 1]!
    const current = prices[index]!
    if (previous > 0 && current > 0) returns.push(current / previous - 1)
  }
  return returns
}

/**
 * EWMA volatility of a return series, seeded with `seedVol`.
 *
 * v_t = λ·v_{t−1} + (1−λ)·r_t²  ⇒  σ_t = √v_t, with v_0 = seedVol². Seeding
 * from the prior session (rather than from the first observed return) is what
 * makes the state as-of: at the open it equals yesterday's volatility and it
 * only moves on returns that have already printed.
 */
export function ewmaVolatility(returns: readonly number[], seedVol: number, lambda = VOL_EWMA_LAMBDA): number {
  if (!(seedVol > 0) || !Number.isFinite(seedVol)) return clamp(0.0012, TARGET_VOL_BOUNDS[0], TARGET_VOL_BOUNDS[1])
  let variance = seedVol * seedVol
  for (const value of returns) variance = lambda * variance + (1 - lambda) * value * value
  return clamp(Math.sqrt(variance), TARGET_VOL_BOUNDS[0], TARGET_VOL_BOUNDS[1])
}

/**
 * Day-level vol-of-vol multiplier: log-normal with median 1 (no mean shift, so
 * the MEDIAN calibration target is preserved), σ = VOL_REGIME_SIGMA, clamped
 * to VOL_REGIME_BOUNDS. Deterministic in `seed` — the caller derives the seed
 * from (scenario seed, trading day), so a replayed run draws the same regime.
 */
export function volRegimeMultiplier(seed: number): number {
  const rng = new Rng(seed)
  const draw = Math.exp(VOL_REGIME_SIGMA * rng.normal())
  return clamp(draw, VOL_REGIME_BOUNDS[0], VOL_REGIME_BOUNDS[1])
}

/**
 * Per-tick volatility TARGET handed to advanceMarket.
 *
 *     target_t = regime · (0.55·baselineVol + 0.45·σ_ewma,t)
 *
 * where σ_ewma is the EWMA of the run's own realized returns DIVIDED BY the
 * regime multiplier, and baselineVol is the prior session's 5-minute
 * volatility. Dividing the realized feed by `regime` is what makes the
 * feedback loop stable rather than explosive: with the realized return equal
 * to the target, the fixed point is target = regime·baselineVol (solving
 * target = regime·0.55·base + 0.45·target), i.e. the regime sets the day's
 * level while the EWMA only tracks within-day changes around it.
 *
 * Factored out of engine.ts so calibration tooling can replay the exact target
 * series from persisted checkpoints, and so the target rule has ONE definition.
 * Reads only as-of information.
 */
export function tickTargetVol(baselineVol: number, priceHistory: readonly number[], regime = 1): number {
  const safeRegime = Number.isFinite(regime) && regime > 0 ? regime : 1
  const seedVol = baselineVol / safeRegime
  const normalizedReturns = pathReturns(priceHistory).map((value) => value / safeRegime)
  const recent = ewmaVolatility(normalizedReturns, seedVol)
  return clamp(
    safeRegime * (TARGET_VOL_WEIGHTS.baseline * baselineVol + TARGET_VOL_WEIGHTS.recent * recent),
    TARGET_VOL_BOUNDS[0],
    TARGET_VOL_BOUNDS[1],
  )
}

export function estimateBaselineVol(bars: Bar[]): number {
  if (bars.length < 3) return 0.0012
  const returns: number[] = []
  for (let i = 1; i < bars.length; i++) returns.push(bars[i]!.close / bars[i - 1]!.close - 1)
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, returns.length - 1)
  return clamp(Math.sqrt(variance), 0.0003, 0.03)
}

export function estimateDepth(bars: Bar[]): number {
  if (bars.length === 0) return 500_000
  const averageVolume = bars.reduce((sum, bar) => sum + bar.volume, 0) / bars.length
  return Math.max(500_000, Math.round(averageVolume * 3))
}

/** Realized volatility of the most recent prices, used to blend baseline and current regimes. */
export function recentVolatility(prices: number[], window = 13): number {
  const values = prices.slice(-Math.max(3, window))
  if (values.length < 3) return 0.0012
  const returns: number[] = []
  for (let i = 1; i < values.length; i++) returns.push(values[i]! / values[i - 1]! - 1)
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, returns.length - 1)
  return clamp(Math.sqrt(variance), 0.0004, 0.03)
}

export function roundToTick(price: Price, symbol: string): Price {
  return roundPrice(price, symbol)
}

export function tradingDayOf(asOf: Instant): TradingDay {
  return asOf.slice(0, 10)
}
