/**
 * DS-2: intraday belief trajectory (信念演进曲线).
 *
 * The pre-open forecast is frozen once (ForecastStore), which protects the
 * retrospective baseline — but it leaves the model with no voice during the
 * session. This module reconstructs, from a run's per-tick checkpoints, what
 * the model believed at each snapshot tick: a bootstrap of the session's own
 * returns so far, extended to the remaining ticks.
 *
 * HONEST TAXONOMY (hard constraint, surfaced verbatim in the UI):
 * the simulation never reads the real day's bars, so this is a MODEL-INTERNAL
 * trajectory — "in the model's own simulated world, what did it believe at
 * tick k". It is NOT a posterior on the real day; that requires live bar
 * ingestion and is a separate phase.
 */

import type { ForecastSnapshot } from '@aby/contracts'

export interface BeliefCurveInput {
  priorClose: number
  /** Checkpoint序列（tick 升序）；只读 priceHistory 与 asOf。 */
  checkpoints: Array<{ tickIndex: number; asOf: string; priceHistory: number[] }>
  /** 全日 tick 数（5min → 48；1min → 240） */
  totalTicks: number
  flatBand: number
  /** 快照的 tick 列表；默认约每 30 分钟 + 收盘 */
  snapshotTicks?: number[]
  seed: number
  /** 每个快照的重采样迭代数 */
  iterations?: number
}

export const DEFAULT_SNAPSHOT_TICKS = [0, 6, 12, 18, 24, 30, 36, 42, 47]
const DEFAULT_ITERATIONS = 192

/** 简易确定性 RNG（mulberry32）——与引擎 Rng 解耦，保证曲线可复现。 */
function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function round8(value: number): number {
  return Math.round(value * 1e8) / 1e8
}

/** 经验分位数（与 scoring.ts 的 quantile 同口径：线性插值）。 */
function quantileOf(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  if (sorted.length === 1) return sorted[0]!
  const index = Math.min(1, Math.max(0, p)) * (sorted.length - 1)
  const lower = Math.floor(index)
  const upper = Math.ceil(index)
  const weight = index - lower
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight
}

interface TickDistribution {
  pUp: number
  pDown: number
  pFlat: number
  quantiles: { p10: number; p50: number; p90: number }
  samples: number[]
  flatBand: number
  iterations: number
}

function distributionOf(samples: number[], flatBand: number, iterations: number): TickDistribution {
  const finite = samples.filter((value) => Number.isFinite(value))
  const sorted = [...finite].sort((a, b) => a - b)
  const up = finite.filter((value) => value > flatBand).length
  const down = finite.filter((value) => value < -flatBand).length
  const flat = finite.length - up - down
  // Laplace (n+1)/(N+3) — 与 makeForecast 的概率口径一致。
  const denom = finite.length + 3
  return {
    pUp: (up + 1) / denom,
    pDown: (down + 1) / denom,
    pFlat: (flat + 1) / denom,
    quantiles: {
      p10: round8(quantileOf(sorted, 0.1)),
      p50: round8(quantileOf(sorted, 0.5)),
      p90: round8(quantileOf(sorted, 0.9)),
    },
    samples: sorted,
    flatBand,
    iterations,
  }
}

const EMPTY_DISTRIBUTION = (flatBand: number): TickDistribution => ({
  pUp: 0,
  pDown: 0,
  pFlat: 0,
  quantiles: { p10: 0, p50: 0, p90: 0 },
  samples: [],
  flatBand,
  iterations: 0,
})

/**
 * 从「截至 tick k 的模型内路径」构建快照。
 *
 * remaining 分布：从已观测收益率的 driftless pool 里有放回重采样剩余
 * (totalTicks - 1 - k) 个 tick，附 tickVol 噪声；close 分布由
 * (1 + realized) × (1 + remainingSample) − 1 逐样本合成。
 *
 * k < 2（不足 3 个收益率）时 remaining/close 为「无分布」——samples 为空、
 * 概率全 0，绝不填充（AGENTS.md 不伪造原则）。
 */
