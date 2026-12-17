import type {
  AgentRole,
  Branch,
  DataCategory,
  DecisionRecord,
  Forecast,
  Instant,
  MarketTick,
  ProcessMetrics,
  ReadinessReport,
  Score,
  Session,
  States,
  StructuralParameters,
  TradingDay,
} from './types.ts'

export interface ApiError {
  code: string
  message: string
  detail?: unknown
}
export interface ApiEnvelope<T> {
  ok: boolean
  data?: T
  error?: ApiError
}
export interface RunRequest {
  date?: TradingDay | 'next'
  mode?: 'replay' | 'live'
  tickMinutes?: 1 | 5
  seed?: number
  agentCount?: number
  socialGraph?: boolean
  contagion?: boolean
  arbitrage?: boolean
  background?: boolean
  waitMs?: number
  confirmReadiness?: boolean
}
export interface RunStatus {
  runId: string
  date: TradingDay
  status: 'running' | 'paused' | 'done' | 'failed' | 'cancelled'
  tick: number
  progress: number
  branchId: string
  error?: ApiError
  recovered?: boolean
}
export interface AgentSummary {
  agentId: string
  name: string
  role: AgentRole
  cohort: string
  cash: number
  positionQty: number
  pnlDay: number
  states: States
  lastReason?: string
}
export interface CohortFlow {
  cohort: string
  netBuy: number
  buyVolume: number
  sellVolume: number
  agentCount: number
}
export interface BranchView extends Branch {
  active: boolean
}
export interface StateView {
  runId: string
  branchId: string
  tick: number
  session: Session
  date: TradingDay
  market: MarketTick
  /** DS-8 S2 synthetic futures reference state. */
  basis?: import('./types.ts').BasisState
  futures?: MarketTick
  agents: AgentSummary[]
  flows: CohortFlow[]
  news: Array<{ newsId: string; title: string; tone: number | null; availableAt: string; audience?: string; publishedAt?: string; sourceName?: string; sourceMark?: string; toneDerived?: boolean }>
  readiness: ReadinessReport
  forecast?: Forecast
  score?: Score
  branches: BranchView[]
  processMetrics: ProcessMetrics
  /** DS-7: effective structural parameters at the selected tick. */
  structural?: StructuralParameters
  missing: DataCategory[]
  social?: SocialView
  basket?: BasketView
}
export interface BasketConstituentView {
  symbol: string
  weight: number
  price: number
}
export interface BasketView {
  nav: number
  premium: number
  indexLevel: number
  baseLevel: number
  constituents: BasketConstituentView[]
  source: 'proxy' | 'real' | 'simulated'
  fallback: boolean
}
export interface SocialPathView {
  source: string
  target: string
  side: 'buy' | 'sell'
  weight: number
  follow: number
  tick: number
  root?: string
  depth?: number
  via?: string
}
export interface SocialView {
  enabled: boolean
  contagion: boolean
  paths: SocialPathView[]
  cascade: number
  maxDepth?: number
  roots?: Array<{ agentId: string; share: number }>
  depthHistogram?: Array<{ depth: number; count: number }>
}
export interface PanelConfig {
  panelUrl: string
  expiresAt: string
  runId?: string
}
export type SseEventType =
  | 'state'
  | 'tick'
  | 'decision'
  | 'fill'
  | 'forecast'
  | 'score'
  | 'error'
  | 'done'
  | 'paused'
export interface SseEvent<T = unknown> {
  type: SseEventType
  runId: string
  branchId: string
  tick: number
  at: string
  payload: T
}
export interface InjectionRequest {
  runId: string
  atTick?: number | string
  title?: string
  body?: string
  tone?: number
  audience?: 'all' | 'retail' | 'institution' | 'northbound'
  temperature?: number
  /** DS-7: structural parameter intervention. */
  parameter?: keyof StructuralParameters
  value?: number
}
export interface InjectionResult {
  runId: string
  branch: Branch
  affectedAgents: number
  baselinePreserved: true
  scored: false
}
export interface FactorLaneView {
  runId: string
  date: TradingDay
  sourceMark: 'real' | 'proxy' | 'simulated'
  points: Array<{
    tick: number
    at: string
    etfReturn: number
    lanes: Array<{
      laneId: 'large_value' | 'large_growth' | 'mid_small' | 'residual'
      exposure: number
      flowCents: number
      returnTick: number
      returnToday: number
      calibration: { sourceMark: 'real' | 'proxy' | 'simulated'; asOf: string | null; beta: number; residualVol: number }
    }>
  }>
}

