/**
 * DS-8 S1: style-factor lanes.
 *
 * Lanes are an analytical decomposition of the single ETF book, not extra
 * tradable instruments. Daily CSI style indices calibrate each lane's beta and
 * idiosyncratic volatility; the residual lane is solved so the exposure-weighted
 * lane return reproduces the ETF return. Cohort flows update a proxy exposure
 * ledger whose weights always sum to one.
 */

import type { Agent, Cohort, FactorLaneId, StyleLaneRecord } from '@aby/contracts'
import { Rng } from './rng.ts'

export const FACTOR_LANES: FactorLaneId[] = ['large_value', 'large_growth', 'mid_small', 'residual']

const COHORT_LANE_WEIGHTS: Record<Cohort, Partial<Record<FactorLaneId, number>>> = {
  retail: { large_value: 0.35, mid_small: 0.55, residual: 0.1 },
  hot_money: { mid_small: 0.7, residual: 0.3 },
  quant: { large_growth: 0.6, residual: 0.4 },
  institution: { large_value: 0.5, large_growth: 0.4, residual: 0.1 },
  foreign: { large_value: 0.25, large_growth: 0.65, residual: 0.1 },
}

export interface FactorLanePoint {
  tick: number
  at: string
  etfReturn: number
  lanes: Array<{
    laneId: FactorLaneId
    exposure: number
    flowCents: number
    returnTick: number
    returnToday: number
    calibration: { sourceMark: 'real' | 'proxy' | 'simulated'; asOf: string | null; beta: number; residualVol: number }
  }>
}

export interface FactorLaneInput {
  priorClose: number
  checkpoints: Array<{ tickIndex: number; asOf: string; market: { last: number } }>
  fills: Array<{ tickIndex: number; agentId: string; side: 'buy' | 'sell'; notional: number }>
  agents: Agent[]
  styleLanes?: StyleLaneRecord[]
  seed: number
}

interface Calibration {
  beta: number
  residualVol: number
  sourceMark: 'real' | 'proxy' | 'simulated'
  asOf: string | null
}

function mean(values: number[]): number {
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0
}

function std(values: number[]): number {
  if (values.length < 2) return 0
  const m = mean(values)
  return Math.sqrt(values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1))
}

function calibrate(records: StyleLaneRecord[] | undefined, lane: FactorLaneId): Calibration {
  const rows = (records ?? []).filter((row) => row.laneId === lane && row.returnPct !== null && Number.isFinite(row.returnPct))
  if (rows.length < 5) return { beta: 1, residualVol: 0.002, sourceMark: 'simulated', asOf: null }
  const byDate = new Map<string, number>()
  for (const row of rows) byDate.set(row.tradeDate, row.returnPct!)
  const dates = [...byDate.keys()].sort()
  // The market proxy is the equal-weight style composite, rebuilt per date.
  const composite = new Map<string, number[]>()
  for (const row of records ?? []) {
    if (row.returnPct === null || !Number.isFinite(row.returnPct)) continue
    const list = composite.get(row.tradeDate) ?? []
    list.push(row.returnPct)
    composite.set(row.tradeDate, list)
  }
  const laneValues = dates.map((date) => byDate.get(date)!)
  const marketValues = dates.map((date) => mean(composite.get(date) ?? []))
  const m = mean(marketValues)
  const variance = marketValues.reduce((sum, value) => sum + (value - m) ** 2, 0)
  const beta = variance > 0 ? marketValues.reduce((sum, value, index) => sum + (value - m) * (laneValues[index]! - mean(laneValues)), 0) / variance : 1
  const residual = laneValues.map((value, index) => value - beta * marketValues[index]!)
  return {
    beta: Number.isFinite(beta) ? beta : 1,
    residualVol: Math.max(0.0001, std(residual)),
    sourceMark: 'real',
    asOf: rows[rows.length - 1]!.availableAt,
  }
}

function initialLaneCapital(agents: Agent[]): Record<FactorLaneId, number> {
  const capital = Object.fromEntries(FACTOR_LANES.map((lane) => [lane, 0])) as Record<FactorLaneId, number>
  for (const agent of agents) {
    const weights = COHORT_LANE_WEIGHTS[agent.profile.cohort]
    for (const [lane, weight] of Object.entries(weights) as Array<[FactorLaneId, number]>) {
      capital[lane] += agent.profile.initialCash * weight
    }
  }
  return capital
}

