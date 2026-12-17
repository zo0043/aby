import type {
  ApiEnvelope,
  AuditView,
  BatchRequest,
  BatchView,
  ContagionCompareView,
  ReadinessReport,
  DecisionView,
  FactorLaneView,
  InjectionRequest,
  InjectionResult,
  ReviewView,
  RunRequest,
  RunStatus,
  ScoreView,
  SeriesPoint,
  StateView,
} from '@aby/contracts'
export type { FactorLaneView } from '@aby/contracts'

const TOKEN_KEY = 'aby-sandbox-token'
let token = ''

/**
 * Reverse-proxy base prefix. When the panel is served under a sub-path
 * (e.g. nginx location /aby-panel/ → loopback panel server), root-relative
 * `/api/...` fetches would hit the outer app instead of the panel. Detection
 * is runtime-based so the loopback/dev deployment keeps the stock behavior.
 */
const BASE_PREFIX = location.pathname.startsWith('/aby-panel/') ? '/aby-panel' : ''

export function apiUrl(path: string): string {
  return BASE_PREFIX + path
}

/** Read the panel token; a `#token=` fragment is accepted once for noopener full-screen windows. */
function readToken(): void {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''))
  const fromHash = hash.get('token')
  token = sessionStorage.getItem(TOKEN_KEY) ?? ''
  if (fromHash) {
    if (!token) {
      token = fromHash
      sessionStorage.setItem(TOKEN_KEY, token)
    }
    // Always strip the fragment, even when sessionStorage already held a token.
    history.replaceState({}, '', `${location.pathname}${location.search}`)
    return
  }
  if (token) return
  const params = new URLSearchParams(location.search)
  const fromQuery = params.get('token')
  if (!fromQuery) return
  token = fromQuery
  sessionStorage.setItem(TOKEN_KEY, token)
  params.delete('token')
  const query = params.toString()
  history.replaceState({}, '', `${location.pathname}${query ? `?${query}` : ''}`)
}

readToken()

export class PanelApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
    this.name = 'PanelApiError'
  }
}

export function isExpiredSession(error: unknown): boolean {
  return error instanceof PanelApiError && error.status === 401
}

export function sessionHeaders(): Record<string, string> {
  return { 'x-sandbox-request': '1', ...(token ? { 'x-sandbox-token': token } : {}) }
}

export function hasToken(): boolean {
  return Boolean(token)
}

export async function bootstrap(): Promise<void> {
  readToken()
  const params = new URLSearchParams(location.search)
  const ticket = params.get('ticket')
  if (ticket) {
    const response = await fetch(apiUrl('/api/session'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sandbox-request': '1' },
      body: JSON.stringify({ ticket }),
    })
    const payload = await response.json() as ApiEnvelope<{ token: string }>
    if (!payload.ok || !payload.data?.token) throw new PanelApiError(payload.error?.message ?? 'ticket 兑换失败', response.status, payload.error?.code)
    token = payload.data.token
    sessionStorage.setItem(TOKEN_KEY, token)
    params.delete('ticket')
    const query = params.toString()
    history.replaceState({}, '', `${location.pathname}${query ? `?${query}` : ''}`)
  }
  if (!token) throw new PanelApiError('缺少面板会话，请从 /sandbox 命令或侧栏重新打开', 401, 'session-missing')
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(apiUrl(path), {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      'x-sandbox-request': '1',
      ...(token ? { 'x-sandbox-token': token } : {}),
      ...(options.headers ?? {}),
    },
  })
  let payload: ApiEnvelope<T> | undefined
  try {
    payload = await response.json() as ApiEnvelope<T>
  } catch {
    payload = undefined
  }
  if (!response.ok || !payload?.ok) {
    throw new PanelApiError(payload?.error?.message ?? `请求失败 ${response.status}`, response.status, payload?.error?.code)
  }
  return payload.data as T
}


