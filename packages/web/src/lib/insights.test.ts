import { describe, expect, it } from 'vitest'
import type { CohortFlow, DecisionView, Forecast, SeriesPoint, SocialPathView } from '@aby/contracts'
import {
  buildCloseSummary,
  buildContagionRows,
  cohortOfRole,
  formatBatchSplit,
  formatMoney,
  formatOptionalFixed,
  formatOptionalPct,
  formatSigned,
  formatSocialPath,
  humanizeReason,
  humanizeTagList,
  matchesFilter,
  socialPathTime,
} from './insights.ts'

function decision(overrides: Partial<DecisionView>): DecisionView {
  return {
    seq: 1,
    tick: 10,
    at: '2026-01-06T10:00:00+08:00',
    agentId: 'RM001',
    name: '测试',
    role: 'retail_momentum',
    action: 'buy',
    qty: 100,
    reason: 'retail_momentum 看多：utility/fomo/retail_momentum',
    confidence: 0.6,
    factors: ['utility', 'fomo'],
    ...overrides,
  }
}

function point(tick: number, last: number, limitState: SeriesPoint['limitState'] = 'none'): SeriesPoint {
  return { tick, at: `2026-01-06T${String(9 + Math.floor(tick / 12)).padStart(2, '0')}:00:00+08:00`, last, volume: 100, limitState, fear: 0.3, greed: 0.4, dispersion: 0.02 }
}

// Two up seed runs against a ±0.10% flat band give smoothed probabilities
// 0.60 / 0.20 / 0.20. The five resampled paths are a separate sample.
const forecast: Forecast = {
  forecastId: 'f1',
  runId: 'run-1',
  branchId: 'baseline',
  horizon: 1,
  asOf: '2026-01-06T15:00:00+08:00',
  daily: {
    pUp: 0.6, pDown: 0.2, pFlat: 0.2, flatBand: 0.001,
    quantiles: { p10: -0.00488, p50: 0.003, p90: 0.009 },
    samples: [-0.008, -0.0002, 0.003, 0.006, 0.011],
    iterations: 5,
    sampled: true,
    intervalWidth: 0.01388,
    medianReturn: 0.003,
  },
  seeds: [1, 2],
  llmReusedAcrossSeeds: false,
  model: { engineVersion: '0.1.0', paramsVersion: '0.1.0' },
}

const flows: CohortFlow[] = [
  { cohort: 'retail', netBuy: -15_000_000_000, buyVolume: 10, sellVolume: 30, agentCount: 18 },
  { cohort: 'institution', netBuy: 51_378_649_180, buyVolume: 50, sellVolume: 0, agentCount: 3 },
]

describe('humanizeReason', () => {
  it('maps raw engine factor tags to Chinese labels', () => {
    expect(humanizeReason('quant 看多：utility/fomo/disposition-gain/quant', 'quant')).toBe('量化 看多：收益预期、追涨情绪、处置效应·止盈')
    expect(humanizeReason('retail_momentum 卖出：utility/loss-aversion/herding/retail_momentum', 'retail_momentum')).toBe('打板追涨 卖出：收益预期、损失厌恶、从众')
  })

  it('keeps prose reasons and reasons with unknown tags verbatim', () => {
    expect(humanizeReason('交易冷却：避免同一 Agent 连续 tick 追涨杀跌')).toBe('交易冷却：避免同一 Agent 连续 tick 追涨杀跌')
    expect(humanizeReason('quant 看多：utility/mystery-tag')).toBe('quant 看多：utility/mystery-tag')
    expect(humanizeReason('LLM 选择观望')).toBe('LLM 选择观望')
  })

  it('maps agent state-change factor lists', () => {
    expect(humanizeTagList('negative-news,positive-news')).toBe('负面消息、正面消息')
    expect(humanizeTagList('decay')).toBe('情绪衰减')
    expect(humanizeTagList('custom phrase,negative-news')).toBe('custom phrase,negative-news')
    expect(humanizeTagList(undefined)).toBeUndefined()
  })
})