export interface ScoreView {
  score: Score
  caveats: string[]
}
export interface AuditView {
  runId: string
  branchId: string
  snapshot: {
    snapshotId: string
    schemaVersion: string
    datasetVersion: string
    replayDate: TradingDay
    baselineAsOf: Instant
    scoringAllowed: boolean
    synthetic: boolean
  }
  infoWindow: { from: Instant | null; to: Instant }
  rejectedFutureRecords: number
  newestAvailableAt: Instant | null
  llm: {
    cacheSize: number
    cacheDigest: string
    calls: number
    cacheHits: number
    degraded: number
    inputTokens: number
    outputTokens: number
    analysisCalls?: number
    analysisCacheHits?: number
    analysisDegraded?: number
  }
  eventLogHash: string
  stateHash: string
  generatedAt: string
}
export interface LeakageProbeResult {
  /** Scored days only: truth days inside the flat band are excluded (see `excludedFlatDays`). */
  days: number
  hits: number
  hitRate: number
  /**
   * One-sided upper-tail p-value under H0 `p = 0.5` — the statistic the verdict
   * and `minimumDetectableHitRate` use (T0.1). Below `minimumDaysForVerdict` a
   * non-significant result is `insufficient-evidence`, never `low-risk`.
   */
  pValue: number
  ci: [number, number]
  conclusion: 'low-risk' | 'leakage-risk' | 'insufficient-evidence'
  details: Array<{ date: TradingDay; guess: 'up' | 'down'; truth: 'up' | 'down'; hit: boolean }>
  /** Design floor: smallest hit rate clearing alpha at this n. 1 means even a perfect record could not. */
  minimumDetectableHitRate?: number
  /** The same floor in hits; absent when even a perfect record cannot clear alpha. */
  minimumDetectableHits?: number
  /** Scored days required before `low-risk` is allowed at all (policy floor, T0.1). */
  minimumDaysForVerdict?: number
  /** Truth days excluded because the realized move was inside the flat band (not misses). */
  excludedFlatDays?: number
  /** Truth days presented before flat exclusion (`days + excludedFlatDays`). */
  observedDays?: number
  /** Two-sided p-value, kept for callers that want it; the verdict does not use it. */
  pValueTwoSided?: number
}
export interface HealthView {
  ok: boolean
  version: string
  snapshotRoot: string
  panelOrigin: string
  activeRuns: number
  lastError?: string
}
export interface SeriesPoint {
  tick: number
  at: string
  last: number
  volume: number
  limitState: 'none' | 'up' | 'down'
  fear: number
  greed: number
  dispersion: number
}
export interface DecisionView {
  seq: number
  tick: number
  at: string
  agentId: string
  name: string
  role: string
  action: 'buy' | 'sell' | 'hold'
  qty: number
  reason: string
  confidence: number
  factors: string[]
  packetHash?: string
  llm?: { model: string; degraded: boolean }
  analysis?: DecisionRecord['analysis']
  filled?: boolean
  contributions?: Record<string, number>
  intentAction?: 'buy' | 'sell' | 'hold'
  intentQty?: number
  constraints?: string[]
  behaviorStage?: string
}

export interface BatchRequest {
  days?: number
  seed?: number
  agentCount?: number
  socialGraph?: boolean
  arbitrage?: boolean
}
export interface BatchDayView {
  date: TradingDay
  split: 'train' | 'validation' | 'test'
  scored: boolean
  predicted: 'up' | 'down' | 'flat' | 'none'
  realizedReturn: number | null
  /** Realized T..T+4 truth; null when the following four sessions are not in the batch. */
  realizedFiveDayReturn?: number | null
  hit: boolean | null
  brier: number | null
  ece: number | null
  blockedReason: string | null
}
export interface BatchView {
  generatedAt: string
  elapsedMs: number
  snapshotCount: number
  days: BatchDayView[]
  split: { train: TradingDay[]; validation: TradingDay[]; test: TradingDay[] }
  aggregate: {
    scoredDays: number
    hitRate: number | null
    meanBrier: number | null
    meanEce: number | null
    bySplit: Record<'train' | 'validation' | 'test', { days: number; hitRate: number | null; meanBrier: number | null }>
    pooledEce?: number | null
    calibrationBins?: Array<{ lower: number; upper: number; count: number; predicted: number; observed: number }>
  }
  fiveDay?: { p10: number; p50: number; p90: number; samples: number[]; truth?: number }
}

export interface ContagionSideView {
  runId: string
  last: number
  returnT: number
  volume: number
  avgFear: number
  avgGreed: number
  cascade: number
}
export interface ContagionCompareView {
  baseline: ContagionSideView
  counterfactual: ContagionSideView
  delta: { returnT: number; volume: number; avgFear: number; cascade: number }
}

export interface Rolling5View {
  generatedAt: string
  dates: TradingDay[]
  fiveDay: { p10: number; p50: number; p90: number; samples: number[] }
  truth: number | null
  chains: Array<{ seed: number; dailyReturns: number[]; cumulativeReturns: number[] }>
  dailyForecasts: Array<{ date: TradingDay; pUp: number; pDown: number; pFlat: number }>
}

export interface ReviewView {
  runId: string
  branchId: string
  date: TradingDay
  paragraphs: string[]
  disclaimer: string
  stats: {
    news: number
    avgFear: number
    avgGreed: number
    cascade: number
    fills: number
    topCohort: string | null
    topDecision: string | null
  }
}
