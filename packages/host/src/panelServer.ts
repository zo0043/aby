import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import type { InjectionRequest, RunRequest } from '@aby/contracts'
import { SandboxRuntime, RuntimeError } from './runtime.ts'
import type { SandboxScheduler } from './scheduler.ts'
import { SseHub, type SseHubOptions } from './sse.ts'

export interface PanelConfig {
  bind?: string
  port?: number
  ticketTtlMs?: number
  staticDir?: string
  /** URL prefix the dist was built with (e.g. '/aby-panel/'); stripped on every request. */
  basePath?: string
  sse?: SseHubOptions
  scheduler?: SandboxScheduler
  /** Clock used by `/api/health` staleness math; injectable so tests are not wall-clock bound. */
  now?: () => Date
}

/**
 * A snapshot is stale once the newest available replay day's session close (`<date>T15:00+08:00`)
 * is older than this many hours. 72h = one weekend plus a holiday Monday, so a long weekend does
 * not raise a false alarm while a genuinely dead loop (no fresh data) is caught within three days.
 * Documented in docs/ODD.md §5.5 alongside the health contract.
 */
export const STALE_SNAPSHOT_HOURS = 72

/** Market close (Asia/Shanghai) on a replay date; the instant the newest snapshot stops being current. */
const SESSION_CLOSE_UTC_OFFSET = '+08:00'

