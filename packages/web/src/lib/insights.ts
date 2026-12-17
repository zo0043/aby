import type {
  BatchView,
  CohortFlow,
  ContagionCompareView,
  DecisionView,
  Forecast,
  SeriesPoint,
  SocialPathView,
} from '@aby/contracts'

export const COHORT_LABEL: Record<string, string> = {
  retail: '散户',
  hot_money: '游资',
  quant: '量化',
  institution: '机构',
  foreign: '北向',
}

export const ROLE_LABEL: Record<string, string> = {
  retail_momentum: '打板追涨',
  retail_value: '价投定投',
  retail_trapped: '被套躺平',
  retail_leverage: '融资杠杆',
  hot_money: '游资大户',
  quant: '量化',
  mutual_fund: '公募',
  insurer: '险资',
  northbound_arb: '北向套利',
}

export const FACTOR_LABEL: Record<string, string> = {
  utility: '收益预期',
  fomo: '追涨情绪',
  overconfidence: '过度自信',
  'disposition-gain': '处置效应·止盈',
  'disposition-loss': '处置效应·亏损',
  'break-even': '回本卖出',
  regret: '后悔',
  rebalance: '目标仓位',
  capitulation: '割肉',
  stage: '行为阶段',
  'social-tone': '社交语气',
  't1-locked': 'T+1 锁定',
  'insufficient-cash': '现金不足',
  'target-reached': '已达目标仓位',
  'stage-adding': '补仓阶段',
  'stage-hopeless': '绝望躺平',
  'stage-capitulation': '割肉阶段',
  'stage-reenter': '回本再入场',
  'stage-redemption': '赎回压力',
  'stage-retreat': '游资撤退',
  'stage-margin_call': '两融强平',
  herding: '从众',
  'loss-aversion': '损失厌恶',
  uncertainty: '不确定性',
  cooldown: '交易冷却',
  wait: '观望',
  hold: '观望',
  llm: 'LLM 决策',
  'positive-return': '上涨',
  'negative-news': '负面消息',
  'positive-news': '正面消息',
  'herding-sell': '跟风抛售',
  'herding-buy': '跟风买入',
  'drawdown-stress': '回撤压力',
  'missing-data-uncertainty': '数据缺失',
  'sentiment-temperature': '情绪温度',
  decay: '情绪衰减',
  quant: '量化',
  'retail-momentum': '打板追涨',
  'retail-value': '价投定投',
  'retail-trapped': '被套躺平',
  'retail-leverage': '融资杠杆',
  'hot-money': '游资大户',
  'mutual-fund': '公募',
  insurer: '险资',
  'northbound-arb': '北向套利',
  retail_momentum: '打板追涨',
  retail_value: '价投定投',
  retail_trapped: '被套躺平',
  retail_leverage: '融资杠杆',
  hot_money: '游资大户',
  mutual_fund: '公募',
  northbound_arb: '北向套利',
}

export const ACTION_LABEL: Record<string, string> = { buy: '买入', sell: '卖出', hold: '观望' }

export function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role
}

export function cohortOfRole(role: string): string {
  if (role.startsWith('retail')) return 'retail'
  if (role === 'hot_money') return 'hot_money'
  if (role === 'quant') return 'quant'
  if (role === 'northbound_arb') return 'foreign'
  return 'institution'
}

/**
 * Turn engine reasons like `quant 看多：utility/fomo/disposition-gain/quant` into Chinese.
 * Reasons that are already prose (e.g. 交易冷却) or contain unknown tags are kept verbatim.
 */
export function humanizeReason(reason: string, role?: string): string {
  if (!reason) return reason
  const index = reason.indexOf('：')
  if (index < 0) return reason
  const head = reason.slice(0, index).trim()
  const tail = reason.slice(index + 1).trim()
  const tokens = tail.split('/').map((token) => token.trim()).filter(Boolean)
  if (tokens.length === 0 || !tokens.every((token) => FACTOR_LABEL[token])) return reason
  const headTokens = head.split(/\s+/)
  const headLabel = headTokens.map((token) => ROLE_LABEL[token] ?? token).join(' ')
  const skip = headTokens[0]
  const labels = tokens.filter((token) => token !== skip && token !== role).map((token) => FACTOR_LABEL[token]!)
  return `${headLabel}：${labels.length > 0 ? labels.join('、') : '规则评分'}`
}

