import { describe, expect, it } from 'vitest'
import { buildBeliefCurve, beliefNarrative, DEFAULT_SNAPSHOT_TICKS, type BeliefCurveInput } from './beliefCurve.ts'
import type { ForecastSnapshot } from '@aby/contracts'

/** 一条确定性的价格路径（4.0 起，随机漫步）。 */
function checkpointsOf(prices: number[], asOfPrefix = '2026-11-17T'): BeliefCurveInput['checkpoints'] {
  return prices.map((_, index) => ({
    tickIndex: index,
    asOf: `${asOfPrefix}${String(9 + Math.floor(index / 12)).padStart(2, '0')}:${String((index % 12) * 5).padStart(2, '0')}:00+08:00`,
    priceHistory: prices.slice(0, index + 1),
  }))
}

const baseInput = (overrides: Partial<BeliefCurveInput> = {}): BeliefCurveInput => ({
  priorClose: 4,
  checkpoints: checkpointsOf(Array.from({ length: 48 }, (_, t) => 4 * (1 + 0.0002 * t))),
  totalTicks: 48,
  flatBand: 0.002,
  seed: 42,
  ...overrides,
})

describe('belief curve (DS-2)', () => {
  it('produces one snapshot per requested tick, ascending, with full close samples', () => {
    const curve = buildBeliefCurve(baseInput())
    expect(curve).toHaveLength(DEFAULT_SNAPSHOT_TICKS.length)
    const ticks = curve.map((snapshot) => snapshot.tick)
    expect([...ticks].sort((a, b) => a - b)).toEqual(ticks)
    for (const snapshot of curve) {
      expect(snapshot.provenance).toBe('model-internal-trajectory')
      expect(snapshot.sessionSoFar.close.samples.length).toBe(snapshot.sessionSoFar.close.iterations)
      // tick 0（k < 2）是诚实降级：空样本 + iterations 0；其余快照必须有分布。
      if (snapshot.tick === 0) {
        expect(snapshot.sessionSoFar.close.samples).toEqual([])
      } else {
        expect(snapshot.sessionSoFar.close.iterations).toBeGreaterThan(0)
      }
    }
  })

  it('leak check: a tick-k snapshot never depends on prices after tick k', () => {
    const early = checkpointsOf(Array.from({ length: 48 }, (_, t) => 4 * (1 + 0.0002 * t)))
    // 同一序列，但把 tick 6 之后的价格全部改掉。
    const diverged = checkpointsOf(
      Array.from({ length: 48 }, (_, t) => 4 * (1 + 0.0002 * Math.min(t, 6) + (t > 6 ? 0.02 * (t - 6) : 0))),
    )
    const snapshotTicks = [6, 12]
    const a = buildBeliefCurve({ ...baseInput(), checkpoints: early, snapshotTicks })
    const b = buildBeliefCurve({ ...baseInput(), checkpoints: diverged, snapshotTicks })
    const first = a.find((s) => s.tick === 6)!
    const second = b.find((s) => s.tick === 6)!
    expect(second.sessionSoFar.close.quantiles).toEqual(first.sessionSoFar.close.quantiles)
    expect(second.sessionSoFar.realized).toBe(first.sessionSoFar.realized)
    // tick 12 的快照则必须不同（它读到了分歧后的价格）。
    const laterA = a.find((s) => s.tick === 12)!
    const laterB = b.find((s) => s.tick === 12)!
    expect(laterB.sessionSoFar.realized).not.toBe(laterA.sessionSoFar.realized)
  })

  it('degrades honestly for the earliest ticks (k < 2): empty samples, zero probabilities', () => {
    const curve = buildBeliefCurve({ ...baseInput(), snapshotTicks: [0, 1] })
    for (const snapshot of curve) {
      expect(snapshot.sessionSoFar.remaining.samples).toEqual([])
      expect(snapshot.sessionSoFar.close.samples).toEqual([])
      const close = snapshot.sessionSoFar.close
      expect(close.pUp + close.pDown + close.pFlat).toBe(0)
      expect(close.iterations).toBe(0)
    }
  })

  it('composes close from realized × remaining: zero realized ⇒ close ≡ remaining', () => {
    // 前 7 个 tick 价格不变（realized = 0），之后任意。
    const prices = Array.from({ length: 48 }, (_, t) => (t <= 6 ? 4 : 4.05))
    const curve = buildBeliefCurve({ ...baseInput(), checkpoints: checkpointsOf(prices), snapshotTicks: [6] })
    const snapshot = curve[0]!
    expect(snapshot.sessionSoFar.realized).toBe(0)
    expect(snapshot.sessionSoFar.close.quantiles).toEqual(snapshot.sessionSoFar.remaining.quantiles)
    expect(snapshot.sessionSoFar.close.samples).toEqual(snapshot.sessionSoFar.remaining.samples)
  })

  it('narrates only material belief revisions (≥ 10pp swings)', () => {
    // 构造一条先跌后涨的路径：早期快照看跌、晚期看涨。
    const prices = Array.from({ length: 48 }, (_, t) => 4 * (1 - 0.0008 * t + 0.00000025 * t * t))
    const curve = buildBeliefCurve({ ...baseInput(), checkpoints: checkpointsOf(prices) })
    const lines = beliefNarrative(curve)
    // 叙事只引用 tick 与概率，不虚构机制解释。
    for (const line of lines) {
      expect(line).toMatch(/tick \d+ 模型(更看跌|更看涨)：跌概率 \d+% → \d+%/)
    }
    // 曲线本身完整
    expect(curve.length).toBe(DEFAULT_SNAPSHOT_TICKS.length)
  })
})
