/**
 * P2-1 模块 A：博弈形态识别（纯函数规则库）。
 *
 * 把「五档资金流 + 5 分钟 bars + 两融」的组合映射到可命名的博弈形态。
 * 识别的是资金/行为的**签名**，不是任何机构的真实意图 —— 所有结论都是
 * 可检验的假设（grade: 'hypothesis'）或数据直接支撑的事实（'inferable'）。
 *
 * 设计约束：
 * - 所有 FundFlow 字段可能为 null（null = 未知，不是 0）；涉及 null 的
 *   形态直接不判定，不得把 null 当 0 参与比较。
 * - 无 LLM、无网络、确定性纯函数。
 * - strength 用分段线性归一，阈值全部为命名常量。
 */
import type { Bar, FundFlow } from '@aby/contracts'
import type { CohortMappingView } from './mapping.ts'

export interface IntentLayer {
  role: string
  netFlowReal: number | null
  netFlowSim: number
  directionReal: 'in' | 'out' | 'flat' | 'unknown'
  directionSim: 'in' | 'out' | 'flat'
  agreement: boolean | null
  /** DS-4: fitted share/scale and confidence for this cohort's mapped bucket. */
  mappingConfidence?: number
  mappedShare?: { bucket: string; value: number; ci: [number, number] }
}

export interface IntentView {
  runId: string
  date: string
  patterns: PatternMatch[]
  layers: IntentLayer[]
  cohortMapping?: CohortMappingView
  fit: { note: string }
  unknowable: string[]
}

export interface PatternEvidence {
  dataset: 'fundflow' | 'bars5m' | 'margin' | 'derived'
  field: string
  value: number
  note: string
}

export interface PatternMatch {
  name:
    | 'distribution'
    | 'accumulation'
    | 'national_team_support'
    | 'retail_panic'
    | 'hot_money_pump'
    | 'arb_basis'
  strength: number
  evidence: PatternEvidence[]
  grade: 'inferable' | 'hypothesis'
}

export interface PatternInput {
  /** 五档资金流（可能全 null）。null 字段的形态直接不判定。 */
  fundflow: FundFlow | undefined
  /** T-1 基线 48 根 5 分钟 bars。 */
  bars5m: Bar[]
  /** T 当日真实 bars（sealed，可能为空数组）。 */
  outcomeBars5m: Bar[]
  /** 两融余额变化（元）。null = 未知。 */
  marginBalanceChange: number | null
  /** 当日涨跌幅（outcome 最后一根 close / baseline 前收 - 1）。null = 未知。 */
  dailyReturn: number | null
}

// ---------------------------------------------------------------------------
// 命名阈值常量（分段线性归一的端点）
// ---------------------------------------------------------------------------

/** 超大单净流入/流出强度归一：达到该金额记 1.0（约 6.6 亿，真实量级）。 */
export const SUPER_LARGE_FULL_SCALE = 660_000_000
/** 小单净流入/流出强度归一端点。 */
export const SMALL_FULL_SCALE = 330_000_000
/** 中单净流入强度归一端点。 */
export const MEDIUM_FULL_SCALE = 500_000_000
/** 主力净流入「≈0」带宽：|mainNetInflow| 低于该值视为套利盘特征。 */
export const ARB_MAIN_NET_FLAT_BAND = 30_000_000
/** 套利形态「成交放大」的饱和倍数。 */
export const ARB_VOLUME_BURST_FULL = 2.0
/** 放量下跌判定阈值：当日成交量 > 基线均量的该倍数。 */
export const VOLUME_BURST_RATIO = 1.5
/** 放量强度归一饱和倍数。 */
export const VOLUME_BURST_FULL = 2.5
/** 两融余额大幅下降判定阈值（元，单日）。 */
export const MARGIN_DROP_THRESHOLD = -500_000_000
/** 两融下降强度归一端点。 */
export const MARGIN_DROP_FULL = -2_000_000_000
/** 横盘判定带：|dailyReturn| < 该值视为横盘（0.5%）。 */
export const FLAT_RETURN_BAND = 0.005
/** 横盘强度归一端点：|dailyReturn| = 0 记满分。 */
export const FLAT_RETURN_FULL = 0.002
/** 下跌日判定：dailyReturn < -0.3%。 */
export const DOWN_DAY_THRESHOLD = -0.003
/** 护盘「尾盘回升」阈值：最后 6 根均值需高于前 6 根均值的比例。 */
export const LATE_LIFT_RATIO = 1.001
/** 冲高判定：日内高点收益 > 1%。 */
export const SPIKE_RETURN_THRESHOLD = 0.01
/** 冲高回落判定：收盘价低于 (high+low)/2 的比例界限 —— 收盘需低于日内高低中点。 */
export const FADE_BACK_RATIO = 0.5
/** 阴跌判定：dailyReturn < -0.5%。 */
export const GRIND_DOWN_THRESHOLD = -0.005

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function seg(value: number, edge: number, full: number): number {
  const ratio = Math.abs(value) / Math.abs(full)
  return Math.min(1, Math.max(0, ratio))
}

