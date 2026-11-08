/** Shared domain contracts for the A-share sandbox. Money is always integer cents. */

export type TradingDay = string
export type Instant = string
export type Money = number
export type Price = number
export type Shares = number
export type TickIndex = number
export type BranchId = string
export type RunId = string
export type SourceTag = 'real' | 'proxy' | 'simulated'
export type DataCategory =
  | 'market'
  | 'weights'
  | 'moneyflow'
  | 'holdings_proxy'
  | 'news'
  | 'sentiment'
export type Session =
  | 'pre_open'
  | 'call_auction'
  | 'morning'
  | 'noon_break'
  | 'afternoon'
  | 'close_auction'
  | 'closed'
export type ReadinessState = 'ready' | 'degraded' | 'missing' | 'stale'
export type AgentRole =
  | 'retail_momentum'
  | 'retail_value'
  | 'retail_trapped'
  | 'retail_leverage'
  | 'hot_money'
  | 'quant'
  | 'mutual_fund'
  | 'insurer'
  | 'northbound_arb'
export type Cohort = 'retail' | 'hot_money' | 'quant' | 'institution' | 'foreign'
export type Audience = 'all' | 'retail' | 'institution' | 'northbound'
export type InfoChannel =
  | 'news'
  | 'social'
  | 'moneyflow'
  | 'fundamentals'
  | 'premium_basis'
  | 'orderflow'
  | 'private'

export interface SourcedPresent<T> {
  status: 'present'
  value: T
  publishedAt: Instant
  availableAt: Instant
  ingestedAt: Instant
  source: SourceTag
  origin: string
}
export interface SourcedMissing {
  status: 'missing'
  reason: 'not_published' | 'fetch_failed' | 'not_covered' | 'stale'
  expectedAt?: Instant
  source?: SourceTag
}
export type Sourced<T> = SourcedPresent<T> | SourcedMissing

export interface Provenance {
  source: string
  endpoint?: string
  rawPath?: string
  fetchedAt: Instant
  transformVersion: string
  fieldMarks?: Record<string, SourceTag>
}
export interface RecordEnvelope {
  recordId: string
  schemaVersion: string
  dataset: string
  symbol?: string
  tradeDate?: TradingDay
  publishedAt: Instant
  availableAt: Instant
  ingestedAt: Instant
  sourceMark: SourceTag
  provenance: Provenance
  missingFields: string[]
}

export interface Bar {
  barId: string
  symbol: string
  tradeDate: TradingDay
  index: number
  session: Session
  start: Instant
  end: Instant
  open: Price
  high: Price
  low: Price
  close: Price
  volume: Shares
  amount: Money
  vwap: Price
  limitUp: Price
  limitDown: Price
  isAuction: boolean
  sourceMark: SourceTag
  availableAt: Instant
}
export interface DailyBar {
  symbol: string
  tradeDate: TradingDay
  preClose: Price
  open: Price
  high: Price
  low: Price
  close: Price
  volume: Shares
  amount: Money
  turnoverRate: number
  pctChange: number
  sourceMark: SourceTag
  availableAt: Instant
}
export interface NewsItem {
  newsId: string
  title: string
  /** Scraped bodies can be absent; never substituted with the title. */
  body: string | null
  sourceName: string
  url?: string
  symbols: string[]
  category: string
  /** tone/salience are derived scores: null means "not scored", which is not 0. */
  tone: number | null
  salience: number | null
  publishedAt: Instant
  availableAt: Instant
  sourceMark: SourceTag
  untrusted: true
  audience?: Audience
  /** Which fields the sidecar derived rather than read; tone/salience are proxies. */
  fieldMarks?: Record<string, SourceTag>
}
export interface SocialDigest {
  asOf: Instant
  heat: number
  sentiment: number
  bearishShare: number
  bullishShare: number
  sampleSize: number
  methodVersion: string
  sourceMark: 'proxy' | 'simulated'
}
/**
 * Money fields are nullable because the sidecar writes null when an upstream
 * endpoint has no value for them; null is "unknown", never a zero flow.
 */