// ── P2-1 意图反演（pattern library + 分层资金对照）──────────────────────
export interface IntentEvidence { dataset: string; field: string; value: number; note: string }
export interface IntentPattern { name: string; strength: number; grade: 'inferable' | 'hypothesis'; evidence: IntentEvidence[] }
export interface IntentLayer {
  role: string
  netFlowReal: number | null
  netFlowSim: number
  directionReal: 'in' | 'out' | 'flat' | 'unknown'
  directionSim: 'in' | 'out' | 'flat'
  agreement: boolean | null
  mappingConfidence?: number
  mappedShare?: { bucket: string; value: number; ci: [number, number] }
}
export interface CohortMappingView {
  date: string
  method: 'M0_assertion' | 'M1_diagonal' | 'M2_unmixing'
  windowDays: number
  matrix: Array<{
    cohort: string
    shares: Array<{ bucket: string; value: number; ci: [number, number]; confidence: 'high' | 'medium' | 'low' }>
    columnNote: string | null
  }>
  conditionNumber: number
  diagnostics: {
    identityErrorMax: number | null
    lodoMape: number | null
    residualByBucket: Array<{ bucket: string; mape: number | null }>
    seedSpread: number | null
    scaleRatioMedian: number | null
    zeroSimulationDays: number
    nullFlowDays: number
  }
  grade: 'estimation' | 'assertion'
  note: string
  unknowable: string[]
}
export interface IntentView {
  runId: string
  date: string
  patterns: IntentPattern[]
  layers: IntentLayer[]
  cohortMapping?: CohortMappingView
  fit: { note: string }
  unknowable: string[]
}
export interface FlowSeriesPoint { tick: number; at: string; cohort: string; netBuy: number; buyVolume: number; sellVolume: number }


// ── P2-2 盘前情景预测 ────────────────────────────────────────────────
export interface PreopenScenario {
  id: 'A' | 'B' | 'C'
  label: string
  probability: number
  openRange: [number, number]
  pathBand: { p10: number; p50: number; p90: number }
  triggers: string[]
  narrative: string
}
export interface PreopenForecastView {
  runId: string
  date: string
  model: { pUp: number; pDown: number; pFlat: number; quantiles: { p10: number; p50: number; p90: number }; iterations: number | null }
  scenarios: PreopenScenario[]
  caveats: string[]
}

