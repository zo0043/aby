import type { Agent, AgentProfile, AgentRole, Price, TickIndex, TradingDay } from '@aby/contracts'
import { Rng, deriveSeed } from './rng.ts'
import { INFO_POLICY, ROLE_PARAMS, initialBeliefs, initialStates, sampleTraits } from './psychology.ts'

export interface RosterConfig {
  priorClose: Price
  baselineDay: TradingDay
  seed: number
  agentCount: number
}

const ROLE_ORDER: AgentRole[] = [
  'retail_momentum',
  'retail_value',
  'retail_trapped',
  'retail_leverage',
  'hot_money',
  'quant',
  'mutual_fund',
  'insurer',
  'northbound_arb',
]

const ROLE_PREFIX: Record<AgentRole, string> = {
  retail_momentum: 'RM',
  retail_value: 'RV',
  retail_trapped: 'RT',
  retail_leverage: 'RL',
  hot_money: 'HM',
  quant: 'QT',
  mutual_fund: 'MF',
  insurer: 'IN',
  northbound_arb: 'NB',
}

const NAMES: Record<AgentRole, string[]> = {
  retail_momentum: ['打板阿强', '追涨小赵', '题材猎手', '短线阿杰', '龙头小李', '涨停敢死队'],
  retail_value: ['定投小林', '价投老周', '慢慢变富', '低吸阿敏', '长期主义', '估值派老陈'],
  retail_trapped: ['被套老王', '躺平阿芳', '回本就走', '深套老刘', '装死小陈', '解套祈祷者'],
  retail_leverage: ['杠杆阿豪', '融资小马', '满仓哥', '两融老许', '担保线战士', '激进小何'],
  hot_money: ['游资章盟主', '深圳帮阿彪', '杭州帮老徐', '成都系阿坤', '量化游资', '接力大佬'],
  quant: ['截面因子', '反转引擎', '波动率猎手', '微盘量化', '统计套利', '风控机器人'],
  mutual_fund: ['公募张经理', '成长基金经理', '价值基金', '指数增强', '绝对收益组合', '赛道基金'],
  insurer: ['险资配置盘', '长期资金A', '稳健账户', '负债驱动', '红利配置', '保险资管'],
  northbound_arb: ['北向套利A', '跨境套利', '溢价猎手', '基差交易员', '外资通道', 'ETF套利'],
}

function countsFor(count: number): Record<AgentRole, number> {
  if (count >= 90) {
    return { retail_momentum: 20, retail_value: 18, retail_trapped: 12, retail_leverage: 10, hot_money: 15, quant: 10, mutual_fund: 6, insurer: 4, northbound_arb: 5 }
  }
  if (count >= 60) {
    return { retail_momentum: 12, retail_value: 11, retail_trapped: 8, retail_leverage: 6, hot_money: 9, quant: 6, mutual_fund: 4, insurer: 3, northbound_arb: 3 }
  }
  return { retail_momentum: 6, retail_value: 5, retail_trapped: 4, retail_leverage: 3, hot_money: 5, quant: 3, mutual_fund: 2, insurer: 1, northbound_arb: 1 }
}

function llmQuota(role: AgentRole, count: number): number {
  if (count < 60) {
    if (role === 'hot_money') return 2
    if (role === 'mutual_fund' || role === 'quant' || role === 'retail_momentum' || role === 'northbound_arb') return 1
    return 0
  }
  if (role === 'hot_money') return 3
  if (role === 'mutual_fund' || role === 'quant') return 2
  if (role === 'retail_momentum' || role === 'northbound_arb' || role === 'retail_value' || role === 'retail_leverage' || role === 'insurer') return 1
  return 0
}

export function createRoster(config: RosterConfig): Agent[] {
  const counts = countsFor(config.agentCount)
  const agents: Agent[] = []
  let serial = 1
  for (const role of ROLE_ORDER) {
    const roleCount = counts[role]
    const quota = llmQuota(role, config.agentCount)
    for (let i = 0; i < roleCount; i++) {
      const seed = deriveSeed(config.seed, 'agent', serial, role)
      const rng = new Rng(seed)
      const p = ROLE_PARAMS[role]
      const traits = sampleTraits(role, rng)
      const cashCents = Math.round(rng.range(...p.cashYuan) * 100)
      const positionRatio = rng.range(...p.positionRatio)
      const costNoise = rng.range(-0.06, 0.06)
      const costPrice = Math.max(0.1, Math.round(config.priorClose * (1 + costNoise) * 1000) / 1000)
      const positionQty = Math.floor((cashCents * positionRatio) / 100 / costPrice / 100) * 100
      const positionValue = positionQty * costPrice * 100
      const cash = Math.max(0, cashCents - positionValue)
      const nameBase = NAMES[role][i % NAMES[role].length]!
      const agentId = `${ROLE_PREFIX[role]}${String(serial).padStart(3, '0')}`
      const profile: AgentProfile = {
        agentId,
        name: `${nameBase}${roleCount > NAMES[role].length ? `·${i + 1}` : ''}`,
        role,
        cohort: role.startsWith('retail') ? 'retail' : role === 'hot_money' ? 'hot_money' : role === 'quant' ? 'quant' : role === 'northbound_arb' ? 'foreign' : 'institution',
        llmEligible: i < quota,
        paramsVersion: 'psy-2026.02',
        traits,
        infoPolicy: INFO_POLICY[role],
        initialCash: cashCents,
      }
      const stockLot = positionQty > 0
        ? [{ symbol: '510300', qty: positionQty, sellable: positionQty, costPrice, acquiredDay: config.baselineDay, peakPrice: costPrice }]
        : []
      const marginDebt = role === 'retail_leverage' ? Math.round(cashCents * 0.5) : 0
      agents.push({
        profile,
        state: {
          agentId,
          states: initialStates(rng),
          beliefs: initialBeliefs(costPrice || config.priorClose, rng),
          portfolio: {
            cash: cash + marginDebt,
            lots: stockLot,
            realizedPnlDay: 0,
            marginDebt,
            equityPeak: cashCents,
            dayStartEquity: cashCents,
            feesPaidDay: 0,
          },
          memory: { recentPnl: [], recentDecisions: [], summary: '初始状态', updatedAt: `${config.baselineDay}T15:00:00+08:00` },
          behaviorStage: 'normal',
          socialCredibility: 0.5,
          redemptionPressure: 0,
        },
      })
      serial++
    }
  }
  return agents
}

export function keyTickTimes(tickIndex: TickIndex): boolean {
  return tickIndex === -1 || tickIndex === 0 || tickIndex === 24 || tickIndex === 47
}
