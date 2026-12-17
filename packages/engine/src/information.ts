import type {
  Agent,
  Audience,
  Bar,
  ChannelSignals,
  Cohort,
  FundFlow,
  HoldingProxy,
  InfoChannel,
  InformationPacket,
  MarketTick,
  MarketView,
  NewsItem,
  NewsView,
  Price,
  TickIndex,
} from '@aby/contracts'
import { canonicalJson, clamp, sha256Hex } from '@aby/contracts'
import { tradingMinutesBetween } from './time.ts'
import { interpretNews, type InterpretedNews } from './interpret.ts'

/** Audience targeting: retail includes active traders, institution includes quant. */
export function audienceMatches(audience: Audience, cohort: Cohort): boolean {
  if (audience === 'all') return true
  if (audience === 'retail') return cohort === 'retail' || cohort === 'hot_money'
  if (audience === 'institution') return cohort === 'institution' || cohort === 'quant'
  return cohort === 'foreign'
}

export interface PacketContext {
  view: MarketView
  market: MarketTick
  tickIndex: TickIndex
  history: Price[]
  extraNews?: NewsItem[]
  /** Net buy/sell quantities matched on the previous tick, across all cohorts. */
  orderFlow?: { buy: number; sell: number }
}

function money(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Main-force flow in [-1, 1]. Eastmoney publishes the four buckets and the main
 * net inflow together for stocks, but an ETF often only gets the headline number,
 * so the signal degrades in steps instead of dropping to null:
 *   1. main net inflow over gross bucket flow, when the buckets are known;
 *   2. main net inflow over the traded amount of the record's own session,
 *      the 「主力净流入占比」 convention, saturating at a 20% share.
 * A record with neither is unreadable, which is not the same as balanced.
 */
export function moneyflowSignal(flow: FundFlow | undefined, bars: Bar[] = []): number | null {
  if (!flow) return null
  const detailed = [flow.superLarge, flow.large, flow.medium, flow.small]
    .map(money)
    .filter((value): value is number => value !== null)
  const bucketMain = detailed.length === 4 ? detailed[0]! + detailed[1]! : null
  const main = money(flow.mainNetInflow) ?? bucketMain
  if (main === null) return null
  const gross = detailed.reduce((sum, value) => sum + Math.abs(value), 0)
  if (gross > 0) return clamp(main / gross, -1, 1)
  const session = flow.asOf.slice(0, 10)
  const turnover = bars
    .filter((bar) => bar.tradeDate === session)
    .reduce((sum, bar) => sum + (money(bar.amount) ?? 0), 0)
  if (turnover <= 0) return null
  return clamp(main / turnover / 0.2, -1, 1)
}

/** Institutional share of the estimated float, centred on 0. Proxy fields may be null. */
export function fundamentalsSignal(holdings: HoldingProxy | undefined): number | null {
  if (!holdings) return null
  const institution = money(holdings.institutionPositionEst)
  const retail = money(holdings.retailPositionEst)
  if (institution === null || retail === null) return null
  const total = institution + retail
  if (total <= 0) return null
  return clamp((institution / total - 0.5) * 2, -1, 1)
}

/** Previous-tick order imbalance in [-1, 1]; no fills means no signal. */
export function orderflowSignal(flow: { buy: number; sell: number } | undefined): number | null {
  if (!flow) return null
  const total = flow.buy + flow.sell
  if (total <= 0) return null
  return clamp((flow.buy - flow.sell) / total, -1, 1)
}

export function buildInformationPacket(agent: Agent, ctx: PacketContext): InformationPacket {
  const { view, market, tickIndex, history } = ctx
  const weights = agent.profile.infoPolicy
  const last = market.last
  const ret1 = history.length >= 2 ? last / history[history.length - 2]! - 1 : 0
  const ret5 = history.length >= 6 ? last / history[history.length - 6]! - 1 : ret1
  const vol20 = historicalVol(history)
  const extra = (ctx.extraNews ?? [])
    .filter((n) => n.availableAt <= view.asOf)
    .filter((n) => !n.audience || audienceMatches(n.audience, agent.profile.cohort))
  // DS-6: audience controls who can see the headline; interpretation controls
  // when it arrives and what direction it points. Pending means "readable but
  // not yet diffused to this cohort", not "seen and neutral".
  const eligible = [...view.news, ...extra]
    .filter((n) => n.availableAt <= view.asOf)
    .filter((n) => !n.audience || audienceMatches(n.audience, agent.profile.cohort))
  const interpreted = eligible.map((n) => interpretNews(n, agent.profile.cohort, view.asOf))
  const pendingNews = interpreted.filter((n): n is null => n === null).length
  const allNews = interpreted.filter((n): n is InterpretedNews => n !== null)
  const topK = agent.profile.cohort === 'retail' ? 5 : agent.profile.cohort === 'hot_money' ? 6 : 8
  const attention = agent.profile.traits.attention
  const newsGate = agent.profile.cohort === 'retail' ? 0.22 + 0.45 * (1 - attention) : 0
  const newsView: NewsView[] = allNews
    .filter((n) => weights.news > 0)
    .filter((n) => {
      const salience = effectiveSalience(n, view.asOf)
      // Unscored headlines cannot be ranked by importance, but dropping them would
      // hide the whole channel; scored news still has to clear the attention gate.
      return salience === null || salience >= newsGate
    })
    .sort((a, b) => {
      const sa = effectiveSalience(a, view.asOf)
      const sb = effectiveSalience(b, view.asOf)
      if (sa === null && sb === null) return b.effectiveAt.localeCompare(a.effectiveAt)
      if (sa === null) return 1
      if (sb === null) return -1
      return sb - sa || b.effectiveAt.localeCompare(a.effectiveAt)
    })
    .slice(0, topK)
    .map((n) => ({
      newsId: n.newsId,
      title: eligible.find((item) => item.newsId === n.newsId)?.title ?? n.newsId,
      summary: (eligible.find((item) => item.newsId === n.newsId)?.body ?? '').slice(0, 160),
      tone: effectiveTone(n, view.asOf),
      salience: effectiveSalience(n, view.asOf),
      availableAt: n.effectiveAt,
      sourceName: eligible.find((item) => item.newsId === n.newsId)?.sourceName ?? '',
      credibility: n.credibility,
      untrusted: true,
      audience: eligible.find((item) => item.newsId === n.newsId)?.audience,
      rawTone: n.rawTone,
      effectiveAt: n.effectiveAt,
    }))
  const signals: ChannelSignals = {
    moneyflow: moneyflowSignal(
      view.fundFlow.status === 'present' ? view.fundFlow.value : undefined,
      view.bars5m.status === 'present' ? view.bars5m.value : [],
    ),
    fundamentals: fundamentalsSignal(view.holdings.status === 'present' ? view.holdings.value : undefined),
    orderflow: orderflowSignal(ctx.orderFlow),
  }
  const missing: InfoChannel[] = []
  if (weights.news > 0 && newsView.length === 0) missing.push('news')
  if (weights.social > 0 && view.social.status === 'missing') missing.push('social')
  // A record that exists but carries no usable value is as unreadable as none.
  if (weights.moneyflow > 0 && signals.moneyflow === null) missing.push('moneyflow')
  if (weights.fundamentals > 0 && signals.fundamentals === null) missing.push('fundamentals')
  if (weights.orderflow > 0 && signals.orderflow === null) missing.push('orderflow')
  if (weights.premium_basis > 0 && view.nav?.status === 'missing' && view.pcf?.status === 'missing') missing.push('premium_basis')

  const lot = agent.state.portfolio.lots[0]
  const pnlDay = agent.state.portfolio.realizedPnlDay + (lot ? Math.round((last - lot.costPrice) * lot.qty * 100) : 0)
  const packet: InformationPacket = {
    packetId: '',
    hash: '',
    asOf: view.asOf,
    tickIndex,
    agentId: agent.profile.agentId,
    role: agent.profile.role,
    cohort: agent.profile.cohort,
    market: {
      last,
      ret1,
      ret5,
      vol20,
      volume: market.volume,
      limitState: market.limitState,
      iopv: market.iopv,
      premium: market.premium,
    },
    news: newsView,
    social: weights.social > 0 && view.social.status === 'present' ? view.social.value : undefined,
    fundFlow: weights.moneyflow > 0 && view.fundFlow.status === 'present' ? view.fundFlow.value : undefined,
    holdings: weights.fundamentals > 0 && view.holdings.status === 'present' ? view.holdings.value : undefined,
    signals,
    channelWeights: weights,
    private: {
      cash: agent.state.portfolio.cash,
      positions: agent.state.portfolio.lots,
      pnlDay,
      costBasis: lot?.costPrice ?? last,
      memoryDigest: agent.state.memory,
      traits: agent.profile.traits,
      states: agent.state.states,
      beliefs: agent.state.beliefs,
    },
    flags: {
      missingChannels: missing,
      truncated: allNews.length > topK,
      packetInjected: extra.length > 0,
      newsUnscored: newsView.filter((item) => item.tone === null || item.salience === null).length,
      pendingNews,
    },
  }
  const hash = sha256Hex(canonicalJson(packet))
  packet.hash = hash
  packet.packetId = `pkt-${agent.profile.agentId}-${tickIndex}-${hash}`
  return packet
}

function historicalVol(history: Price[]): number {
  if (history.length < 3) return 0.0008
  const returns: number[] = []
  for (let i = 1; i < history.length; i++) returns.push(history[i]! / history[i - 1]! - 1)
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, returns.length - 1)
  return clamp(Math.sqrt(variance), 0.0002, 0.05)
}

