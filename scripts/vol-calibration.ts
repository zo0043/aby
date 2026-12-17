/**
 * Volatility calibration harness — READ-ONLY over `data/snapshots`, prints to stdout.
 *
 * Answers the T2.1 question with measurements instead of assertions:
 *   • does the engine realize the per-tick volatility target it was HANDED?
 *     (sim/base — should be ≈ 1.0 if price formation is correctly scaled)
 *   • does that target match what the real session actually did?
 *     (sim/real — should be ≈ 1.0 if the target itself is calibrated)
 *   • which term is under-scaled? (`|impact|/vol` and `|noise|/vol` decompose
 *     each tick's realized return into the deterministic square-root impact and
 *     the diffusion residual)
 *
 * Everything is measured from persisted artifacts: checkpoints carry the post-tick
 * price and price history, so the target series can be replayed exactly with
 * `tickTargetVol`. No RNG, no clock, no writes — same snapshot + seed always
 * prints the same numbers.
 *
 * Usage: npx tsx scripts/vol-calibration.ts [--seed 42] [--limit N]
 *
 * Snapshot data is fixture/observed research data, not investment advice.
 */

import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Bar, Scenario } from '@aby/contracts'
import { loadSnapshot } from '@aby/data'
import {
  baselineBarsOf,
  deriveSeed,
  estimateOvernightGap,
  estimateBaselineVol,
  estimateDepth,
  runScenario,
  tickTargetVol,
  volRegimeMultiplier,
} from '@aby/engine'
import { createMarketSnapshot } from '@aby/data'

const SNAPSHOT_ROOT = 'data/snapshots'

export interface DayVolReport {
  date: string
  ticks: number
  /** Prior-session 5-minute volatility, bp. */
  baselineVolBp: number
  /** Mean per-tick target actually handed to advanceMarket, bp. */
  targetVolBp: number
  /** Day-level vol-of-vol multiplier drawn for this run (documented in pricing.ts). */
  volRegime: number
  /** Realized simulated 5-minute return sd, bp. */
  simSdBp: number
  /** Real 5-minute return sd from that day's sealed outcome bars, bp. */
  realSdBp: number
  /** sim_sd / target — 1.0 means the target was realized. */
  simOverBase: number
  /** sim_sd / real_sd — 1.0 means the sandbox is as loud as the real session. */
  simOverReal: number
  /** mean |impact| / vol — the deterministic square-root impact share of the target. */
  impactOverVol: number
  /** mean |noise| / vol — the diffusion residual share of the target. */
  noiseOverVol: number
  /** sd(impact) / vol — impact's actual variance contribution (mean|·| hides sign flips). */
  impactSdOverVol: number
  /** sd(noise) / vol — diffusion's actual variance contribution. */
  noiseSdOverVol: number
  /** Lag-1 autocorrelation of the SIMULATED 5-minute log returns. */
  simAc1: number
  /** Lag-1 autocorrelation of the REAL sealed 5-minute log returns. */
  realAc1: number
  /** Realized overnight gap of the SIMULATED session, bp (open vs prior close). */
  simGapBp: number
  /** Realized overnight gap of the REAL session, bp (first sealed bar open vs prior close). */
  realGapBp: number
  /** Information-driven part of the estimated gap, bp. */
  infoGapBp: number
  /** Labelled residual part of the estimated gap, bp. */
  residualGapBp: number
  /** Simulated gap² as a share of simulated daily variance (gap² + Σr²). */
  simGapVarianceShare: number
  /** Real gap² as a share of real daily variance. */
  realGapVarianceShare: number
}

