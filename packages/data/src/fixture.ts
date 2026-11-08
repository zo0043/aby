import type {
  Bar,
  DailyBar,
  EtfNav,
  FundFlow,
  HoldingProxy,
  NewsItem,
  PcfSnapshot,
  ReadinessReport,
  SnapshotBundle,
  SnapshotManifest,
  SocialDigest,
  TradingDay,
} from '@aby/contracts'
import { canonicalJson } from '@aby/contracts'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const PARAMETER_HASH = (() => {
  try {
    return createHash('sha256').update(readFileSync(new URL('../../../config/psychology.json', import.meta.url))).digest('hex')
  } catch {
    return ''
  }
})()

export interface FixtureOptions {
  replayDate?: TradingDay
  baselineDay?: TradingDay
  seed?: number
  startPrice?: number
  baselineDrift?: number
  sealedDrift?: number
  sealedSeedOffset?: number
}

class FixtureRng {
  private state: number
  constructor(seed: number) { this.state = seed >>> 0 || 1 }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0
    let t = this.state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  range(min: number, max: number): number { return min + this.next() * (max - min) }
}

function times(day: TradingDay): Array<{ start: string; end: string; session: 'morning' | 'afternoon'; index: number }> {
  const out: Array<{ start: string; end: string; session: 'morning' | 'afternoon'; index: number }> = []
  let index = 0
  for (const block of [{ start: 9 * 60 + 30, end: 11 * 60 + 30, session: 'morning' as const }, { start: 13 * 60, end: 15 * 60, session: 'afternoon' as const }]) {
    for (let minute = block.start; minute < block.end; minute += 5) {
      out.push({ start: stamp(day, minute), end: stamp(day, minute + 5), session: block.session, index: index++ })
    }
  }
  return out
}
function stamp(day: TradingDay, minutes: number): string {
  return `${day}T${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}:00+08:00`
}

function makeBars(day: TradingDay, startPrice: number, seed: number, drift: number, sourceMark: 'simulated'): Bar[] {
  const rng = new FixtureRng(seed)
  let price = startPrice
  const bars: Bar[] = []
  for (const time of times(day)) {
    const open = price
    const ret = drift / 48 + rng.range(-0.0018, 0.0018)
    const close = Math.max(0.1, Math.round(open * (1 + ret) * 1000) / 1000)
    const high = Math.round(Math.max(open, close) * (1 + rng.range(0.0001, 0.0012)) * 1000) / 1000
    const low = Math.round(Math.min(open, close) * (1 - rng.range(0.0001, 0.0012)) * 1000) / 1000
    const volume = Math.round(rng.range(1_800_000, 7_500_000) / 100) * 100
    bars.push({
      barId: `bar-${day}-${time.index}`,
      symbol: '510300',
      tradeDate: day,
      index: time.index,
      session: time.session,
      start: time.start,
      end: time.end,
      open,
      high: Math.max(high, open, close),
      low: Math.min(low, open, close),
      close,
      volume,
      amount: Math.round(volume * ((open + close) / 2) * 100),
      vwap: Math.round(((open + close) / 2) * 1000) / 1000,
      limitUp: Math.round(startPrice * 1.1 * 1000) / 1000,
      limitDown: Math.round(startPrice * 0.9 * 1000) / 1000,
      isAuction: false,
      sourceMark,
      availableAt: time.end,
    })
    price = close
  }
  return bars
}

function dailyFromBars(day: TradingDay, bars: Bar[], priorClose: number): DailyBar {
  const first = bars[0]!
  const last = bars[bars.length - 1]!
  return {
    symbol: '510300',
    tradeDate: day,
    preClose: priorClose,
    open: first.open,
    high: Math.max(...bars.map((bar) => bar.high)),
    low: Math.min(...bars.map((bar) => bar.low)),
    close: last.close,
    volume: bars.reduce((sum, bar) => sum + bar.volume, 0),
    amount: bars.reduce((sum, bar) => sum + bar.amount, 0),
    turnoverRate: 0.018,
    pctChange: last.close / priorClose - 1,
    sourceMark: 'simulated',
    availableAt: last.availableAt,
  }
}

