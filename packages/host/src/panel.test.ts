import { describe, expect, it } from 'vitest'
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Checkpoint, EngineEvent, SnapshotBundle } from '@aby/contracts'
import { makeFixtureBundle, writeSnapshot } from '@aby/data'
import { LEAKAGE_FLAT_BAND, MIN_LEAKAGE_DAYS, buildBeliefCurve, leakageCaseFromBars, leakageTruth, summarizeLeakage } from '@aby/engine'
import { PanelServer, STALE_SNAPSHOT_HOURS } from './panelServer.ts'
import { SandboxRuntime } from './runtime.ts'
import { SandboxScheduler } from './scheduler.ts'
import { apply } from './index.ts'

/** Runs are persisted per runId; without an explicit store the default is `<cwd>/.aby-runs`,
    which would make the suite write into the repository's protected data directory and let a
    leftover artifact from an earlier process satisfy a later test. */
const storeRoot = mkdtempSync(join(tmpdir(), 'aby-runs-test-'))
let storeSeq = 0
const nextStore = () => join(storeRoot, `store-${storeSeq++}`)

interface ProbeFrame {
  id?: number
  event: string
  data: { type: string; payload: unknown; runId: string; branchId: string }
}

class SseProbe {
  readonly frames: ProbeFrame[] = []
  pings = 0
  private buffer = ''
  private readonly req: ClientRequest
  private readonly res: IncomingMessage

  constructor(req: ClientRequest, res: IncomingMessage) {
    this.req = req
    this.res = res
    res.setEncoding('utf8')
    res.on('data', (chunk: string) => this.onData(chunk))
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let boundary = this.buffer.indexOf('\n\n')
    while (boundary >= 0) {
      const block = this.buffer.slice(0, boundary)
      this.buffer = this.buffer.slice(boundary + 2)
      if (block.startsWith(':')) {
        this.pings += 1
      } else {
        const frame = parseProbeFrame(block)
        if (frame) this.frames.push(frame)
      }
      boundary = this.buffer.indexOf('\n\n')
    }
  }

  async waitFor(predicate: (frame: ProbeFrame) => boolean, timeoutMs = 4_000): Promise<ProbeFrame> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const found = this.frames.find(predicate)
      if (found) return found
      await sleep(10)
    }
    throw new Error(`timeout waiting for SSE frame; got ${JSON.stringify(this.frames.map((frame) => `${frame.event}#${frame.id}`))}`)
  }

  async waitForPings(count = 1, timeoutMs = 3_000): Promise<void> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (this.pings >= count) return
      await sleep(10)
    }
    throw new Error(`timeout waiting for ${count} heartbeats; got ${this.pings}`)
  }

  close(): void {
    this.req.destroy()
    this.res.destroy()
  }
}

function parseProbeFrame(block: string): ProbeFrame | undefined {
  let id: number | undefined
  let event = 'message'
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (line.startsWith('id:')) id = Number(line.slice(3).trim())
    else if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  if (data.length === 0) return undefined
  return { id, event, data: JSON.parse(data.join('\n')) as ProbeFrame['data'] }
}

async function openSse(url: string, headers: Record<string, string>): Promise<SseProbe> {
  return await new Promise<SseProbe>((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE status ${res.statusCode}`))
        return
      }
      resolve(new SseProbe(req, res))
    })
    req.on('error', reject)
    req.end()
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function startRun(origin: string, headers: Record<string, string>): Promise<string> {
  const response = await fetch(`${origin}/api/runs`, { method: 'POST', headers, body: JSON.stringify({ date: '2026-01-06' }) })
  const payload = await response.json() as { ok: boolean; data: { runId: string } }
  expect(payload.ok).toBe(true)
  return payload.data.runId
}

async function tokenFor(panel: PanelServer, origin: string): Promise<Record<string, string>> {
  const ticket = panel.issueTicket()
  const response = await fetch(`${origin}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, 'x-sandbox-request': '1' },
    body: JSON.stringify({ ticket: ticket.ticket }),
  })
  const payload = await response.json() as { data: { token: string } }
  return { 'x-sandbox-token': payload.data.token, 'content-type': 'application/json', origin, 'x-sandbox-request': '1' }
}

