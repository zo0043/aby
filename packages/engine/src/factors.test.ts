import { describe, expect, it } from 'vitest'
import type { Agent, StyleLaneRecord } from '@aby/contracts'
import { buildFactorLaneSeries, FACTOR_LANES } from './factors.ts'

function agent(cohort: Agent['profile']['cohort'], initialCash: number): Agent {
  return { profile: { agentId: cohort, cohort, initialCash } } as Agent
}

const checkpoints = Array.from({ length: 4 }, (_, index) => ({
  tickIndex: index,
  asOf: `2026-11-17T10:0${index}:00+08:00`,
  market: { last: 4 * (1 + 0.001 * (index + 1)) },
}))

describe('style factor lanes (DS-8 S1)', () => {
  it('keeps exposure conserved and the weighted lane return equal to the ETF return', () => {
    const points = buildFactorLaneSeries({
      priorClose: 4,
      checkpoints,
      fills: [],
      agents: [agent('retail', 1_000_000), agent('institution', 2_000_000)],
      seed: 42,
    })
    expect(points).toHaveLength(4)
    for (const point of points) {
      expect(point.lanes.reduce((sum, lane) => sum + lane.exposure, 0)).toBeCloseTo(1, 10)
      const weighted = point.lanes.reduce((sum, lane) => sum + lane.exposure * lane.returnTick, 0)
      const etfTick = point.tick === 0
        ? point.etfReturn
        : checkpoints[point.tick]!.market.last / checkpoints[point.tick - 1]!.market.last - 1
      expect(weighted).toBeCloseTo(etfTick, 10)
    }
  })

  it('is deterministic and degrades to simulated calibration without style data', () => {
    const input = { priorClose: 4, checkpoints, fills: [], agents: [agent('quant', 1_000_000)], seed: 7 }
    const a = buildFactorLaneSeries(input)
    const b = buildFactorLaneSeries(input)
    expect(a).toEqual(b)
    expect(a[0]!.lanes.every((lane) => lane.calibration.sourceMark === 'simulated')).toBe(true)
    expect(a[0]!.lanes.map((lane) => lane.laneId)).toEqual(FACTOR_LANES)
  })

  it('uses real style calibration when enough daily rows exist', () => {
    const styleLanes: StyleLaneRecord[] = []
    for (let day = 1; day <= 8; day += 1) {
      for (const laneId of ['large_value', 'large_growth', 'mid_small'] as const) {
        styleLanes.push({
          laneId, tradeDate: `2026-11-${String(day).padStart(2, '0')}`, indexCode: 'x', indexName: laneId,
          close: 100 + day, returnPct: 0.001 * day * (laneId === 'large_value' ? 1 : 0.5),
          availableAt: `2026-11-${String(day).padStart(2, '0')}T18:00:00+08:00`, sourceMark: 'real',
        })
      }
    }
    const points = buildFactorLaneSeries({ priorClose: 4, checkpoints, fills: [], agents: [agent('retail', 1_000_000)], styleLanes, seed: 7 })
    expect(points[0]!.lanes.find((lane) => lane.laneId === 'large_value')!.calibration.sourceMark).toBe('real')
    expect(points[0]!.lanes.find((lane) => lane.laneId === 'residual')!.calibration.sourceMark).toBe('simulated')
  })
})