export function makeFixtureBundle(options: FixtureOptions = {}): SnapshotBundle {
  const replayDate = options.replayDate ?? '2026-01-06'
  const baselineDay = options.baselineDay ?? '2026-01-05'
  const seed = options.seed ?? 42
  const startPrice = options.startPrice ?? 4.0
  const baselineBars = makeBars(baselineDay, startPrice, seed, options.baselineDrift ?? 0.002, 'simulated')
  const priorClose = baselineBars[baselineBars.length - 1]!.close
  const sealedBars = makeBars(replayDate, priorClose, seed + (options.sealedSeedOffset ?? 1), options.sealedDrift ?? 0.008, 'simulated')
  const baselineDaily = dailyFromBars(baselineDay, baselineBars, startPrice)
  const news: NewsItem[] = [
    newsItem('n1', '政策面释放稳增长信号，市场关注流动性', `${baselineDay}T16:30:00+08:00`, `${baselineDay}T17:00:00+08:00`, 0.68, 0.9, '财联社'),
    newsItem('n2', '海外市场隔夜回落，科技板块承压', `${replayDate}T08:20:00+08:00`, `${replayDate}T08:50:00+08:00`, 0.32, 0.8, '公开 RSS'),
    newsItem('n3', '北向资金早盘净流入，权重股获关注', `${replayDate}T10:12:00+08:00`, `${replayDate}T10:42:00+08:00`, 0.62, 0.75, '东方财富'),
    newsItem('n4', '尾盘监管传闻扰动，量化交易受关注', `${replayDate}T14:28:00+08:00`, `${replayDate}T14:58:00+08:00`, 0.22, 0.85, '公开新闻'),
  ]
  const social: SocialDigest[] = [
    { asOf: `${baselineDay}T15:00:00+08:00`, heat: 0.48, sentiment: 0.54, bearishShare: 0.31, bullishShare: 0.43, sampleSize: 8200, methodVersion: 'fixture-1', sourceMark: 'simulated' },
    { asOf: `${replayDate}T09:20:00+08:00`, heat: 0.61, sentiment: 0.57, bearishShare: 0.27, bullishShare: 0.48, sampleSize: 12300, methodVersion: 'fixture-1', sourceMark: 'simulated' },
    { asOf: `${replayDate}T10:40:00+08:00`, heat: 0.72, sentiment: 0.61, bearishShare: 0.22, bullishShare: 0.55, sampleSize: 16000, methodVersion: 'fixture-1', sourceMark: 'simulated' },
  ]
  const fundFlow: FundFlow[] = [
    { asOf: `${baselineDay}T18:00:00+08:00`, mainNetInflow: 280_000_000, superLarge: 160_000_000, large: 120_000_000, medium: -40_000_000, small: -70_000_000, northboundNet: 90_000_000, marginBalance: 1_400_000_000, dragonTigerNet: 30_000_000, sourceMark: 'simulated' },
    { asOf: `${replayDate}T09:20:00+08:00`, mainNetInflow: 120_000_000, superLarge: 80_000_000, large: 40_000_000, medium: -20_000_000, small: -30_000_000, northboundNet: 55_000_000, marginBalance: 1_420_000_000, dragonTigerNet: 10_000_000, sourceMark: 'simulated' },
  ]
  const holdings: HoldingProxy[] = [{
    asOf: `${baselineDay}T18:00:00+08:00`,
    symbol: '510300',
    holderAccounts: 182_000,
    retailPositionEst: 0.46,
    institutionPositionEst: 0.31,
    marginBalance: 1_400_000_000,
    etfShares: 2_800_000_000,
    confidenceLow: 0.39,
    confidenceHigh: 0.53,
    lagDays: 1,
    methodVersion: 'fixture-proxy-1',
    sourceMark: 'proxy',
  }]
  const pcf: PcfSnapshot = {
    asOf: `${replayDate}T08:30:00+08:00`,
    etfSymbol: '510300',
    indexCode: '000300',
    nav: Math.round(priorClose * 1000) / 1000,
    creationUnit: 900_000,
    constituents: [
      { symbol: '600519', weight: 0.052, shares: 1200, cashComponent: 0 },
      { symbol: '300750', weight: 0.041, shares: 3300, cashComponent: 0 },
      { symbol: '601318', weight: 0.035, shares: 5100, cashComponent: 0 },
    ],
    sourceMark: 'proxy',
    lagDays: 0,
    fallback: true,
  }
  const nav: EtfNav = {
    asOf: `${baselineDay}T20:00:00+08:00`,
    etfSymbol: '510300',
    nav: Math.round(priorClose * 1000) / 1000,
    iopv: Math.round(priorClose * 1000) / 1000,
    premiumDiscount: 0,
    sourceMark: 'simulated',
  }
  const readiness = makeReadiness(replayDate, baselineDay)
  const manifest = makeManifest({ replayDate, baselineDay, seed, baselineBars, sealedBars, news, social, fundFlow, holdings, pcf, nav, readiness })
  return { manifest, baselineBars, baselineDaily: [baselineDaily], news, social, fundFlow, holdings, pcf, nav, sealedBars }
}

