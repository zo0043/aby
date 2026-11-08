import { createMarketSnapshot, loadSnapshot } from '../packages/data/src/index.ts'
import { runEnsemble } from '../packages/engine/src/index.ts'
import type { Scenario } from '../packages/contracts/src/index.ts'

const bundle = loadSnapshot('data/snapshots/2026-01-06')
const snapshot = createMarketSnapshot(bundle)
const scenario: Scenario = {
  scenarioId: 'smoke-2026-01-06',
  tradingDay: '2026-01-06',
  snapshotId: bundle.manifest.snapshotId,
  seed: 42,
  tickMinutes: 5,
  agentTemplateId: 'roster-30',
  interventions: [],
  options: { socialGraph: false, contagion: true, sentimentTemperature: 0, closingAuction: true, arbT0: false, maxAgents: 30 },
}
const started = Date.now()
const result = await runEnsemble({ scenario, snapshot, sealedBars: bundle.sealedBars, seedCount: 3 })
console.log(JSON.stringify({
  elapsedMs: Date.now() - started,
  events: result.events.length,
  fills: result.events.filter((event) => event.type === 'fill').length,
  rejections: result.events.filter((event) => event.type === 'order_rejected').length,
  decisions: result.events.filter((event) => event.type === 'decision').length,
  priorClose: result.priorClose,
  finalLast: result.finalMarket.last,
  finalReturn: result.finalMarket.last / result.priorClose - 1,
  forecast: result.forecast,
  score: result.score,
  process: result.processMetrics,
  checkpoints: result.checkpoints.length,
  agents: result.agents.length,
  cashMin: Math.min(...result.agents.map((agent) => agent.state.portfolio.cash)),
  cashMax: Math.max(...result.agents.map((agent) => agent.state.portfolio.cash)),
  rejectionCodes: Object.fromEntries([...new Set(result.events.filter((e) => e.type === 'order_rejected').map((e) => e.type === 'order_rejected' ? e.rejection.code : ''))].map((code) => [code, result.events.filter((e) => e.type === 'order_rejected' && e.rejection.code === code).length])),
  actions: Object.fromEntries([...new Set(result.agents.map((a) => a.profile.role))].map((role) => {
    const ids = new Set(result.agents.filter((a) => a.profile.role === role).map((a) => a.profile.agentId))
    const ds = result.events.filter((e) => e.type === 'decision' && ids.has(e.agentId))
    return [role, { buy: ds.filter((e) => e.type === 'decision' && e.decision.action === 'buy').length, sell: ds.filter((e) => e.type === 'decision' && e.decision.action === 'sell').length, hold: ds.filter((e) => e.type === 'decision' && e.decision.action === 'hold').length }]
  })),
  flow: Object.fromEntries([...new Set(result.agents.map((a) => a.profile.cohort))].map((cohort) => {
    const ids = new Set(result.agents.filter((a) => a.profile.cohort === cohort).map((a) => a.profile.agentId))
    const fills = result.events.filter((e) => e.type === 'fill' && ids.has(e.fill.agentId)).map((e) => e.type === 'fill' ? e.fill : undefined).filter(Boolean)
    return [cohort, { buy: fills.filter((f) => f!.side === 'buy').reduce((s, f) => s + f!.qty, 0), sell: fills.filter((f) => f!.side === 'sell').reduce((s, f) => s + f!.qty, 0), count: fills.length }]
  })),
}, null, 2))