export interface FundFlow {
  asOf: Instant
  mainNetInflow: Money | null
  superLarge: Money | null
  large: Money | null
  medium: Money | null
  small: Money | null
  northboundNet: Money | null
  marginBalance: Money | null
  dragonTigerNet: Money | null
  sourceMark: SourceTag
}
export interface HoldingProxy {
  asOf: Instant
  symbol: string
  holderAccounts: number | null
  retailPositionEst: number | null
  institutionPositionEst: number | null
  marginBalance: Money | null
  etfShares: number | null
  confidenceLow: number | null
  confidenceHigh: number | null
  lagDays: number
  methodVersion: string
  sourceMark: 'proxy'
}
export interface PcfConstituent {
  symbol: string
  weight: number
  /** Share count per creation unit; null when the PCF document is unavailable. */
  shares: number | null
  cashComponent: Money | null
}
export interface PcfSnapshot {
  asOf: Instant
  etfSymbol: string
  indexCode: string
  /** Unit NAV from the fund company; null when only index weights are available. */
  nav: Price | null
  creationUnit: number
  constituents: PcfConstituent[]
  sourceMark: SourceTag
  lagDays: number
  fallback: boolean
}
export interface EtfNav {
  asOf: Instant
  etfSymbol: string
  nav: Price
  /** Intraday indicative value; null unless the exchange publishes it. */
  iopv: Price | null
  premiumDiscount: number | null
  sourceMark: SourceTag
}
export interface ReadinessCategory {
  state: ReadinessState
  asOf: Instant | null
  detail: string
  sourceMark: SourceTag
}
export type ReadinessReport = Record<DataCategory, ReadinessCategory>

export interface SnapshotCoverage {
  from: TradingDay
  to: TradingDay
  fetchedAt: Instant
  lagDays: number
  source: SourceTag
}
export interface SnapshotFile {
  path: string
  format: 'json' | 'jsonl' | 'parquet'
  rows: number
  bytes: number
  sha256: string
  schema: string
  visibility: 'baseline' | 'stream' | 'sealed'
}
export interface SnapshotManifest {
  manifestVersion: number
  schemaVersion: string
  datasetVersion: string
  snapshotId: string
  createdAt: Instant
  generator: { name: string; version: string; python?: string }
  market: { symbols: string[]; indexCode: string | null; timezone: string }
  replayDate: TradingDay
  baselineTradeDate: TradingDay
  baselineAsOf: Instant
  readinessAsOf: Instant
  sources: Array<{ id: string; datasets: string[]; fetchedAt: Instant }>
  coverage: Record<string, SnapshotCoverage>
  files: SnapshotFile[]
  counts: { real: number; proxy: number; simulated: number; byDataset?: Record<string, { real: number; proxy: number; simulated: number }> }
  missing: Array<{ dataset: string; field: string; count: number; policy: string }>
  versions: { engine: string; features: string; parameters: string; agents: string }
  parameters: { path: string; sha256: string }
  calibration?: {
    paramsVersion: string
    synthetic: boolean
    trainDates: TradingDay[]
    validationDates: TradingDay[]
    testDates: TradingDay[]
    metrics: { scoredDays: number; hitRate: number | null; meanBrier: number | null; meanEce: number | null }
    generatedAt: string
    notes: string
  }
  compat: { engineMin: string; featuresMin: string }
  readiness: ReadinessReport
  processThresholds?: {
    limitUpCountMax: number
    volatilityRatioMin: number
    volatilityRatioMax: number
  }
  flatBand?: number
  sealed: { paths: string[]; scoringAllowed: boolean }
  fixture?: { synthetic: boolean; seed: number; generator: string }
  checksum?: string
}
export interface SnapshotBundle {
  manifest: SnapshotManifest
  baselineBars: Bar[]
  baselineDaily: DailyBar[]
  news: NewsItem[]
  social: SocialDigest[]
  fundFlow: FundFlow[]
  holdings: HoldingProxy[]
  pcf?: PcfSnapshot
  nav?: EtfNav
  /** Owned by the data layer; the engine only reads it after the simulation ends for scoring. */
  sealedBars?: Bar[]
}
export interface MarketView {
  asOf: Instant
  tickIndex: TickIndex
  session: Session
  symbol: string
  bars5m: Sourced<Bar[]>
  priorClose: Price
  limitUp: Price
  limitDown: Price
  news: NewsItem[]
  social: Sourced<SocialDigest>
  fundFlow: Sourced<FundFlow>
  holdings: Sourced<HoldingProxy>
  pcf?: Sourced<PcfSnapshot>
  nav?: Sourced<EtfNav>
  readiness: ReadinessReport
  audit: { rejectedFutureRecords: number; newestAvailableAt: Instant | null }
}
export interface MarketSnapshot {
  manifest: SnapshotManifest
  slice(asOf: Instant, tickIndex: TickIndex): MarketView
  readVisible<T extends { availableAt: Instant }>(record: T, asOf: Instant): T
}