export interface PooledVolReport {
  days: number
  medianSimOverBase: number
  medianSimOverReal: number
  minSimOverReal: number
  maxSimOverReal: number
  /** Days with sim/real inside the acceptance band [0.67, 1.5]. */
  inBand: number
  /** Days above 1.5× (too loud). */
  tooLoud: number
  /** Days below 0.67× (too quiet). */
  tooQuiet: number
  /** Mean of the per-day AC1 estimates (what stylized-facts reports as pooled AC1). */
  meanSimAc1: number
  meanRealAc1: number
  /** Pooled gap²/daily-variance share, simulated (target band [0.10, 0.30]). */
  simGapVarianceShare: number
  /** Pooled gap²/daily-variance share, real (measured 0.249). */
  realGapVarianceShare: number
  /** sd of the simulated overnight gap, bp. */
  simGapSdBp: number
  /** sd of the real overnight gap, bp (measured 63.2bp over 24 snapshots). */
  realGapSdBp: number
  medianImpactOverVol: number
  medianNoiseOverVol: number
  medianImpactSdOverVol: number
  medianNoiseSdOverVol: number
}

function populationSd(values: number[]): number {
  if (values.length < 2) return Number.NaN
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length)
}

/** Lag-1 autocorrelation of a return series (Pearson, as stylized-facts computes it). */
function lagOneAutocorrelation(values: number[]): number {
  if (values.length < 3) return Number.NaN
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const denominator = values.reduce((sum, value) => sum + (value - mean) ** 2, 0)
  if (!(denominator > 0)) return Number.NaN
  let numerator = 0
  for (let index = 1; index < values.length; index += 1) {
    numerator += (values[index]! - mean) * (values[index - 1]! - mean)
  }
  return numerator / denominator
}

function median(values: number[]): number {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (sorted.length === 0) return Number.NaN
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!
}

/** Scenario identical to scripts/calibrate.ts, so numbers are comparable across tooling. */
export function calibrationScenario(snapshotId: string, tradingDay: string, seed: number): Scenario {
  return {
    scenarioId: 'vol-calibration',
    tradingDay,
    snapshotId,
    seed,
    tickMinutes: 5,
    agentTemplateId: 'roster-30',
    interventions: [],
    options: {
      socialGraph: true,
      contagion: true,
      sentimentTemperature: 0,
      closingAuction: true,
      arbT0: false,
      maxAgents: 30,
    },
  }
}