function newsItem(id: string, title: string, publishedAt: string, availableAt: string, tone: number, salience: number, sourceName: string): NewsItem {
  return {
    newsId: id,
    title,
    body: `${title}。这是本地 fixture 生成的模拟新闻正文，用于开发与测试，不代表真实事件。`,
    sourceName,
    symbols: ['510300'],
    category: 'fixture',
    tone,
    salience,
    publishedAt,
    availableAt,
    sourceMark: 'simulated',
    untrusted: true,
  }
}

function makeReadiness(replayDate: TradingDay, baselineDay: TradingDay): ReadinessReport {
  return {
    market: { state: 'ready', asOf: `${baselineDay}T15:00:00+08:00`, detail: '48 根 5 分钟 bar', sourceMark: 'simulated' },
    weights: { state: 'degraded', asOf: `${replayDate}T08:30:00+08:00`, detail: 'fixture 仅 3 只成分股，非完整 PCF', sourceMark: 'proxy' },
    moneyflow: { state: 'ready', asOf: `${replayDate}T09:20:00+08:00`, detail: '模拟资金流', sourceMark: 'simulated' },
    holdings_proxy: { state: 'ready', asOf: `${baselineDay}T18:00:00+08:00`, detail: '模拟持仓代理', sourceMark: 'proxy' },
    news: { state: 'ready', asOf: `${replayDate}T14:58:00+08:00`, detail: '4 条模拟新闻', sourceMark: 'simulated' },
    sentiment: { state: 'ready', asOf: `${replayDate}T10:40:00+08:00`, detail: '模拟股吧情绪', sourceMark: 'simulated' },
  }
}

