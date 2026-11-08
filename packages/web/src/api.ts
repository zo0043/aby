import type {
  ApiEnvelope,
  AuditView,
  BatchRequest,
  BatchView,
  ContagionCompareView,
  ReadinessReport,
  DecisionView,
  InjectionRequest,
  InjectionResult,
  ReviewView,
  RunRequest,
  RunStatus,
  ScoreView,
  SeriesPoint,
  StateView,
} from '@aby/contracts'

const TOKEN_KEY = 'aby-sandbox-token'
let token = ''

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
    const response = await fetch('/api/session', {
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
  const response = await fetch(path, {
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
  deleteBranch: (runId: string, branchId: string) => request<boolean>(`/api/runs/${encodeURIComponent(runId)}/branches/${encodeURIComponent(branchId)}`, { method: 'DELETE' }),
  resumeRun,
  cancelRun,
  contagionAb,
  runBatch,
  getBatch,
  eventsUrl: (runId: string, branch = 'baseline') => `/api/runs/${encodeURIComponent(runId)}/events?branch=${encodeURIComponent(branch)}`,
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
