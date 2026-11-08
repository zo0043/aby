import { describe, expect, it } from 'vitest'
import type { Agent, Bar, InformationPacket, MarketTick, MarketView, NewsItem } from '@aby/contracts'
import { NEWS_TONE_HALF_LIFE_MINUTES, aggregateTone, buildInformationPacket } from './information.ts'

function agent(cohort: Agent['profile']['cohort'], role: Agent['profile']['role'], attention = 0.5): Agent {
  return {
    profile: {
      agentId: `a-${cohort}`,
      name: `a-${cohort}`,
      role,
      cohort,
      llmEligible: false,
      paramsVersion: 'test',
      traits: {
        riskAversion: 0.4, lossAversion: 2, overconfidence: 0.5, herding: 0.3,
        attention, disposition: 0.5, patience: 0.5, trust: 0.5,
      },
      infoPolicy: { news: 3, social: 1, moneyflow: 2, fundamentals: 2, premium_basis: 1, orderflow: 2, private: 3 },
      initialCash: 1_000_000,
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
  tickIndex: 47, session: 'afternoon', asOf: '2026-11-05T14:55:00+08:00', symbol: '510300',
  open: 4.1, high: 4.2, low: 4.05, last: 4.12, volume: 5_000_000, amount: 20_500_000_00,
  netImbalance: 120_000, spread: 0.001, depthTop: 3_000_000, limitState: 'none', iopv: 4.118, premium: 0.0004, participants: 12,
}

function view(news: NewsItem[], over: Partial<MarketView> = {}): MarketView {
  return {
    asOf: '2026-11-05T14:55:00+08:00', tickIndex: 47, session: 'afternoon', symbol: '510300',
    bars5m: { status: 'missing', reason: 'not_covered', expectedAt: '2026-11-04T15:00:00+08:00' },
    priorClose: 4.175, limitUp: 4.593, limitDown: 3.758,
    news,
    social: { status: 'missing', reason: 'not_published' },
    fundFlow: { status: 'missing', reason: 'not_published' },
    holdings: { status: 'missing', reason: 'not_published', source: 'proxy' },
    readiness: {},
    audit: { rejectedFutureRecords: 0, newestAvailableAt: null },
    ...over,
  } as MarketView
}

/** Exactly what python/aby_data writes for scraped Eastmoney news: tone/salience/body may be null. */
function scraped(overrides: Partial<NewsItem> = {}): NewsItem {
  return {
    newsId: `news-${overrides.title ?? 'x'}`,
    title: '宽基ETF单周净流入创年内新高',
    body: null,
    sourceName: '每日经济新闻',
    symbols: ['510300'],
    category: 'news',
    tone: null,
    salience: null,
    publishedAt: '2026-11-05T09:00:00+08:00',
    availableAt: '2026-11-05T09:30:00+08:00',
    sourceMark: 'real',
    untrusted: true,
    ...overrides,
  } as NewsItem
}

const ctx = (news: NewsItem[], over: Partial<MarketView> = {}) => ({
  view: view(news, over), market, tickIndex: 47 as const, history: [4.17, 4.16, 4.18, 4.15, 4.19, 4.12],
})

/** A five-minute bar carrying only the fields the moneyflow turnover fallback reads. */
function bar(tradeDate: string, amount: number): Bar {
  return {
    barId: `${tradeDate}-${amount}`, symbol: '510300', tradeDate, index: 1, session: 'afternoon',
    start: `${tradeDate}T14:55:00+08:00`, end: `${tradeDate}T15:00:00+08:00`,
    open: 4.19, high: 4.2, low: 4.18, close: 4.195, volume: 1_000_000, amount, vwap: 4.19,
    limitUp: 4.615, limitDown: 3.775, isAuction: false, sourceMark: 'real', availableAt: `${tradeDate}T15:00:00+08:00`,
  }
}

function packetFor(cohort: Agent['profile']['cohort'], role: Agent['profile']['role'], news: NewsItem[], attention = 0.5): InformationPacket {
  return buildInformationPacket(agent(cohort, role, attention), ctx(news) as never)
}

describe('information packet with unscored (real-scraped) news', () => {
  it('never turns an unscored headline into maximal bearishness', () => {
    const packet = packetFor('hot_money', 'hot_money', [scraped()])
    expect(packet.news).toHaveLength(1)
    expect(packet.news[0]!.tone).toBeNull()
    expect(packet.news[0]!.salience).toBeNull()
    expect(packet.flags.newsUnscored).toBe(1)
    const tone = aggregateTone(packet.news, 0.5)
    expect(tone.tone).toBeCloseTo(0.5, 10)
    expect(tone.negative).toBe(0)
    expect(tone.positive).toBe(0)
    expect(tone.scoredCount).toBe(0)
  })

  it('aggregates only scored items and weights them normally', () => {
    const tone = aggregateTone([
      { newsId: 'a', title: 'a', summary: '', tone: 0.9, salience: 1, availableAt: '2026-11-05T09:00:00+08:00', sourceName: '财联社', untrusted: true },
      { newsId: 'b', title: 'b', summary: '', tone: null, salience: 1, availableAt: '2026-11-05T09:00:00+08:00', sourceName: '财联社', untrusted: true },
    ], 0.5)
    expect(tone.tone).toBeCloseTo(0.9, 10)
    expect(tone.positive).toBeCloseTo(1, 10)
    expect(tone.scoredCount).toBe(1)
  })

  it('keeps unscored news visible to inattentive retail instead of silently dropping the channel', () => {
    const packet = packetFor('retail', 'retail_momentum', [scraped()], 0.05)
    expect(packet.news.map((item) => item.newsId)).toEqual([scraped().newsId])
    expect(packet.flags.missingChannels).not.toContain('news')
  })

  it('ranks scored news above unscored news and unscored among itself by recency', () => {
    const older = scraped({ newsId: 'unscored-old', title: 'old', availableAt: '2026-11-05T09:00:00+08:00' })
    const newer = scraped({ newsId: 'unscored-new', title: 'new', availableAt: '2026-11-05T11:00:00+08:00' })
    const scored = scraped({ newsId: 'scored', title: 'scored', tone: 0.8, salience: 0.3, availableAt: '2026-11-05T08:00:00+08:00' })
    const packet = packetFor('institution', 'mutual_fund', [older, newer, scored])
    expect(packet.news.map((item) => item.newsId)).toEqual(['scored', 'unscored-new', 'unscored-old'])
    expect(packet.flags.newsUnscored).toBe(2)
  })

  it('does not crash when a scraped body is null', () => {
    expect(packetFor('quant', 'quant', [scraped({ body: null })]).news[0]!.summary).toBe('')
    expect(packetFor('quant', 'quant', [scraped({ body: '正文' })]).news[0]!.summary).toBe('正文')
  })

  it('still applies the attention gate to scored news', () => {
    const faint = scraped({ newsId: 'faint', tone: 0.7, salience: 0.05 })
    const packet = packetFor('retail', 'retail_momentum', [faint], 0.05)
    expect(packet.news).toHaveLength(0)
    expect(packet.flags.missingChannels).toContain('news')
  })
})

describe('news direction decays with market time', () => {
  const at = (items: NewsItem[], asOf: string) =>
    buildInformationPacket(agent('hot_money', 'hot_money'), {
      view: view(items, { asOf }),
      market,
      tickIndex: 47,
      history: [4.17, 4.16, 4.18, 4.15, 4.19, 4.12],
    } as never)

  it('keeps an overnight headline at full strength at the open', () => {
    const overnight = scraped({ newsId: 'overnight', tone: 0.8, salience: 0.8, availableAt: '2026-11-04T17:00:00+08:00' })
    expect(at([overnight], '2026-11-05T09:25:00+08:00').news[0]!.tone).toBeCloseTo(0.8, 10)
  })

  it('ages one session, not the clock, across the trading day', () => {
    const morning = scraped({ newsId: 'morning', tone: 0.8, salience: 0.8, availableAt: '2026-11-05T09:15:00+08:00' })
    const evening = scraped({ newsId: 'evening', tone: 0.8, salience: 0.8, availableAt: '2026-11-04T17:00:00+08:00' })
    const packets = at([morning, evening], '2026-11-05T14:55:00+08:00')
    // 235 market minutes for both: the overnight gap contributed no market time.
    const expected = 0.5 + 0.3 * 0.5 ** (235 / NEWS_TONE_HALF_LIFE_MINUTES)
    for (const item of packets.news) expect(item.tone).toBeCloseTo(expected, 6)
  })

  it('lets a headline exactly one half-life old lose half its pull', () => {
    const stale = scraped({ newsId: 'stale', tone: 0.8, salience: 0.8, availableAt: '2026-11-03T14:55:00+08:00' })
    const packet = at([stale], '2026-11-05T14:55:00+08:00')
    // 5 + 240 + 235 market minutes = the full half-life.
    expect(packet.news[0]!.tone).toBeCloseTo(0.65, 6)
  })

  it('never pushes past neutral and always towards it', () => {
    const ages = ['2026-11-05T14:55:00+08:00', '2026-11-05T09:15:00+08:00', '2026-11-03T14:55:00+08:00', '2026-10-30T14:55:00+08:00']
    const items = ages.map((availableAt, index) => scraped({ newsId: `a${index}`, tone: 0.2, salience: 0.8, availableAt }))
    const tones = at(items, '2026-11-05T14:55:00+08:00').news
      .sort((a, b) => a.newsId.localeCompare(b.newsId))
      .map((item) => item.tone!)
    expect(tones[0]).toBeCloseTo(0.2, 10)
    for (let index = 1; index < tones.length; index += 1) expect(tones[index]!).toBeGreaterThan(tones[index - 1]!)
    for (const tone of tones) expect(tone).toBeLessThan(0.5)
  })

  it('does not let a week of stale publicity move the roster', () => {
    const week = ['5', '4', '3', '2', '1'].map((day) =>
      scraped({
        newsId: `n${day}`,
        title: `宽基ETF放量${day}`,
        tone: 0.85,
        salience: 0.79,
        availableAt: `2026-11-0${day}T10:00:00+08:00`,
      }),
    )
    const staleTone = aggregateTone(at(week, '2026-11-06T14:55:00+08:00').news, 0.5).tone
    const freshTone = aggregateTone(at(week, '2026-11-05T10:00:00+08:00').news, 0.5).tone
    expect(freshTone).toBeGreaterThan(0.78)
    expect(staleTone).toBeLessThan(0.68)
    expect(staleTone).toBeGreaterThan(0.5)
  })

  it('leaves unscored headlines unscored rather than reporting decayed neutrality', () => {
    const unscored = at([scraped({ availableAt: '2026-10-20T09:30:00+08:00' })], '2026-11-05T14:55:00+08:00')
    expect(unscored.news[0]!.tone).toBeNull()
  })

  it('publishes the half-life it uses', () => {
    // One session is 240 market minutes; a half-life under one session would
    // mean the morning news cannot influence the afternoon at all.
    expect(NEWS_TONE_HALF_LIFE_MINUTES).toBe(480)
  })
})

describe('channel signals', () => {
  /** What the sidecar writes when Eastmoney answers with only a margin balance. */
  const emptyFundFlow = {
    status: 'present' as const,
    value: {
      asOf: '2026-11-05T18:00:00+08:00', mainNetInflow: null, superLarge: null, large: null,
      medium: null, small: null, northboundNet: null, marginBalance: 3_306_152_510, dragonTigerNet: null,
      sourceMark: 'real' as const,
    },
    publishedAt: '2026-11-05T18:00:00+08:00', availableAt: '2026-11-05T18:00:00+08:00',
    ingestedAt: '2026-11-05T18:00:00+08:00', source: 'real' as const, origin: 'aby_data',
  }
  const fullFundFlow = {
    ...emptyFundFlow,
    value: {
      ...emptyFundFlow.value,
      mainNetInflow: 280_000_000, superLarge: 160_000_000, large: 120_000_000,
      medium: -40_000_000, small: -70_000_000,
    },
  }
  const emptyHoldings = {
    status: 'present' as const,
    value: {
      asOf: '2026-11-05T18:00:00+08:00', symbol: '510300', holderAccounts: null, retailPositionEst: null,
      institutionPositionEst: null, marginBalance: 3_306_152_510, etfShares: null, confidenceLow: null,
      confidenceHigh: null, lagDays: 0, methodVersion: 'holdings-proxy-1', sourceMark: 'proxy' as const,
    },
    publishedAt: '2026-11-05T18:00:00+08:00', availableAt: '2026-11-05T18:00:00+08:00',
    ingestedAt: '2026-11-05T18:00:00+08:00', source: 'proxy' as const, origin: 'aby_data',
  }

  function packetWith(over: Partial<MarketView>, orderFlow?: { buy: number; sell: number }) {
    const a = agent('hot_money', 'hot_money')
    return buildInformationPacket(a, { ...ctx([]), view: view([], over), orderFlow })
  }

  it('treats a present-but-empty moneyflow record as unreadable, not balanced', () => {
    const packet = packetWith({ fundFlow: emptyFundFlow as never })
    expect(packet.fundFlow).toBeDefined()
    expect(packet.signals.moneyflow).toBeNull()
    expect(packet.flags.missingChannels).toContain('moneyflow')
  })

  it('normalises main-force flow against the gross of the four buckets', () => {
    const packet = packetWith({ fundFlow: fullFundFlow as never })
    // main 280M over |160|+|120|+|40|+|70| = 390M; the main legs are not counted twice.
    expect(packet.signals.moneyflow).toBeCloseTo(280 / 390, 6)
    expect(packet.flags.missingChannels).not.toContain('moneyflow')
  })

  it('falls back to flow over session turnover when only the headline number exists', () => {
    // ETF-shaped record: Eastmoney publishes 主力净流入 for the day but no bucket split.
    const headlineOnly = {
      ...emptyFundFlow,
      value: { ...emptyFundFlow.value, mainNetInflow: 75_230_815, superLarge: null, large: null, medium: null, small: null },
    }
    const packet = packetWith({
      fundFlow: headlineOnly as never,
      bars5m: {
        status: 'present' as const,
        value: [bar('2026-11-05', 4_000_000_000), bar('2026-11-05', 3_761_540_750)],
        publishedAt: '2026-11-05T15:00:00+08:00', availableAt: '2026-11-05T15:00:00+08:00',
        ingestedAt: '2026-11-05T15:00:00+08:00', source: 'real' as const, origin: 'aby_data',
      } as never,
    })
    // 75.23M over 7.7615B turnover = 0.97% of turnover, against a 20% saturation point.
    expect(packet.signals.moneyflow).toBeCloseTo(75_230_815 / 7_761_540_750 / 0.2, 6)
    expect(packet.flags.missingChannels).not.toContain('moneyflow')
  })

  it('saturates an implausible headline inflow instead of reporting it raw', () => {
    const huge = { ...emptyFundFlow, value: { ...emptyFundFlow.value, mainNetInflow: 5_000_000_000 } }
    const packet = packetWith({
      fundFlow: huge as never,
      bars5m: {
        status: 'present' as const,
        value: [bar('2026-11-05', 4_000_000_000)],
        publishedAt: '2026-11-05T15:00:00+08:00', availableAt: '2026-11-05T15:00:00+08:00',
        ingestedAt: '2026-11-05T15:00:00+08:00', source: 'real' as const, origin: 'aby_data',
      } as never,
    })
    expect(packet.signals.moneyflow).toBe(1)
  })

  it('refuses to scale a headline inflow without a turnover of the same session', () => {
    const headlineOnly = { ...emptyFundFlow, value: { ...emptyFundFlow.value, mainNetInflow: 75_230_815 } }
    // bars5m belongs to 2026-11-04 while the record is dated 2026-11-05.
    const packet = packetWith({
      fundFlow: headlineOnly as never,
      bars5m: {
        status: 'present' as const,
        value: [bar('2026-11-04', 4_000_000_000)],
        publishedAt: '2026-11-04T15:00:00+08:00', availableAt: '2026-11-04T15:00:00+08:00',
        ingestedAt: '2026-11-04T15:00:00+08:00', source: 'real' as const, origin: 'aby_data',
      } as never,
    })
    expect(packet.signals.moneyflow).toBeNull()
    expect(packet.flags.missingChannels).toContain('moneyflow')
  })

  it('rebuilds the main-force number from its legs when the headline field is absent', () => {
    const legsOnly = { ...fullFundFlow, value: { ...fullFundFlow.value, mainNetInflow: null } }
    const packet = packetWith({ fundFlow: legsOnly as never })
    expect(packet.signals.moneyflow).toBeCloseTo(280 / 390, 6)
  })

  it('reads institutional share from the holdings proxy and degrades when it is null', () => {
    const unreadable = packetWith({ holdings: emptyHoldings as never })
    expect(unreadable.signals.fundamentals).toBeNull()
    expect(unreadable.flags.missingChannels).toContain('fundamentals')
    const readable = packetWith({
      holdings: {
        ...emptyHoldings,
        value: { ...emptyHoldings.value, institutionPositionEst: 0.6, retailPositionEst: 0.4 },
      } as never,
    })
    expect(readable.signals.fundamentals).toBeCloseTo(0.2, 10)
    expect(readable.flags.missingChannels).not.toContain('fundamentals')
  })

  it('derives order flow from the previous tick and calls it missing with no fills', () => {
    expect(packetWith({}, { buy: 3_000, sell: 1_000 }).signals.orderflow).toBeCloseTo(0.5, 10)
    expect(packetWith({}, { buy: 0, sell: 0 }).signals.orderflow).toBeNull()
    expect(packetWith({}).flags.missingChannels).toContain('orderflow')
  })
})
