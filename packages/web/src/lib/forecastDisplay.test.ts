import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { BatchView, Forecast, ScoreView } from '@aby/contracts'
import type { PreopenForecastView, ReviewGapView } from '../api.ts'

let cards: typeof import('../App.tsx')
beforeAll(async () => {
  // api.ts reads the URL prefix during import. No API calls or DOM needed.
  vi.stubGlobal('location', new URL('http://127.0.0.1/'))
  vi.stubGlobal('sessionStorage', { getItem: () => null })
  cards = await import('../App.tsx')
})
afterAll(() => vi.unstubAllGlobals())

const quantiles = { p10: -0.02, p50: 0, p90: 0.03 }
const forecast: Forecast = {
  forecastId: 'f', runId: 'r', branchId: 'baseline', asOf: '2026-01-06T15:00:00+08:00',
  horizon: 1, seeds: [10, 11], llmReusedAcrossSeeds: false,
  model: { engineVersion: 'test', paramsVersion: 'test' },
  daily: {
    pUp: 0.6, pFlat: 0.2, pDown: 0.2, flatBand: 0.002,
    quantiles, medianReturn: 0, intervalWidth: 0.05,
    samples: [-0.02, -0.01, 0, 0.01, 0.03], sampled: true, iterations: 5,
  },
}

const score: ScoreView = {
  caveats: [],
  score: {
    scoreId: 's', forecastId: 'f', scored: true,
    direction: { hit: true, predicted: 'up' }, brier: { multiclass: 0.24, binary: 0.16 },
    process: {
      turnoverRate: 0, volatility: 0, limitUpCount: 0, volumeVolatilityCorr: 0,
      orderFlowAutocorr: 0, dispositionEffect: 0, herdingIndex: 0, sentimentDispersion: 0,
    },
    calibration: { bins: [], ece: 0.4 }, baselines: [],
    path: { crps: 0, normalizedCrps: null, crpsScale: null, coverage: null,
      ticksScored: 211, ticksTotal: 240, pathsUsed: 17, lowVariation: true },
  },
}

describe('forecast provenance in the Web cards', () => {
  it('shows separate denominators for end-of-day votes and path resampling', () => {
    const html = renderToStaticMarkup(createElement(cards.ForecastCard, { forecast }))
    expect(html).toContain('日终方向投票 · 2 个模拟种子')
    expect(html).toContain('当日盘面重采样 · 5 条路径')
    expect(html).toContain('60.0%')
    expect(html).toContain('P90 +3.00%')
  })

  it('does not call multiple unresampled runs a single point or a resampled interval', () => {
    const input: Forecast = {
      ...forecast,
      daily: { ...forecast.daily, sampled: false, iterations: 2, samples: [-0.02, 0.03] },
    }
    const html = renderToStaticMarkup(createElement(cards.ForecastCard, { forecast: input }))
    expect(html).toContain('未重采样 · 2 次模拟结果')
    expect(html).not.toContain('点估计')
    expect(html).not.toContain('条路径')
  })

  it('shows actual path and tick counts and does not render unavailable metrics as zero', () => {
    const html = renderToStaticMarkup(createElement(cards.ScoreCard, { score }))
    expect(html).toContain('17 条重采样路径')
    expect(html).toContain('211/240 tick')
    expect(html).toContain('CRPS 0.00000')
    expect(html).toContain('不可估')
    expect(html).not.toContain('576')
    expect(html).not.toContain('逐 tick 带覆盖 0%')
  })

  it('distinguishes unmeasurable path metrics from zero in the review gap', () => {
    const gap: ReviewGapView = {
      runId: 'r', date: '2026-01-06', scored: true, realized: 0,
      direction: { predicted: 'flat', hit: true }, magnitudeError: 0,
      path: { inBand: 0, outBand: 0, bandCoverage: null }, quantiles,
      pathScore: { crps: null, normalizedCrps: null, coverage: null,
        ticksScored: 0, ticksTotal: 240, pathsUsed: 17, lowVariation: false },
      realizedTicks: [], attribution: { layers: [], news: [], processDistorted: false, volatility: null },
      caveats: [],
    }
    const html = renderToStaticMarkup(createElement(cards.ReviewGapBoard, { gap }))
    expect(html).toContain('CRPS 不可估')
    expect(html).toContain('逐 tick 带覆盖 不可估（0/240）')
    expect(html).toContain('路径 17 条')
  })

  it('displays an opening hypothesis without borrowing its direction vote as an opening probability', () => {
    const preopen: PreopenForecastView = {
      runId: 'r', date: '2026-01-06', caveats: [
        '情景概率来自当日盘面重采样路径的聚类，不是外推',
        '模拟输出，不构成投资建议',
      ],
      model: { pUp: 0.6, pFlat: 0.2, pDown: 0.2, quantiles, iterations: 5 },
      scenarios: [{ id: 'A', label: '消息驱动高开', probability: 0.6,
        openRange: [0, 1], pathBand: quantiles, triggers: ['测试'], narrative: '假设' }],
    }
    const html = renderToStaticMarkup(createElement(cards.PreopenCard, { forecast: preopen }))
    expect(html).toContain('涨 60.0%')
    expect(html).toContain('日终方向投票')
    expect(html).toContain('开盘情景概率未估计')
    expect(html).toContain('消息驱动高开')
    expect(html).toContain('开盘假设 0.00%~1.00%')
    expect(html.split('60.0%')).toHaveLength(2)
    expect(html).not.toContain('路径的聚类')
    expect(html).toContain('模拟输出，不构成投资建议')
  })

  it('keeps batch controls while distinguishing historical truth windows from simulated chains', () => {
    const view: BatchView = {
      generatedAt: '2026-01-06T15:00:00+08:00', elapsedMs: 500, snapshotCount: 8, days: [],
      split: { train: [], validation: [], test: [] },
      aggregate: { scoredDays: 0, hitRate: null, meanBrier: null, meanEce: null,
        bySplit: {
          train: { days: 0, hitRate: null, meanBrier: null },
          validation: { days: 0, hitRate: null, meanBrier: null },
          test: { days: 0, hitRate: null, meanBrier: null },
        } },
      fiveDay: { ...quantiles, samples: [-0.02, 0, 0.03], truth: 0 },
    }
    const html = renderToStaticMarkup(createElement(cards.BatchCard, {
      view, busy: false, error: '', days: '8', daysValue: 8, setDays: () => {}, onRun: () => {}, disabled: false,
    }))
    expect(html).toContain('5 日累计 · 历史对照窗口')
    expect(html).toContain('P10 -2.00%')
    expect(html).toContain('最近完整窗口 +0.00%')
    expect(html).toContain('窗口数 3')
    expect(html).toContain('滚动沙盘的模拟链样本范围')
    expect(html).toContain('不是预测区间')
    expect(html).toContain('运行 8 日回放')
  })
})