function mean(xs: number[]): number {
  if (xs.length === 0) return NaN
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

/** 当日总成交量相对基线 5 分钟均量（按当日 bar 数折算）的倍数。 */
function volumeRatio(baseline: Bar[], outcome: Bar[]): number | null {
  const baseMean = mean(baseline.map((b) => b.volume))
  if (!Number.isFinite(baseMean) || baseMean <= 0 || outcome.length === 0) return null
  const dayVolume = outcome.reduce((a, b) => a + b.volume, 0)
  return dayVolume / (baseMean * outcome.length)
}

// ---------------------------------------------------------------------------
// 六种形态
// ---------------------------------------------------------------------------

/**
 * distribution 派发：超大单净流出 & 小单净流入 & 当日阴跌。
 */
export function detectDistribution(input: PatternInput): PatternMatch | null {
  const ff = input.fundflow
  if (!ff || ff.superLarge === null || ff.small === null) return null
  if (input.dailyReturn === null) return null
  if (ff.superLarge >= 0 || ff.small <= 0 || input.dailyReturn >= GRIND_DOWN_THRESHOLD) {
    return null
  }
  const strength =
    0.4 * seg(ff.superLarge, GRIND_DOWN_THRESHOLD, SUPER_LARGE_FULL_SCALE) +
    0.3 * seg(ff.small, GRIND_DOWN_THRESHOLD, SMALL_FULL_SCALE) +
    0.3 * seg(input.dailyReturn, GRIND_DOWN_THRESHOLD, -0.03)
  return {
    name: 'distribution',
    strength,
    evidence: [
      { dataset: 'fundflow', field: 'superLarge', value: ff.superLarge, note: '超大单净流出' },
      { dataset: 'fundflow', field: 'small', value: ff.small, note: '小单净流入（承接方）' },
      { dataset: 'derived', field: 'dailyReturn', value: input.dailyReturn, note: '当日阴跌' },
    ],
    grade: 'inferable',
  }
}

/**
 * accumulation 吸筹：超大单净流入 & 价格横盘（|dailyReturn| < 0.5%）。
 */
export function detectAccumulation(input: PatternInput): PatternMatch | null {
  const ff = input.fundflow
  if (!ff || ff.superLarge === null) return null
  if (input.dailyReturn === null) return null
  if (ff.superLarge <= 0 || Math.abs(input.dailyReturn) >= FLAT_RETURN_BAND) return null
  const strength =
    0.6 * seg(ff.superLarge, FLAT_RETURN_BAND, SUPER_LARGE_FULL_SCALE) +
    0.4 * (1 - Math.min(1, Math.abs(input.dailyReturn) / FLAT_RETURN_FULL))
  return {
    name: 'accumulation',
    strength,
    evidence: [
      { dataset: 'fundflow', field: 'superLarge', value: ff.superLarge, note: '超大单净流入' },
      { dataset: 'derived', field: 'dailyReturn', value: input.dailyReturn, note: '价格横盘（吸筹未推价）' },
    ],
    grade: 'hypothesis',
  }
}

/**
 * national_team_support 护盘：超大单净流入 & 尾盘回升 & 下跌日。
 */
export function detectNationalTeamSupport(input: PatternInput): PatternMatch | null {
  const ff = input.fundflow
  if (!ff || ff.superLarge === null) return null
  if (input.dailyReturn === null || input.dailyReturn >= DOWN_DAY_THRESHOLD) return null
  if (ff.superLarge <= 0) return null
  const closes = input.outcomeBars5m.map((b) => b.close)
  if (closes.length < 12) return null
  const lateMean = mean(closes.slice(-6))
  const prevMean = mean(closes.slice(-12, -6))
  if (!(lateMean > prevMean * LATE_LIFT_RATIO)) return null
  const lift = lateMean / prevMean - 1
  const strength =
    0.5 * seg(ff.superLarge, DOWN_DAY_THRESHOLD, SUPER_LARGE_FULL_SCALE) +
    0.3 * seg(lift, DOWN_DAY_THRESHOLD, 0.01) +
    0.2 * seg(input.dailyReturn, DOWN_DAY_THRESHOLD, -0.03)
  return {
    name: 'national_team_support',
    strength,
    evidence: [
      { dataset: 'fundflow', field: 'superLarge', value: ff.superLarge, note: '超大单净流入' },
      { dataset: 'bars5m', field: 'lateLift', value: lift, note: '尾盘 6 根均值较前 6 根回升比例' },
      { dataset: 'derived', field: 'dailyReturn', value: input.dailyReturn, note: '下跌日中跌幅收窄' },
    ],
    grade: 'hypothesis',
  }
}

/**
 * retail_panic 散户恐慌：小单净流出 & 放量下跌 & 两融余额大幅下降。
 */
export function detectRetailPanic(input: PatternInput): PatternMatch | null {
  const ff = input.fundflow
  if (!ff || ff.small === null) return null
  if (input.marginBalanceChange === null) return null
  if (input.dailyReturn === null || input.dailyReturn >= 0) return null
  if (ff.small >= 0) return null
  if (input.marginBalanceChange >= MARGIN_DROP_THRESHOLD) return null
  const ratio = volumeRatio(input.bars5m, input.outcomeBars5m)
  if (ratio === null || ratio <= VOLUME_BURST_RATIO) return null
  const strength =
    0.3 * seg(ff.small, MARGIN_DROP_THRESHOLD, SMALL_FULL_SCALE) +
    0.4 * seg(input.marginBalanceChange, MARGIN_DROP_THRESHOLD, MARGIN_DROP_FULL) +
    0.3 * seg(ratio, VOLUME_BURST_RATIO, VOLUME_BURST_FULL)
  return {
    name: 'retail_panic',
    strength,
    evidence: [
      { dataset: 'fundflow', field: 'small', value: ff.small, note: '小单净流出（止损抛售）' },
      { dataset: 'margin', field: 'marginBalanceChange', value: input.marginBalanceChange, note: '两融余额大幅下降（偿还/强平）' },
      { dataset: 'bars5m', field: 'volumeRatio', value: ratio, note: '放量倍数（相对基线均量）' },
      { dataset: 'derived', field: 'dailyReturn', value: input.dailyReturn, note: '放量下跌' },
    ],
    grade: 'inferable',
  }
}

/**
 * hot_money_pump 游资拉抬：中单净流入 & 冲高回落。
 */
export function detectHotMoneyPump(input: PatternInput): PatternMatch | null {
  const ff = input.fundflow
  if (!ff || ff.medium === null) return null
  if (ff.medium <= 0) return null
  const bars = input.outcomeBars5m
  if (bars.length === 0) return null
  const open = bars[0].open
  const high = Math.max(...bars.map((b) => b.high))
  const low = Math.min(...bars.map((b) => b.low))
  const close = bars[bars.length - 1].close
  const highReturn = high / open - 1
  if (highReturn <= SPIKE_RETURN_THRESHOLD) return null
  const mid = low + (high - low) * FADE_BACK_RATIO
  if (close >= mid) return null
  const fade = (high - close) / Math.max(high - low, Number.EPSILON)
  const strength =
    0.5 * seg(ff.medium, SPIKE_RETURN_THRESHOLD, MEDIUM_FULL_SCALE) +
    0.3 * seg(highReturn, SPIKE_RETURN_THRESHOLD, 0.05) +
    0.2 * fade
  return {
    name: 'hot_money_pump',
    strength,
    evidence: [
      { dataset: 'fundflow', field: 'medium', value: ff.medium, note: '中单净流入' },
      { dataset: 'bars5m', field: 'highReturn', value: highReturn, note: '日内冲高收益' },
      { dataset: 'bars5m', field: 'fadeRatio', value: fade, note: '收盘相对日内高点的回落比例' },
    ],
    grade: 'hypothesis',
  }
}

/**
 * arb_basis 期现套利：|mainNetInflow| 极低 & 成交放大。
 */
export function detectArbBasis(input: PatternInput): PatternMatch | null {
  const ff = input.fundflow
  if (!ff || ff.mainNetInflow === null) return null
  if (Math.abs(ff.mainNetInflow) >= ARB_MAIN_NET_FLAT_BAND) return null
  const ratio = volumeRatio(input.bars5m, input.outcomeBars5m)
  if (ratio === null || ratio <= 1.0) return null
  const strength =
    0.5 * (1 - Math.min(1, Math.abs(ff.mainNetInflow) / ARB_MAIN_NET_FLAT_BAND)) +
    0.5 * seg(ratio, 1.0, ARB_VOLUME_BURST_FULL)
  return {
    name: 'arb_basis',
    strength,
    evidence: [
      { dataset: 'fundflow', field: 'mainNetInflow', value: ff.mainNetInflow, note: '主力净流入≈0（多空对冲）' },
      { dataset: 'bars5m', field: 'volumeRatio', value: ratio, note: '成交放大倍数' },
    ],
    grade: 'hypothesis',
  }
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

const DETECTORS: Array<(input: PatternInput) => PatternMatch | null> = [
  detectDistribution,
  detectAccumulation,
  detectNationalTeamSupport,
  detectRetailPanic,
  detectHotMoneyPump,
  detectArbBasis,
]

/**
 * 主入口：识别全部形态，按 strength 降序。数据不足时诚实返回空数组。
 */
export function detectPatterns(input: PatternInput): PatternMatch[] {
  const matches: PatternMatch[] = []
  for (const detect of DETECTORS) {
    const m = detect(input)
    if (m !== null) matches.push(m)
  }
  return matches.sort((a, b) => b.strength - a.strength)
}