/** Per-day measurement for one snapshot directory. Read-only. */
export async function measureDay(dir: string, seed = 42): Promise<DayVolReport> {
  const bundle = loadSnapshot(dir)
  const snapshot = createMarketSnapshot(bundle)
  const baselineBars = baselineBarsOf(snapshot)
  const baselineVol = estimateBaselineVol(baselineBars)
  const depth = estimateDepth(baselineBars)
  const regime = volRegimeMultiplier(deriveSeed(seed, bundle.manifest.replayDate, 'vol-regime'))
  const result = await runScenario({
    scenario: calibrationScenario(bundle.manifest.snapshotId, bundle.manifest.replayDate, seed),
    snapshot,
    sealedBars: bundle.sealedBars,
  })

  const prices = result.checkpoints.map((checkpoint) => checkpoint.market.last)
  const simReturns: number[] = []
  for (let index = 1; index < prices.length; index += 1) {
    if (prices[index - 1]! > 0 && prices[index]! > 0) simReturns.push(Math.log(prices[index]! / prices[index - 1]!))
  }
  const realReturns: number[] = []
  const sealed: Bar[] = [...(bundle.sealedBars ?? [])].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
  for (let index = 1; index < sealed.length; index += 1) {
    const previous = sealed[index - 1]!.close
    const current = sealed[index]!.close
    if (previous > 0 && current > 0) realReturns.push(Math.log(current / previous))
  }

  // Replay the target series and decompose each tick's return.
  const targetVols: number[] = []
  const impactShares: number[] = []
  const noiseShares: number[] = []
  const impactReturns: number[] = []
  const noiseReturns: number[] = []
  for (let index = 0; index < result.checkpoints.length; index += 1) {
    const checkpoint = result.checkpoints[index]!
    const history = index === 0
      ? baselineBars.map((bar: Bar) => bar.close)
      : (result.checkpoints[index - 1]!.priceHistory ?? baselineBars.map((bar) => bar.close))
    const target = tickTargetVol(baselineVol, history, regime)
    targetVols.push(target)
    if (index === 0) continue
    const previousPrice = result.checkpoints[index - 1]!.market.last
    if (!(previousPrice > 0) || !(checkpoint.market.last > 0)) continue
    const realized = Math.log(checkpoint.market.last / previousPrice)
    const imbalanceRatio = Math.max(-1, Math.min(1, checkpoint.market.netImbalance / Math.max(10_000, depth)))
    const coefficient = checkpoint.structural?.impactCoefficient ?? 1.5
    const impact = Math.sign(imbalanceRatio) * coefficient * target * Math.sqrt(Math.abs(imbalanceRatio))
    impactShares.push(Math.abs(impact) / target)
    noiseShares.push(Math.abs(realized - impact) / target)
    impactReturns.push(impact / target)
    noiseReturns.push((realized - impact) / target)
  }

  const simSd = populationSd(simReturns)
  const realSd = populationSd(realReturns)
  // T2.3 overnight gap: realized simulated open vs prior close, and the real
  // first-bar open vs the same prior close, plus the same variance-share
  // definition stylized-facts uses (gap² / (gap² + Σr²)).
  const priorClose = baselineBars.length > 0 ? baselineBars[baselineBars.length - 1]!.close : Number.NaN
  const simOpen = result.checkpoints[0]?.market.last ?? Number.NaN
  const realOpen = sealed[0]?.open ?? Number.NaN
  const simGap = priorClose > 0 && simOpen > 0 ? Math.log(simOpen / priorClose) : Number.NaN
  const realGap = priorClose > 0 && realOpen > 0 ? Math.log(realOpen / priorClose) : Number.NaN
  const varianceShare = (gap: number, returns: number[]): number => {
    if (!Number.isFinite(gap)) return Number.NaN
    const total = gap * gap + returns.reduce((sum, value) => sum + value * value, 0)
    return total > 0 ? (gap * gap) / total : Number.NaN
  }
  const gapEstimate = estimateOvernightGap({ priorClose, baselineBars, seed: deriveSeed(seed, bundle.manifest.replayDate, 'overnight-gap') })
  const targetVol = targetVols.length > 0 ? targetVols.reduce((sum, value) => sum + value, 0) / targetVols.length : Number.NaN
  return {
    date: bundle.manifest.replayDate,
    ticks: result.checkpoints.length,
    baselineVolBp: baselineVol * 1e4,
    targetVolBp: targetVol * 1e4,
    volRegime: regime,
    simSdBp: simSd * 1e4,
    realSdBp: realSd * 1e4,
    simOverBase: simSd / targetVol,
    simOverReal: simSd / realSd,
    impactOverVol: impactShares.length > 0 ? impactShares.reduce((sum, value) => sum + value, 0) / impactShares.length : Number.NaN,
    noiseOverVol: noiseShares.length > 0 ? noiseShares.reduce((sum, value) => sum + value, 0) / noiseShares.length : Number.NaN,
    impactSdOverVol: populationSd(impactReturns),
    noiseSdOverVol: populationSd(noiseReturns),
    simAc1: lagOneAutocorrelation(simReturns),
    realAc1: lagOneAutocorrelation(realReturns),
    simGapBp: simGap * 1e4,
    realGapBp: realGap * 1e4,
    infoGapBp: gapEstimate.informationGap * 1e4,
    residualGapBp: gapEstimate.residualGap * 1e4,
    simGapVarianceShare: varianceShare(simGap, simReturns),
    realGapVarianceShare: varianceShare(realGap, realReturns),
  }
}