export class FutureDataError extends Error {
  readonly code = 'FutureData'
  constructor(message: string) {
    super(message)
    this.name = 'FutureDataError'
  }
}

export interface MemoryDigest {
  recentPnl: number[]
  recentDecisions: string[]
  summary: string
  updatedAt: Instant
}
export interface Traits {
  riskAversion: number
  lossAversion: number
  overconfidence: number
  herding: number
  attention: number
  disposition: number
  patience: number
  trust: number
}
export interface States {
  fear: number
  greed: number
  confidence: number
  stress: number
  regret: number
}
export interface Beliefs {
  expectedReturn: number
  uncertainty: number
  perceivedTone: number
  perceivedCrowd: number
  perceivedInstitution: number
  anchorPrice: Price
}
export interface PositionLot {
  symbol: string
  qty: Shares
  sellable: Shares
  costPrice: Price
  acquiredDay: TradingDay
  /** Highest traded price observed while the lot is held; used as a reference point. */
  peakPrice?: Price
}
export interface Portfolio {
  cash: Money
  lots: PositionLot[]
  realizedPnlDay: Money
  /** Outstanding margin debt in cents. Undefined or 0 for unleveraged agents. */
  marginDebt?: Money
  /** Intraday equity high-water mark in cents, used for drawdown and risk. */
  equityPeak?: Money
  /** Equity at the start of the trading day, used to normalize realized losses. */
  dayStartEquity?: Money
  /** Cumulative fees paid today in cents (observability only). */
  feesPaidDay?: Money
}
export type BehaviorStage =
  | 'normal'
  | 'adding'
  | 'hopeless'
  | 'capitulation'
  | 'reenter'
  | 'margin_call'
  | 'redemption'
  | 'retreat'
export type StateChangeReason =
  | 'return'
  | 'volatility'
  | 'news'
  | 'social'
  | 'pnl'
  | 'decay'
  | 'intervention'
  | 'mtm'
export interface AgentProfile {
  agentId: string
  name: string
  role: AgentRole
  cohort: Cohort
  llmEligible: boolean
  paramsVersion: string
  traits: Traits
  infoPolicy: Record<InfoChannel, number>
  initialCash: Money
}
export interface AgentState {
  agentId: string
  states: States
  beliefs: Beliefs
  portfolio: Portfolio
  memory: MemoryDigest
  lastTrade?: { tickIndex: TickIndex; side: 'buy' | 'sell' }
  lastChange?: { tickIndex: TickIndex; reason: StateChangeReason; detail: string }
  /** Discrete behavioral lifecycle state. Absent means normal. */
  behaviorStage?: BehaviorStage
  /** EWMA of directional credibility in [0.1, 1]; drives social influence. */
  socialCredibility?: number
  /** Mutual-fund redemption pressure in [0, 1]; persists across days. */
  redemptionPressure?: number
}
export interface Agent {
  profile: AgentProfile
  state: AgentState
}

