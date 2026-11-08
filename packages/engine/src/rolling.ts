import type { Agent, Bar, MarketSnapshot, RunResult, Scenario, TradingDay } from '@aby/contracts'
import { runScenario } from './engine.ts'
import { fiveDayQuantiles } from './replayBatch.ts'
import { rollAgents } from './roll.ts'
import { priorCloseOf } from './engine.ts'

export interface RollingDay {
  date: TradingDay
  snapshot: MarketSnapshot
  sealedBars?: Bar[]
}

export interface RollingInput {
  days: RollingDay[]
  scenario: Scenario
  seedCount?: number
  initialAgents?: Agent[]
}

export interface RollingChain {
  seed: number
  results: RunResult[]
  dailyReturns: number[]
  cumulativeReturns: number[]
}

export interface RollingResult {
  chains: RollingChain[]
  fiveDay: { p10: number; p50: number; p90: number; samples: number[] }
  dailyForecasts: Array<{ date: TradingDay; pUp: number; pDown: number; pFlat: number }>
}

export async function runRollingScenario(input: RollingInput): Promise<RollingResult> {
  const seedCount = input.seedCount ?? 3
  const chains: RollingChain[] = []
  for (let offset = 0; offset < seedCount; offset++) {
    const seed = input.scenario.seed + offset
    let agents = input.initialAgents ? structuredClone(input.initialAgents) : undefined
    const results: RunResult[] = []
    const dailyReturns: number[] = []
    for (const [index, day] of input.days.entries()) {
      const scenario: Scenario = {
        ...input.scenario,
        scenarioId: `${input.scenario.scenarioId}-s${seed}-d${index}`,
        tradingDay: day.date,
        snapshotId: day.snapshot.manifest.snapshotId,
        seed,
      }
      const priorClose = priorCloseOf(day.snapshot)
      if (agents && index > 0) agents = rollAgents(agents, day.date, priorClose)
      const result = await runScenario({
        scenario,
        snapshot: day.snapshot,
        sealedBars: day.sealedBars,
        agents,
      })
      results.push(result)
      dailyReturns.push(result.finalMarket.last / result.priorClose - 1)
      agents = result.agents
    }
    const cumulativeReturns = dailyReturns.reduce<number[]>((values, daily) => {
      const previous = values.length > 0 ? values[values.length - 1]! : 0
      values.push(Math.round(((1 + previous) * (1 + daily) - 1) * 1e8) / 1e8)
      return values
    }, [])
    chains.push({ seed, results, dailyReturns, cumulativeReturns })
  }
  const horizon = Math.min(5, input.days.length)
  const samples = chains.map((chain) => chain.cumulativeReturns[horizon - 1] ?? 0)
  return {
    chains,
    fiveDay: fiveDayQuantiles(samples),
    dailyForecasts: chains[0]!.results.map((result) => ({
      date: result.scenario.tradingDay,
      pUp: result.forecast.daily.pUp,
      pDown: result.forecast.daily.pDown,
      pFlat: result.forecast.daily.pFlat,
    })),
  }
}
