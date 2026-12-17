import type { Agent, Fill, MarketTick, ProcessDistortion, ProcessMetrics } from '@aby/contracts'
import { clamp } from '@aby/contracts'

export function computeProcessMetrics(
  agents: Agent[],
  ticks: MarketTick[],
  fills: Fill[],
  baselineVolume: number,
  cascadeDepth = 0,
): ProcessMetrics {
  const totalVolume = fills.reduce((sum, fill) => sum + fill.qty, 0)
  const returns: number[] = []
  for (let i = 1; i < ticks.length; i++) returns.push(ticks[i]!.last / ticks[i - 1]!.last - 1)
  const volatility = std(returns)
  const absReturns = returns.map(Math.abs)
  const volumes = ticks.slice(1).map((tick) => tick.volume)
  const volumeVolatilityCorr = correlation(volumes, absReturns)
  const imbalances = ticks.map((tick) => tick.netImbalance)
  const orderFlowAutocorr = autocorrelation(imbalances)
  const soldWithPnl = fills.filter((fill) => fill.side === 'sell' && typeof fill.realizedPnl === 'number')
  const dispositionEffect = soldWithPnl.length > 0
    ? soldWithPnl.filter((fill) => (fill.realizedPnl ?? 0) >= 0).length / soldWithPnl.length
    : 0
  const buyVolume = fills.filter((fill) => fill.side === 'buy').reduce((sum, fill) => sum + fill.qty, 0)
  const sellVolume = fills.filter((fill) => fill.side === 'sell').reduce((sum, fill) => sum + fill.qty, 0)
  const directionalVolume = buyVolume + sellVolume
  const herdingIndex = directionalVolume > 0 ? Math.abs(buyVolume - sellVolume) / directionalVolume : 0
  const sentiments = agents.map((agent) => (agent.state.states.fear + agent.state.states.greed) / 2)
  const directions = agents.map((agent) => agent.state.states.greed - agent.state.states.fear)
  const participationRate = ticks.length > 0 && agents.length > 0
    ? ticks.reduce((sum, tick) => sum + tick.participants, 0) / ticks.length / agents.length
    : 0
  const positive = directions.filter((value) => value >= 0).length
  const polarization = agents.length > 0 ? 4 * (positive / agents.length) * (1 - positive / agents.length) : 0
  const roundTripSellShare = soldWithPnl.length > 0
    ? soldWithPnl.filter((fill) => Math.abs((fill.realizedPnl ?? 0) / Math.max(1, fill.notional)) < 0.01).length / soldWithPnl.length
    : 0
  return {
    turnoverRate: round(baselineVolume > 0 ? totalVolume / baselineVolume : 0),
    volatility: round(volatility),
    limitUpCount: ticks.filter((tick) => tick.limitState === 'up').length,
    volumeVolatilityCorr: round(volumeVolatilityCorr),
    orderFlowAutocorr: round(orderFlowAutocorr),
    dispositionEffect: round(clamp(dispositionEffect, 0, 1)),
    herdingIndex: round(clamp(herdingIndex, 0, 1)),
    sentimentDispersion: round(std(sentiments)),
    participationRate: round(clamp(participationRate, 0, 1)),
    polarization: round(clamp(polarization, 0, 1)),
    cascadeDepth,
    // DS-5 pressure sales stamp `pressure-${plan.kind}-${agentId}-${tick}` (engine.ts
    // enforcePressureSales). The old filter looked for a `margin-` prefix no producer ever
    // wrote, so a margin-call cascade read as 0 forever. Match the actual producer prefix and
    // count only plan.kind === 'margin_call' (NOT redemption/stop_loss/liquidation/break_even),
    // so a forced liquidation of any other kind cannot be mistaken for a margin call.
    forcedLiquidationCount: fills.filter((fill) => fill.orderId.startsWith('pressure-margin_call-')).length,
    roundTripSellShare: round(clamp(roundTripSellShare, 0, 1)),
  }
}

const DEFAULT_PROCESS_THRESHOLDS = { limitUpCountMax: 10, volatilityRatioMin: 0.5, volatilityRatioMax: 2 }

/**
 * The engine is the only place that knows which baseline volatility the judgment used: the
 * historical 5m bars, not the sibling run's realized volatility. Emitting the reason here keeps
 * the panel from reconstructing a number it never had.
 */
export function explainProcessDistortion(
  process: ProcessMetrics,
  baselineVolatility: number,
  thresholds: { limitUpCountMax: number; volatilityRatioMin: number; volatilityRatioMax: number } = DEFAULT_PROCESS_THRESHOLDS,
): ProcessDistortion | undefined {
  if (process.limitUpCount > thresholds.limitUpCountMax) {
    return { reason: 'limitUpCount', limitUpCount: process.limitUpCount, thresholds }
  }
  if (!(baselineVolatility > 0)) return undefined
  const ratio = process.volatility / baselineVolatility
  if (ratio < thresholds.volatilityRatioMin || ratio > thresholds.volatilityRatioMax) {
    return { reason: 'volatilityRatio', limitUpCount: process.limitUpCount, volatilityRatio: ratio, baselineVolatility, thresholds }
  }
  return undefined
}

export function totalTurnover(agents: Agent[], price: number): number {
  return agents.reduce((sum, agent) => {
    const qty = agent.state.portfolio.lots.reduce((s, lot) => s + lot.qty, 0)
    return sum + qty * price
  }, 0)
}

function std(values: number[]): number {
  if (values.length < 2) return 0
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1)
  return Math.sqrt(variance)
}

function correlation(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length)
  if (n < 2) return 0
  const ma = a.slice(0, n).reduce((x, y) => x + y, 0) / n
  const mb = b.slice(0, n).reduce((x, y) => x + y, 0) / n
  let num = 0
  let da = 0
  let db = 0
  for (let i = 0; i < n; i++) {
    const x = a[i]! - ma
    const y = b[i]! - mb
    num += x * y
    da += x * x
    db += y * y
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0
}

function autocorrelation(values: number[]): number {
  if (values.length < 2) return 0
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  let num = 0
  let den = 0
  for (let i = 0; i < values.length; i++) {
    const d = values[i]! - mean
    den += d * d
    if (i > 0) num += d * (values[i - 1]! - mean)
  }
  return den > 0 ? num / den : 0
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6
}