export function poolDays(days: DayVolReport[]): PooledVolReport {
  const real = days.filter((day) => Number.isFinite(day.simOverReal))
  return {
    days: days.length,
    medianSimOverBase: median(days.map((day) => day.simOverBase)),
    medianSimOverReal: median(days.map((day) => day.simOverReal)),
    minSimOverReal: Math.min(...real.map((day) => day.simOverReal)),
    maxSimOverReal: Math.max(...real.map((day) => day.simOverReal)),
    medianImpactOverVol: median(days.map((day) => day.impactOverVol)),
    medianNoiseOverVol: median(days.map((day) => day.noiseOverVol)),
    medianImpactSdOverVol: median(days.map((day) => day.impactSdOverVol)),
    medianNoiseSdOverVol: median(days.map((day) => day.noiseSdOverVol)),
    inBand: real.filter((day) => day.simOverReal >= 0.67 && day.simOverReal <= 1.5).length,
    tooLoud: real.filter((day) => day.simOverReal > 1.5).length,
    tooQuiet: real.filter((day) => day.simOverReal < 0.67).length,
    meanSimAc1: median !== undefined
      ? days.filter((day) => Number.isFinite(day.simAc1)).reduce((sum, day) => sum + day.simAc1, 0) / Math.max(1, days.filter((day) => Number.isFinite(day.simAc1)).length)
      : Number.NaN,
    meanRealAc1: days.filter((day) => Number.isFinite(day.realAc1)).reduce((sum, day) => sum + day.realAc1, 0) / Math.max(1, days.filter((day) => Number.isFinite(day.realAc1)).length),
    simGapVarianceShare: median(days.map((day) => day.simGapVarianceShare)),
    realGapVarianceShare: median(days.map((day) => day.realGapVarianceShare)),
    simGapSdBp: populationSd(days.map((day) => day.simGapBp)) ,
    realGapSdBp: populationSd(days.map((day) => day.realGapBp)),
  }
}

function format(value: number, digits = 3, width = 8): string {
  if (!Number.isFinite(value)) return '—'.padStart(width)
  return value.toFixed(digits).padStart(width)
}

export function renderVolTable(days: DayVolReport[], pooled: PooledVolReport): string {
  const header = [
    'date'.padEnd(12),
    'ticks'.padStart(5),
    'baselineVol'.padStart(11),
    'targetVol'.padStart(10),
    'sim_sd'.padStart(8),
    'real_sd'.padStart(8),
    'regime'.padStart(7),
    'sim/base'.padStart(9),
    'sim/real'.padStart(9),
    '|imp|/vol'.padStart(10),
    '|noise|/vol'.padStart(11),
    'sd(imp)/vol'.padStart(12),
    'sd(noise)/vol'.padStart(13),
    'AC1 sim'.padStart(9),
    'AC1 real'.padStart(9),
    'gapSim'.padStart(8),
    'gapReal'.padStart(8),
    'gap%var'.padStart(8),
  ].join(' ')
  const rows = days.map((day) => [
    day.date.padEnd(12),
    String(day.ticks).padStart(5),
    format(day.baselineVolBp, 2, 11),
    format(day.targetVolBp, 2, 10),
    format(day.simSdBp, 2, 8),
    format(day.realSdBp, 2, 8),
    format(day.volRegime, 3, 7),
    format(day.simOverBase, 3, 9),
    format(day.simOverReal, 3, 9),
    format(day.impactOverVol, 3, 10),
    format(day.noiseOverVol, 3, 11),
    format(day.impactSdOverVol, 3, 12),
    format(day.noiseSdOverVol, 3, 13),
    format(day.simAc1, 3, 9),
    format(day.realAc1, 3, 9),
    format(day.simGapBp, 1, 8),
    format(day.realGapBp, 1, 8),
    Number.isFinite(day.simGapVarianceShare) ? `${(day.simGapVarianceShare * 100).toFixed(1)}%`.padStart(8) : '—'.padStart(8),
  ].join(' '))
  const pooledRow = [
    'MEDIAN'.padEnd(12),
    String(pooled.days).padStart(5),
    '—'.padStart(11),
    '—'.padStart(10),
    '—'.padStart(8),
    '—'.padStart(8),
    '—'.padStart(7),
    format(pooled.medianSimOverBase, 3, 9),
    format(pooled.medianSimOverReal, 3, 9),
    format(pooled.medianImpactOverVol, 3, 10),
    format(pooled.medianNoiseOverVol, 3, 11),
    format(pooled.medianImpactSdOverVol, 3, 12),
    format(pooled.medianNoiseSdOverVol, 3, 13),
    format(pooled.meanSimAc1, 3, 9),
    format(pooled.meanRealAc1, 3, 9),
    format(pooled.simGapSdBp, 1, 8),
    format(pooled.realGapSdBp, 1, 8),
    Number.isFinite(pooled.simGapVarianceShare) ? `${(pooled.simGapVarianceShare * 100).toFixed(1)}%`.padStart(8) : '—'.padStart(8),
  ].join(' ')
  return [header, ...rows, pooledRow].join('\n')
}

