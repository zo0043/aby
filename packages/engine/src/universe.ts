/**
 * T3.1: honest universe descriptor + cross-sectional summary.
 *
 * The sandbox trades one symbol (510300). Cross-sectional phenomena — 打板,
 * 轮动, 大小盘 — need a *universe* of constituents with measurable returns.
 * The audit found that universe is blocked by DATA, not by code:
 *
 *   - every snapshot in `data/snapshots/` carries `pcf.sourceMark === 'proxy'`:
 *     a monthly CSIndex weight fallback (`lagDays` 32), never an exchange PCF;
 *   - on the 23 real days the proxy document lists 300 weights but `shares` is
 *     null for all 300, and `baseline/nav.json` is null (`SOURCE_ERROR`), so a
 *     basket unit cannot be priced at all;
 *   - only the fixture (2026-01-06) carries share counts, and it is `simulated`;
 *   - no snapshot carries a price series for ANY constituent, only 510300 bars;
 *   - `baseline/style_lanes.jsonl` exists in two snapshots only.
 *
 * So this module never invents a constituent or a weight. It reports the
 * structure that actually exists, names every missing channel, and returns
 * `null` — never a fabricated zero, never "breadth = 100%" — whenever the
 * snapshot cannot support the cross-section. A descriptor that says "1 tradable
 * symbol, 0 measured constituents, no cross-section" is the correct answer on
 * today's data; that statement is the evidence base for what a real multi-asset
 * universe would require.
 *
 * Read-only: nothing here writes, and nothing here reads outside what the caller
 * passes in.
 */

import type {
  EtfNav,
  Instant,
  MarketSnapshot,
  PcfSnapshot,
  SourceTag,
  Sourced,
  StyleLaneRecord,
  TradingDay,
} from '@aby/contracts'

/**
 * The channels whose absence blocks a real cross-section, each named so a
 * caller can print *why* the universe is degraded instead of showing an
 * unexplained empty table.
 *
 * This array is also the stable report order — a single source of truth, so a
 * day-to-day diff of the missing set reads the same way every time.
 */
export const MISSING_CHANNELS = [
  /** No PCF/weight document reached the snapshot at all. */
  'pcf-missing',
  /** Weights are a monthly index fallback (sourceMark 'proxy' / fallback), not an exchange PCF. */
  'weights-proxy-monthly',
  /** `pcf.nav` is null: a creation unit cannot be priced, so no basket NAV/IOPV. */
  'nav-null',
  /** Constituent share counts are null: weights exist, basket shares cannot be derived. */
  'shares-null',
  /** No constituent has a price series in the snapshot: nothing to compute a return from. */
  'constituent-prices-missing',
  /** `style_lanes` absent: no size/style cross-section either. */
  'style-lanes-missing',
  /** The ETF's own NAV record (`baseline/nav.json`) is missing/null. */
  'etf-nav-missing',
] as const

export type MissingChannel = typeof MISSING_CHANNELS[number]

/** Per-constituent provenance: what the weight is, where it came from, when. */
export interface UniverseConstituent {
  /** Constituent symbol, e.g. '000001'. Never invented. */
  id: string
  /** Index weight as a fraction, or null when no weight document exists. */
  weight: number | null
  /** Provenance mark of the weight/document that supplied this row. */
  source: SourceTag
  /** Human-readable channel that supplied the weight, e.g. 'csindex-monthly-weights'. */
  weightProvenance: string
  /** As-of date of the weight document (not the replay date). */
  weightAsOf: Instant | null
  /** Share count per creation unit; null when the document omits it (all real days). */
  sharesPerUnit: number | null
  /** True only when the snapshot actually carries a price series for this id. */
  priceAvailable: boolean
  /** Today's return for this id; null whenever `priceAvailable` is false. */
  returnToday: number | null
}

/**
 * A cross-section is only a cross-section when at least two members have a
 * measurable return. Below that, every statistic is null — a single member
 * "up" is not breadth 100%, it is one observation.
 */
export interface CrossSection {
  /** Number of members that actually contributed a return. */
  measured: number
  /** Cross-sectional standard deviation of returns (sample, n-1); null when measured < 2. */
  dispersion: number | null
  /** Share of measured members with a positive return; null when measured < 2. */
  breadth: number | null
  /** Median return across measured members; null when measured < 2. */
  medianReturn: number | null
  /** Mean return across measured members; null when measured < 2. */
  meanReturn: number | null
  provenance: {
    /** Best provenance among the contributing members. */
    source: SourceTag | 'mixed' | null
    asOf: Instant | null
    /** True when measured is too small for a stable statistic (kept, not hidden). */
    smallSample: boolean
    /** Why the statistics are null, or a description of what they summarize. */
    note: string
  }
}