function makeManifest(input: {
  replayDate: TradingDay
  baselineDay: TradingDay
  seed: number
  baselineBars: Bar[]
  sealedBars: Bar[]
  news: NewsItem[]
  social: SocialDigest[]
  fundFlow: FundFlow[]
  holdings: HoldingProxy[]
  pcf: PcfSnapshot
  nav: EtfNav
  readiness: ReadinessReport
}): SnapshotManifest {
  const rows = input.baselineBars.length + input.sealedBars.length + input.news.length + input.social.length + input.fundFlow.length + input.holdings.length + 1
  const files: SnapshotManifest['files'] = [
    { path: 'baseline/bars_5m.jsonl', format: 'jsonl', rows: input.baselineBars.length, bytes: 0, sha256: '', schema: 'bar_5m@1.0.0', visibility: 'baseline' },
    { path: 'baseline/daily.jsonl', format: 'jsonl', rows: 1, bytes: 0, sha256: '', schema: 'daily_bar@1.0.0', visibility: 'baseline' },
    { path: 'stream/news.jsonl', format: 'jsonl', rows: input.news.length, bytes: 0, sha256: '', schema: 'news@1.0.0', visibility: 'stream' },
    { path: 'stream/social.jsonl', format: 'jsonl', rows: input.social.length, bytes: 0, sha256: '', schema: 'social_digest@1.0.0', visibility: 'stream' },
    { path: 'stream/fundflow.jsonl', format: 'jsonl', rows: input.fundFlow.length, bytes: 0, sha256: '', schema: 'fund_flow@1.0.0', visibility: 'stream' },
    { path: 'baseline/holdings.jsonl', format: 'jsonl', rows: input.holdings.length, bytes: 0, sha256: '', schema: 'holding_proxy@1.0.0', visibility: 'baseline' },
    { path: 'baseline/pcf.json', format: 'json', rows: input.pcf.constituents.length, bytes: 0, sha256: '', schema: 'pcf@1.0.0', visibility: 'baseline' },
    { path: 'baseline/nav.json', format: 'json', rows: 1, bytes: 0, sha256: '', schema: 'etf_nav@1.0.0', visibility: 'baseline' },
    { path: 'sealed/outcome_bars_5m.jsonl', format: 'jsonl', rows: input.sealedBars.length, bytes: 0, sha256: '', schema: 'bar_5m@1.0.0', visibility: 'sealed' },
  ]
  return {
    manifestVersion: 1,
    schemaVersion: '1.0.0',
    datasetVersion: '1.0.0',
    snapshotId: 'pending',
    createdAt: `${input.replayDate}T16:00:00+08:00`,
    generator: { name: 'aby_data', version: '0.1.0', python: 'fixture' },
    market: { symbols: ['510300'], indexCode: null, timezone: 'Asia/Shanghai' },
    replayDate: input.replayDate,
    baselineTradeDate: input.baselineDay,
    baselineAsOf: `${input.baselineDay}T15:00:00+08:00`,
    readinessAsOf: `${input.replayDate}T09:15:00+08:00`,
    sources: [
      { id: 'fixture', datasets: ['bars_5m', 'news', 'social', 'fundflow', 'holdings', 'pcf', 'nav'], fetchedAt: `${input.replayDate}T16:00:00+08:00` },
    ],
    coverage: {
      bars_5m: { from: input.baselineDay, to: input.replayDate, fetchedAt: `${input.replayDate}T16:00:00+08:00`, lagDays: 0, source: 'simulated' },
    },
    files,
    counts: { real: 0, proxy: input.holdings.length + input.pcf.constituents.length, simulated: rows, byDataset: {} },
    missing: [{ dataset: 'pcf_weights', field: '*', count: 1, policy: 'proxy fallback' }],
    versions: { engine: '0.1.0', features: 'feat-1.0.0', parameters: 'psy-2026.02', agents: 'roster-30' },
    parameters: { path: 'config/psychology.json', sha256: PARAMETER_HASH },
    compat: { engineMin: '0.1.0', featuresMin: 'feat-1.0.0' },
    readiness: input.readiness,
    processThresholds: { limitUpCountMax: 10, volatilityRatioMin: 0.5, volatilityRatioMax: 2 },
    flatBand: 0.002,
    sealed: { paths: ['sealed/outcome_bars_5m.jsonl'], scoringAllowed: false },
    fixture: { synthetic: true, seed: input.seed, generator: 'aby_data.fixture@0.1.0' },
  }
}

export function snapshotIdFor(manifest: SnapshotManifest): string {
  const copy = { ...manifest, snapshotId: undefined, checksum: undefined }
  return `sha256:${sha256(canonicalJson(copy))}`
}

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}