function main(): void {
  const seedArg = process.argv.indexOf('--seed')
  const seed = seedArg > -1 ? Number(process.argv[seedArg + 1]) : 42
  const limitArg = process.argv.indexOf('--limit')
  const limit = limitArg > -1 ? Number(process.argv[limitArg + 1]) : Number.POSITIVE_INFINITY
  const dirs = readdirSync(SNAPSHOT_ROOT)
    .filter((name) => existsSync(join(SNAPSHOT_ROOT, name, 'manifest.json')))
    .sort()
    .slice(0, limit)
  void (async () => {
    const days: DayVolReport[] = []
    for (const name of dirs) {
      days.push(await measureDay(join(SNAPSHOT_ROOT, name), seed))
    }
    const pooled = poolDays(days)
    console.log('510300 realized-volatility calibration — READ-ONLY (stdout only)')
    console.log(`seed=${seed}  days=${days.length}  target = tickTargetVol(baselineVol, priceHistory)  |  snapshot data, not investment advice`)
    console.log('sim/base = realized sim 5m sd ÷ mean per-tick TARGET   (1.0 ⇒ the engine realizes the vol it is handed)')
    console.log('sim/real = realized sim 5m sd ÷ real sealed 5m sd       (1.0 ⇒ sandbox as loud as the real session)')
    console.log('|imp|/vol, |noise|/vol = mean share of the target taken by square-root impact vs diffusion residual')
    console.log('sd(imp)/vol, sd(noise)/vol = the same decomposition in VARIANCE terms (mean|·| hides sign flips)')
    console.log('')
    console.log(renderVolTable(days, pooled))
    console.log('')
    console.log(`pooled median sim/base = ${pooled.medianSimOverBase.toFixed(3)}   median sim/real = ${pooled.medianSimOverReal.toFixed(3)}   range ${pooled.minSimOverReal.toFixed(3)} … ${pooled.maxSimOverReal.toFixed(3)}`)
    console.log(`in-band [0.67,1.5] = ${pooled.inBand}/${pooled.days}   too loud (>1.5) = ${pooled.tooLoud}   too quiet (<0.67) = ${pooled.tooQuiet}`)
    console.log(`pooled AC1 (mean of per-day): sim = ${pooled.meanSimAc1.toFixed(4)}   real = ${pooled.meanRealAc1.toFixed(4)}   target ≈ -0.120`)
    console.log(`overnight gap: sim sd = ${pooled.simGapSdBp.toFixed(1)}bp   real sd = ${pooled.realGapSdBp.toFixed(1)}bp   median gap²/daily-variance: sim = ${(pooled.simGapVarianceShare * 100).toFixed(1)}%   real = ${(pooled.realGapVarianceShare * 100).toFixed(1)}%   (target band 10–30%)`)
  })()
}

const invokedDirectly = process.argv[1] !== undefined && /vol-calibration\.(ts|js|mts|cts)$/.test(process.argv[1])
if (invokedDirectly) main()