/** Map a comma-separated engine factor list (agent state-change detail) to Chinese labels. */
export function humanizeTagList(text?: string): string | undefined {
  if (!text) return text
  const tokens = text.split(',').map((token) => token.trim()).filter(Boolean)
  if (tokens.length === 0 || !tokens.every((token) => FACTOR_LABEL[token])) return text
  return tokens.map((token) => FACTOR_LABEL[token]!).join('、')
}

export interface DecisionFilter {
  kind: 'action' | 'cohort' | 'ticks'
  value: string | number[]
  label: string
}

export function matchesFilter(decision: DecisionView, filter?: DecisionFilter): boolean {
  if (!filter) return true
  if (filter.kind === 'action') return decision.action === filter.value
  if (filter.kind === 'cohort') return cohortOfRole(decision.role) === filter.value
  return Array.isArray(filter.value) && filter.value.includes(decision.tick)
}

export interface SummaryLink {
  label: string
  filter: DecisionFilter
}

export interface SummaryItem {
  id: 'move' | 'flow' | 'scenario'
  title: string
  lines: string[]
  links: SummaryLink[]
}

export interface CloseSummaryInput {
  series: SeriesPoint[]
  baselineSeries?: SeriesPoint[]
  flows: CohortFlow[]
  forecast?: Forecast
  branchLabel: string
}

/**
 * Three client-derived close-of-day conclusions: price action, cohort flows and next-day
 * scenarios. Values come only from the run payloads; missing inputs are reported, never filled.
 */
