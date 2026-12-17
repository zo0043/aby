/**
 * P3-2: state stabilizer (国家队/汇金/平准基金) — policy-triggered counter-cyclical
 * support, NOT utility maximization. Lives outside scoreActions by design: putting
 * it into the linear scoring would dilute the policy trigger with sentiment terms.
 *
 * Trigger rules (all from observable market state, documented thresholds):
 *  - SUPPORT: session drawdown from prior close ≤ -SUPPORT_DRAWDOWN AND the
 *    last K ticks show no sustained recovery AND cash remains. P0 calibration
 *    moved the default to -0.8% / 2 ticks so support arrives before panic is
 *    fully one-sided.
 *  - EASE: position above target after the session recovers above EASE_LEVEL.
 *
 * Daily budget caps the total notional deployed in one session.
 */

import type { Agent, MarketTick } from '@aby/contracts'

export interface StatePlayerConfig {
  /** Drawdown from prior close that triggers support (default -0.8%). */
  supportDrawdown: number
  /** Session recovery level above which the stabilizer eases out (default +0.3%). */
  easeLevel: number
  /** Consecutive ticks of continued decline required before acting (default 2). */
  confirmTicks: number
  /** Max fraction of the stabilizer's own cash deployed per session (default 0.8). */
  dailyBudgetFraction: number
}

export const DEFAULT_STATE_PLAYER_CONFIG: StatePlayerConfig = {
  supportDrawdown: -0.008,
  easeLevel: 0.003,
  confirmTicks: 2,
  dailyBudgetFraction: 0.8,
}

export interface StatePlayerState {
  /** Accumulated notional deployed this session (buy side). */
  deployedToday: number
  /** Ticks in a row where the session return kept worsening after the trigger level. */
  declineRun: number
  /** True while the stabilizer is actively supporting. */
  active: boolean
}

export interface StatePlayerDecision {
  action: 'buy' | 'sell' | 'hold'
  qty: number
  reason: string
  confidence: number
  /** 'policy-trigger' = 规则触发（可推断）；强度/时机 = 模型假设 */
  trigger: string
  decisionId?: string
  orderIds: string[]
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value))
}

/** One-step policy decision for the stabilizer. Pure — fully testable offline. */
export function planStateSupport(input: {
  agent: Agent
  market: MarketTick
  priorClose: number
  state: StatePlayerState
  config?: Partial<StatePlayerConfig>
  rng: () => number
  cash: number
  sellable: number
}): StatePlayerDecision {
  const config = { ...DEFAULT_STATE_PLAYER_CONFIG, ...input.config }
  const sessionReturn = input.priorClose > 0 ? input.market.last / input.priorClose - 1 : 0
  const price = input.market.last

  // Track consecutive decline ticks while below the trigger level.
  const declining = sessionReturn <= config.supportDrawdown
  input.state.declineRun = declining ? input.state.declineRun + 1 : 0

  // Daily budget: notional already deployed today (buy side).
  // Unit contract: cash/deployedToday are in CENTS (portfolio.cash); price×100
  // is the per-lot notional in yuan. Convert cents→yuan before sizing, or the
  // stabilizer overspends its budget by 100× (observed in run 42-9).
  const budgetCents = input.cash * config.dailyBudgetFraction
  const remainingCents = Math.max(0, budgetCents - input.state.deployedToday)
  const remainingBudget = remainingCents / 100

  // EASE: recovery above easeLevel with an active position — unwind gradually.
  if (input.state.active && sessionReturn >= config.easeLevel && input.sellable > 0) {
    const unwind = Math.floor(input.sellable * 0.25 / 100) * 100
    if (unwind > 0) {
      input.state.deployedToday = Math.max(0, input.state.deployedToday - unwind * price * 100 * 100)
      input.state.active = input.state.deployedToday > 0
      return {
        action: 'sell',
        qty: unwind,
        reason: `护盘退出：收益回升至 ${(sessionReturn * 100).toFixed(2)}%，减持 ${(unwind / 1).toFixed(0)} 份（已部署 ${(input.state.deployedToday / 1e8).toFixed(1)} 亿）`,
        confidence: 0.75,
        trigger: 'policy-ease',
        orderIds: [],
      }
    }
  }

  // SUPPORT: drawdown past level, confirmed by declineRun, budget remaining.
  if (declining && input.state.declineRun >= config.confirmTicks && remainingBudget > price * 100) {
    // Size: scale with how deep the drawdown is beyond the trigger, capped by budget.
    const depth = clamp((config.supportDrawdown - sessionReturn) / 0.01, 0.2, 1.5)
    const notional = remainingBudget * 0.35 * depth * (0.9 + 0.2 * input.rng())
    const qty = Math.max(0, Math.floor(notional / (price * 100) / 100) * 100)
    if (qty > 0) {
      input.state.deployedToday += qty * price * 100 * 100
      input.state.active = true
      return {
        action: 'buy',
        qty,
        reason: `护盘：收益 ${(sessionReturn * 100).toFixed(2)}% 低于触发线且连续 ${input.state.declineRun} tick 走弱，按预算承接（本轮 ${(notional / 1e8).toFixed(1)} 亿）`,
        confidence: 0.7,
        trigger: 'policy-trigger',
        orderIds: [],
      }
    }
  }

  return { action: 'hold', qty: 0, reason: '未触发护盘条件', confidence: 0.5, trigger: 'none', orderIds: [] }
}