// ── P2-3 复盘归因差距板 ──────────────────────────────────────────────
export interface ReviewGapView {
  runId: string
  date: string
  scored: boolean
  blockedReason?: string
  realized: number | null
  direction: { predicted: string | null; hit: boolean | null }
  magnitudeError: number | null
  path: { inBand: number; outBand: number; bandCoverage: number | null }
  quantiles: { p10: number; p50: number; p90: number } | null
  /** DS-1: distributional path score (null on pre-DS-1 runs). */
  pathScore?: {
    crps: number | null
    normalizedCrps: number | null
    coverage: number | null
    ticksScored: number
    ticksTotal: number
    pathsUsed: number
    lowVariation: boolean
  } | null
  /** DS-1: per-tick predictive band for the gap board chart. */
  bandSeries?: Array<{ tick: number; p10: number; p50: number; p90: number }>
  realizedTicks: Array<{ tick: number; at: string; return: number | null; volume: number }>
  attribution: {
    layers: IntentLayer[]
    news: Array<{ title: string; tone: number | null; availableAt: string }>
    processDistorted: boolean
    volatility: number | null
  }
  caveats: string[]
}
export const api = {
  config: () => request<{ dates: string[]; version: string; origin: string; readiness?: ReadinessReport }>('/api/config'),
  runs: () => request<RunStatus[]>('/api/runs'),
  start: (input: RunRequest) => request<RunStatus>('/api/runs', { method: 'POST', body: JSON.stringify(input) }),
  state: (runId: string, branch = 'baseline', tick?: number) => request<StateView>(`/api/runs/${encodeURIComponent(runId)}/state?branch=${encodeURIComponent(branch)}${tick === undefined ? '' : `&tick=${tick}`}`),
  series: (runId: string, branch = 'baseline') => request<SeriesPoint[]>(`/api/runs/${encodeURIComponent(runId)}/series?branch=${encodeURIComponent(branch)}`),
  decisions: (runId: string, branch = 'baseline', limit = 60) => request<DecisionView[]>(`/api/runs/${encodeURIComponent(runId)}/decisions?branch=${encodeURIComponent(branch)}&limit=${limit}`),
  score: (runId: string, branch = 'baseline') => request<ScoreView>(`/api/runs/${encodeURIComponent(runId)}/score?branch=${encodeURIComponent(branch)}`),
  audit: (runId: string, branch = 'baseline') => request<AuditView>(`/api/runs/${encodeURIComponent(runId)}/audit?branch=${encodeURIComponent(branch)}`),
  review: (runId: string, branch = 'baseline') => request<ReviewView>(`/api/runs/${encodeURIComponent(runId)}/review?branch=${encodeURIComponent(branch)}`),
  inject: (runId: string, input: InjectionRequest) => request<InjectionResult>(`/api/runs/${encodeURIComponent(runId)}/inject`, { method: 'POST', body: JSON.stringify(input) }),
  sentiment: (runId: string, input: InjectionRequest) => request<InjectionResult>(`/api/runs/${encodeURIComponent(runId)}/sentiment`, { method: 'POST', body: JSON.stringify(input) }),
  parameters: (runId: string, input: InjectionRequest) => request<InjectionResult>(`/api/runs/${encodeURIComponent(runId)}/parameters`, { method: 'POST', body: JSON.stringify(input) }),
  deleteBranch: (runId: string, branchId: string) => request<boolean>(`/api/runs/${encodeURIComponent(runId)}/branches/${encodeURIComponent(branchId)}`, { method: 'DELETE' }),
  resumeRun,
  cancelRun,
  contagionAb,
  runBatch,
  getBatch,
  intent: (runId: string, branch = 'baseline') => request<IntentView>(`/api/runs/${encodeURIComponent(runId)}/intent?branch=${encodeURIComponent(branch)}`),
  preopen: (runId: string) => request<PreopenForecastView>(`/api/runs/${encodeURIComponent(runId)}/preopen`),
  reviewGap: (runId: string, branch = 'baseline') => request<ReviewGapView>(`/api/runs/${encodeURIComponent(runId)}/review-gap?branch=${encodeURIComponent(branch)}`),
  beliefCurve: (runId: string, branch = 'baseline') => request<{ runId: string; date: string; frozenAt: string; snapshots: Array<{ tick: number; at: string; sessionSoFar: { realized: number; remaining: { pUp: number; pDown: number; pFlat: number; quantiles: { p10: number; p50: number; p90: number }; samples: number[]; flatBand: number; iterations: number }; close: { pUp: number; pDown: number; pFlat: number; quantiles: { p10: number; p50: number; p90: number }; samples: number[]; flatBand: number; iterations: number } }; provenance: 'model-internal-trajectory' }> }>(`/api/runs/${encodeURIComponent(runId)}/belief-curve?branch=${encodeURIComponent(branch)}`),
  impact: (date?: string) => request<{ date: string; coefficient: number; estimate: { lambda: number; intercept: number; r2: number; bars: number; volumePriceCorr: number; method: string } | null; default: number }>(`/api/impact${date ? `?date=${encodeURIComponent(date)}` : ''}`),
  flowSeries: (runId: string, branch = 'baseline') => request<FlowSeriesPoint[]>(`/api/runs/${encodeURIComponent(runId)}/flow-series?branch=${encodeURIComponent(branch)}`),
  factorLanes: (runId: string, branch = 'baseline') => request<FactorLaneView>(`/api/runs/${encodeURIComponent(runId)}/factor-lanes?branch=${encodeURIComponent(branch)}`),
  eventsUrl: (runId: string, branch = 'baseline') => apiUrl(`/api/runs/${encodeURIComponent(runId)}/events?branch=${encodeURIComponent(branch)}`),
}

/** Resume a failed/running run from its latest checkpoint (host rebuilds the record). */
export function resumeRun(runId: string): Promise<RunStatus> {
  return request<RunStatus>(`/api/runs/${encodeURIComponent(runId)}/resume`, { method: 'POST' })
}

/** Abort an active run; host returns `{cancelled:false}` when it already finished. */
export function cancelRun(runId: string): Promise<{ cancelled: boolean }> {
  return request<{ cancelled: boolean }>(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' })
}

/** Re-run the same day with the social graph disabled and diff against the baseline. */
export function contagionAb(runId: string): Promise<ContagionCompareView> {
  return request<ContagionCompareView>(`/api/runs/${encodeURIComponent(runId)}/contagion-ab`, { method: 'POST' })
}

/** Synchronous 20-day replay; the host may take seconds and caches the response. */
export function runBatch(input: BatchRequest = {}): Promise<BatchView> {
  return request<BatchView>('/api/batch', { method: 'POST', body: JSON.stringify(input) })
}

/** Cached batch view; rejects with a 404 PanelApiError when no batch has run yet. */
export function getBatch(): Promise<BatchView> {
  return request<BatchView>('/api/batch')
}