function effectiveSalience(item: { salience: number | null; effectiveAt: string }, asOf: string): number | null {
  if (item.salience === null) return null
  // Market time, not wall time: overnight headlines are still fresh at the open.
  const ageMinutes = tradingMinutesBetween(item.effectiveAt, asOf)
  return Math.round(item.salience * Math.exp(-ageMinutes / 45) * 1e6) / 1e6
}

/**
 * How much of a headline's direction is still belief, not just history.
 *
 * Salience decays in 45 market minutes because that is how fast the *queue* of
 * readable news turns over. Direction persists longer, but not across days:
 * the free feed returns week-old product publicity, and without this the whole
 * non-retail roster would trade yesterday's marketing copy at full strength.
 */
export const NEWS_TONE_HALF_LIFE_MINUTES = 480

function effectiveTone(item: { tone: number | null; effectiveAt: string }, asOf: string): number | null {
  if (item.tone === null) return null
  const influence = 0.5 ** (tradingMinutesBetween(item.effectiveAt, asOf) / NEWS_TONE_HALF_LIFE_MINUTES)
  return Math.round((0.5 + (item.tone - 0.5) * influence) * 1e6) / 1e6
}

export function aggregateTone(news: NewsView[], trust = 0.5): { tone: number; negative: number; positive: number; scoredCount: number } {
  const scored = news.filter((item) => item.tone !== null)
  if (scored.length === 0) return { tone: 0.5, negative: 0, positive: 0, scoredCount: 0 }
  let weighted = 0
  let total = 0
  let negative = 0
  let positive = 0
  const trustWeight = 0.6 + 0.4 * clamp(trust, 0, 1)
  for (const item of scored) {
    const w = Math.max(0.01, item.salience ?? 0.5) * (item.credibility ?? 0.7) * trustWeight
    weighted += item.tone! * w
    total += w
    if (item.tone! < 0.4) negative += w
    if (item.tone! > 0.6) positive += w
  }
  return { tone: weighted / total, negative: negative / total, positive: positive / total, scoredCount: scored.length }
}
