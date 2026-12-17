import type { Agent, Price, TradingDay } from '@aby/contracts'
import { clamp } from '@aby/contracts'
import { accrueMarginInterest, portfolioEquity } from './constraints.ts'

export interface RollResult {
  agent: Agent
  summary: string
}

export function rollAgentToNextDay(agent: Agent, nextDay: TradingDay, priorClose: Price): RollResult {
  accrueMarginInterest(agent)
  for (const lot of agent.state.portfolio.lots) {
    lot.sellable = lot.qty
    lot.peakPrice = Math.max(lot.peakPrice ?? lot.costPrice, priorClose)
  }
  const realized = agent.state.portfolio.realizedPnlDay
  agent.state.portfolio.realizedPnlDay = 0
  agent.state.portfolio.feesPaidDay = 0
  const dayStartEquity = portfolioEquity(agent, priorClose)
  agent.state.portfolio.dayStartEquity = dayStartEquity
  agent.state.portfolio.equityPeak = dayStartEquity
  agent.state.states = {
    fear: clamp(agent.state.states.fear * 0.7 + 0.1, 0, 1),
    greed: clamp(agent.state.states.greed * 0.7 + 0.1, 0, 1),
    confidence: clamp(agent.state.states.confidence * 0.8 + 0.1, 0, 1),
    stress: clamp(agent.state.states.stress * 0.6 + 0.02, 0, 1),
    regret: clamp(agent.state.states.regret * 0.7, 0, 1),
  }
  agent.state.beliefs = {
    ...agent.state.beliefs,
    expectedReturn: clamp(agent.state.beliefs.expectedReturn * 0.5, -0.08, 0.08),
    uncertainty: clamp(agent.state.beliefs.uncertainty * 0.8 + 0.002, 0.002, 0.08),
    anchorPrice: priorClose > 0 ? priorClose : agent.state.beliefs.anchorPrice,
  }
  agent.state.socialCredibility = clamp(0.5 + ((agent.state.socialCredibility ?? 0.5) - 0.5) * 0.9, 0.2, 1)
  agent.state.redemptionPressure = clamp((agent.state.redemptionPressure ?? 0) * 0.85, 0, 1)
  const previousStage = agent.state.behaviorStage ?? 'normal'
  agent.state.behaviorStage = previousStage === 'capitulation'
    ? 'hopeless'
    : previousStage === 'adding' || previousStage === 'reenter'
      ? 'normal'
      : previousStage === 'redemption' && (agent.state.redemptionPressure ?? 0) < 0.5
        ? 'normal'
        : previousStage === 'stop_loss' || previousStage === 'liquidation'
          ? 'normal'
          : previousStage
  const summary = [
    `上一日已实现盈亏 ${(realized / 100).toFixed(0)} 元`,
    `阶段 ${agent.state.behaviorStage}`,
    ...agent.state.memory.recentDecisions.slice(-2),
  ].join('；').slice(0, 200)
  agent.state.memory = {
    recentPnl: [],
    recentDecisions: [],
    summary: summary || '日切重置',
    updatedAt: `${nextDay}T09:00:00+08:00`,
  }
  agent.state.lastTrade = undefined
  agent.state.lastChange = undefined
  return { agent, summary }
}

export function rollAgents(agents: Agent[], nextDay: TradingDay, priorClose: Price): Agent[] {
  return agents.map((agent) => rollAgentToNextDay(structuredClone(agent), nextDay, priorClose).agent)
}