export function buildCloseSummary(input: CloseSummaryInput): SummaryItem[] {
  const { series, baselineSeries, flows, forecast, branchLabel } = input
  const items: SummaryItem[] = []

  if (series.length === 0) {
    items.push({ id: 'move', title: '发生了什么', lines: ['缺少分时数据，无法推导日内涨跌。'], links: [] })
  } else {
    const basePrice = (baselineSeries && baselineSeries.length > 0 ? baselineSeries[0]!.last : series[0]!.last)
    const last = series.at(-1)!
    const ret = last.last / basePrice - 1
    const tickReturns: number[] = []
    for (let index = 1; index < series.length; index++) {
      tickReturns.push(series[index]!.last / series[index - 1]!.last - 1)
    }
    const vol = stdev(tickReturns)
    const limitTicks = series.filter((point) => point.limitState !== 'none')
    const limitText = limitTicks.length === 0
      ? '无涨跌停 tick'
      : `${limitTicks.filter((point) => point.limitState === 'up').length} 次涨停 / ${limitTicks.filter((point) => point.limitState === 'down').length} 次跌停（${limitTicks.map((point) => point.at.slice(11, 16)).join('、')}）`
    const direction = ret >= 0 ? '涨' : '跌'
    items.push({
      id: 'move',
      title: '发生了什么',
      lines: [
        `${branchLabel}收盘 ${last.last.toFixed(3)}，自 09:25 ${formatPct(ret)}（${direction}）`,
        `逐 tick 波动 σ=${(vol * 100).toFixed(2)}%/tick；${limitText}`,
      ],
      links: [
        { label: `筛选${direction === '涨' ? '买入' : '卖出'}决策`, filter: { kind: 'action', value: direction === '涨' ? 'buy' : 'sell', label: direction === '涨' ? '买入决策' : '卖出决策' } },
        ...(limitTicks.length > 0
          ? [{ label: `筛选涨跌停时刻（${limitTicks.length}）`, filter: { kind: 'ticks' as const, value: limitTicks.map((point) => point.tick), label: '涨跌停时刻' } }]
          : []),
      ],
    })
  }

  if (flows.length === 0) {
    items.push({ id: 'flow', title: '谁在买卖', lines: ['缺少按 cohort 的成交汇总。'], links: [] })
  } else {
    const ranked = [...flows].sort((a, b) => b.netBuy - a.netBuy)
    const buyer = ranked[0]!
    const seller = ranked[ranked.length - 1]!
    const lines = [
      `净买入最多：${COHORT_LABEL[buyer.cohort] ?? buyer.cohort} ${formatMoney(buyer.netBuy)}（${buyer.agentCount} 个 Agent）`,
      seller.netBuy < 0
        ? `净卖出最多：${COHORT_LABEL[seller.cohort] ?? seller.cohort} ${formatMoney(seller.netBuy)}（${seller.agentCount} 个 Agent）`
        : `无净卖出 cohort；最小 ${COHORT_LABEL[seller.cohort] ?? seller.cohort} 仍为 ${formatMoney(seller.netBuy)}`,
    ]
    const links: SummaryLink[] = [
      { label: `筛选${COHORT_LABEL[buyer.cohort] ?? buyer.cohort}决策`, filter: { kind: 'cohort', value: buyer.cohort, label: `${COHORT_LABEL[buyer.cohort] ?? buyer.cohort}决策` } },
    ]
    if (seller.netBuy < 0 && seller.cohort !== buyer.cohort) {
      links.push({ label: `筛选${COHORT_LABEL[seller.cohort] ?? seller.cohort}决策`, filter: { kind: 'cohort', value: seller.cohort, label: `${COHORT_LABEL[seller.cohort] ?? seller.cohort}决策` } })
    }
    items.push({ id: 'flow', title: '谁在买卖', lines, links })
  }

  if (!forecast) {
    items.push({ id: 'scenario', title: '明日三种情景', lines: ['缺少次日分布（forecast），运行完成后生成。'], links: [] })
  } else {
    const { pUp, pFlat, pDown, flatBand, quantiles, iterations, sampled, intervalWidth } = forecast.daily
    const band = `${(flatBand * 100).toFixed(2)}%`
    items.push({
      id: 'scenario',
      title: '明日三种情景（客户端推导）',
      lines: [
        `上行 > +${band}：${formatProb(pUp)}`,
        `震荡 ±${band}：${formatProb(pFlat)}`,
        `下行 < −${band}：${formatProb(pDown)}`,
        `方向概率来自 ${forecast.seeds.length} 个模拟种子的日终方向投票（拉普拉斯平滑）。`,
        sampled
          ? `当日盘面重采样（${iterations} 条路径）：P10 ${formatPct(quantiles.p10)} / P50 ${formatPct(quantiles.p50)} / P90 ${formatPct(quantiles.p90)}；P10–P90 宽 ${(intervalWidth * 100).toFixed(2)}%。不是次日区间。`
          : iterations === 1
            ? `未重采样：单次模拟点估计 ${formatPct(quantiles.p50)}，不构成区间。`
            : `未重采样：${iterations} 次模拟结果，仅为经验样本，不构成预测区间。`,
      ],
      links: [
        { label: '上行→买入决策', filter: { kind: 'action', value: 'buy', label: '买入决策' } },
        { label: '震荡→观望决策', filter: { kind: 'action', value: 'hold', label: '观望决策' } },
        { label: '下行→卖出决策', filter: { kind: 'action', value: 'sell', label: '卖出决策' } },
      ],
    })
  }

  return items
}

export function formatPct(value: number): string {
  return `${value >= 0 ? '+' : ''}${(value * 100).toFixed(2)}%`
}