describe('matchesFilter', () => {
  it('filters by action, cohort and tick', () => {
    const item = decision({ role: 'quant', action: 'sell', tick: 12 })
    expect(matchesFilter(item, { kind: 'action', value: 'sell', label: '' })).toBe(true)
    expect(matchesFilter(item, { kind: 'action', value: 'buy', label: '' })).toBe(false)
    expect(matchesFilter(item, { kind: 'cohort', value: cohortOfRole('quant'), label: '' })).toBe(true)
    expect(matchesFilter(item, { kind: 'cohort', value: 'retail', label: '' })).toBe(false)
    expect(matchesFilter(item, { kind: 'ticks', value: [11, 12], label: '' })).toBe(true)
    expect(matchesFilter(item, { kind: 'ticks', value: [9], label: '' })).toBe(false)
  })
})

describe('buildCloseSummary', () => {
  it('derives three conclusions with real numbers and filters', () => {
    const series = [point(0, 4), point(1, 4.04, 'up'), point(2, 4.08)]
    const items = buildCloseSummary({ series, flows, forecast, branchLabel: '基线' })
    expect(items.map((item) => item.id)).toEqual(['move', 'flow', 'scenario'])
    expect(items[0]!.lines[0]).toContain('+2.00%')
    expect(items[0]!.lines[1]).toContain('涨停')
    expect(items[0]!.links.some((link) => link.filter.kind === 'ticks')).toBe(true)
    expect(items[1]!.lines[0]).toContain('机构 +5.14 亿元')
    expect(items[1]!.lines[1]).toContain('散户 −1.50 亿元')
    const scenario = items[2]!
    expect(scenario.lines[0]).toContain('60.0%')
    expect(scenario.lines[2]).toContain('20.0%')
    expect(scenario.lines.slice(0, 3).join(' ')).not.toMatch(/P10|P50|P90/)
    expect(scenario.lines[3]).toContain('2 个模拟种子')
    expect(scenario.lines[4]).toContain('5 条')
    expect(scenario.lines[4]).toContain('重采样')
    expect(scenario.lines[4]).toContain('P90')
    expect(items[2]!.links).toHaveLength(3)
  })

  it('says a point estimate is a point estimate when nothing was resampled', () => {
    const items = buildCloseSummary({ series: [point(0, 4)], flows, forecast: { ...forecast, daily: { ...forecast.daily, sampled: false, iterations: 1 } }, branchLabel: '基线' })
    const summary = items[2]!.lines.join(' ')
    expect(summary).toContain('未重采样')
    expect(summary).toContain('点估计')
    expect(summary).toContain('不构成区间')
  })

  it('compares a branch against the baseline day base instead of its own fork price', () => {
    const baseline = [point(0, 4), point(5, 4.1)]
    const branch = [point(5, 4.2), point(6, 4.16)]
    const items = buildCloseSummary({ series: branch, baselineSeries: baseline, flows, forecast, branchLabel: 'B1' })
    expect(items[0]!.lines[0]).toContain('+4.00%')
    expect(items[0]!.lines[0]).toContain('自 09:25')
  })

  it('reports missing inputs instead of fabricating values', () => {
    const items = buildCloseSummary({ series: [], flows: [], branchLabel: '基线' })
    expect(items).toHaveLength(3)
    expect(items[0]!.lines[0]).toContain('缺少分时数据')
    expect(items[1]!.lines[0]).toContain('缺少按 cohort')
    expect(items[2]!.lines[0]).toContain('缺少次日分布')
    expect(items.every((item) => item.links.length === 0)).toBe(true)
  })
})

describe('formatMoney', () => {
  it('formats cents as 亿/万', () => {
    expect(formatMoney(51_378_649_180)).toBe('+5.14 亿元')
    expect(formatMoney(-70_532_848_300)).toBe('−7.05 亿元')
    expect(formatMoney(7_053_284)).toBe('+7.1 万元')
  })
})

