import { loadSnapshot, createMarketSnapshot } from '../packages/data/src/index.ts'
import { runEnsemble, baselineBarsOf } from '../packages/engine/src/index.ts'
import type { Scenario } from '../packages/contracts/src/index.ts'

const bundle = loadSnapshot('data/snapshots/2026-01-06')
const snapshot = createMarketSnapshot(bundle)
const scenario: Scenario = {
  scenarioId: 'calibration',
  tradingDay: '2026-01-06',
  snapshotId: bundle.manifest.snapshotId,
  seed: 42,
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
const started = Date.now()
const result = await runEnsemble({ scenario, snapshot, sealedBars: bundle.sealedBars, seedCount: 3 })
const elapsedMs = Date.now() - started
const prices = result.checkpoints.map((checkpoint) => checkpoint.market.last)
const returns = prices.slice(1).map((price, index) => price / prices[index]! - 1)
const baseline = baselineBarsOf(snapshot).map((bar) => bar.close)
const baselineReturns = baseline.slice(1).map((price, index) => price / baseline[index]! - 1)
const fills = result.events.filter((event) => event.type === 'fill')
const buy = fills.filter((event) => event.fill.side === 'buy').reduce((sum, event) => sum + event.fill.qty, 0)
const sell = fills.filter((event) => event.fill.side === 'sell').reduce((sum, event) => sum + event.fill.qty, 0)
const limitTouches = result.events.filter((event) => event.type === 'limit_touch').length
const breaks = result.events.filter((event) => event.type === 'limit_break').length
const socialPaths = result.events.filter((event) => event.type === 'social_contagion').reduce((sum, event) => sum + event.paths.length, 0)
const llmDegraded = result.events.filter((event) => event.type === 'llm_degraded').length
console.log(JSON.stringify({
  elapsedMs,
  seeds: result.forecast.seeds,
  final: result.finalMarket.last,
  priorClose: result.priorClose,
  dailyReturn: result.finalMarket.last / result.priorClose - 1,
  simulatedVol5m: std(returns),
  baselineVol5m: std(baselineReturns),
  volatilityRatio: std(returns) / std(baselineReturns),
  buyVolume: buy,
  sellVolume: sell,
  sellShare: sell / Math.max(1, buy + sell),
  fills: fills.length,
  limitTouches,
  limitBreaks: breaks,
  socialPaths,
  llmDegraded,
  processMetrics: result.processMetrics,
  forecast: result.forecast.daily,
  score: result.score ? {
    scored: result.score.scored,
    hit: result.score.direction.hit,
    brier: result.score.brier.multiclass,
    ece: result.score.calibration.ece,
  } : null,
}, null, 2))

function std(values: number[]): number {
  if (values.length < 2) return 0
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1))
}