export interface LaneCrossSection extends CrossSection {
  /** The lane returns that entered the summary. */
  lanes: Array<{ laneId: string; returnPct: number; asOf: Instant; source: SourceTag }>
  /** The equal-weight benchmark each lane's relative performance is measured against. */
  benchmark: number | null
  /** lane return minus the equal-weight mean, per lane. */
  relative: Array<{ laneId: string; relative: number }>
}

export type UniverseCounts = Record<SourceTag, number> & { total: number }

export interface UniverseDescriptor {
  /** Replay date this descriptor describes. */
  tradingDay: TradingDay
  /** As-of instant the view was cut at. */
  asOf: Instant
  /** The single symbol the engine can actually trade. */
  tradableSymbols: string[]
  /**
   * True when any channel needed for a real cross-section is absent. On today's
   * data this is true for every snapshot, which is the finding, not a defect.
   */
  degraded: boolean
  /** Every absent channel, named. Empty only for a fully specified universe. */
  missing: MissingChannel[]
  /** Constituent counts by provenance — the honest size of the universe. */
  counts: UniverseCounts
  /** Constituents carrying a measurable return today. */
  measured: number
  constituents: UniverseConstituent[]
  /** Cross-section over constituents; statistics null when `measured` < 2. */
  crossSection: CrossSection
  /** Cross-section over style lanes when `style_lanes` is present; else null. */
  laneCrossSection: LaneCrossSection | null
  /** The traded symbol's own return today — context only, never a cross-section. */
  symbolReturn: number | null
  /** One-line machine-generated verdict for a report or panel row. */
  note: string
}

/** Narrow input so the core is testable without constructing a whole snapshot. */
export interface UniverseInput {
  tradingDay: TradingDay
  asOf: Instant
  /** The traded symbol whose bars the snapshot carries (e.g. '510300'). */
  symbol: string
  pcf?: Sourced<PcfSnapshot> | PcfSnapshot | null
  nav?: Sourced<EtfNav> | EtfNav | null
  styleLanes?: Sourced<StyleLaneRecord[]> | StyleLaneRecord[] | null
  /**
   * Known returns keyed by symbol for this as-of. Anything absent from this map
   * is treated as "no price series" → `priceAvailable: false`, `returnToday: null`.
   */
  returns?: Record<string, number>
  /** Return of the traded symbol itself, context only. */
  symbolReturn?: number | null
}

interface Unwrapped<T> {
  value: T | null
  source: SourceTag | null
  availableAt: Instant | null
  missingReason: string | null
}

function isSourced<T>(raw: Sourced<T> | T): raw is Sourced<T> {
  return typeof raw === 'object' && raw !== null && 'status' in (raw as Record<string, unknown>)
}

function unwrap<T>(raw: Sourced<T> | T | null | undefined): Unwrapped<T> {
  if (raw === null || raw === undefined) return { value: null, source: null, availableAt: null, missingReason: null }
  if (isSourced(raw)) {
    if (raw.status === 'present') {
      return { value: raw.value, source: raw.source, availableAt: raw.availableAt, missingReason: null }
    }
    return { value: null, source: raw.source ?? null, availableAt: null, missingReason: raw.reason }
  }
  return { value: raw, source: null, availableAt: null, missingReason: null }
}

function emptyCounts(): UniverseCounts {
  return { real: 0, proxy: 0, simulated: 0, total: 0 }
}