const path: SocialPathView = { source: 'HM019', target: 'RM001', side: 'sell', weight: 0.019321, follow: 0.42697, tick: 37 }

describe('social contagion formatting', () => {
  it('renders source → target · side · follow with rounded follow percent', () => {
    expect(formatSocialPath(path)).toBe('HM019 → RM001 · 卖 · follow 43%')
    const names = new Map([['HM019', '游资甲'], ['RM001', '散户乙']])
    expect(formatSocialPath({ ...path, side: 'buy', follow: 0.04 }, (id) => names.get(id))).toBe('游资甲 → 散户乙 · 买 · follow 4%')
  })

  it('maps a path tick to the HH:MM checkpoint label', () => {
    const series = [point(36, 4), point(37, 4.01), point(38, 4.02)]
    expect(socialPathTime(series, 37)).toBe('12:00')
    expect(socialPathTime(series, 99)).toBeUndefined()
  })
})

describe('buildContagionRows', () => {
  it('formats baseline/counterfactual values and signed deltas', () => {
    const rows = buildContagionRows({
      baseline: { runId: 'run-a', last: 4.078, returnT: 0.015185, volume: 1.276673, avgFear: 0.387397, avgGreed: 0.790372, cascade: 136 },
      counterfactual: { runId: 'run-b', last: 4.109, returnT: 0.022903, volume: 1.303096, avgFear: 0.767887, avgGreed: 0.916101, cascade: 0 },
      delta: { returnT: -0.007717, volume: -0.026423, avgFear: -0.380491, cascade: 136 },
    })
    expect(rows.map((row) => row.label)).toEqual(['终价', '日收益', '换手率', '平均恐惧', '平均贪婪', '扩散路径'])
    expect(rows[0]).toMatchObject({ baseline: '4.078', counterfactual: '4.109', delta: '−0.031', direction: 'down' })
    expect(rows[1]).toMatchObject({ baseline: '+1.52%', counterfactual: '+2.29%', delta: '−0.77%', direction: 'down' })
    expect(rows[2]).toMatchObject({ baseline: '1.28x', counterfactual: '1.30x', delta: '−0.03x' })
    expect(rows[3]).toMatchObject({ baseline: '0.387', counterfactual: '0.768', delta: '−0.380' })
    expect(rows[4]).toMatchObject({ baseline: '0.790', counterfactual: '0.916', delta: '−0.126' })
    expect(rows[5]).toMatchObject({ baseline: '136', counterfactual: '0', delta: '+136', direction: 'up' })
  })
})

describe('formatSigned', () => {
  it('keeps sign, precision and avoids negative zero', () => {
    expect(formatSigned(1.2345, 2)).toBe('+1.23')
    expect(formatSigned(-1.236, 2)).toBe('−1.24')
    expect(formatSigned(0.00001, 2)).toBe('0.00')
    expect(formatSigned(-136, 0)).toBe('−136')
  })
})

describe('optional score formatting', () => {
  it('renders an em dash for missing batch aggregates', () => {
    expect(formatOptionalPct(1)).toBe('+100.00%')
    expect(formatOptionalPct(null)).toBe('—')
    expect(formatOptionalPct(undefined)).toBe('—')
    expect(formatOptionalFixed(0.320988)).toBe('0.321')
    expect(formatOptionalFixed(null, 2)).toBe('—')
  })
})

describe('formatBatchSplit', () => {
  it('renders chronological split day counts', () => {
    expect(formatBatchSplit({
      train: { days: 12, hitRate: null, meanBrier: null },
      validation: { days: 4, hitRate: null, meanBrier: null },
      test: { days: 4, hitRate: null, meanBrier: null },
    })).toBe('训练 12 · 验证 4 · 测试 4')
  })
})
