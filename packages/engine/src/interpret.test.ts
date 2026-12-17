import { describe, expect, it } from 'vitest'
import type { Agent, MarketTick, MarketView, NewsItem } from '@aby/contracts'
import { addTradingMinutes, interpretNews, INTERPRET_PRIOR_VERSION } from './interpret.ts'
import { buildInformationPacket } from './information.ts'

function news(overrides: Partial<NewsItem> = {}): NewsItem {
  return {
    newsId: 'n1',
    title: '央行宣布降准',
    body: null,
    sourceName: '新华社',
    symbols: ['510300'],
    category: 'policy',
    tone: 0.8,
    salience: 0.8,
    publishedAt: '2026-11-05T09:00:00+08:00',
    availableAt: '2026-11-05T09:30:00+08:00',
    sourceMark: 'real',
    untrusted: true,
    ...overrides,
  }
}

function agent(cohort: Agent['profile']['cohort'], role: Agent['profile']['role']): Agent {
  return {
    profile: {
      agentId: `a-${cohort}`, name: `a-${cohort}`, role, cohort, llmEligible: false,
      paramsVersion: 'test', initialCash: 1_000_000,
      traits: { riskAversion: 0.4, lossAversion: 2, overconfidence: 0.5, herding: 0.3, attention: 0.5, disposition: 0.5, patience: 0.5, trust: 0.5 },
      infoPolicy: { news: 3, social: 1, moneyflow: 2, fundamentals: 2, premium_basis: 1, orderflow: 2, private: 3 },
    },
    state: {
      agentId: `a-${cohort}`,
      states: { fear: 0.2, greed: 0.2, confidence: 0.5, stress: 0.1, regret: 0 },
      beliefs: { expectedReturn: 0, uncertainty: 0.01, perceivedTone: 0.5, perceivedCrowd: 0.5, perceivedInstitution: 0.5, anchorPrice: 4 },
      portfolio: { cash: 1_000_000, lots: [], realizedPnlDay: 0 },
      memory: { recentPnl: [], recentDecisions: [], summary: '', updatedAt: '2026-11-05T15:00:00+08:00' },
    },
  }
}

const market: MarketTick = {
  tickIndex: 0, session: 'morning', asOf: '2026-11-05T09:35:00+08:00', symbol: '510300',
  open: 4.1, high: 4.2, low: 4.05, last: 4.12, volume: 5_000_000, amount: 20_500_000,
  netImbalance: 0, spread: 0.001, depthTop: 3_000_000, limitState: 'none', iopv: 4.118, premium: 0, participants: 12,
}

function view(items: NewsItem[], asOf: string): MarketView {
  return {
    asOf, tickIndex: 0, session: 'morning', symbol: '510300',
    bars5m: { status: 'missing', reason: 'not_covered', expectedAt: '2026-11-04T15:00:00+08:00' },
    priorClose: 4, limitUp: 4.4, limitDown: 3.6, news: items,
    social: { status: 'missing', reason: 'not_published' },
    fundFlow: { status: 'missing', reason: 'not_published' },
    holdings: { status: 'missing', reason: 'not_published', source: 'proxy' },
    readiness: {}, audit: { rejectedFutureRecords: 0, newestAvailableAt: null },
  } as MarketView
}

describe('cohort news interpretation (DS-6)', () => {
  it('gives retail a later and stronger reading of the same policy news', () => {
    const item = news()
    const institution = interpretNews(item, 'institution', '2026-11-05T10:30:00+08:00')!
    const retail = interpretNews(item, 'retail', '2026-11-05T10:30:00+08:00')!
    expect(institution.effectiveAt).toBe('2026-11-05T09:30:00+08:00')
    expect(retail.effectiveAt).toBe('2026-11-05T10:15:00+08:00')
    expect(retail.tone).toBeGreaterThan(institution.tone!)
  })

  it('reverses company bad news for hot money and suppresses institutional rumor credibility', () => {
    const bad = news({ category: 'company', title: '某公司业绩不及预期', tone: 0.2 })
    const hot = interpretNews(bad, 'hot_money', '2026-11-05T10:30:00+08:00')!
    // Negative slope means contrarian *relative to the raw bad news*; with
    // raw tone 0.2 the frozen prior maps it to 0.68 (a rebound reading).
    expect(hot.tone).toBeGreaterThan(bad.tone!)
    expect(hot.tone).toBeGreaterThan(0.5)
    const rumor = news({ category: 'news', title: '股吧传闻今晚有大消息', sourceName: '股吧', tone: 0.9 })
    const institution = interpretNews(rumor, 'institution', '2026-11-05T11:00:00+08:00')!
    expect(institution.category).toBe('rumor')
    expect(institution.credibility).toBeLessThan(0.2)
    expect(institution.tone).toBeLessThan(0.5)
  })

  it('keeps lagged news pending instead of pretending it was seen and neutral', () => {
    const item = news()
    const early = buildInformationPacket(agent('retail', 'retail_momentum'), {
      view: view([item], '2026-11-05T09:35:00+08:00'), market, tickIndex: 0, history: [4, 4.1],
    })
    expect(early.news).toHaveLength(0)
    expect(early.flags.pendingNews).toBe(1)
    expect(early.flags.missingChannels).toContain('news')
    const late = buildInformationPacket(agent('retail', 'retail_momentum'), {
      view: view([item], '2026-11-05T10:20:00+08:00'), market, tickIndex: 3, history: [4, 4.1],
    })
    expect(late.news).toHaveLength(1)
    expect(late.flags.pendingNews).toBe(0)
    expect(late.news[0]!.effectiveAt).toBe('2026-11-05T10:15:00+08:00')
  })

  it('preserves legacy behaviour for unclassified news', () => {
    const item = news({ category: 'news', title: '宽基ETF市场概况', sourceName: '每日经济新闻', tone: 0.8, salience: 0.8 })
    for (const cohort of ['institution', 'quant', 'hot_money', 'foreign'] as const) {
      const interpreted = interpretNews(item, cohort, '2026-11-05T10:00:00+08:00')!
      expect(interpreted.tone).toBe(0.8)
      expect(interpreted.salience).toBe(0.8)
      expect(interpreted.effectiveAt).toBe(item.availableAt)
    }
  })

  it('honours explicit per-cohort overrides and never arrives before availability', () => {
    const item = news({ interpretations: { retail: { tone: 0.1, lagMinutes: 90, salienceMult: 0.5, credibilityMult: 0.4 } } })
    const interpreted = interpretNews(item, 'retail', '2026-11-05T11:00:00+08:00')!
    expect(interpreted.tone).toBe(0.1)
    expect(interpreted.salience).toBe(0.4)
    expect(interpreted.credibility).toBeCloseTo(0.4, 6)
    expect(Date.parse(interpreted.effectiveAt)).toBeGreaterThanOrEqual(Date.parse(item.availableAt))
    expect(INTERPRET_PRIOR_VERSION).toMatch(/^prior@/)
  })

  it('adds lag in market time, skipping lunch', () => {
    expect(addTradingMinutes('2026-11-05T11:00:00+08:00', 60)).toBe('2026-11-05T13:30:00+08:00')
    expect(addTradingMinutes('2026-11-05T17:00:00+08:00', 45)).toBe('2026-11-06T10:15:00+08:00')
  })
})