/** Name the channel that actually supplied the weights, from typed fields only. */
export function weightProvenanceOf(pcf: PcfSnapshot): string {
  if (pcf.sourceMark === 'real') return 'exchange-pcf'
  if (pcf.fallback) return `csindex-monthly-weights(fallback,lagDays=${pcf.lagDays})`
  return `index-weights(lagDays=${pcf.lagDays})`
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function sampleStd(values: number[]): number {
  if (values.length < 2) return Number.NaN
  const m = mean(values)
  return Math.sqrt(values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1))
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

function dominantSource(sources: SourceTag[]): SourceTag | 'mixed' | null {
  const unique = [...new Set(sources)]
  if (unique.length === 0) return null
  return unique.length === 1 ? unique[0]! : 'mixed'
}

/**
 * Cross-section over members that actually have a return.
 *
 * The honesty invariant lives here: with fewer than two measured members every
 * statistic is null. A one-member "cross-section" would report breadth 1.0 and
 * dispersion NaN, which reads as evidence and is not.
 */
export function crossSectionOf(
  members: Array<{ id: string; ret: number; source: SourceTag }>,
  asOf: Instant | null,
): CrossSection {
  const finite = members.filter((member) => Number.isFinite(member.ret))
  const measured = finite.length
  if (measured < 2) {
    return {
      measured,
      dispersion: null,
      breadth: null,
      medianReturn: null,
      meanReturn: null,
      provenance: {
        source: dominantSource(finite.map((member) => member.source)),
        asOf,
        smallSample: true,
        note: measured === 0
          ? '没有成员带可测收益：横截面字段为 null（未测量不等于 0）'
          : '仅 1 个成员带可测收益：横截面字段为 null，单一成员的涨跌不是宽度',
      },
    }
  }
  const returns = finite.map((member) => member.ret)
  const up = returns.filter((value) => value > 0).length
  return {
    measured,
    dispersion: sampleStd(returns),
    breadth: up / measured,
    medianReturn: median(returns),
    meanReturn: mean(returns),
    provenance: {
      source: dominantSource(finite.map((member) => member.source)),
      asOf,
      smallSample: measured < 10,
      note: `n=${measured} 个带可测收益的成员（样本小，宽度/离散度只能作描述）`,
    },
  }
}

/**
 * Build the lane cross-section from raw style-lane records.
 *
 * Reuses the same records `factors.ts` calibrates against. As-of safe: only
 * records with `availableAt <= asOf` and `tradeDate <= tradingDay` are eligible,
 * and the latest eligible record per lane wins. `factors.ts` exposes no
 * `realized` field today, so this reads the source records directly.
 */
export function laneCrossSectionOf(
  records: StyleLaneRecord[],
  asOf: Instant,
  tradingDay: TradingDay,
): LaneCrossSection | null {
  const eligible = records.filter((record) =>
    record.returnPct !== null
    && Number.isFinite(record.returnPct)
    && record.availableAt <= asOf
    && record.tradeDate <= tradingDay)
  if (eligible.length === 0) return null
  const latest = new Map<string, StyleLaneRecord>()
  for (const record of eligible) {
    const current = latest.get(record.laneId)
    if (!current || record.tradeDate > current.tradeDate) latest.set(record.laneId, record)
  }
  const lanes = [...latest.values()]
    .map((record) => ({
      laneId: record.laneId as string,
      returnPct: record.returnPct!,
      asOf: record.availableAt,
      source: record.sourceMark,
    }))
    .sort((a, b) => a.laneId.localeCompare(b.laneId))
  if (lanes.length === 0) return null
  const base = crossSectionOf(
    lanes.map((lane) => ({ id: lane.laneId, ret: lane.returnPct, source: lane.source })),
    asOf,
  )
  const benchmark = lanes.length > 0 ? mean(lanes.map((lane) => lane.returnPct)) : null
  return {
    ...base,
    lanes,
    benchmark,
    relative: benchmark === null
      ? []
      : lanes.map((lane) => ({ laneId: lane.laneId, relative: lane.returnPct - benchmark })),
  }
}

function verdictNote(input: {
  missing: MissingChannel[]
  counts: UniverseCounts
  measured: number
  crossSection: CrossSection
  tradable: number
  laneCrossSection: LaneCrossSection | null
}): string {
  const parts: string[] = []
  parts.push(`可交易标的 ${input.tradable} 个`)
  parts.push(`成分 ${input.counts.total} 条（real ${input.counts.real} / proxy ${input.counts.proxy} / simulated ${input.counts.simulated}）`)
  parts.push(`带可测收益 ${input.measured}`)
  parts.push(input.crossSection.dispersion === null ? '成分横截面：不可得' : `成分横截面：n=${input.measured}`)
  parts.push(input.laneCrossSection?.dispersion === null || input.laneCrossSection === null
    ? '风格横截面：不可得'
    : `风格横截面：n=${input.laneCrossSection.measured}`)
  if (input.missing.length > 0) parts.push(`缺失通道 ${input.missing.join(',')}`)
  return parts.join('；')
}

/** Pure core: build the descriptor from an explicit input. Never invents a row. */
export function buildUniverseDescriptor(input: UniverseInput): UniverseDescriptor {
  const missing: MissingChannel[] = []
  const pcf = unwrap<PcfSnapshot>(input.pcf)
  const nav = unwrap<EtfNav>(input.nav)
  const lanes = unwrap<StyleLaneRecord[]>(input.styleLanes)
  const returns = input.returns ?? {}

  const counts = emptyCounts()
  const constituents: UniverseConstituent[] = []
  const measuredMembers: Array<{ id: string; ret: number; source: SourceTag }> = []

  if (pcf.value === null) {
    missing.push('pcf-missing')
  } else {
    const document = pcf.value
    const source = pcf.source ?? document.sourceMark
    if (document.sourceMark !== 'real' || document.fallback) missing.push('weights-proxy-monthly')
    if (document.nav === null) missing.push('nav-null')
    const provenance = weightProvenanceOf(document)
    const weightAsOf = document.asOf ?? pcf.availableAt
    let sharesMissing = false
    for (const constituent of document.constituents) {
      const ret = returns[constituent.symbol]
      const priceAvailable = typeof ret === 'number' && Number.isFinite(ret)
      if (constituent.shares === null) sharesMissing = true
      const memberSource = source ?? document.sourceMark
      constituents.push({
        id: constituent.symbol,
        weight: Number.isFinite(constituent.weight) ? constituent.weight : null,
        source: memberSource,
        weightProvenance: provenance,
        weightAsOf,
        sharesPerUnit: constituent.shares,
        priceAvailable,
        returnToday: priceAvailable ? ret : null,
      })
      counts[memberSource] += 1
      counts.total += 1
      if (priceAvailable) measuredMembers.push({ id: constituent.symbol, ret, source: memberSource })
    }
    if (sharesMissing) missing.push('shares-null')
    // A PCF row that names no share count and no price cannot be measured; say
    // so explicitly rather than leaving an unexplained empty cross-section.
    if (measuredMembers.length === 0) missing.push('constituent-prices-missing')
  }

  if (nav.value === null) missing.push('etf-nav-missing')

  const laneCrossSection = lanes.value === null
    ? null
    : laneCrossSectionOf(lanes.value, input.asOf, input.tradingDay)
  if (laneCrossSection === null) missing.push('style-lanes-missing')

  const crossSection = crossSectionOf(measuredMembers, pcf.availableAt ?? input.asOf)
  // Stable order (the declaration order of MISSING_CHANNELS) so a diff between
  // two days is readable and the report column does not shuffle.
  missing.sort((a, b) => MISSING_CHANNELS.indexOf(a) - MISSING_CHANNELS.indexOf(b))

  return {
    tradingDay: input.tradingDay,
    asOf: input.asOf,
    tradableSymbols: [input.symbol],
    degraded: missing.length > 0,
    missing,
    counts,
    measured: measuredMembers.length,
    constituents,
    crossSection,
    laneCrossSection,
    symbolReturn: input.symbolReturn ?? null,
    note: verdictNote({
      missing,
      counts,
      measured: measuredMembers.length,
      crossSection,
      tradable: 1,
      laneCrossSection,
    }),
  }
}

/**
 * Adapter: build the descriptor from a loaded `MarketSnapshot`.
 *
 * Reads the as-of view so no future record can leak in. The traded symbol's own
 * daily return is computed from the baseline bars when requested, and is kept
 * separate from the cross-section on purpose — see `symbolReturn`.
 */
export function buildUniverse(
  snapshot: MarketSnapshot,
  options: { asOf?: Instant; tickIndex?: number; returns?: Record<string, number> } = {},
): UniverseDescriptor {
  const asOf = options.asOf ?? snapshot.manifest.baselineAsOf
  const tickIndex = options.tickIndex ?? -1
  const view = snapshot.slice(asOf, tickIndex)
  return buildUniverseDescriptor({
    tradingDay: snapshot.manifest.baselineTradeDate,
    asOf,
    symbol: view.symbol,
    pcf: view.pcf,
    nav: view.nav,
    styleLanes: view.styleLanes,
    returns: options.returns,
    symbolReturn: options.returns?.[view.symbol] ?? null,
  })
}

/** Minimal structural input for the read-only report, so it need not build a MarketSnapshot. */
export interface UniverseBundleInput {
  manifest: Pick<MarketSnapshot['manifest'], 'baselineTradeDate' | 'baselineAsOf'>
  symbol: string
  /**
   * Visibility cut for as-of filtering. Defaults to `manifest.baselineAsOf`.
   * Pass `manifest.readinessAsOf` to ask "what is visible when the replay
   * session opens" — daily lane/fund-flow records for the baseline day are
   * published after the 15:00 close, so cutting at the baseline close would
   * hide data that is genuinely known before the next open.
   */
  asOf?: Instant
  pcf?: PcfSnapshot | null
  nav?: EtfNav | null
  styleLanes?: StyleLaneRecord[] | null
  returns?: Record<string, number>
  symbolReturn?: number | null
}

/** Adapter for a loaded snapshot bundle (`loadSnapshot(dir)` from `@aby/data`). */
export function universeFromBundle(bundle: UniverseBundleInput): UniverseDescriptor {
  return buildUniverseDescriptor({
    tradingDay: bundle.manifest.baselineTradeDate,
    asOf: bundle.asOf ?? bundle.manifest.baselineAsOf,
    symbol: bundle.symbol,
    pcf: bundle.pcf ?? null,
    nav: bundle.nav ?? null,
    styleLanes: bundle.styleLanes ?? null,
    returns: bundle.returns,
    symbolReturn: bundle.symbolReturn ?? null,
  })
}