export function buildBeliefCurve(input: BeliefCurveInput): ForecastSnapshot[] {
  const snapshotTicks = input.snapshotTicks ?? DEFAULT_SNAPSHOT_TICKS
  const iterations = input.iterations ?? DEFAULT_ITERATIONS
  const totalTicks = Math.max(1, input.totalTicks)
  const out: ForecastSnapshot[] = []
  for (const tick of snapshotTicks) {
    const checkpoint = input.checkpoints.find((item) => item.tickIndex === tick)
    if (!checkpoint) continue
    const history = checkpoint.priceHistory
    // priceHistory = [48 baseline closes..., one simulated close per tick
    // (auction tick -1 included)]. The model-internal session path is the
    // TAIL of (ticksSoFar + 1) points; ticksSoFar counts ticks -1..tick.
    const ticksSoFar = tick + 1
    const tailStart = Math.max(0, history.length - (ticksSoFar + 1))
    const sessionPath = history.slice(tailStart)
    const k = sessionPath.length - 1
    const realized = input.priorClose > 0 && k >= 0
      ? sessionPath[k]! / input.priorClose - 1
      : 0
    if (k < 2) {
      out.push({
        tick,
        at: checkpoint.asOf,
        sessionSoFar: {
          realized: round8(realized),
          remaining: EMPTY_DISTRIBUTION(input.flatBand),
          close: EMPTY_DISTRIBUTION(input.flatBand),
        },
        provenance: 'model-internal-trajectory',
      })
      continue
    }
    // 已观测收益率（sessionPath 上相邻点）。
    const returnsSoFar: number[] = []
    for (let index = 1; index <= k; index += 1) {
      const previous = sessionPath[index - 1]!
      const current = sessionPath[index]!
      if (previous > 0 && current > 0) returnsSoFar.push(Math.log(current / previous))
      else returnsSoFar.push(0)
    }
    const logMean = returnsSoFar.reduce((sum, value) => sum + value, 0) / returnsSoFar.length
    const driftless = returnsSoFar.map((value) => Math.expm1(value - logMean))
    const remaining = totalTicks - 1 - k
    const rng = makeRng(input.seed + tick * 7919)
    const samples: number[] = []
    const closeSamples: number[] = []
    for (let iteration = 0; iteration < iterations; iteration += 1) {
      let acc = 1
      for (let step = 0; step < remaining; step += 1) {
        const draw = driftless[Math.floor(rng() * driftless.length)]!
        acc *= 1 + draw + (rng() - 0.5) * 0.0004
      }
      const remainingReturn = round8(acc - 1)
      samples.push(remainingReturn)
      closeSamples.push(round8((1 + realized) * acc - 1))
    }
    out.push({
      tick,
      at: checkpoint.asOf,
      sessionSoFar: {
        realized: round8(realized),
        remaining: distributionOf(samples, input.flatBand, iterations),
        close: distributionOf(closeSamples, input.flatBand, iterations),
      },
      provenance: 'model-internal-trajectory',
    })
  }
  return out
}

/** 信念修正叙事：相邻快照 pDown 变化超过 10 个百分点的配对。 */
export function beliefNarrative(snapshots: ForecastSnapshot[], threshold = 0.1): string[] {
  const lines: string[] = []
  for (let index = 1; index < snapshots.length; index += 1) {
    const previous = snapshots[index - 1]!
    const current = snapshots[index]!
    if (current.sessionSoFar.close.samples.length === 0) continue
    const delta = current.sessionSoFar.close.pDown - previous.sessionSoFar.close.pDown
    if (Math.abs(delta) < threshold) continue
    const direction = delta > 0 ? '更看跌' : '更看涨'
    lines.push(
      `tick ${current.tick} 模型${direction}：跌概率 ${(previous.sessionSoFar.close.pDown * 100).toFixed(0)}% → ${(current.sessionSoFar.close.pDown * 100).toFixed(0)}%`,
    )
  }
  return lines
}