export interface NewsView {
  newsId: string
  title: string
  summary: string
  tone: number | null
  salience: number | null
  availableAt: Instant
  sourceName: string
  credibility?: number
  untrusted: true
  audience?: Audience
}
/**
 * Derived readings for the non-price channels, normalised to [-1, 1].
 * null means "the record exists but does not carry the field" — that is not a
 * neutral zero, and agents must not trade on an unreadable channel.
 */
export interface ChannelSignals {
  moneyflow: number | null
  fundamentals: number | null
  orderflow: number | null
}
export interface InformationPacket {
  packetId: string
  hash: string
  asOf: Instant
  tickIndex: TickIndex
  agentId: string
  role: AgentRole
  cohort: Cohort
  market: {
    last: Price
    ret1: number
    ret5: number
    vol20: number
    volume: number
    limitState: 'none' | 'up' | 'down'
    iopv?: Price
    premium?: number
  }
  news: NewsView[]
  social?: SocialDigest
  fundFlow?: FundFlow
  holdings?: HoldingProxy
  signals: ChannelSignals
  channelWeights: Record<InfoChannel, number>
  private: {
    cash: Money
    positions: PositionLot[]
    pnlDay: Money
    costBasis: Price
    memoryDigest: MemoryDigest
    traits: Traits
    states: States
    beliefs: Beliefs
  }
  flags: { missingChannels: InfoChannel[]; truncated: boolean; packetInjected: boolean; newsUnscored: number }
}

export interface OrderIntent {
  orderId: string
  agentId: string
  tickIndex: TickIndex
  symbol: string
  side: 'buy' | 'sell'
  qty: Shares
  type: 'limit' | 'market' | 'auction'
  limitPrice?: Price
  tif: 'tick' | 'day'
  conviction: number
  decisionId: string
}
export interface FeeBreakdown {
  commission: Money
  stampTax: Money
  transferFee: Money
  total: Money
}
export interface Fill {
  fillId: string
  orderId: string
  agentId: string
  tickIndex: TickIndex
  symbol: string
  side: 'buy' | 'sell'
  qty: Shares
  price: Price
  notional: Money
  fees: FeeBreakdown
  liquidity: 'taker' | 'maker' | 'auction'
  remainingQty: Shares
  realizedPnl?: Money
}
export type RejectionCode =
  | 't_plus_one'
  | 'price_limit'
  | 'lot_size'
  | 'insufficient_cash'
  | 'insufficient_position'
  | 'risk_limit'
  | 'no_liquidity'
  | 'invalid_order'
export interface Rejection {
  orderId: string
  code: RejectionCode
  detail: string
}
export interface DecisionRecord {
  decisionId: string
  agentId: string
  tickIndex: TickIndex
  action: 'buy' | 'sell' | 'hold'
  qty: Shares
  reason: string
  confidence: number
  factors: string[]
  packetHash?: string
  llm?: { model: string; cacheKey: string; degraded: boolean; latencyMs?: number }
  orderIds: string[]
  stateBefore?: States
  stateAfter?: States
  /** Signed score components behind the chosen action; used by explainability panels. */
  contributions?: Record<string, number>
  /** Intended action before hard constraints (e.g. T+1) were applied. */
  intentAction?: 'buy' | 'sell' | 'hold'
  intentQty?: Shares
  /** Hard constraints that changed the intended order (t1-locked, insufficient-cash, ...). */
  constraints?: string[]
  /** Behavioral lifecycle stage at decision time. */
  behaviorStage?: BehaviorStage
}
export interface MarketTick {
  tickIndex: TickIndex
  session: Session
  asOf: Instant
  symbol: string
  open: Price
  high: Price
  low: Price
  last: Price
  volume: Shares
  amount: Money
  netImbalance: number
  spread: Price
  depthTop: Shares
  limitState: 'none' | 'up' | 'down'
  sealedVolume?: Shares
  iopv?: Price
  premium?: number
  participants: number
}
export interface ProcessMetrics {
  turnoverRate: number
  volatility: number
  limitUpCount: number
  volumeVolatilityCorr: number
  orderFlowAutocorr: number
  dispositionEffect: number
  herdingIndex: number
  sentimentDispersion: number
  /** Share of agents that submitted a non-hold decision on an average tick. */
  participationRate?: number
  /** 4*p*(1-p) over directional sentiment, 0 = consensus, 1 = perfectly split. */
  polarization?: number
  /** Maximum observed multi-hop contagion depth. */
  cascadeDepth?: number
  /** Number of forced margin liquidations. */
  forcedLiquidationCount?: number
  /** Share of sells whose realized PnL was within +/-1% of notional (round-trip exits). */
  roundTripSellShare?: number
}