/** Build the per-tick lane decomposition. Pure and deterministic. */
export function buildFactorLaneSeries(input: FactorLaneInput): FactorLanePoint[] {
  const checkpoints = [...input.checkpoints].filter((checkpoint) => checkpoint.tickIndex >= 0).sort((a, b) => a.tickIndex - b.tickIndex)
  if (checkpoints.length === 0 || input.priorClose <= 0) return []
  const calibrations = Object.fromEntries(FACTOR_LANES.map((lane) => [lane, calibrate(input.styleLanes, lane)])) as Record<FactorLaneId, Calibration>
  const capital = initialLaneCapital(input.agents)
  const cumulativeFlow = Object.fromEntries(FACTOR_LANES.map((lane) => [lane, 0])) as Record<FactorLaneId, number>
  const cohortByAgent = new Map(input.agents.map((agent) => [agent.profile.agentId, agent.profile.cohort]))
  const flowByTick = new Map<number, Record<FactorLaneId, number>>()
  for (const fill of input.fills) {
    const cohort = cohortByAgent.get(fill.agentId)
    if (!cohort) continue
    const lanes = flowByTick.get(fill.tickIndex) ?? Object.fromEntries(FACTOR_LANES.map((lane) => [lane, 0])) as Record<FactorLaneId, number>
    const signed = fill.side === 'buy' ? fill.notional : -fill.notional
    for (const [lane, weight] of Object.entries(COHORT_LANE_WEIGHTS[cohort]) as Array<[FactorLaneId, number]>) lanes[lane] += signed * weight
    flowByTick.set(fill.tickIndex, lanes)
  }

  const rng = new Rng(input.seed)
  const cumulativeReturn = Object.fromEntries(FACTOR_LANES.map((lane) => [lane, 0])) as Record<FactorLaneId, number>
  const points: FactorLanePoint[] = []
  let previous = input.priorClose
  for (const checkpoint of checkpoints) {
    const etfTick = checkpoint.market.last / previous - 1
    const etfReturn = checkpoint.market.last / input.priorClose - 1
    previous = checkpoint.market.last
    const tickFlows = flowByTick.get(checkpoint.tickIndex)
    for (const lane of FACTOR_LANES) cumulativeFlow[lane] += tickFlows?.[lane] ?? 0
    const laneEquity = Object.fromEntries(FACTOR_LANES.map((lane) => [lane, Math.max(0, capital[lane] + cumulativeFlow[lane])])) as Record<FactorLaneId, number>
    const totalEquity = FACTOR_LANES.reduce((sum, lane) => sum + laneEquity[lane], 0)
    const exposure = Object.fromEntries(FACTOR_LANES.map((lane) => [lane, totalEquity > 0 ? laneEquity[lane]! / totalEquity : 0.25])) as Record<FactorLaneId, number>
    const tickReturn = {} as Record<FactorLaneId, number>
    for (const lane of ['large_value', 'large_growth', 'mid_small'] as const) {
      const calibration = calibrations[lane]
      tickReturn[lane] = calibration.beta * etfTick + rng.normal() * calibration.residualVol / Math.sqrt(48)
    }
    const residualExposure = Math.max(0.01, exposure.residual)
    const explained = (['large_value', 'large_growth', 'mid_small'] as const).reduce((sum, lane) => sum + exposure[lane] * tickReturn[lane]!, 0)
    tickReturn.residual = (etfTick - explained) / residualExposure
    for (const lane of FACTOR_LANES) cumulativeReturn[lane] = (1 + cumulativeReturn[lane]!) * (1 + tickReturn[lane]!) - 1
    points.push({
      tick: checkpoint.tickIndex,
      at: checkpoint.asOf,
      etfReturn,
      lanes: FACTOR_LANES.map((lane) => ({
        laneId: lane,
        exposure: exposure[lane]!,
        flowCents: cumulativeFlow[lane]!,
        returnTick: tickReturn[lane]!,
        returnToday: cumulativeReturn[lane]!,
        calibration: calibrations[lane],
      })),
    })
  }
  return points
}
