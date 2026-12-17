/**
 * DS-5: constraint-driven pressure sales.
 *
 * Pressure is not "stronger sentiment". Margin calls, redemptions, stop-loss
 * budgets and break-even release change the feasible set, so they must bypass
 * discretionary score thresholds and cooldowns while still respecting T+1,
 * limit-down and liquidity. This module is pure: it reads an agent and returns
 * a plan; the engine applies the fill after regular matching.
 */

import type { Agent, BehaviorStage, Price, Shares, StructuralParameters } from '@aby/contracts'
import { marginRatio, portfolioEquity, sellableOf } from './constraints.ts'
import { DEFAULT_STRUCTURAL_PARAMETERS } from './structural.ts'

export type PressureKind =
  | 'margin_call'
  | 'redemption'
  | 'stop_loss'
  | 'liquidation'
  | 'break_even_release'

export interface PressureSalePlan {
  kind: PressureKind
  stage: BehaviorStage
  qty: Shares
  reason: string
  liquidateAll: boolean
}

const REDEMPTION_TRIGGER = 0.6
const THRESHOLD_EPSILON = 1e-12

function roundLotDown(qty: number): number {
  return Math.max(0, Math.floor(qty / 100) * 100)
}

/** Reference price blends cost and peak, matching the behavioral kernel. */
function referencePrice(agent: Agent): number {
  const lot = agent.state.portfolio.lots[0]
  if (!lot) return 0
  return 0.7 * lot.costPrice + 0.3 * (lot.peakPrice ?? lot.costPrice)
}

/**
 * Plan one pressure sale for the current tick. Returns null when no constraint
 * binds, the position is T+1 locked, or the requested size rounds to zero.
 *
 * Units: price is yuan per share; qty and liquidityCap are shares (1 lot=100).
 */
export function planPressureSale(
  agent: Agent,
  price: Price,
  liquidityCap: Shares,
  structural: StructuralParameters = DEFAULT_STRUCTURAL_PARAMETERS,
): PressureSalePlan | null {
  const sellable = sellableOf(agent)
  if (sellable <= 0 || !(price > 0) || !Number.isFinite(price)) return null
  const cap = Math.max(0, roundLotDown(liquidityCap))
  if (cap <= 0) return null
  const role = agent.profile.role
  const lot = agent.state.portfolio.lots[0]
  const stage = agent.state.behaviorStage ?? 'normal'

  if (role === 'retail_leverage') {
    const debt = agent.state.portfolio.marginDebt ?? 0
    const ratio = marginRatio(agent, price)
    if (debt > 0 && ratio !== undefined && ratio < structural.marginMaintenanceRatio) {
      return {
        kind: 'margin_call',
        stage: 'margin_call',
        qty: Math.min(sellable, cap),
        reason: `维持担保比例 ${(ratio * 100).toFixed(1)}% 低于 ${(structural.marginMaintenanceRatio * 100).toFixed(0)}%，强制减仓`,
        liquidateAll: true,
      }
    }
  }

  if (role === 'mutual_fund') {
    const pressure = agent.state.redemptionPressure ?? 0
    if (pressure > REDEMPTION_TRIGGER) {
      const qty = roundLotDown(sellable * (0.12 + 0.25 * pressure))
      if (qty > 0) {
        return {
          kind: 'redemption',
          stage: 'redemption',
          qty: Math.min(sellable, cap, qty),
          reason: `赎回压力 ${(pressure * 100).toFixed(0)}%，按风险预算强制变现`,
          liquidateAll: false,
        }
      }
    }
  }

  if (role === 'hot_money' && lot) {
    const relative = price / lot.costPrice - 1
    if (relative <= -structural.liquidationPct + THRESHOLD_EPSILON) {
      return {
        kind: 'liquidation',
        stage: 'liquidation',
        qty: Math.min(sellable, cap),
        reason: `相对成本 ${(relative * 100).toFixed(1)}% 触及 -${(structural.liquidationPct * 100).toFixed(0)}% 清盘线`,
        liquidateAll: true,
      }
    }
    if (relative <= -structural.stopLossPct + THRESHOLD_EPSILON) {
      const qty = roundLotDown(sellable * 0.35)
      if (qty > 0) {
        return {
          kind: 'stop_loss',
          stage: 'stop_loss',
          qty: Math.min(sellable, cap, qty),
          reason: `相对成本 ${(relative * 100).toFixed(1)}% 触及 -${(structural.stopLossPct * 100).toFixed(0)}% 止损线`,
          liquidateAll: false,
        }
      }
    }
  }

  // Reuse the existing reenter stage: trapped holders release supply when they
  // get back to cost. Keeping the stage name preserves the lifecycle contract.
  if (role === 'retail_trapped' && stage === 'reenter' && lot) {
    const relative = price / referencePrice(agent) - 1
    if (relative >= -0.02) {
      const qty = roundLotDown(sellable * 0.15)
      if (qty > 0) {
        return {
          kind: 'break_even_release',
          stage: 'reenter',
          qty: Math.min(sellable, cap, qty),
          reason: `回到成本附近（${(relative * 100).toFixed(1)}%），解禁盘卖出`,
          liquidateAll: false,
        }
      }
    }
  }

  return null
}

/** Equity helper re-exported for event payloads without creating a cycle. */
export function pressureEquity(agent: Agent, price: Price): number {
  return portfolioEquity(agent, price)
}