export function formatProb(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

export function formatOptionalPct(value?: number | null): string {
  return value === null || value === undefined ? '—' : formatPct(value)
}

export function formatOptionalFixed(value?: number | null, digits = 3): string {
  return value === null || value === undefined ? '—' : value.toFixed(digits)
}

/** CohortFlow.netBuy is in cents; render 亿 / 万 without inventing precision. */
export function formatMoney(cents: number): string {
  const sign = cents >= 0 ? '+' : '−'
  const abs = Math.abs(cents)
  if (abs >= 1e10) return `${sign}${(abs / 1e10).toFixed(2)} 亿元`
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(1)} 万元`
  return `${sign}${Math.round(abs)} 元`
}

export function stdev(values: number[]): number {
  if (values.length === 0) return 0
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length
  return Math.sqrt(variance)
}

/** `RM001 → HM019 · 卖 · follow 43%` — ids stay visible when no display name is known. */
export function formatSocialPath(path: SocialPathView, nameOf?: (id: string) => string | undefined): string {
  const source = nameOf?.(path.source) ?? path.source
  const target = nameOf?.(path.target) ?? path.target
  const side = path.side === 'buy' ? '买' : '卖'
  const hop = path.depth && path.depth > 1 ? ` · ${path.depth} 跳` : ''
  return `${source} → ${target} · ${side} · follow ${Math.round(path.follow * 100)}%${hop}`
}

/** Contagion paths carry a tick index; map it back to the HH:MM checkpoint time when available. */
export function socialPathTime(series: SeriesPoint[], tick: number): string | undefined {
  return series.find((point) => point.tick === tick)?.at.slice(11, 16)
}

export function formatSigned(value: number, digits: number): string {
  const rounded = Math.round(value * 10 ** digits) / 10 ** digits
  if (rounded === 0) return (0).toFixed(digits)
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toFixed(digits)}`
}

export interface ContagionRow {
  key: 'last' | 'returnT' | 'volume' | 'avgFear' | 'avgGreed' | 'cascade'
  label: string
  baseline: string
  counterfactual: string
  delta: string
  direction: 'up' | 'down' | 'flat'
}

function directionOf(value: number): 'up' | 'down' | 'flat' {
  if (value > 0) return 'up'
  if (value < 0) return 'down'
  return 'flat'
}

/**
 * Rows for the no-contagion A/B card. Field labels mirror the backend payload; `volume`
 * is the process turnover ratio, so it is rendered as `x` instead of shares.
 */
export function buildContagionRows(view: ContagionCompareView): ContagionRow[] {
  const { baseline, counterfactual, delta } = view
  const rows: ContagionRow[] = [
    {
      key: 'last',
      label: '终价',
      baseline: baseline.last.toFixed(3),
      counterfactual: counterfactual.last.toFixed(3),
      delta: formatSigned(baseline.last - counterfactual.last, 3),
      direction: directionOf(baseline.last - counterfactual.last),
    },
    {
      key: 'returnT',
      label: '日收益',
      baseline: formatPct(baseline.returnT),
      counterfactual: formatPct(counterfactual.returnT),
      delta: `${formatSigned(delta.returnT * 100, 2)}%`,
      direction: directionOf(delta.returnT),
    },
    {
      key: 'volume',
      label: '换手率',
      baseline: `${baseline.volume.toFixed(2)}x`,
      counterfactual: `${counterfactual.volume.toFixed(2)}x`,
      delta: `${formatSigned(delta.volume, 2)}x`,
      direction: directionOf(delta.volume),
    },
    {
      key: 'avgFear',
      label: '平均恐惧',
      baseline: baseline.avgFear.toFixed(3),
      counterfactual: counterfactual.avgFear.toFixed(3),
      delta: formatSigned(delta.avgFear, 3),
      direction: directionOf(delta.avgFear),
    },
    {
      key: 'avgGreed',
      label: '平均贪婪',
      baseline: baseline.avgGreed.toFixed(3),
      counterfactual: counterfactual.avgGreed.toFixed(3),
      delta: formatSigned(baseline.avgGreed - counterfactual.avgGreed, 3),
      direction: directionOf(baseline.avgGreed - counterfactual.avgGreed),
    },
    {
      key: 'cascade',
      label: '扩散路径',
      baseline: String(baseline.cascade),
      counterfactual: String(counterfactual.cascade),
      delta: formatSigned(delta.cascade, 0),
      direction: directionOf(delta.cascade),
    },
  ]
  return rows
}

/** `训练 12 · 验证 4 · 测试 4` — day counts per chronological split. */
export function formatBatchSplit(bySplit: BatchView['aggregate']['bySplit']): string {
  const labels: Array<[keyof BatchView['aggregate']['bySplit'], string]> = [
    ['train', '训练'],
    ['validation', '验证'],
    ['test', '测试'],
  ]
  return labels.map(([key, label]) => `${label} ${bySplit[key].days}`).join(' · ')
}