export type EngineEvent = {
  seq: number
  branchId: BranchId
  tickIndex: TickIndex
  at: Instant
  session: Session
} & (
  | { type: 'tick'; market: MarketTick }
  | { type: 'packet'; agentId: string; packetHash: string; missing: InfoChannel[] }
  | { type: 'state_delta'; agentId: string; delta: Partial<States>; cause: StateChangeReason; detail: string }
  | { type: 'decision'; agentId: string; decision: DecisionRecord }
  | { type: 'order_intent'; intent: OrderIntent }
  | { type: 'order_rejected'; rejection: Rejection }
  | { type: 'fill'; fill: Fill }
  | { type: 'limit_touch'; symbol: string; side: 'up' | 'down'; sealedVolume: Shares }
  | { type: 'limit_break'; symbol: string; side: 'up' | 'down'; sealedVolume: Shares; priceAdjustment: number }
  | { type: 'seal_fill'; fill: Fill; queuePosition: number }
  | { type: 'news'; news: NewsView; audience: Audience }
  | { type: 'intervention'; intervention: Intervention }
  | { type: 'llm_degraded'; agentId: string; cacheKey: string; reason: string }
  | {
      type: 'social_contagion'
      paths: Array<{ source: string; target: string; side: 'buy' | 'sell'; weight: number; follow: number; root?: string; depth?: number; via?: string }>
    }
  | {
      type: 'margin_call'
      agentId: string
      qty: Shares
      price: Price
      debt: Money
      equity: Money
      ratio: number
    }
  | {
      type: 'group_state'
      sentimentTemperature: number
      dispersion: number
      herdingIndex: number
      fragility: number
      /** Group metrics v2; absent in events written before psy-2026.02. */
      polarization?: number
      participation?: number
      cascadeDepth?: number
    }
  | { type: 'checkpoint'; checkpointId: string; stateHash: string }
  | { type: 'process_metric'; metrics: ProcessMetrics }
  | { type: 'close'; market: MarketTick; dailyReturn: number }
  | { type: 'forecast'; forecast: Forecast }
)