function snapshotCloseInstant(date: string): number {
  const parsed = Date.parse(`${date}T15:00:00${SESSION_CLOSE_UTC_OFFSET}`)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

export interface HealthReport {
  ok: boolean
  version: string
  /** Legacy field kept for existing callers: recent runs the runtime knows about. */
  activeRuns: number
  /** Machine-readable reasons the loop is not healthy; empty when `ok` is true. */
  reasons: string[]
  lastSnapshotDate: string | null
  lastSnapshotAgeHours: number | null
  lastCycleAt: string | null
  schedulerJobCount: number
  lastRunStatus: string | null
  thresholds: { staleSnapshotHours: number }
}

interface Session {
  expiresAt: number
  ticketId: string
}

export class PanelServer {
  readonly runtime: SandboxRuntime
  readonly events: SseHub
  readonly scheduler?: SandboxScheduler
  private readonly config: Required<Omit<PanelConfig, 'scheduler'>> & { scheduler?: SandboxScheduler }
  private server?: Server
  private readonly tickets = new Map<string, number>()
  private readonly sessions = new Map<string, Session>()
  origin = ''

  constructor(runtime: SandboxRuntime, config: PanelConfig = {}) {
    this.runtime = runtime
    this.config = {
      bind: config.bind ?? '127.0.0.1',
      port: config.port ?? 0,
      ticketTtlMs: config.ticketTtlMs ?? 60_000,
      staticDir: config.staticDir ?? fileURLToPath(new URL('../../web/dist', import.meta.url)),
      /** URL prefix the dist is served under (remote reverse-proxy deployment).
       *  The loopback server ALSO accepts this prefix so one dist works in both
       *  modes — otherwise vite base=/aby-panel/ blank-screens the local panel. */
      basePath: config.basePath ?? '',
      sse: config.sse ?? {},
      scheduler: config.scheduler,
      now: config.now ?? (() => new Date()),
    }
    this.scheduler = config.scheduler
    this.events = new SseHub((runId, branchId) => this.runtime.getState(runId, branchId), this.config.sse)
  }

  async start(): Promise<{ origin: string }> {
    if (this.server) return { origin: this.origin }
    this.server = createServer((req, res) => { void this.handle(req, res) })
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server!.once('error', rejectListen)
      this.server!.listen(this.config.port, this.config.bind, () => {
        this.server!.off('error', rejectListen)
        resolveListen()
      })
    })
    const address = this.server.address()
    if (!address || typeof address === 'string') throw new Error('panel server has no port')
    this.origin = `http://${this.config.bind}:${address.port}`
    return { origin: this.origin }
  }

  issueTicket(): { url: string; ticket: string; expiresAt: string } {
    const ticket = randomBytes(24).toString('hex')
    const expiresAt = Date.now() + this.config.ticketTtlMs
    this.tickets.set(ticket, expiresAt)
    return { url: `${this.origin}/?ticket=${ticket}`, ticket, expiresAt: new Date(expiresAt).toISOString() }
  }

  async close(): Promise<void> {
    this.tickets.clear()
    this.sessions.clear()
    this.events.close()
    if (!this.server) return
    const server = this.server
    this.server = undefined
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose())
      server.closeAllConnections?.()
    })
  }

  /**
   * `/api/health` answers the real delivery question: is the loop alive? The old handler returned
   * `{ok:true}` unconditionally, so it reported green with zero jobs and months-stale data. `ok` is
   * now derived from documented staleness (see STALE_SNAPSHOT_HOURS) plus loop wiring, and every
   * failing condition is spelled out in `reasons` instead of being hidden behind a boolean.
   */
  private healthReport(): HealthReport {
    const now = this.config.now()
    const lastSnapshotDate = [...this.runtime.listSnapshotDates()].sort().at(-1) ?? null
    const closeMs = lastSnapshotDate ? snapshotCloseInstant(lastSnapshotDate) : Number.NaN
    const lastSnapshotAgeHours = Number.isFinite(closeMs)
      ? Math.round(((now.getTime() - closeMs) / 3_600_000) * 10) / 10
      : null

    const jobs = this.scheduler?.list() ?? []
    const schedulerJobCount = jobs.length
    const attemptTimes = jobs
      .map((job) => job.lastAttemptAt)
      .filter((value): value is string => typeof value === 'string')
    const lastCycleAt = attemptTimes.length > 0 ? attemptTimes.sort().at(-1)! : null
    const lastRunStatus = this.runtime.listRuns(1).at(-1)?.status ?? null

    const reasons: string[] = []
    if (!this.scheduler) reasons.push('scheduler-unavailable')
    else if (schedulerJobCount === 0) reasons.push('no-scheduled-jobs')
    if (lastSnapshotDate === null) reasons.push('no-snapshot')
    if (lastSnapshotAgeHours !== null && lastSnapshotAgeHours > STALE_SNAPSHOT_HOURS) {
      reasons.push(`snapshot-stale(${lastSnapshotAgeHours}h>${STALE_SNAPSHOT_HOURS}h)`)
    }
    if (lastRunStatus === 'failed') reasons.push('last-run-failed')

    return {
      ok: reasons.length === 0,
      version: '0.1.0',
      activeRuns: this.runtime.listRuns(100).length,
      reasons,
      lastSnapshotDate,
      lastSnapshotAgeHours,
      lastCycleAt,
      schedulerJobCount,
      lastRunStatus,
      thresholds: { staleSnapshotHours: STALE_SNAPSHOT_HOURS },
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('x-request-id', randomBytes(8).toString('hex'))
    // Strip the deployment base prefix so one dist works loopback AND behind
    // the /aby-panel/ reverse proxy (assets resolve against the same prefix).
    let rawUrl = req.url ?? '/'
    const base = this.config.basePath.replace(/\/+$/, '')
    if (base) {
      if (rawUrl === base) rawUrl = `${base}/`
      else if (rawUrl.startsWith(`${base}/`)) rawUrl = rawUrl.slice(base.length)
    }
    if (base && process.env.ABY_DEBUG) console.log('[panel] strip', req.url, '->', rawUrl)
    try {
      const url = new URL(rawUrl, this.origin || `http://${this.config.bind}`)
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return this.serveIndex(res)
      }
      if (req.method === 'GET' && url.pathname === '/favicon.ico') {
        res.writeHead(204, { 'cache-control': 'public, max-age=86400' })
        res.end()
        return
      }
      if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
        return this.serveStatic(url.pathname, res)
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return json(res, 200, this.healthReport())
      }
      if (req.method === 'POST' && url.pathname === '/api/session') {
        if (!this.hostAllowed(req) || !this.siteAllowed(req) || !this.originAllowed(req, true) || !this.requestHeader(req)) {
          return json(res, 403, { ok: false, error: { code: 'origin-denied', message: 'session exchange requires same-origin browser context' } })
        }
        return this.createSession(req, res)
      }
      // SPA deep link fallback: serve index.html for non-API GET/HEAD requests
      // This allows client-side routing to work (e.g., /runs/abc, /branches/xyz)
      if (!url.pathname.startsWith('/api/') && (req.method === 'GET' || req.method === 'HEAD')) {
        return this.serveIndex(res)
      }
      if (!url.pathname.startsWith('/api/')) {
        return json(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } })
      }
      if (!this.hostAllowed(req) || !this.siteAllowed(req)) {
        return json(res, 403, { ok: false, error: { code: 'origin-denied', message: 'invalid host or fetch site' } })
      }
      if (!this.authorized(req)) {
        return json(res, 401, { ok: false, error: { code: 'unauthorized', message: 'missing or expired session token' } })
      }
      if (req.method !== 'GET' && (!this.originAllowed(req, true) || !this.requestHeader(req))) {
        return json(res, 403, { ok: false, error: { code: 'origin-denied', message: 'invalid origin or missing request header' } })
      }
      return await this.routeApi(req, res, url)
    } catch (error) {
      const runtimeError = error instanceof RuntimeError ? error : undefined
      json(res, runtimeError ? 400 : 500, {
        ok: false,
        error: {
          code: runtimeError?.code ?? 'sandbox/internal',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }

  private async routeApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const path = url.pathname
    if (req.method === 'GET' && path === '/api/config') {
      return json(res, 200, {
        ok: true,
        data: {
          dates: this.runtime.listSnapshotDates(),
          version: '0.1.0',
          origin: this.origin,
          readiness: this.runtime.getReadiness(),
        },
      })
    }
    if (req.method === 'GET' && path === '/api/runs') {
      return json(res, 200, { ok: true, data: this.runtime.listRuns() })
    }
    if (req.method === 'POST' && path === '/api/runs') {
      const body = await readJson<RunRequest>(req)
      const status = await this.runtime.startRun(body)
      return json(res, 200, { ok: true, data: status })
    }
    if (req.method === 'POST' && path === '/api/batch') {
      const body = await readJson<import('@aby/contracts').BatchRequest>(req)
      return json(res, 200, { ok: true, data: await this.runtime.runBatch(body) })
    }
    if (req.method === 'POST' && path === '/api/rolling5') {
      const body = await readJson<{ seed?: number }>(req)
      return json(res, 200, { ok: true, data: await this.runtime.runRolling5(body.seed) })
    }
    if (req.method === 'GET' && path === '/api/batch') {
      const cached = this.runtime.getBatch()
      if (!cached) return json(res, 404, { ok: false, error: { code: 'batch-not-found', message: '尚未运行批量回放' } })
      return json(res, 200, { ok: true, data: cached })
    }
    if (path === '/api/schedules') {
      if (!this.scheduler) return json(res, 404, { ok: false, error: { code: 'scheduler-unavailable', message: '定时任务未启用' } })
      if (req.method === 'GET') return json(res, 200, { ok: true, data: this.scheduler.list() })
      if (req.method === 'POST') {
        const body = await readJson<{ at?: string; date?: string; seed?: number; agentCount?: number; label?: string; refresh?: boolean }>(req)
        if (!body.at) return json(res, 400, { ok: false, error: { code: 'invalid-schedule', message: 'at (HH:MM) required' } })
        return json(res, 200, { ok: true, data: this.scheduler.create({ at: body.at, date: body.date as never, seed: body.seed, agentCount: body.agentCount, label: body.label, refresh: body.refresh }) })
      }
    }
    if (req.method === 'GET' && path === '/api/impact') {
      const date = url.searchParams.get('date') ?? undefined
      return json(res, 200, { ok: true, data: this.runtime.getImpactCalibration(date as never) })
    }
    const scheduleMatch = /^\/api\/schedules\/([^/]+)$/.exec(path)
    if (scheduleMatch) {
      if (!this.scheduler) return json(res, 404, { ok: false, error: { code: 'scheduler-unavailable', message: '定时任务未启用' } })
      const id = scheduleMatch[1]!
      if (req.method === 'DELETE') return json(res, 200, { ok: true, data: { removed: this.scheduler.remove(id) } })
      if (req.method === 'PATCH') {
        const body = await readJson<{ enabled?: boolean; at?: string; date?: string; refresh?: boolean }>(req)
        return json(res, 200, { ok: true, data: this.scheduler.update(id, { enabled: body.enabled, at: body.at, date: body.date as never, refresh: body.refresh }) })
      }
      if (req.method === 'POST') {
        return json(res, 200, { ok: true, data: await this.scheduler.runNow(id) })
      }
    }
    const match = /^\/api\/runs\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path)
    if (!match) return json(res, 404, { ok: false, error: { code: 'not-found', message: 'unknown api route' } })
    const [, runId, action, sub] = match
    if (req.method === 'GET' && action === 'state') {
      const branch = url.searchParams.get('branch') ?? 'baseline'
      const tick = url.searchParams.get('tick') ? Number(url.searchParams.get('tick')) : undefined
      return json(res, 200, { ok: true, data: this.runtime.getState(runId!, branch, tick) })
    }
    if (req.method === 'GET' && action === 'score') {
      const branch = url.searchParams.get('branch') ?? 'baseline'
      return json(res, 200, { ok: true, data: this.runtime.getScore(runId!, branch) })
    }
    if (req.method === 'GET' && action === 'audit') {
      const branch = url.searchParams.get('branch') ?? 'baseline'
      return json(res, 200, { ok: true, data: this.runtime.getAudit(runId!, branch) })
    }
    if (req.method === 'GET' && action === 'review') {
      const branch = url.searchParams.get('branch') ?? 'baseline'
      return json(res, 200, { ok: true, data: this.runtime.getReview(runId!, branch) })
    }
    if (req.method === 'GET' && action === 'series') {
      return json(res, 200, { ok: true, data: this.runtime.getSeries(runId!, url.searchParams.get('branch') ?? 'baseline') })
    }
    if (req.method === 'GET' && action === 'factor-lanes') {
      return json(res, 200, { ok: true, data: this.runtime.getFactorLanes(runId!, url.searchParams.get('branch') ?? 'baseline') })
    }
    if (req.method === 'GET' && action === 'flow-series') {
      return json(res, 200, { ok: true, data: this.runtime.getFlowSeries(runId!, url.searchParams.get('branch') ?? 'baseline') })
    }
    if (req.method === 'GET' && action === 'intent') {
      return json(res, 200, { ok: true, data: this.runtime.getIntent(runId!, url.searchParams.get('branch') ?? 'baseline') })
    }
    if (req.method === 'GET' && action === 'preopen') {
      return json(res, 200, { ok: true, data: this.runtime.getPreopenForecast(runId!) })
    }
    if (req.method === 'GET' && action === 'belief-curve') {
      return json(res, 200, { ok: true, data: this.runtime.getBeliefCurve(runId!, url.searchParams.get('branch') ?? 'baseline') })
    }
    if (req.method === 'GET' && action === 'review-gap') {
      return json(res, 200, { ok: true, data: this.runtime.getReviewGap(runId!, url.searchParams.get('branch') ?? 'baseline') })
    }
    if (req.method === 'GET' && action === 'decisions') {
      return json(res, 200, { ok: true, data: this.runtime.getDecisions(runId!, url.searchParams.get('branch') ?? 'baseline', Number(url.searchParams.get('limit') ?? 60)) })
    }
    if (req.method === 'GET' && action === 'events') {
      const sinceHeader = req.headers['last-event-id']
      const rawSince = (Array.isArray(sinceHeader) ? sinceHeader[0] : sinceHeader) ?? url.searchParams.get('since') ?? undefined
      const since = rawSince !== undefined && rawSince !== '' && Number.isFinite(Number(rawSince)) ? Number(rawSince) : undefined
      return this.events.subscribe(req, res, runId!, url.searchParams.get('branch') ?? 'baseline', since)
    }
    if (req.method === 'POST' && action === 'inject') {
      const body = await readJson<InjectionRequest>(req)
      const result = await this.runtime.injectNews(runId!, body)
      return json(res, 200, { ok: true, data: result })
    }
    if (req.method === 'POST' && action === 'sentiment') {
      const body = await readJson<InjectionRequest>(req)
      const result = await this.runtime.setSentiment(runId!, body)
      return json(res, 200, { ok: true, data: result })
    }
    if (req.method === 'POST' && action === 'parameters') {
      const body = await readJson<InjectionRequest>(req)
      const result = await this.runtime.setStructuralParameter(runId!, body)
      return json(res, 200, { ok: true, data: result })
    }
    if (req.method === 'DELETE' && action === 'branches' && sub) {
      return json(res, 200, { ok: true, data: this.runtime.deleteBranch(runId!, sub) })
    }
    if (req.method === 'GET' && action === 'probe') {
      return json(res, 200, { ok: true, data: await this.runtime.leakageProbeAsync(Number(url.searchParams.get('days') ?? 20)) })
    }
    if (req.method === 'POST' && action === 'resume') {
      return json(res, 200, { ok: true, data: await this.runtime.resumeRun(runId!) })
    }
    if (req.method === 'POST' && action === 'cancel') {
      return json(res, 200, { ok: true, data: { cancelled: this.runtime.cancelRun(runId!) } })
    }
    if (req.method === 'POST' && action === 'contagion-ab') {
      return json(res, 200, { ok: true, data: await this.runtime.compareContagion(runId!) })
    }
    return json(res, 404, { ok: false, error: { code: 'not-found', message: 'unknown api route' } })
  }

  private createSession(req: IncomingMessage, res: ServerResponse): void {
    void (async () => {
      const body = await readJson<{ ticket?: string }>(req)
      if (!body.ticket) return json(res, 400, { ok: false, error: { code: 'ticket-required', message: 'ticket required' } })
      const expiresAt = this.tickets.get(body.ticket)
      if (!expiresAt || expiresAt < Date.now()) {
        return json(res, 401, { ok: false, error: { code: 'ticket-expired', message: 'ticket expired or already used' } })
      }
      this.tickets.delete(body.ticket)
      const token = randomBytes(32).toString('hex')
      const sessionExpiry = Date.now() + 8 * 60 * 60 * 1000
      this.sessions.set(token, { expiresAt: sessionExpiry, ticketId: body.ticket })
      return json(res, 200, { ok: true, data: { token, expiresAt: new Date(sessionExpiry).toISOString() } })
    })().catch((error) => json(res, 500, { ok: false, error: { code: 'session-failed', message: String(error) } }))
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers['x-sandbox-token']
    const token = Array.isArray(header) ? header[0] : header
    if (!token) return false
    const session = this.sessions.get(token)
    if (!session || session.expiresAt < Date.now()) {
      this.sessions.delete(token)
      return false
    }
    return true
  }

  private hostAllowed(req: IncomingMessage): boolean {
    const header = req.headers.host
    const host = Array.isArray(header) ? header[0] : header
    if (!host) return false
    return host === new URL(this.origin).host
  }

  private siteAllowed(req: IncomingMessage): boolean {
    const header = req.headers['sec-fetch-site']
    const site = Array.isArray(header) ? header[0] : header
    return site === undefined || site === 'same-origin' || site === 'none'
  }

  private originAllowed(req: IncomingMessage, required: boolean): boolean {
    const header = req.headers.origin
    const origin = Array.isArray(header) ? header[0] : header
    if (!origin) return !required
    return origin === this.origin
  }

  private requestHeader(req: IncomingMessage): boolean {
    const header = req.headers['x-sandbox-request']
    return (Array.isArray(header) ? header[0] : header) === '1'
  }

  private serveIndex(res: ServerResponse): void {
    const path = join(this.config.staticDir, 'index.html')
    if (!existsSync(path)) {
      const html = `<!doctype html><meta charset="utf-8"><title>A 股博弈沙盘</title><body style="background:#0a0e13;color:#e6edf3;font-family:system-ui;padding:40px"><h1>A 股博弈沙盘</h1><p>面板尚未构建。请在仓库根目录运行 <code>npm run build:web</code>。</p></body>`
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(readFileSync(path))
  }

  private serveStatic(pathname: string, res: ServerResponse): void {
    const root = resolve(this.config.staticDir)
    const target = resolve(root, normalize(pathname.replace(/^\/+/, '')))
    if (!target.startsWith(root + '/') || !existsSync(target) || !statSync(target).isFile()) {
      return json(res, 404, { ok: false, error: { code: 'asset-not-found', message: pathname } })
    }
    const type = contentType(extname(target))
    res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable' })
    res.end(readFileSync(target))
  }
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  let body = payload
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const error = (payload as { error?: { requestId?: string } }).error
    if (error && typeof error === 'object' && !error.requestId) {
      body = { ...(payload as object), error: { ...error, requestId: String(res.getHeader('x-request-id') ?? '') } }
    }
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > 1_000_000) throw new RuntimeError('sandbox/body-too-large', 'request body exceeds 1MB')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {} as T
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T
  } catch {
    throw new RuntimeError('sandbox/invalid-json', 'invalid JSON body')
  }
}

function contentType(ext: string): string {
  switch (ext) {
    case '.js': return 'text/javascript; charset=utf-8'
    case '.css': return 'text/css; charset=utf-8'
    case '.html': return 'text/html; charset=utf-8'
    case '.svg': return 'image/svg+xml'
    case '.png': return 'image/png'
    case '.ico': return 'image/x-icon'
    case '.json': return 'application/json; charset=utf-8'
    default: return 'application/octet-stream'
  }
}