describe('host runtime and panel', () => {
  it('keeps partial rolling simulations without returning them as five-session market truth', async () => {
    const snapshotRoot = mkdtempSync(join(tmpdir(), 'aby-rolling-partial-'))
    try {
      const dates = ['2026-01-06', '2026-01-07']
      for (const date of dates) writeSnapshot(join(snapshotRoot, date), makeFixtureBundle({ replayDate: date }))
      const runtime = new SandboxRuntime({ snapshotRoot, runStorePath: nextStore(), agentCount: 8 })
      const result = await runtime.runRolling5(42)
      expect(result.dates).toEqual(dates)
      expect(result.chains.map(chain => chain.dailyReturns.length)).toEqual([2, 2, 2])
      expect(result.truth).toBeNull()
    } finally {
      rmSync(snapshotRoot, { recursive: true, force: true })
    }
  })

  it('runs, forks, and keeps baseline scoring separate', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, seed: 42, runStorePath: nextStore() })
    const status = await runtime.startRun({ date: '2026-01-06' })
    expect(status.status).toBe('done')
    const state = runtime.getState(status.runId, 'baseline')
    expect(state.agents).toHaveLength(37)
    expect(state.forecast?.seeds).toHaveLength(3)
    expect(state.missing.length).toBeGreaterThan(0)
    if ((state.social?.cascade ?? 0) > 0) {
      expect(state.social?.maxDepth).toBeGreaterThanOrEqual(1)
      expect(state.social?.depthHistogram?.reduce((sum, item) => sum + item.count, 0)).toBe(state.social?.cascade)
      expect(state.social?.roots?.length).toBeGreaterThan(0)
    }
    const injection = await runtime.injectNews(status.runId, { runId: status.runId, atTick: '13:05', title: '监管传闻', tone: 0.2, audience: 'all' })
    expect(injection.branch.scored).toBe(false)
    const branchState = runtime.getState(status.runId, injection.branch.branchId)
    expect(branchState.branches.length).toBe(2)
    expect(branchState.forecast?.branchId).toBe(injection.branch.branchId)
    const baselineScore = runtime.getScore(status.runId, 'baseline')
    expect(baselineScore.score.scored).toBe(true)
    const branchScore = runtime.getScore(status.runId, injection.branch.branchId)
    expect(branchScore.score.scored).toBe(false)
    expect(branchScore.score.blockedReason).toBe('counterfactual')
    const audit = runtime.getAudit(status.runId, 'baseline')
    expect(audit.snapshot.synthetic).toBe(true)
    expect(audit.snapshot.scoringAllowed).toBe(false)
    expect(audit.rejectedFutureRecords).toBeGreaterThan(0)
    expect(audit.infoWindow.to).toBe(state.market.asOf)
    expect(audit.eventLogHash).toMatch(/^[a-f0-9]{64}$/)
    expect(audit.llm.cacheDigest === '' || /^[a-f0-9]{64}$/.test(audit.llm.cacheDigest)).toBe(true)
    expect(runtime.getAudit(status.runId, injection.branch.branchId).branchId).toBe(injection.branch.branchId)
  })

  it('isolates frozen forecasts, review gaps, and belief curves across two counterfactuals', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', agentCount: 8, forecastRoot: join(nextStore(), 'forecasts') })
    const { runId, date } = await runtime.startRun({ date: '2026-01-06', seed: 17 })
    const { branch: { branchId: bearish } } = await runtime.setSentiment(runId, { runId, atTick: 0, temperature: -100 })
    const { branch: { branchId: bullish } } = await runtime.setSentiment(runId, { runId, atTick: 0, temperature: 100 })

    const bearishForecast = runtime.getPreopenForecast(runId, bearish)
    expect(runtime.forecastStore.first(date)).toBeUndefined()
    expect(runtime.getReviewGap(runId, bullish).quantiles).toBeNull()
    expect(runtime.getReviewGap(runId).quantiles).toBeNull()

    const baselineForecast = runtime.getPreopenForecast(runId)
    const bullishForecast = runtime.getPreopenForecast(runId, bullish)
    for (const [branch, forecast] of [['baseline', baselineForecast], [bullish, bullishForecast], [bearish, bearishForecast]] as const) {
      expect(runtime.getPreopenForecast(runId, branch)).toEqual(forecast)
      expect(forecast.model.quantiles).toEqual(runtime.getState(runId, branch).forecast?.daily.quantiles)
      expect(runtime.getReviewGap(runId, branch).quantiles).toEqual(forecast.model.quantiles)
    }
    expect(bearishForecast.model.quantiles).not.toEqual(bullishForecast.model.quantiles)
    expect(runtime.forecastStore.first(date)?.payload).toEqual(baselineForecast)

    const bearishCurve = runtime.getBeliefCurve(runId, bearish)
    const baselineCurve = runtime.getBeliefCurve(runId)
    const bullishCurve = runtime.getBeliefCurve(runId, bullish)
    for (const [branch, curve] of [[bullish, bullishCurve], [bearish, bearishCurve], ['baseline', baselineCurve]] as const) {
      expect(runtime.getBeliefCurve(runId, branch)).toEqual(curve)
      const { last } = runtime.getState(runId, branch).market
      const { priorClose } = runtime.getRun(runId).baseline
      expect(curve.snapshots.at(-1)?.sessionSoFar.realized).toBeCloseTo(last / priorClose - 1, 8)
    }
    expect(bearishCurve.snapshots).not.toEqual(bullishCurve.snapshots)
    expect(() => runtime.getPreopenForecast(runId, 'missing')).toThrow(/分支 .* 不存在/)
    expect(() => runtime.getBeliefCurve(runId, 'missing')).toThrow(/分支 .* 不存在/)
    expect(() => runtime.getReviewGap(runId, 'missing')).toThrow(/分支 .* 不存在/)
  })

  it('does not reuse a frozen counterfactual when its branch ID is recreated after restart', async () => {
    const config = { snapshotRoot: 'data/snapshots', agentCount: 8, runStorePath: nextStore(), forecastRoot: join(nextStore(), 'forecasts') }
    const first = new SandboxRuntime(config)
    const { runId } = await first.startRun({ date: '2026-01-06', seed: 17 })
    const { branch: { branchId } } = await first.setSentiment(runId, { runId, atTick: 0, temperature: -100 })
    const priorForecast = first.getPreopenForecast(runId, branchId)
    const priorCurve = first.getBeliefCurve(runId, branchId)

    const restarted = new SandboxRuntime(config)
    const { branch: { branchId: recreated } } = await restarted.setSentiment(runId, { runId, atTick: 0, temperature: 100 })
    expect(recreated).toBe(branchId)
    expect(restarted.getReviewGap(runId, recreated).quantiles).toBeNull()
    const forecast = restarted.getPreopenForecast(runId, recreated)
    expect(forecast.model.quantiles).not.toEqual(priorForecast.model.quantiles)
    expect(forecast.model.quantiles).toEqual(restarted.getState(runId, recreated).forecast?.daily.quantiles)
    expect(restarted.getBeliefCurve(runId, recreated).snapshots).not.toEqual(priorCurve.snapshots)
    expect(first.getPreopenForecast(runId, branchId)).toEqual(priorForecast)
    expect(first.getBeliefCurve(runId, branchId)).toEqual(priorCurve)
  }, 30_000)

  it.each([
    { tickMinutes: 5 as const, totalTicks: 48, ticks: [0, 6, 12, 18, 24, 30, 36, 42, 47] },
    { tickMinutes: 1 as const, totalTicks: 240, ticks: [0, 30, 60, 90, 120, 150, 180, 210, 239] },
  ])('builds belief snapshots on the $tickMinutes-minute grid using the run seed', async ({ tickMinutes, totalTicks, ticks }) => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', agentCount: 8, forecastRoot: join(nextStore(), 'forecasts') })
    const { runId } = await runtime.startRun({ date: '2026-01-06', tickMinutes, seed: 17 })
    const { baseline, bundle } = runtime.getRun(runId)
    const curve = runtime.getBeliefCurve(runId)
    expect(curve.snapshots.map((item) => item.tick)).toEqual(ticks)
    expect(curve.snapshots.at(-1)?.at).toBe('2026-01-06T15:00:00+08:00')
    expect(curve.snapshots.at(-1)?.sessionSoFar.remaining.quantiles).toEqual({ p10: 0, p50: 0, p90: 0 })

    // Compare Host's output to the real engine with independently chosen grid/seed.
    const expected = buildBeliefCurve({
      priorClose: baseline.priorClose,
      checkpoints: baseline.checkpoints.map(({ tickIndex, asOf, priceHistory }) => ({ tickIndex, asOf, priceHistory: priceHistory ?? [] })),
      totalTicks,
      snapshotTicks: [ticks[1]!],
      flatBand: bundle.manifest.flatBand ?? 0.002,
      seed: 17,
    })
    expect(curve.snapshots[1]?.sessionSoFar.close.samples).toEqual(expected[0]?.sessionSoFar.close.samples)
  }, 30_000)

  it('distinguishes smoothed run votes from unestimated opening-scenario probabilities', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', agentCount: 8, forecastRoot: join(nextStore(), 'forecasts') })
    const { runId } = await runtime.startRun({ date: '2026-01-06' })
    const forecast = runtime.getPreopenForecast(runId)
    const { pUp, pDown, pFlat } = runtime.getState(runId).forecast!.daily
    expect(forecast.model).toMatchObject({ pUp, pDown, pFlat })
    expect(forecast.scenarios.map((item) => item.probability)).toEqual([pUp, pFlat, pDown])
    expect(forecast.caveats.join(' ')).toMatch(/3 .*种子.*投票.*不.*开盘.*概率/)
    expect(forecast.caveats.join(' ')).not.toContain('聚类')
  })

  it('rejects unauthorized panel requests and supports ticket exchange', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, runStorePath: nextStore() })
    const panel = new PanelServer(runtime, { staticDir: 'packages/web/dist' })
    const { origin } = await panel.start()
    try {
      const unauthorized = await fetch(`${origin}/api/runs`)
      expect(unauthorized.status).toBe(401)
      const unauthorizedBody = await unauthorized.json() as { error: { requestId?: string } }
      expect(typeof unauthorizedBody.error.requestId).toBe('string')
      const crossOriginSession = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://evil.test', 'x-sandbox-request': '1' },
        body: JSON.stringify({ ticket: panel.issueTicket().ticket }),
      })
      expect(crossOriginSession.status).toBe(403)
      const noHeaderSession = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ ticket: panel.issueTicket().ticket }),
      })
      expect(noHeaderSession.status).toBe(403)
      const ticket = panel.issueTicket()
      const sessionResponse = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, 'x-sandbox-request': '1' },
        body: JSON.stringify({ ticket: ticket.ticket }),
      })
      expect(sessionResponse.status).toBe(200)
      const session = await sessionResponse.json() as { data: { token: string } }
      const headers = { 'x-sandbox-token': session.data.token, 'content-type': 'application/json', origin, 'x-sandbox-request': '1' }
      const health = await fetch(`${origin}/api/health`)
      expect(health.status).toBe(200)
      const runResponse = await fetch(`${origin}/api/runs`, { method: 'POST', headers, body: JSON.stringify({ date: '2026-01-06' }) })
      const run = await runResponse.json() as { ok: boolean; data: { runId: string } }
      expect(run.ok).toBe(true)
      const badOrigin = await fetch(`${origin}/api/runs`, { method: 'POST', headers: { ...headers, origin: 'http://evil.test' }, body: JSON.stringify({ date: '2026-01-06' }) })
      expect(badOrigin.status).toBe(403)
      const badSite = await fetch(`${origin}/api/runs`, { method: 'POST', headers: { ...headers, 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ date: '2026-01-06' }) })
      expect(badSite.status).toBe(403)
      const runsAfterRejections = await fetch(`${origin}/api/runs`, { headers })
      expect((await runsAfterRejections.json() as { data: unknown[] }).data).toHaveLength(1)
      const stateResponse = await fetch(`${origin}/api/runs/${run.data.runId}/state`, { headers })
      const state = await stateResponse.json() as { data: { agents: unknown[]; tick: number } }
      expect(state.data.agents).toHaveLength(37)
      const html = await fetch(`${origin}/`)
      expect(html.status).toBe(200)
      expect(await html.text()).toContain('A 股博弈沙盘')
    } finally {
      await panel.close()
    }
  })

  it('streams SSE with monotonic ids, heartbeat and Last-Event-ID replay', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, runStorePath: nextStore() })
    const panel = new PanelServer(runtime, { staticDir: 'packages/web/dist', sse: { ringSize: 8, pollMs: 20, heartbeatMs: 40 } })
    const { origin } = await panel.start()
    const headers = await tokenFor(panel, origin)
    const probes: SseProbe[] = []
    try {
      const runId = await startRun(origin, headers)
      const eventsUrl = `${origin}/api/runs/${runId}/events?branch=baseline`

      const first = await openSse(eventsUrl, headers)
      probes.push(first)
      const hello = await first.waitFor((frame) => frame.event === 'hello')
      expect(hello.id).toBe(0)
      const helloPayload = hello.data.payload as { hello: boolean; state: { runId: string; branches: unknown[] } }
      expect(helloPayload.hello).toBe(true)
      expect(helloPayload.state.runId).toBe(runId)

      const injected = await fetch(`${origin}/api/runs/${runId}/inject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ runId, atTick: '14:05', title: '监管传闻', tone: 0.2, audience: 'all' }),
      })
      expect(injected.status).toBe(200)
      const stateFrame = await first.waitFor((frame) => frame.event === 'state' && (frame.id ?? 0) > (hello.id ?? 0))
      expect(stateFrame.data.type).toBe('state')
      expect(((stateFrame.data.payload as { branches: unknown[] }).branches)).toHaveLength(2)
      await first.waitForPings(1)

      const lastSeen = stateFrame.id!
      first.close()
      await sleep(80)
      expect(panel.events.subscriberCount).toBe(0)
      // Disconnect must not stop the run: the runtime keeps serving state.
      expect(runtime.listRuns().length).toBe(1)

      // A branch created while nobody listened is picked up on reconnect with since=<last id>.
      const secondInject = await fetch(`${origin}/api/runs/${runId}/sentiment`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ runId, atTick: '13:05', temperature: -30 }),
      })
      expect(secondInject.status).toBe(200)
      const second = await openSse(`${eventsUrl}&since=${lastSeen}`, headers)
      probes.push(second)
      const resumed = await second.waitFor((frame) => frame.event === 'state')
      expect(second.frames.some((frame) => frame.event === 'hello')).toBe(false)
      expect(resumed.id!).toBeGreaterThan(lastSeen)
      expect((resumed.data.payload as { branches: unknown[] }).branches).toHaveLength(3)

      // Replay path: a third connection at the previous cursor receives the buffered frame.
      const third = await openSse(eventsUrl, { ...headers, 'last-event-id': String(lastSeen) })
      probes.push(third)
      const replayed = await third.waitFor((frame) => frame.event === 'state')
      expect(replayed.id).toBe(resumed.id)
      expect(third.frames.some((frame) => frame.event === 'hello')).toBe(false)

      const allIds = [...first.frames, ...second.frames, ...third.frames].map((frame) => frame.id ?? 0)
      for (let index = 1; index < allIds.length; index++) expect(allIds[index]!).toBeGreaterThanOrEqual(allIds[index - 1]!)
    } finally {
      for (const probe of probes) probe.close()
      await panel.close()
    }
  })

  it('falls back to hello + full snapshot when since is out of ring range', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, runStorePath: nextStore() })
    const panel = new PanelServer(runtime, { staticDir: 'packages/web/dist', sse: { ringSize: 1, pollMs: 20, heartbeatMs: 100 } })
    const { origin } = await panel.start()
    const headers = await tokenFor(panel, origin)
    const probes: SseProbe[] = []
    try {
      const runId = await startRun(origin, headers)
      const eventsUrl = `${origin}/api/runs/${runId}/events?branch=baseline`
      const live = await openSse(eventsUrl, headers)
      probes.push(live)
      await live.waitFor((frame) => frame.event === 'hello')
      for (const [atTick, title] of [['14:05', 'a'], ['13:05', 'b']] as const) {
        const response = await fetch(`${origin}/api/runs/${runId}/inject`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ runId, atTick, title, tone: 0.1, audience: 'all' }),
        })
        expect(response.status).toBe(200)
        await sleep(60)
      }
      const stateFrames = live.frames.filter((frame) => frame.event === 'state')
      expect(stateFrames.length).toBeGreaterThanOrEqual(2)
      expect(panel.events.lastId).toBeGreaterThan(1)
      live.close()

      const stale = await openSse(`${eventsUrl}&since=0`, headers)
      probes.push(stale)
      const hello = await stale.waitFor((frame) => frame.event === 'hello')
      const payload = hello.data.payload as { hello: boolean; state: { branches: unknown[] } }
      expect(payload.hello).toBe(true)
      expect(payload.state.branches).toHaveLength(3)
    } finally {
      for (const probe of probes) probe.close()
      await panel.close()
    }
  })

  it('returns 401 for stream requests without a valid token and 204 for /favicon.ico', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, runStorePath: nextStore() })
    const panel = new PanelServer(runtime, { staticDir: 'packages/web/dist', sse: { pollMs: 50 } })
    const { origin } = await panel.start()
    try {
      const status = await runtime.startRun({ date: '2026-01-06' })
      const unauthorized = await fetch(`${origin}/api/runs/${status.runId}/events?branch=baseline`)
      expect(unauthorized.status).toBe(401)
      const body = await unauthorized.json() as { ok: boolean; error: { code: string } }
      expect(body.ok).toBe(false)
      expect(body.error.code).toBe('unauthorized')

      const bogus = await fetch(`${origin}/api/runs/${status.runId}/events?branch=baseline`, { headers: { 'x-sandbox-token': 'deadbeef' } })
      expect(bogus.status).toBe(401)

      const favicon = await fetch(`${origin}/favicon.ico`)
      expect(favicon.status).toBe(204)
      expect(await favicon.text()).toBe('')

      const headers = await tokenFor(panel, origin)
      const authorized = await fetch(`${origin}/api/runs/${status.runId}/events?branch=baseline`, { headers })
      expect(authorized.status).toBe(200)
      await authorized.body?.cancel()
    } finally {
      await panel.close()
    }
  })

  it('registers the plugin tools and /sandbox command on a Cordis-like context', async () => {
    const tools: string[] = []
    const commands: string[] = []
    const skills: string[] = []
    let configRoute: ((request: Request) => Promise<Response>) | undefined
    const cleanups: Array<() => void> = []
    const fake = {
      tools: { register: (definition: { name: string }) => { tools.push(definition.name); return () => undefined } },
      commands: { register: (definition: { name: string }) => { commands.push(definition.name); return () => undefined } },
      effect: (fn: () => unknown) => { const result = fn(); if (typeof result === 'function') cleanups.push(result as () => void); return { dispose: async () => undefined } },
      inject: (deps: string[], callback: (ctx: unknown) => void) => {
        const effect = (fn: () => unknown) => { const result = fn(); if (typeof result === 'function') cleanups.push(result as () => void); return { dispose: async () => undefined } }
        if (deps.includes('skills')) {
          callback({
            skills: { register: (skill: { name: string }) => { skills.push(skill.name); return () => undefined } },
            effect,
          })
        }
        if (deps.includes('webServer')) {
          callback({
            webServer: { register: (route: { resource: (request: Request) => Promise<Response> }) => { configRoute = route.resource; return () => undefined } },
            effect,
          })
        }
        return undefined
      },
    }
    await apply(fake as never, { snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', runStorePath: nextStore() })
    expect(tools).toEqual(['sandbox_run', 'sandbox_inject_news', 'sandbox_set_sentiment', 'sandbox_get_state', 'sandbox_score', 'sandbox_leakage_probe', 'sandbox_resume_run', 'sandbox_cancel_run', 'sandbox_contagion_ab', 'sandbox_review', 'sandbox_batch_replay', 'sandbox_rolling5', 'sandbox_schedule_job'])
    expect(commands).toEqual(['sandbox'])
    expect(skills).toEqual(['ashare-sandbox'])
    expect(configRoute).toBeTypeOf('function')
    const sameOrigin = await configRoute!(new Request('http://127.0.0.1:9/sandbox/config', { headers: { origin: 'http://127.0.0.1:9' } }))
    expect(sameOrigin.status).toBe(200)
    const config = await sameOrigin.json() as { data: { panelUrl: string; ticket: string } }
    expect(config.data.panelUrl).toContain('/?ticket=')
    expect(config.data.ticket).toHaveLength(48)
    const missingOrigin = await configRoute!(new Request('http://127.0.0.1:9/sandbox/config'))
    expect(missingOrigin.status).toBe(403)
    const crossOrigin = await configRoute!(new Request('http://127.0.0.1:9/sandbox/config', { headers: { origin: 'http://evil.test' } }))
    expect(crossOrigin.status).toBe(403)
    const fetchSite = await configRoute!(new Request('http://127.0.0.1:9/sandbox/config', { headers: { 'sec-fetch-site': 'same-origin' } }))
    expect(fetchSite.status).toBe(200)
    for (const cleanup of cleanups) cleanup()
  })

  /**
   * T0.1 — the leakage probe block. The previous single test claimed to detect a
   * clairvoyant predictor but built its oracle from `close/open >= 0` while the
   * runtime derived the truth from `close/priorClose - 1 >= 0`; the two rulers
   * disagree on 10 of the 20 real snapshots (opening-auction gap), so a genuinely
   * clairvoyant probe scored 13/20 and the test was asserting a verdict the data
   * never produced. It is now a real assertion, in two halves:
   *   (a) a clairvoyant oracle gets flagged and the runtime still downgrades scoring;
   *   (b) a deliberately non-clairvoyant predictor cannot be called `low-risk`.
   */
  describe('leakage probe verdicts', () => {
    const dayList = (count: number) => Array.from({ length: count }, (_, index) => `2026-01-${String(index + 6).padStart(2, '0')}`)

    /**
     * A snapshot root whose realized sessions all move ±1% against the prior
     * close, i.e. comfortably outside the 0.2% flat band. The real 20 newest
     * snapshots contain 5 inside-band sessions, so after the engine-ruler fix a
     * clairvoyant probe only gets ~15 scored days there — below the design floor.
     * Pinning the alarm on a controlled root keeps the downgrade path covered
     * without pretending the real set has the power it does not have.
     */
    function writeOutcomeRoot(dir: string, count: number): string[] {
      const dates = dayList(count)
      dates.forEach((date, index) => {
        const bundle = makeFixtureBundle({ replayDate: date, baselineDay: '2026-01-05', seed: 100 + index })
        delete (bundle.manifest as { fixture?: unknown }).fixture
        bundle.manifest.sealed.scoringAllowed = true
        const priorClose = bundle.baselineBars[bundle.baselineBars.length - 1]!.close
        const bars = bundle.sealedBars ?? []
        const last = bars[bars.length - 1]!
        const close = priorClose * (index % 2 === 0 ? 1.01 : 0.99)
        bars[bars.length - 1] = { ...last, close, high: Math.max(last.high, close), low: Math.min(last.low, close) }
        bundle.sealedBars = bars
        writeSnapshot(join(dir, date), bundle)
      })
      return dates
    }

    /** The engine's own ruler, expressed through the probe's public helper. */
    const engineOracle = (bundle: SnapshotBundle): 'up' | 'down' => {
      const bars = bundle.sealedBars ?? []
      const last = bars[bars.length - 1]!
      const priorClose = bundle.baselineBars[bundle.baselineBars.length - 1]?.close ?? bars[0]!.open
      const truth = leakageTruth(last.close / priorClose - 1)
      if (truth === undefined) throw new Error('no observable outcome')
      // The probe must answer up/down; on an inside-band session (no directional
      // truth) it answers the side of the raw move. The scored set drops the day.
      return truth === 'flat' ? (last.close >= priorClose ? 'up' : 'down') : truth
    }

    it('flags a clairvoyant probe as leakage-risk and downgrades scoring to process reference', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'aby-leak-clairvoyant-'))
      try {
        writeOutcomeRoot(dir, 21)
        const runtime = new SandboxRuntime({
          snapshotRoot: dir,
          defaultDate: '2026-01-06',
          runStorePath: join(dir, 'runs'),
          leakagePredict: async (_day, bundle) => engineOracle(bundle),
        })
        const probe = await runtime.leakageProbeAsync(20)
        expect(probe.days).toBeGreaterThanOrEqual(MIN_LEAKAGE_DAYS)
        expect(probe.hits).toBe(probe.days)
        expect(probe.pValue).toBeLessThan(0.05)
        expect(probe.conclusion).toBe('leakage-risk')

        const status = await runtime.startRun({ date: '2026-01-06' })
        const view = runtime.getScore(status.runId)
        expect(view.score.scored).toBe(false)
        expect(view.score.blockedReason).toBe('leakage_risk')
        expect(view.caveats[0]).toContain('泄漏风险')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('never calls a non-clairvoyant predictor low-risk at n=20, and keeps scoring live', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'aby-leak-guesser-'))
      try {
        writeOutcomeRoot(dir, 21)
        const runtime = new SandboxRuntime({
          snapshotRoot: dir,
          defaultDate: '2026-01-06',
          runStorePath: join(dir, 'runs'),
          // Systematically wrong: the opposite of the engine's ruler.
          leakagePredict: async (_day, bundle) => (engineOracle(bundle) === 'up' ? 'down' : 'up'),
        })
        const probe = await runtime.leakageProbeAsync(20)
        expect(probe.days).toBe(MIN_LEAKAGE_DAYS)
        expect(probe.hits).toBe(0)
        expect(probe.conclusion).toBe('insufficient-evidence')
        expect(probe.conclusion).not.toBe('low-risk')
        expect(probe.minimumDetectableHitRate).toBe(0.75)

        const status = await runtime.startRun({ date: '2026-01-06' })
        const view = runtime.getScore(status.runId)
        expect(view.score.scored).toBe(true)
        expect(view.caveats.join('\n')).not.toContain('泄漏风险')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('classifies the real snapshots with the engine ruler, excluding inside-band sessions', () => {
      const root = 'data/snapshots'
      const dates = readdirSync(root).filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name)).sort().slice(-20)
      expect(dates).toHaveLength(20)
      const readJsonl = <T>(path: string): T[] =>
        readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as T)
      const rows = dates.map((date) => {
        const sealed = readJsonl<{ close: number; open: number }>(join(root, date, 'sealed', 'outcome_bars_5m.jsonl'))
        const baseline = readJsonl<{ close: number }>(join(root, date, 'baseline', 'bars_5m.jsonl'))
        const priorClose = baseline[baseline.length - 1]?.close ?? sealed[0]!.open
        const last = sealed[sealed.length - 1]!
        const truth = leakageTruth(last.close / priorClose - 1)!
        // A clairvoyant probe knows the engine's class; it can only answer up/down.
        const guess: 'up' | 'down' = truth === 'down' ? 'down' : 'up'
        const caseItem = leakageCaseFromBars({ date, sealedBars: sealed, priorClose, guess })!
        // What the retired ruler would have called the same session.
        const openClass: 'up' | 'down' = last.close / last.open - 1 >= 0 ? 'up' : 'down'
        return { caseItem, openClass }
      })
      const cases = rows.map((row) => row.caseItem)
      const scoredRows = rows.filter((row) => row.caseItem.truth !== 'flat')
      const flat = cases.length - scoredRows.length
      expect(flat).toBeGreaterThan(0)
      // The two rulers really do disagree on this data — which is why a
      // close/open oracle looked broken while the engine ruler is exact.
      const disagreements = scoredRows.filter((row) => row.caseItem.truth !== row.openClass)
      expect(disagreements.length).toBeGreaterThan(0)
      const engineHits = scoredRows.filter((row) => row.caseItem.guess === row.caseItem.truth).length
      const openRulerHits = scoredRows.filter((row) => row.caseItem.guess === row.openClass).length
      expect(engineHits).toBe(scoredRows.length)
      expect(openRulerHits).toBeLessThan(engineHits)

      const result = summarizeLeakage(cases)
      expect(result.days).toBe(20 - flat)
      expect(result.excludedFlatDays).toBe(flat)
      expect(result.hitRate).toBe(1)
      // The real set is smaller than the design floor once inside-band sessions are
      // excluded, so the only defensible verdict here is no verdict at all.
      expect(result.days).toBeLessThan(MIN_LEAKAGE_DAYS)
      expect(result.conclusion).toBe('insufficient-evidence')
      expect(result.conclusion).not.toBe('low-risk')
      expect(LEAKAGE_FLAT_BAND).toBe(0.002)
    })

    it('keeps the real 20-snapshot probe at insufficient-evidence for a non-clairvoyant predictor', async () => {
      const runtime = new SandboxRuntime({
        snapshotRoot: 'data/snapshots',
        defaultDate: '2026-01-06',
        runStorePath: nextStore(),
        // Deliberately non-clairvoyant: always the same side, so it cannot leak.
        leakagePredict: async () => 'up',
      })
      const probe = await runtime.leakageProbeAsync(20)
      expect(probe.conclusion).toBe('insufficient-evidence')
      expect(probe.conclusion).not.toBe('low-risk')
      expect(probe.hits).toBeLessThan(probe.days)
    })
  })

  it('persists run artifacts and resumes from the latest checkpoint with identical hashes', async () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'aby-runs-'))
    try {
      const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', runStorePath: storeRoot })
      const status = await runtime.startRun({ date: '2026-01-06' })
      const original = runtime.getRun(status.runId).baseline
      const dir = join(storeRoot, status.runId)
      const metaPath = join(dir, 'meta.json')
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { status: string }
      meta.status = 'running'
      writeFileSync(metaPath, JSON.stringify(meta), 'utf8')
      const trim = <T extends { tickIndex?: number; seq?: number }>(path: string, limit: number) => {
        const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as T)
        const kept = rows.filter((row) => (row.tickIndex ?? row.seq ?? 0) <= limit)
        writeFileSync(path, kept.map((row) => `${JSON.stringify(row)}\n`).join(''), 'utf8')
        return kept.length
      }
      expect(trim<EngineEvent>(join(dir, 'events.jsonl'), 20)).toBeGreaterThan(0)
      expect(trim<Checkpoint>(join(dir, 'checkpoints.jsonl'), 20)).toBeGreaterThan(0)
      rmSync(join(dir, 'result.json'), { force: true })

      const restarted = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', runStorePath: storeRoot })
      expect(restarted.listRuns().some((run) => run.runId === status.runId)).toBe(false)
      const resumed = await restarted.resumeRun(status.runId)
      expect(resumed.status).toBe('done')
      expect(resumed.recovered).toBe(true)
      const recovered = restarted.getRun(status.runId).baseline
      expect(recovered.eventLogHash).toBe(original.eventLogHash)
      expect(recovered.stateHash).toBe(original.stateHash)
      expect(recovered.finalMarket.tickIndex).toBe(47)

      const reloaded = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', runStorePath: storeRoot })
      expect(reloaded.getState(status.runId).tick).toBe(47)
      expect(reloaded.getRun(status.runId).baseline.eventLogHash).toBe(original.eventLogHash)
    } finally {
      rmSync(storeRoot, { recursive: true, force: true })
    }
  })

  it('serves index.html for SPA deep links (non-API GET paths)', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', runStorePath: nextStore() })
    const panel = new PanelServer(runtime)
    const { origin } = await panel.start()
    try {
      // Test various SPA routes that should fallback to index.html
      const spaRoutes = ['/runs/abc', '/branches/xyz', '/settings', '/dashboard/123']
      for (const route of spaRoutes) {
        const res = await fetchJson(`${origin}${route}`)
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toContain('text/html')
        const body = await res.text()
        expect(body).toContain('<!doctype html>')
      }
    } finally {
      await panel.close()
    }
  })

  it('returns 401 for unknown API paths without auth', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', runStorePath: nextStore() })
    const panel = new PanelServer(runtime)
    const { origin } = await panel.start()
    try {
      // API routes require auth first, so unknown API routes return 401 without token
      const res = await fetchJson(`${origin}/api/unknown-route`)
      expect(res.status).toBe(401)
      const body = await res.json() as { ok: boolean; error: { code: string } }
      expect(body.ok).toBe(false)
      expect(body.error.code).toBe('unauthorized')
    } finally {
      await panel.close()
    }
  })

  it('blocks path traversal attempts in asset routes', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', runStorePath: nextStore() })
    const panel = new PanelServer(runtime)
    const { origin } = await panel.start()
    try {
      // Test that /assets/missing.js returns 404 (not file content)
      const res = await httpGet(`${origin}/assets/missing.js`)
      expect(res.status).toBe(404)
      const body = await res.json() as { ok: boolean; error?: { code: string } }
      expect(body.ok).toBe(false)
      expect(body.error?.code).toBe('asset-not-found')
      // Ensure response does not contain file content
      const text = await res.text()
      expect(text).not.toContain('root:')
    } finally {
      await panel.close()
    }
  })

  it('returns 404 JSON for unknown API routes with valid token', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', runStorePath: nextStore() })
    const panel = new PanelServer(runtime)
    const { origin } = await panel.start()
    try {
      // First get a valid session token via ticket exchange
      const ticket = panel.issueTicket()
      const sessionRes = await fetch(`${origin}/api/session`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          host: new URL(origin).host,
          origin,
          'x-sandbox-request': '1',
        },
        body: JSON.stringify({ ticket: ticket.ticket }),
      })
      const sessionBody = await sessionRes.json() as { data?: { token: string }; ok: boolean }
      expect(sessionBody.ok).toBe(true)
      const token = sessionBody.data?.token
      expect(token).toBeDefined()

      // Now test unknown API route with valid token
      const res = await httpGet(`${origin}/api/unknown-route`, { 'x-sandbox-token': token! })
      expect(res.status).toBe(404)
      const body = await res.json() as { ok: boolean; error?: { code: string } }
      expect(body.ok).toBe(false)
      expect(body.error?.code).toBe('not-found')
    } finally {
      await panel.close()
    }
  })

  it('labels fixture snapshots as synthetic in score caveats', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', runStorePath: nextStore() })
    const status = await runtime.startRun({ date: '2026-01-06' })
    const caveats = runtime.getScore(status.runId).caveats
    expect(caveats).toContain('合成夹具：评分流程仅用于演示，不计入准确率')
    expect(caveats).not.toContain('该快照未启用真值评分，仅供过程参考')
    expect(caveats).toContain('方向概率来自模拟种子的收盘方向投票；路径分位数来自模拟路径重采样，不是独立交易日')
  })

  it('labels real-style snapshots without truth as not scored, not synthetic', async () => {
    const caveats = await scoreWithBundle((bundle) => {
      delete (bundle.manifest as { fixture?: unknown }).fixture
    })
    expect(caveats).toContain('该快照未启用真值评分，仅供过程参考')
    expect(caveats).not.toContain('合成夹具：评分流程仅用于演示，不计入准确率')
  })

  it('does not construct a history baseline from archive rows without a verified trading calendar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aby-history-gate-'))
    try {
      const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05' })
      delete bundle.manifest.fixture
      const daily = bundle.baselineDaily[0]!
      bundle.baselineDaily = [
        { ...daily, sourceMark: 'real', tradeDate: '2025-12-31', availableAt: '2025-12-31T15:30:00+08:00', close: 3.8 },
        { ...daily, sourceMark: 'real', availableAt: '2026-01-05T15:30:00+08:00', close: 4.1 },
      ]
      writeSnapshot(join(dir, bundle.manifest.replayDate), bundle)
      const runtime = new SandboxRuntime({ snapshotRoot: dir, runStorePath: nextStore() })
      const status = await runtime.startRun({ date: bundle.manifest.replayDate })
      const history = runtime.getScore(status.runId).score.history
      expect(history?.n).toBe(0)
      expect(history?.degraded).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('adds no synthetic or missing-truth caveat when a non-fixture snapshot is scoring enabled', async () => {
    const caveats = await scoreWithBundle((bundle) => {
      delete (bundle.manifest as { fixture?: unknown }).fixture
      bundle.manifest.sealed.scoringAllowed = true
    })
    expect(caveats).not.toContain('合成夹具：评分流程仅用于演示，不计入准确率')
    expect(caveats).not.toContain('该快照未启用真值评分，仅供过程参考')
  })
})

it('keeps fixture and unauthorized truth out of real batch aggregates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aby-batch-gate-'))
  try {
    const fixture = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    fixture.manifest.sealed.scoringAllowed = true
    writeSnapshot(join(dir, '2026-01-06'), fixture)
    const blocked = makeFixtureBundle({ replayDate: '2026-01-07', baselineDay: '2026-01-06', seed: 42 })
    delete blocked.manifest.fixture
    blocked.manifest.sealed.scoringAllowed = false
    writeSnapshot(join(dir, '2026-01-07'), blocked)
    const runtime = new SandboxRuntime({ snapshotRoot: dir, runStorePath: nextStore() })
    const batch = await runtime.runBatch({ days: 2 })
    expect(batch.snapshotCount).toBe(2)
    expect(batch.days.map(day => [day.scored, day.realizedReturn, day.brier])).toEqual([
      [false, null, null], [false, null, null],
    ])
    expect(batch.aggregate.scoredDays).toBe(0)
    expect(batch.aggregate.meanBrier).toBeNull()
    expect(batch.fiveDay).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

async function scoreWithBundle(mutate: (bundle: SnapshotBundle) => void): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'aby-caveat-'))
  try {
    const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
    mutate(bundle)
    writeSnapshot(join(dir, '2026-01-06'), bundle)
    const runtime = new SandboxRuntime({ snapshotRoot: dir, defaultDate: '2026-01-06', runStorePath: join(dir, 'runs') })
    const status = await runtime.startRun({ date: '2026-01-06' })
    return runtime.getScore(status.runId).caveats
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function fetchJson(url: string, init?: RequestInit): Promise<Response> {
  return await fetch(url, { headers: { host: new URL(url).host, ...init?.headers } })
}

describe('news provenance in the state view', () => {
  async function newsWithBundle(mutate: (bundle: SnapshotBundle) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'aby-news-'))
    try {
      const bundle = makeFixtureBundle({ replayDate: '2026-01-06', baselineDay: '2026-01-05', seed: 42 })
      mutate(bundle)
      writeSnapshot(join(dir, '2026-01-06'), bundle)
      const runtime = new SandboxRuntime({ snapshotRoot: dir, defaultDate: '2026-01-06', runStorePath: join(dir, 'runs') })
      const status = await runtime.startRun({ date: '2026-01-06' })
      return runtime.getState(status.runId).news
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('flags a lexicon-derived tone instead of presenting it as a source value', async () => {
    const news = await newsWithBundle((bundle) => {
      bundle.news = bundle.news.map((item, index) => (index === 0 ? { ...item, sourceMark: 'real' as const, fieldMarks: { tone: 'proxy' as const, salience: 'proxy' as const } } : item))
    })
    const derived = news.find((item) => item.toneDerived === true)
    expect(derived).toBeDefined()
    expect(derived!.sourceMark).toBe('real')
    const authored = news.filter((item) => item.toneDerived !== true)
    expect(authored.length).toBe(news.length - 1)
    for (const item of authored) expect(item.sourceMark).toBe('simulated')
  })

  it('leaves an unscored headline visible with tone null rather than a neutral 0.5', async () => {
    const news = await newsWithBundle((bundle) => {
      bundle.news = bundle.news.map((item) => ({ ...item, sourceMark: 'real' as const, tone: null, salience: null }))
    })
    expect(news.length).toBeGreaterThan(0)
    for (const item of news) {
      expect(item.tone).toBeNull()
      expect(item.toneDerived).toBeFalsy()
    }
  })
})

function httpGet(url: string, headers: Record<string, string> = {}): Promise<{ status: number; json: () => Promise<any>; text: () => Promise<string> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          json: () => Promise.resolve(JSON.parse(body)),
          text: () => Promise.resolve(body),
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * T0.5: `/api/health` used to answer `{ok:true}` no matter what — zero scheduler jobs and
 * months-stale data still read green. These tests pin the honest contract: `ok` follows real
 * staleness/wiring and every failing condition is named in `reasons`.
 */
describe('/api/health honest reporting', () => {
  it('reports ok:false with non-empty reasons for the dead state (no jobs + stale data)', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, runStorePath: nextStore() })
    // A real scheduler with zero jobs — the loop is wired but has nothing to run.
    const scheduler = new SandboxScheduler(runtime, join(nextStore(), 'scheduler.json'))
    // Freeze the clock far past the newest snapshot's session close so staleness is deterministic.
    const now = new Date('2026-12-20T00:00:00+08:00')
    const panel = new PanelServer(runtime, { staticDir: 'packages/web/dist', scheduler, now: () => now })
    const { origin } = await panel.start()
    try {
      const health = await fetch(`${origin}/api/health`)
      expect(health.status).toBe(200)
      const body = await health.json() as {
        ok: boolean
        reasons: string[]
        activeRuns: number
        schedulerJobCount: number
        lastSnapshotDate: string | null
        lastSnapshotAgeHours: number | null
        lastCycleAt: string | null
        lastRunStatus: string | null
        thresholds: { staleSnapshotHours: number }
      }
      expect(body.ok).toBe(false)
      expect(body.reasons.length).toBeGreaterThan(0)
      expect(body.reasons).toContain('no-scheduled-jobs')
      expect(body.reasons.some((reason) => reason.startsWith('snapshot-stale'))).toBe(true)
      expect(body.schedulerJobCount).toBe(0)
      expect(body.lastSnapshotDate).not.toBeNull()
      expect(body.lastSnapshotAgeHours).not.toBeNull()
      expect(body.lastSnapshotAgeHours!).toBeGreaterThan(STALE_SNAPSHOT_HOURS)
      expect(body.thresholds.staleSnapshotHours).toBe(STALE_SNAPSHOT_HOURS)
      // Legacy field is preserved so existing callers do not break.
      expect(typeof body.activeRuns).toBe('number')
    } finally {
      await panel.close()
    }
  })

  it('reports ok:true with empty reasons when a job exists and data is fresh', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, runStorePath: nextStore() })
    const scheduler = new SandboxScheduler(runtime, join(nextStore(), 'scheduler.json'))
    scheduler.create({ at: '15:05', date: '2026-01-06' })
    // Newest snapshot close + 6h: fresh relative to the 72h threshold.
    const lastDate = [...runtime.listSnapshotDates()].sort().at(-1)!
    const fresh = new Date(Date.parse(`${lastDate}T15:00:00+08:00`) + 6 * 3_600_000)
    const panel = new PanelServer(runtime, { staticDir: 'packages/web/dist', scheduler, now: () => fresh })
    const { origin } = await panel.start()
    try {
      const body = await (await fetch(`${origin}/api/health`)).json() as { ok: boolean; reasons: string[]; schedulerJobCount: number; lastSnapshotAgeHours: number | null }
      expect(body.schedulerJobCount).toBe(1)
      expect(body.lastSnapshotAgeHours).toBeLessThanOrEqual(STALE_SNAPSHOT_HOURS)
      expect(body.reasons).toEqual([])
      expect(body.ok).toBe(true)
    } finally {
      await panel.close()
    }
  })
})

/**
 * T0.3: `processDistorted` in the review-gap attribution was `result.processMetrics ? true : false`
 * — a ternary on an always-truthy object, so the panel permanently claimed "process distorted".
 * It now forwards the engine's own verdict. We drive a real run and assert the attribution matches
 * the engine score (and is false on a clean fixture) instead of trusting the panel to recompute.
 */
describe('process distortion attribution honesty', () => {
  it('forwards the engine verdict instead of always-true', async () => {
    const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, seed: 42, runStorePath: nextStore() })
    const status = await runtime.startRun({ date: '2026-01-06' })
    const score = runtime.getScore(status.runId, 'baseline').score
    const attribution = runtime.getReviewGap(status.runId, 'baseline').attribution
    expect(attribution.processDistorted).toBe(score.processDistorted === true)
    // The clean fixture is not distorted; the old always-true bug would fail this.
    expect(score.processDistorted).toBe(false)
    expect(attribution.processDistorted).toBe(false)
  })
})