export interface Intervention {
  interventionId: string
  at: TickIndex
  kind: 'news' | 'sentiment'
  audience: Audience
  payload: {
    headline?: string
    tone?: number
    salience?: number
    temperature?: number
  }
}
export interface ScenarioOptions {
  socialGraph: boolean
  contagion: boolean
  sentimentTemperature: number
  closingAuction: boolean
  arbT0: boolean
  maxAgents: number
}
export interface Scenario {
  scenarioId: string
  tradingDay: TradingDay
  snapshotId: string
  seed: number
  tickMinutes: 1 | 5
  agentTemplateId: string
  interventions: Intervention[]
  options: ScenarioOptions
}
export interface Checkpoint {
  checkpointId: string
  branchId: BranchId
  tickIndex: TickIndex
  asOf: Instant
  stateHash: string
  agents: Agent[]
  market: MarketTick
  queue: OrderIntent[]
  eventSeq: number
  llmCacheDigest: string
  processMetrics: ProcessMetrics
  priceHistory?: number[]
  socialSignals?: Record<string, { peerBuy: number; peerSell: number; paths?: Array<{ source: string; target: string; side: 'buy' | 'sell'; weight: number; follow: number; root?: string; depth?: number; via?: string }> }>
  lastCohortFlow?: Record<string, { buy: number; sell: number }>
  averageSealed?: number
  basketPrices?: Record<string, number>
  basketNav?: number
  basketIndex?: number
  /** Day orders that could not be filled last tick and remain queued. */
  pendingOrders?: OrderIntent[]
  /** Deepest social cascade observed so far in this branch. */
  maxCascadeDepth?: number
}
export interface Branch {
  branchId: BranchId
  runId: RunId
  parentBranchId?: BranchId
  forkCheckpointId?: string
  createdAtTick: TickIndex
  trigger: 'baseline' | 'news' | 'sentiment' | 'rollback'
  label: string
  scored: boolean
}
export interface Forecast {
  forecastId: string
  runId: RunId
  branchId: BranchId
  horizon: 1 | 5
  asOf: Instant
  daily: {
    pUp: number
    pDown: number
    pFlat: number
    flatBand: number
    quantiles: { p10: number; p50: number; p90: number }
    /**
     * Sorted returns the quantiles were read off. One entry when the forecast is a
     * point estimate, which `sampled` then reports as false.
     */
    samples: number[]
    /** Paths behind the band: resampled sessions, or runs when nothing was resampled. */
    iterations: number
    sampled: boolean
    intervalWidth: number
    medianReturn: number
  }
  fiveDay?: {
    p10: number
    p50: number
    p90: number
    samples: number[]
    intervalWidth: number
    medianReturn: number
    sampled: boolean
  }
  seeds: number[]
  llmReusedAcrossSeeds: boolean
  model: { engineVersion: string; paramsVersion: string; llmModel?: string }
}
export interface CalibrationBin {
  lower: number
  upper: number
  count: number
  predicted: number
  observed: number
}
export interface Score {
  scoreId: string
  forecastId: string
  scored: boolean
  blockedReason?: 'counterfactual' | 'leakage_risk' | 'missing_truth'
  realized?: { returnT: number; return5d?: number }
  direction: { hit: boolean; predicted: 'up' | 'down' | 'flat' }
  brier: { multiclass: number; binary: number }
  calibration: { bins: CalibrationBin[]; ece: number }
  baselines: Array<{ name: 'random' | 'hist_freq' | 'persistence'; brier: number; hitRate: number }>
  process: ProcessMetrics
  processDistorted?: boolean
  /**
   * Emitted only when `processDistorted` is true. `baselineVolatility` is the engine's estimate
   * from the snapshot's historical bars, which is not any run's realized volatility — consumers
   * must read the ratio here instead of reconstructing it from the metrics they can see.
   */
  processDistortion?: ProcessDistortion
}
export interface ProcessDistortion {
  reason: 'limitUpCount' | 'volatilityRatio'
  limitUpCount: number
  volatilityRatio?: number
  baselineVolatility?: number
  thresholds: { limitUpCountMax: number; volatilityRatioMin: number; volatilityRatioMax: number }
}
export interface RunResult {
  runId: RunId
  scenario: Scenario
  branch: Branch
  events: EngineEvent[]
  agents: Agent[]
  priorClose: Price
  finalMarket: MarketTick
  forecast: Forecast
  score?: Score
  stateHash: string
  eventLogHash: string
  checkpoints: Checkpoint[]
  processMetrics: ProcessMetrics
  llmMetrics?: LlmMetrics
}

export interface LlmDecisionRequest {
  agentId: string
  role: AgentRole
  packet: InformationPacket
  promptHash: string
  model?: string
  prompt?: { system: string; user: string; templateHash: string }
}
export interface LlmTokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
}
export interface LlmDecisionResponse {
  action: 'buy' | 'sell' | 'hold'
  qty: number
  limitPrice?: number
  reason: string
  confidence: number
  emotion?: Partial<States>
  beliefUpdate?: Partial<Beliefs>
  usage?: LlmTokenUsage
}
export interface LlmMetrics {
  calls: number
  cacheHits: number
  degraded: number
  inputTokens: number
  outputTokens: number
}
export interface LlmClient {
  readonly model?: string
  decide(request: LlmDecisionRequest, signal?: AbortSignal): Promise<LlmDecisionResponse>
}
