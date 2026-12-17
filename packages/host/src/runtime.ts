import type {
  AgentSummary,
  AuditView,
  BasketView,
  BatchRequest,
  BatchView,
  DecisionView,
  FactorLaneView,
  SeriesPoint,
  BranchView,
  CohortFlow,
  InjectionRequest,
  InjectionResult,
  LeakageProbeResult,
  RunRequest,
  RunStatus,
  Scenario,
  ScoreView,
  Rolling5View,
  ReviewView,
  SocialPathView,
  SocialView,
  StateView,
} from '@aby/contracts'
import { canonicalJson, sha256Hex } from '@aby/contracts'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Checkpoint, LlmClient, MarketSnapshot, NewsItem, PcfSnapshot, ProcessDistortion, RunResult, SnapshotBundle, TradingDay } from '@aby/contracts'
import type { LlmCacheStore } from '@aby/engine'
import { ForecastStore, type BeliefCurveRecord } from './forecastStore.ts'
import { estimateImpact, impactCoefficientFrom, DEFAULT_IMPACT_COEFFICIENT, estimateBaselineVol, buildBeliefCurve, buildFactorLaneSeries, fitCohortMapping, COHORT_ORDER, isStructuralParameter, type MappingSample, type CohortMappingView } from '@aby/engine'
import { detectPatterns, fiveDayQuantiles, forkRun, resumeFromCheckpoint, runEnsemble, runReplayBatch, runRollingScenario, summarizeLeakage, leakageCaseFromBars, type LeakageCase, timelineFor, nextTradingDay, audienceMatches, IntentLayer, IntentView } from '@aby/engine'
import { createMarketSnapshot, loadSnapshot, eligibleSealedOutcome, verifiedFiveDayOutcomeReturns, replayInputs } from '@aby/data'
import { RunStore, type StoredRunMeta } from './runStore.ts'

export interface RuntimeConfig {
  snapshotRoot: string
  defaultDate?: TradingDay
  agentCount?: number
  tickMinutes?: 1 | 5
  seed?: number
  maxBranches?: number
  leakageGuess?: (day: TradingDay) => 'up' | 'down'
  leakagePredict?: (day: TradingDay, bundle: SnapshotBundle) => Promise<'up' | 'down'>
  llm?: LlmClient
  llmCache?: LlmCacheStore
  socialGraph?: boolean
  closingAuction?: boolean
  arbitrage?: boolean
  runStorePath?: string
  /**
   * T1.4: explicit forecast root. Without this the root is derived from
   * `runStorePath/../forecasts`, which made it impossible to run a cycle against
   * a scratch store without also writing the repo's real `forecasts/` directory.
   */
  forecastRoot?: string
}

interface RunRecord {
  runId: string
  date: TradingDay
  scenario: Scenario
  snapshot: MarketSnapshot
  bundle: SnapshotBundle
  baseline: RunResult
  branches: Map<string, RunResult>
  branchViews: BranchView[]
  status: RunStatus
  createdAt: string
}

export interface PreopenScenario {
  id: 'A' | 'B' | 'C'
  label: string
  probability: number
  openRange: [number, number]
  pathBand: { p10: number; p50: number; p90: number }
  triggers: string[]
  narrative: string
}

export interface ReviewGapView {
  runId: string
  date: TradingDay
  scored: boolean
  blockedReason?: string
  realized: number | null
  direction: { predicted: 'up' | 'down' | 'flat' | null; hit: boolean | null }
  magnitudeError: number | null
  path: { inBand: number; outBand: number; bandCoverage: number | null }
  quantiles: { p10: number; p50: number; p90: number } | null
  /** DS-1: the distributional path score from RunResult.score.path (null when the run predates it). */
  pathScore?: {
    crps: number | null
    normalizedCrps: number | null
    coverage: number | null
    ticksScored: number
    ticksTotal: number
    pathsUsed: number
    lowVariation: boolean
  } | null
  /** DS-1: per-tick predictive band (p10/p50/p90) for the gap board's band chart. */
  bandSeries?: Array<{ tick: number; p10: number; p50: number; p90: number }>
  realizedTicks: Array<{ tick: number; at: string; return: number | null; volume: number }>
  attribution: {
    layers: IntentLayer[]
    news: Array<{ title: string; tone: number | null; availableAt: string }>
    processDistorted: boolean
    /** The engine's structured reason; null when the process was not distorted. */
    processDistortion?: ProcessDistortion | null
    volatility: number | null
  }
  caveats: string[]
}

export interface PreopenForecast {
  runId: string
  branchId?: string
  date: TradingDay
  scenarios: PreopenScenario[]
  model: { pUp: number; pDown: number; pFlat: number; quantiles: { p10: number; p50: number; p90: number }; iterations: number | null }
  caveats: string[]
}

export class SandboxRuntime {
  readonly forecastStore: ForecastStore
  private readonly runs = new Map<string, RunRecord>()
  private readonly snapshots = new Map<TradingDay, SnapshotBundle>()
  private readonly active = new Map<string, { controller: AbortController; status: RunStatus }>()
  private readonly store?: RunStore
  private batchCache?: BatchView
  private readonly impactCache = new Map<TradingDay, { date: TradingDay; coefficient: number; estimate: ReturnType<typeof estimateImpact>; default: number }>()
  private readonly mappingCache = new Map<string, CohortMappingView>()
  private sequence = 0
  private probing = false
  private leakageRisk = false
  private readonly config: Required<Pick<RuntimeConfig, 'snapshotRoot' | 'agentCount' | 'tickMinutes' | 'seed' | 'maxBranches'>> & RuntimeConfig

  constructor(config: RuntimeConfig) {
    this.config = {
      snapshotRoot: config.snapshotRoot,
      defaultDate: config.defaultDate,
      agentCount: config.agentCount ?? 30,
      tickMinutes: config.tickMinutes ?? 5,
      seed: config.seed ?? 42,
      maxBranches: config.maxBranches ?? 5,
      leakageGuess: config.leakageGuess,
      leakagePredict: config.leakagePredict,
      llm: config.llm,
      llmCache: config.llmCache ?? new Map(),
      socialGraph: config.socialGraph ?? true,
      closingAuction: config.closingAuction ?? true,
      arbitrage: config.arbitrage ?? true,
      runStorePath: config.runStorePath,
      forecastRoot: config.forecastRoot,
    }
    this.store = config.runStorePath ? new RunStore(config.runStorePath) : undefined
    this.forecastStore = new ForecastStore(config.forecastRoot ?? (config.runStorePath ? join(config.runStorePath, '..', 'forecasts') : join(process.cwd(), 'forecasts')))
    this.loadStoredRuns()
  }

  private loadStoredRuns(): void {
    if (!this.store) return
    for (const meta of this.store.listMetas()) {
      if (meta.status !== 'done' || this.runs.has(meta.runId)) continue
      const result = this.store.readResult(meta.runId)
      if (!result) continue
      try {
        const bundle = this.loadBundle(meta.date)
        this.runs.set(meta.runId, {
          runId: meta.runId,
          date: meta.date,
          scenario: meta.scenario,
          snapshot: createMarketSnapshot(bundle),
          bundle,
          baseline: result,
          branches: new Map([['baseline', result]]),
          branchViews: [{ ...result.branch, active: true }],
          status: {
            runId: meta.runId,
            date: meta.date,
            status: 'done',
            tick: result.finalMarket.tickIndex,
            progress: 1,
            branchId: 'baseline',
            recovered: meta.recovered,
          },
          createdAt: meta.createdAt,
        })
        this.sequence++
      } catch {
        // A snapshot may have been removed; the stored run stays on disk but is not hydrated.
      }
    }
  }

  setLlmClient(client: LlmClient): void {
    this.config.llm = client
  }

  setLlmCache(cache: LlmCacheStore): void {
    this.config.llmCache = cache
  }

  setLeakagePredict(predict: (day: TradingDay, bundle: SnapshotBundle) => Promise<'up' | 'down'>): void {
    this.config.leakagePredict = predict
  }

  listRuns(limit = 20): RunStatus[] {
    const stored = [...this.runs.values()].map((run) => ({ ...run.status }))
    const running = [...this.active.values()].map((entry) => ({ ...entry.status }))
    return [...stored, ...running].slice(-limit)
  }

  getRun(runId: string): RunRecord {
    const run = this.runs.get(runId)
    if (!run) throw new RuntimeError('sandbox/run-not-found', `run ${runId} 不存在`)
    return run
  }

  async startRun(request: RunRequest = {}): Promise<RunStatus> {
    const date = request.date && request.date !== 'next'
      ? request.date
      : request.date === 'next' || request.mode === 'live'
        ? nextTradingDay(this.latestSnapshotDate())
        : this.config.defaultDate ?? this.latestSnapshotDate()
    const bundle = this.loadBundle(date)
    if (bundle.manifest.readiness.market.state !== 'ready' && request.confirmReadiness !== true) {
      throw new RuntimeError(
        'sandbox/readiness-blocked',
        `行情数据未就绪（${bundle.manifest.readiness.market.detail}）；确认后可用 confirmReadiness 运行`,
      )
    }
    const snapshot = createMarketSnapshot(bundle)
    let runId = ''
    do {
      runId = `run-${date}-${request.seed ?? this.config.seed}-${++this.sequence}`
    } while (this.runs.has(runId) || this.active.has(runId))
    const scenario: Scenario = {
      scenarioId: runId,
      tradingDay: date,
      snapshotId: bundle.manifest.snapshotId,
      seed: request.seed ?? this.config.seed,
      tickMinutes: request.tickMinutes ?? this.config.tickMinutes,
      agentTemplateId: `roster-${request.agentCount ?? this.config.agentCount}`,
      interventions: [],
      options: {
        socialGraph: request.socialGraph ?? this.config.socialGraph ?? true,
        contagion: request.contagion ?? true,
        sentimentTemperature: 0,
        closingAuction: this.config.closingAuction ?? true,
        arbT0: request.arbitrage ?? this.config.arbitrage ?? true,
        maxAgents: request.agentCount ?? this.config.agentCount,
      },
    }
    const controller = new AbortController()
    const status: RunStatus = { runId, date, status: 'running', tick: -1, progress: 0, branchId: 'baseline' }
    this.active.set(runId, { controller, status })
    const meta: StoredRunMeta = {
      runId,
      date,
      createdAt: new Date().toISOString(),
      status: 'running',
      scenario,
      seedCount: 3,
    }
    this.store?.begin(meta)
    const task = this.executeRun({ runId, date, bundle, snapshot, scenario, controller, status, createdAt: meta.createdAt })
    if (request.background) {
      void task.catch(() => undefined)
      return { ...status }
    }
    return task
  }

  private async executeRun(input: {
    runId: string
    date: TradingDay
    bundle: SnapshotBundle
    snapshot: MarketSnapshot
    scenario: Scenario
    controller: AbortController
    status: RunStatus
    createdAt: string
  }): Promise<RunStatus> {
    const { runId, date, bundle, snapshot, scenario, controller, status } = input
    try {
      const totalTicks = scenario.tickMinutes === 1 ? 240 : 48
      const baseline = await runEnsemble({
        runId,
        scenario,
        snapshot,
        sealedBars: bundle.sealedBars,
        seedCount: 3,
        ...this.scoreHistory(bundle),
        llm: this.config.llm,
        llmCache: this.config.llmCache,
        signal: controller.signal,
        onEvent: (event) => {
          if (event.tickIndex >= 0 && event.tickIndex + 1 > status.tick) {
            status.tick = event.tickIndex
            status.progress = Math.min(0.99, (event.tickIndex + 1) / totalTicks)
          }
          this.store?.appendEvent(runId, event)
        },
        onCheckpoint: (checkpoint) => this.store?.appendCheckpoint(runId, checkpoint),
      })
      const cache = this.config.llmCache as { save?: () => void }
      cache?.save?.()
      const branchView: BranchView = { ...baseline.branch, active: true }
      const record: RunRecord = {
        runId,
        date,
        scenario,
        snapshot,
        bundle,
        baseline,
        branches: new Map([['baseline', baseline]]),
        branchViews: [branchView],
        status: {
          runId,
          date,
          status: 'done',
          tick: baseline.finalMarket.tickIndex,
          progress: 1,
          branchId: 'baseline',
        },
        createdAt: input.createdAt,
      }
      this.runs.set(runId, record)
      this.store?.finish(runId, baseline)
      return { ...record.status }
    } catch (error) {
      if (controller.signal.aborted) {
        this.store?.cancel(runId)
        throw new RuntimeError('sandbox/cancelled', `run ${runId} 已取消，未产生评分`)
      }
      this.store?.fail(runId, error instanceof Error ? error.message : String(error))
      throw error
    } finally {
      this.active.delete(runId)
    }
  }

  cancelRun(runId: string): boolean {
    const entry = this.active.get(runId)
    if (!entry) return false
    entry.controller.abort()
    entry.status.status = 'cancelled'
    entry.status.error = { code: 'sandbox/cancelled', message: '运行已取消' }
    return true
  }

  getRunStatus(runId: string): RunStatus | undefined {
    const active = this.active.get(runId)
    if (active) return { ...active.status }
    const record = this.runs.get(runId)
    if (record) return { ...record.status }
    if (this.store) {
      try {
        const meta = this.store.readMeta(runId)
        return {
          runId,
          date: meta.date,
          status: meta.status,
          tick: -1,
          progress: 0,
          branchId: 'baseline',
          error: meta.error ? { code: 'sandbox/failed', message: meta.error } : undefined,
        }
      } catch {
        return undefined
      }
    }
    return undefined
  }

  async resumeRun(runId: string): Promise<RunStatus> {
    const existing = this.runs.get(runId)
    if (existing) return { ...existing.status }
    if (!this.store) throw new RuntimeError('sandbox/store-unavailable', '未配置运行存档目录，无法恢复')
    const meta = this.store.readMeta(runId)
    const result = this.store.readResult(runId)
    if (meta.status === 'done' && result) {
      const bundle = this.loadBundle(meta.date)
      const record = this.hydrate(meta, result, bundle)
      this.runs.set(runId, record)
      return { ...record.status }
    }
    if (meta.status === 'cancelled') throw new RuntimeError('sandbox/cancelled', `run ${runId} 已取消，不能恢复评分`)
    const { events, checkpoints } = this.store.partial(runId)
    const checkpoint = checkpoints.at(-1)
    if (!checkpoint) throw new RuntimeError('sandbox/checkpoint-missing', `run ${runId} 没有可恢复的 checkpoint`)
    this.store.truncate(runId, checkpoint.eventSeq, checkpoint.tickIndex)
    this.store.markResumed(runId)
    const bundle = this.loadBundle(meta.date)
    const controller = new AbortController()
    const status: RunStatus = { runId, date: meta.date, status: 'running', tick: checkpoint.tickIndex, progress: checkpoint.tickIndex / 48, branchId: 'baseline', recovered: true }
    this.active.set(runId, { controller, status })
    try {
      const resumed = await resumeFromCheckpoint({
        runId,
        scenario: meta.scenario,
        snapshot: createMarketSnapshot(bundle),
        sealedBars: bundle.sealedBars,
        llm: this.config.llm,
        llmCache: this.config.llmCache,
        checkpoint,
        priorEvents: events,
        priorCheckpoints: checkpoints,
        signal: controller.signal,
        onEvent: (event) => this.store?.appendEvent(runId, event),
        onCheckpoint: (item) => this.store?.appendCheckpoint(runId, item),
      })
      const record = this.hydrate({ ...meta, recovered: true }, resumed, bundle)
      record.status = {
        runId,
        date: meta.date,
        status: 'done',
        tick: resumed.finalMarket.tickIndex,
        progress: 1,
        branchId: 'baseline',
        recovered: true,
      }
      this.runs.set(runId, record)
      this.store.finish(runId, resumed)
      return { ...record.status }
    } catch (error) {
      if (controller.signal.aborted) {
        this.store.cancel(runId)
        throw new RuntimeError('sandbox/cancelled', `run ${runId} 已取消，未产生评分`)
      }
      this.store.fail(runId, error instanceof Error ? error.message : String(error))
      throw error
    } finally {
      this.active.delete(runId)
    }
  }

  private hydrate(meta: StoredRunMeta, result: RunResult, bundle: SnapshotBundle): RunRecord {
    return {
      runId: meta.runId,
      date: meta.date,
      scenario: meta.scenario,
      snapshot: createMarketSnapshot(bundle),
      bundle,
      baseline: result,
      branches: new Map([['baseline', result]]),
      branchViews: [{ ...result.branch, active: true }],
      status: {
        runId: meta.runId,
        date: meta.date,
        status: 'done',
        tick: result.finalMarket.tickIndex,
        progress: 1,
        branchId: 'baseline',
        recovered: meta.recovered,
      },
      createdAt: meta.createdAt,
    }
  }

  getState(runId: string, branchId = 'baseline', tick?: number): StateView {
    const run = this.getRun(runId)
    const result = run.branches.get(branchId) ?? run.baseline
    const checkpoint = tick === undefined
      ? undefined
      : result.checkpoints.filter((item) => item.tickIndex <= tick).sort((a, b) => b.tickIndex - a.tickIndex)[0]
    const visibleSeq = checkpoint?.eventSeq ?? Number.MAX_SAFE_INTEGER
    const events = result.events.filter((event) => event.seq <= visibleSeq)
    const market = checkpoint?.market ?? result.finalMarket
    const agents = checkpoint?.agents ?? result.agents
    const flows = computeFlows(events, agents)
    const news: StateView['news'] = run.bundle.news
      .filter((item) => item.availableAt <= market.asOf)
      .map((item) => ({
        newsId: item.newsId,
        title: item.title,
        tone: item.tone,
        availableAt: item.availableAt,
        publishedAt: item.publishedAt,
        sourceName: item.sourceName,
        sourceMark: item.sourceMark,
        toneDerived: item.fieldMarks?.tone === 'proxy',
      }))
    if (result.scenario.interventions.some((item) => item.kind === 'news' && item.at <= market.tickIndex)) {
      for (const item of result.scenario.interventions) {
        if (item.kind === 'news' && item.payload.headline && item.at <= market.tickIndex) {
          news.push({ newsId: item.interventionId, title: item.payload.headline, tone: item.payload.tone ?? 0.5, availableAt: market.asOf, audience: item.audience, publishedAt: market.asOf, sourceName: '用户注入', sourceMark: 'simulated' })
        }
      }
    }
    return {
      runId,
      branchId,
      tick: market.tickIndex,
      session: market.session,
      date: run.date,
      market,
      basis: checkpoint?.basis ?? result.checkpoints.at(-1)?.basis,
      futures: checkpoint?.futures ?? result.checkpoints.at(-1)?.futures,
      agents: agents.map((agent): AgentSummary => ({
        agentId: agent.profile.agentId,
        name: agent.profile.name,
        role: agent.profile.role,
        cohort: agent.profile.cohort,
        cash: agent.state.portfolio.cash,
        positionQty: agent.state.portfolio.lots.reduce((sum, lot) => sum + lot.qty, 0),
        pnlDay: agent.state.portfolio.realizedPnlDay + agent.state.memory.recentPnl.reduce((sum, value) => sum + value, 0),
        states: agent.state.states,
        lastReason: agent.state.lastChange?.detail,
      })),
      flows,
      news,
      readiness: run.bundle.manifest.readiness,
      forecast: result.forecast,
      score: result.score,
      branches: run.branchViews.map((branch) => ({ ...branch, active: run.branches.has(branch.branchId) })),
      processMetrics: checkpoint?.processMetrics ?? result.processMetrics,
      structural: checkpoint?.structural ?? result.checkpoints.at(-1)?.structural,
      missing: Object.entries(run.bundle.manifest.readiness)
        .filter(([, value]) => value.state !== 'ready')
        .map(([key]) => key as StateView['missing'][number]),
      social: this.socialView(result, market.tickIndex),
      basket: this.basketView(run.bundle.pcf, checkpoint ?? result.checkpoints.at(-1)),
    }
  }

  private basketView(pcf: PcfSnapshot | undefined, checkpoint: Checkpoint | undefined): BasketView | undefined {
    if (!pcf || !checkpoint?.basketPrices) return undefined
    const totalWeight = pcf.constituents.reduce((sum, item) => sum + Math.max(0, item.weight), 0)
    if (totalWeight <= 0) return undefined
    return {
      nav: checkpoint.basketNav ?? 0,
      premium: checkpoint.market.premium ?? 0,
      indexLevel: checkpoint.basketIndex ?? 4000,
      baseLevel: 4000,
      constituents: pcf.constituents
        .map((item) => ({
          symbol: item.symbol,
          weight: Math.round((Math.max(0, item.weight) / totalWeight) * 1e6) / 1e6,
          price: checkpoint.basketPrices?.[item.symbol] ?? 0,
        }))
        .filter((item) => item.price > 0),
      source: pcf.sourceMark,
      fallback: pcf.fallback,
    }
  }

  private socialView(result: RunResult, tick: number): SocialView {
    const paths: SocialPathView[] = []
    for (const event of result.events) {
      if (event.type !== 'social_contagion' || event.tickIndex > tick) continue
      for (const path of event.paths) paths.push({ ...path, tick: event.tickIndex })
    }
    const recent = paths.slice(-40)
    const rootCounts = new Map<string, number>()
    for (const path of paths) {
      const root = path.root ?? path.source
      rootCounts.set(root, (rootCounts.get(root) ?? 0) + 1)
    }
    const roots = [...rootCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([agentId, count]) => ({ agentId, share: paths.length > 0 ? round(count / paths.length) : 0 }))
    const depthCounts = new Map<number, number>()
    for (const path of paths) {
      const depth = path.depth ?? 1
      depthCounts.set(depth, (depthCounts.get(depth) ?? 0) + 1)
    }
    return {
      enabled: result.scenario.options.socialGraph,
      contagion: result.scenario.options.contagion,
      paths: recent,
      cascade: paths.length,
      maxDepth: paths.reduce((max, path) => Math.max(max, path.depth ?? 1), 0),
      roots,
      depthHistogram: [...depthCounts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([depth, count]) => ({ depth, count })),
    }
  }

  resolveTick(runId: string, value: number | string): number {
    return this.parseTick(this.getRun(runId), value)
  }

  /**
   * DS-4: rolling four-bucket ↔ cohort mapping. Only runs dated on or before
   * `asOf` enter the fit, so a historical intent view never sees future data.
   * Repeated runs on one date are averaged to reduce seed-specific noise.
   */
  private getCohortMapping(asOf: TradingDay): CohortMappingView {
    const key = `${asOf}:${this.runs.size}`
    const cached = this.mappingCache.get(key)
    if (cached) return cached
    const byDate = new Map<TradingDay, RunRecord[]>()
    for (const run of this.runs.values()) {
      if (run.date > asOf || run.status.status !== 'done') continue
      const list = byDate.get(run.date) ?? []
      list.push(run)
      byDate.set(run.date, list)
    }
    const samples: MappingSample[] = []
    for (const date of [...byDate.keys()].sort()) {
      const runs = byDate.get(date)!
      const flow = runs[0]!.bundle.fundFlow[0]
      const real = [flow?.superLarge, flow?.large, flow?.medium, flow?.small]
        .map((value) => typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN)
      const simSums = COHORT_ORDER.map(() => 0)
      let counted = 0
      for (const run of runs) {
        const result = run.branches.get('baseline') ?? run.baseline
        const flows = computeFlows(result.events, result.agents)
        for (let index = 0; index < COHORT_ORDER.length; index += 1) {
          // Fill.notional is cents; fund-flow buckets are yuan.
          simSums[index]! += (flows.find((item) => item.cohort === COHORT_ORDER[index])?.netBuy ?? 0) / 100
        }
        counted += 1
      }
      samples.push({
        date,
        real,
        sim: simSums.map((value) => counted > 0 ? value / counted : 0),
        mainNetInflow: typeof flow?.mainNetInflow === 'number' && Number.isFinite(flow.mainNetInflow) ? flow.mainNetInflow : null,
      })
    }
    const fitted = fitCohortMapping(samples, { asOf, bootstrapIterations: 200, seed: 42, normalizeScale: true })
    this.mappingCache.set(key, fitted)
    return fitted
  }

  /**
   * P2-1: post-session intent inversion. Feeds the day's REAL fundflow / outcome
   * bars / margin into the pattern library and reports which of the six game
   * patterns match, with an evidence chain per match.
   */
  getIntent(runId: string, branchId = 'baseline'): IntentView {
    const run = this.getRun(runId)
    const result = run.branches.get(branchId) ?? run.baseline
    const fundFlow = run.bundle.fundFlow[0]
    const outcomeBars = run.bundle.sealedBars
    const baselineBars = run.bundle.baselineBars
    const priorClose = run.bundle.baselineBars.at(-1)?.close ?? null
    const dailyReturn = outcomeBars && outcomeBars.length > 0 && priorClose
      ? outcomeBars[outcomeBars.length - 1]!.close / priorClose - 1
      : null
    const firstMargin = fundFlow?.marginBalance ?? null
    const marginBalanceChange = firstMargin === null ? null : 0
    const matches = detectPatterns({
      fundflow: fundFlow,
      bars5m: baselineBars,
      outcomeBars5m: outcomeBars ?? [],
      marginBalanceChange,
      dailyReturn,
    })
    // Layer-level comparison: simulated per-cohort net flow vs the real four-bucket
    // split (buckets are amount-size tiers, not cohorts — the mapping is a hypothesis).
    const flows = computeFlows(result.events, result.agents)
    const real = {
      superLarge: fundFlow?.superLarge ?? null,
      large: fundFlow?.large ?? null,
      medium: fundFlow?.medium ?? null,
      small: fundFlow?.small ?? null,
    }
    const cohortMapping = this.getCohortMapping(run.date)
    const layers: IntentLayer[] = ([
      { role: 'institution', bucket: 'superLarge' as const },
      { role: 'quant', bucket: 'large' as const },
      { role: 'hot_money', bucket: 'medium' as const },
      { role: 'retail', bucket: 'small' as const },
    ] as const).map(({ role, bucket }) => {
      const realNet: number | null = real[bucket]
      const sim = flows.find((flow) => flow.cohort === role)
      const simNet = sim?.netBuy ?? 0
      const column = cohortMapping.matrix.find((item) => item.cohort === role)
      const best = column?.shares.reduce((winner, cell) => !winner || cell.value > winner.value ? cell : winner, undefined as (typeof column.shares)[number] | undefined)
      const confidence = best?.confidence === 'high' ? 0.8 : best?.confidence === 'medium' ? 0.5 : 0.2
      return {
        role,
        netFlowReal: realNet,
        netFlowSim: simNet,
        directionReal: realNet === null ? 'unknown' as const : realNet > 0 ? 'in' as const : realNet < 0 ? 'out' as const : 'flat' as const,
        directionSim: simNet === 0 ? 'flat' as const : simNet > 0 ? 'in' as const : 'out' as const,
        agreement: realNet === null ? null : (realNet > 0) === (simNet > 0),
        ...(best ? { mappingConfidence: confidence, mappedShare: { bucket: best.bucket, value: best.value, ci: best.ci } } : {}),
      }
    })
    return {
      runId,
      date: run.bundle.manifest.replayDate,
      patterns: matches,
      layers,
      cohortMapping,
      fit: { note: `${cohortMapping.note}；pattern library v1 (rule-based)` },
      unknowable: [...cohortMapping.unknowable, '具体是哪家机构/席位——公开数据只到资金分档，不做单主体断言'],
    }
  }

  /**
   * P2-2: opening scenarios are illustrations, not probability estimates.
   * Freeze the first view for each run and branch independently.
   *
   * T1.4: `options.provenance` lets the caller state how the freeze relates to
   * the session. Omitted, the store classifies it from the freeze instant, so a
   * post-close call is recorded as `post_hoc` instead of being mislabelled
   * pre-open.
   */
  getPreopenForecast(
    runId: string,
    branchId = 'baseline',
    options: { provenance?: import('./forecastStore.ts').ForecastProvenance; now?: () => Date } = {},
  ): PreopenForecast {
    const run = this.getRun(runId)
    const result = this.requireBranch(run, branchId)
    // Hydration restores only the baseline, so a new fork can reuse an old branch label.
    const branchRevision = branchId === 'baseline' ? undefined : result.eventLogHash
    const existing = this.forecastStore.forecast(run.bundle.manifest.replayDate, runId, branchId, branchRevision)
    if (existing) return existing.payload as unknown as PreopenForecast
    const forecast = result.forecast.daily
    const pUp = forecast.pUp ?? 0
    const pDown = forecast.pDown ?? 0
    const pFlat = forecast.pFlat ?? 0
    const seedCount = result.forecast.seeds.length
    const scenarios = [
      {
        id: 'A' as const,
        label: '消息驱动高开',
        probability: pUp,
        openRange: [0.1, Math.max(0.3, forecast.quantiles.p90 * 100)] as [number, number],
        pathBand: { p10: forecast.quantiles.p10, p50: forecast.quantiles.p50, p90: forecast.quantiles.p90 },
        triggers: ['盘前 tone>0.55', '超大单开盘净流入'],
        narrative: '利好消息被资金跟进，上午冲高后震荡（假设，非断言）',
      },
      {
        id: 'B' as const,
        label: '平开跟随多空拉锯',
        probability: pFlat,
        openRange: [-0.1, 0.1] as [number, number],
        pathBand: { p10: forecast.quantiles.p10, p50: forecast.quantiles.p50, p90: forecast.quantiles.p90 },
        triggers: ['盘前 tone∈[0.45,0.55]', '资金流无方向'],
        narrative: '多空均衡，日内窄幅震荡后择向（假设，非断言）',
      },
      {
        id: 'C' as const,
        label: '低开修复或破位',
        probability: pDown,
        openRange: [Math.min(-0.3, forecast.quantiles.p10 * 100), -0.1] as [number, number],
        pathBand: { p10: forecast.quantiles.p10, p50: forecast.quantiles.p50, p90: forecast.quantiles.p90 },
        triggers: ['盘前 tone<0.45', '超大单净流出延续'],
        narrative: '利空发酵或承接不足，低开后测试支撑（假设，非断言）',
      },
    ]
    const payload = {
      runId,
      branchId,
      date: run.bundle.manifest.replayDate,
      model: { pUp, pDown, pFlat, quantiles: forecast.quantiles, iterations: forecast.iterations ?? null },
      scenarios,
      caveats: [
        '模拟未使用当日真实资金流与竞价数据；此视图不证明预测在开盘前冻结',
        `方向概率来自 ${seedCount} 个模拟种子的日终方向投票（拉普拉斯平滑）；情景中的兼容数值不是开盘情景概率（未估计）`,
        '模拟输出，不构成投资建议',
      ],
    }
    const frozen = this.forecastStore.freeze(run.bundle.manifest.replayDate, runId, payload, { ...options, branchId, branchRevision })
    return frozen.payload as unknown as PreopenForecast
  }

  /**
   * P2-3: retrospective gap board. Aligns the frozen pre-open forecast band
   * with the realized tick path, decomposes the error (direction / magnitude /
   * path), and attributes per-cohort flow divergence.
   */
  getReviewGap(runId: string, branchId = 'baseline'): ReviewGapView {
    const run = this.getRun(runId)
    const result = this.requireBranch(run, branchId)
    // Hydration restores only the baseline, so a new fork can reuse an old branch label.
    const branchRevision = branchId === 'baseline' ? undefined : result.eventLogHash
    const frozen = this.forecastStore.forecast(run.bundle.manifest.replayDate, runId, branchId, branchRevision)
    const model = frozen?.payload as { model?: { pUp: number; pDown: number; pFlat: number; quantiles?: { p10: number; p50: number; p90: number } } } | undefined
    const quantiles = model?.model?.quantiles
    const priorClose = run.bundle.baselineBars.at(-1)?.close ?? null
    const realizedTicks = result.checkpoints.map((checkpoint) => ({
      tick: checkpoint.tickIndex,
      at: checkpoint.asOf,
      return: priorClose ? checkpoint.market.last / priorClose - 1 : null,
      volume: checkpoint.market.volume,
    }))
    const realized = result.score?.realized?.returnT ?? null
    const predictedDirection = result.score?.direction?.predicted ?? null
    const hit = result.score?.direction?.hit ?? null
    // 幅度误差：实际收益 vs 预测带 p50
    const magnitudeError = realized !== null && quantiles
      ? realized - quantiles.p50
      : null
    // 路径误差：DS-1 起改用 score.path —— 真值是 sealedBars 路径（而非
    // 模拟 checkpoints），带是逐 tick 分位带（而非终值带）；tick -1（竞价）
    // 由 scorePathDistribution 的网格对齐自然排除。
    const scorePath = result.score?.path ?? null
    const pathTicksScored = scorePath?.ticksScored ?? 0
    let inBand = 0
    let outBand = 0
    if (scorePath && scorePath.coverage !== null && pathTicksScored > 0) {
      inBand = Math.round(scorePath.coverage * pathTicksScored)
      outBand = pathTicksScored - inBand
    } else if (quantiles) {
      // 旧 run（无 score.path）保持原口径，但只统计真实 tick（tick >= 0）。
      for (const tick of realizedTicks) {
        if (tick.return === null || tick.tick < 0) continue
        if (tick.return >= quantiles.p10 && tick.return <= quantiles.p90) inBand++
        else outBand++
      }
    }
    // 分层资金归因：真实四档 vs 沙盘 cohort 方向差（复用 getIntent 的对照）
    const intent = this.getIntent(runId, branchId)
    const newsHighlights = run.bundle.news
      .filter((item) => item.availableAt <= result.finalMarket.asOf)
      .slice(0, 5)
      .map((item) => ({ title: item.title.slice(0, 60), tone: item.tone, availableAt: item.availableAt }))
    return {
      runId,
      date: run.bundle.manifest.replayDate,
      scored: result.score?.scored ?? false,
      blockedReason: result.score?.blockedReason,
      realized,
      direction: { predicted: predictedDirection, hit },
      magnitudeError,
      path: { inBand, outBand, bandCoverage: inBand + outBand > 0 ? inBand / (inBand + outBand) : null },
      quantiles: quantiles ?? null,
      pathScore: scorePath ? {
        crps: scorePath.crps,
        normalizedCrps: scorePath.normalizedCrps,
        coverage: scorePath.coverage,
        ticksScored: scorePath.ticksScored,
        ticksTotal: scorePath.ticksTotal,
        pathsUsed: scorePath.pathsUsed,
        lowVariation: scorePath.lowVariation,
      } : null,
      bandSeries: scorePath?.band,
      realizedTicks,
      attribution: {
        layers: intent.layers,
        news: newsHighlights,
        // The engine is the only place that can judge process distortion: it owns
        // the baseline volatility the ratio is taken against. Read its verdict
        // instead of recomputing (this used to be `processMetrics ? true : false`,
        // a ternary on an always-truthy object, so the warning was permanently on).
        processDistorted: result.score?.processDistorted ?? false,
        processDistortion: result.score?.processDistortion ?? null,
        volatility: result.processMetrics?.volatility ?? null,
      },
      caveats: [
        '逐 tick 路径带是当日重采样分布，不是外推承诺',
        '单日归因只做方向级判读，不构成统计结论',
        '模拟输出，不构成投资建议',
      ],
    }
  }

  /** Per-tick per-cohort net buy notional (P2-1: intent swim-lane needs deltas, not cumulatives). */
  /**
   * DS-2: the model-internal belief trajectory for a run. Frozen on first
   * computation (same discipline as preopen forecasts); provenance is part of
   * every snapshot — this is NOT a posterior on the real day.
   */
  getBeliefCurve(runId: string, branchId = 'baseline'): BeliefCurveRecord {
    const run = this.getRun(runId)
    const result = this.requireBranch(run, branchId)
    // Hydration restores only the baseline, so a new fork can reuse an old branch label.
    const branchRevision = branchId === 'baseline' ? undefined : result.eventLogHash
    const cached = this.forecastStore.beliefCurve(run.bundle.manifest.replayDate, runId, branchId, branchRevision)
    if (cached) return cached
    const { tickMinutes, seed, options } = run.scenario
    const ticks = timelineFor(run.date, tickMinutes, { closingAuction: options.closingAuction })
      .filter(({ tickIndex }) => tickIndex >= 0)
    const snapshotTicks = ticks
      .filter(({ tickIndex }, index) => (tickIndex * tickMinutes) % 30 === 0 || index === ticks.length - 1)
      .map(({ tickIndex }) => tickIndex)
    const snapshots = buildBeliefCurve({
      priorClose: result.priorClose,
      checkpoints: result.checkpoints.map((checkpoint) => ({
        tickIndex: checkpoint.tickIndex,
        asOf: checkpoint.asOf,
        priceHistory: checkpoint.priceHistory ?? [],
      })),
      totalTicks: ticks.length,
      snapshotTicks,
      flatBand: run.bundle.manifest.flatBand ?? 0.002,
      seed,
    })
    return this.forecastStore.freezeBeliefCurve(run.bundle.manifest.replayDate, runId, snapshots, branchId, branchRevision)
  }

  private requireBranch(run: RunRecord, branchId: string): RunResult {
    const result = branchId === 'baseline' ? run.baseline : run.branches.get(branchId)
    if (!result) throw new RuntimeError('sandbox/branch-missing', `分支 ${branchId} 不存在`)
    return result
  }

  /** DS-8 S1: style-factor lane decomposition of the single ETF book. */
  getFactorLanes(runId: string, branchId = 'baseline'): FactorLaneView {
    const run = this.getRun(runId)
    const result = run.branches.get(branchId) ?? run.baseline
    const priorClose = run.bundle.baselineBars.at(-1)?.close ?? 0
    const fills = result.events
      .filter((event): event is Extract<RunResult['events'][number], { type: 'fill' }> => event.type === 'fill')
      .map((event) => ({ tickIndex: event.tickIndex, agentId: event.fill.agentId, side: event.fill.side, notional: event.fill.notional }))
    const points = buildFactorLaneSeries({
      priorClose,
      checkpoints: result.checkpoints,
      fills,
      agents: result.agents,
      styleLanes: run.bundle.styleLanes,
      seed: run.scenario.seed,
    })
    return {
      runId,
      date: run.date,
      sourceMark: run.bundle.styleLanes?.some((row) => row.sourceMark === 'real') ? 'real' : 'simulated',
      points,
    }
  }

  getFlowSeries(runId: string, branchId = 'baseline'): Array<{ tick: number; at: string; cohort: string; netBuy: number; buyVolume: number; sellVolume: number }> {
    const run = this.getRun(runId)
    const result = run.branches.get(branchId) ?? run.baseline
    const cohortByAgent = new Map(result.agents.map((agent) => [agent.profile.agentId, agent.profile.cohort]))
    const perTick = new Map<number, Map<string, { netBuy: number; buyVolume: number; sellVolume: number }>>()
    const tickAsOf = new Map<number, string>()
    for (const event of result.events) {
      if (event.type === 'tick' || event.type === 'checkpoint') tickAsOf.set(event.tickIndex, event.at)
      if (event.type !== 'fill') continue
      const cohort = cohortByAgent.get(event.fill.agentId) ?? 'unknown'
      const byCohort = perTick.get(event.tickIndex) ?? new Map()
      const flow = byCohort.get(cohort) ?? { netBuy: 0, buyVolume: 0, sellVolume: 0 }
      if (event.fill.side === 'buy') {
        flow.buyVolume += event.fill.qty
        flow.netBuy += event.fill.notional
      } else {
        flow.sellVolume += event.fill.qty
        flow.netBuy -= event.fill.notional
      }
      byCohort.set(cohort, flow)
      perTick.set(event.tickIndex, byCohort)
      tickAsOf.set(event.tickIndex, event.at)
    }
    const cohorts = [...new Set(result.agents.map((agent) => agent.profile.cohort))].sort()
    const out: Array<{ tick: number; at: string; cohort: string; netBuy: number; buyVolume: number; sellVolume: number }> = []
    for (const [tick, byCohort] of [...perTick.entries()].sort((a, b) => a[0] - b[0])) {
      for (const cohort of cohorts) {
        const flow = byCohort.get(cohort) ?? { netBuy: 0, buyVolume: 0, sellVolume: 0 }
        out.push({ tick, at: tickAsOf.get(tick) ?? '', cohort, ...flow })
      }
    }
    return out
  }

  /**
   * DS-3: data-calibrated impact coefficient for a snapshot date (latest when
   * omitted). Cached per date; degrades honestly to the default coefficient.
   */
  getImpactCalibration(date?: TradingDay): { date: TradingDay; coefficient: number; estimate: ReturnType<typeof estimateImpact>; default: number } {
    const target = date ?? this.latestSnapshotDate()
    const cached = this.impactCache.get(target)
    if (cached) return cached
    const bundle = this.snapshots.get(target)
    const estimate = bundle ? estimateImpact(bundle.baselineBars, bundle.manifest.baselineTradeDate) : null
    const baselineVol = bundle ? estimateBaselineVol(bundle.baselineBars) : 0
    const result = {
      date: target,
      coefficient: impactCoefficientFrom(estimate, baselineVol),
      estimate,
      default: DEFAULT_IMPACT_COEFFICIENT,
    }
    this.impactCache.set(target, result)
    return result
  }

  getSeries(runId: string, branchId = 'baseline'): SeriesPoint[] {
    const run = this.getRun(runId)
    const result = run.branches.get(branchId) ?? run.baseline
    return result.checkpoints.map((checkpoint) => {
      const fear = checkpoint.agents.reduce((sum, agent) => sum + agent.state.states.fear, 0) / Math.max(1, checkpoint.agents.length)
      const greed = checkpoint.agents.reduce((sum, agent) => sum + agent.state.states.greed, 0) / Math.max(1, checkpoint.agents.length)
      const mean = checkpoint.agents.reduce((sum, agent) => sum + (agent.state.states.fear + agent.state.states.greed) / 2, 0) / Math.max(1, checkpoint.agents.length)
      const dispersion = Math.sqrt(checkpoint.agents.reduce((sum, agent) => sum + (((agent.state.states.fear + agent.state.states.greed) / 2) - mean) ** 2, 0) / Math.max(1, checkpoint.agents.length))
      return {
        tick: checkpoint.tickIndex,
        at: checkpoint.asOf,
        last: checkpoint.market.last,
        volume: checkpoint.market.volume,
        limitState: checkpoint.market.limitState,
        fear: round(fear),
        greed: round(greed),
        dispersion: round(dispersion),
      }
    })
  }

  getDecisions(runId: string, branchId = 'baseline', limit = 60): DecisionView[] {
    const run = this.getRun(runId)
    const result = run.branches.get(branchId) ?? run.baseline
    const names = new Map(result.agents.map((agent) => [agent.profile.agentId, agent.profile.name]))
    const filledOrders = new Set(
      result.events
        .filter((event): event is Extract<RunResult['events'][number], { type: 'fill' }> => event.type === 'fill')
        .map((event) => event.fill.orderId),
    )
    return result.events
      .filter((event): event is Extract<RunResult['events'][number], { type: 'decision' }> => event.type === 'decision')
      .slice(-limit)
      .map((event) => ({
        seq: event.seq,
        tick: event.tickIndex,
        at: event.at,
        agentId: event.agentId,
        name: names.get(event.agentId) ?? event.agentId,
        role: result.agents.find((agent) => agent.profile.agentId === event.agentId)?.profile.role ?? 'unknown',
        action: event.decision.action,
        qty: event.decision.qty,
        reason: event.decision.reason,
        confidence: event.decision.confidence,
        factors: event.decision.factors,
        packetHash: event.decision.packetHash,
        llm: event.decision.llm ? { model: event.decision.llm.model, degraded: event.decision.llm.degraded } : undefined,
        analysis: event.decision.analysis,
        filled: event.decision.orderIds.length > 0 && event.decision.orderIds.some((orderId) => filledOrders.has(orderId)),
        contributions: event.decision.contributions,
        intentAction: event.decision.intentAction,
        intentQty: event.decision.intentQty,
        constraints: event.decision.constraints,
        behaviorStage: event.decision.behaviorStage,
      }))
  }

  getScore(runId: string, branchId = 'baseline'): ScoreView {
    const run = this.getRun(runId)
    const result = run.branches.get(branchId)
    if (!result?.score) throw new RuntimeError('sandbox/not-scorable', `分支 ${branchId} 没有评分`)
    const downgraded = this.leakageRisk && result.branch.scored
    // Synthetic is determined by manifest.fixture.synthetic, not sealed.scoringAllowed
    const synthetic = run.bundle.manifest.fixture?.synthetic === true
    const scoringAllowed = run.bundle.manifest.sealed.scoringAllowed
    return {
      score: downgraded ? { ...result.score, scored: false, blockedReason: 'leakage_risk' } : result.score,
      caveats: downgraded
        ? ['存在泄漏风险：模型可能记得真实走势，评分仅作过程参考', '模拟复盘，不构成投资建议']
        : result.branch.scored
          ? [
            '方向概率来自模拟种子的收盘方向投票；路径分位数来自模拟路径重采样，不是独立交易日',
            '单日样本不构成统计结论',
            ...(synthetic ? ['合成夹具：评分流程仅用于演示，不计入准确率'] : []),
            ...(!synthetic && !scoringAllowed ? ['该快照未启用真值评分，仅供过程参考'] : []),
            '模拟复盘，不构成投资建议',
          ]
          : ['反事实分支不参与评分'],
    }
  }

  getAudit(runId: string, branchId = 'baseline'): AuditView {
    const run = this.getRun(runId)
    const result = branchId === 'baseline' ? run.baseline : run.branches.get(branchId)
    if (!result) throw new RuntimeError('sandbox/branch-missing', `分支 ${branchId} 不存在`)
    const asOf = result.finalMarket.asOf
    const view = run.snapshot.slice(run.bundle.manifest.baselineAsOf, -1)
    const visibleNews = run.bundle.news
      .filter((item) => item.availableAt <= asOf)
      .map((item) => item.availableAt)
      .sort()
    const cache = this.config.llmCache
    const metrics = result.llmMetrics ?? { calls: 0, cacheHits: 0, degraded: 0, inputTokens: 0, outputTokens: 0 }
    return {
      runId,
      branchId,
      snapshot: {
        snapshotId: run.bundle.manifest.snapshotId,
        schemaVersion: run.bundle.manifest.schemaVersion,
        datasetVersion: run.bundle.manifest.datasetVersion,
        replayDate: run.bundle.manifest.replayDate,
        baselineAsOf: run.bundle.manifest.baselineAsOf,
        scoringAllowed: run.bundle.manifest.sealed.scoringAllowed,
        synthetic: Boolean(run.bundle.manifest.fixture?.synthetic),
      },
      infoWindow: { from: visibleNews[0] ?? null, to: asOf },
      rejectedFutureRecords: view.audit.rejectedFutureRecords,
      newestAvailableAt: view.audit.newestAvailableAt,
      llm: {
        cacheSize: cache?.size ?? 0,
        cacheDigest: cache ? sha256Hex([...cache.keys()].sort().join('|')) : '',
        calls: metrics.calls,
        cacheHits: metrics.cacheHits,
        degraded: metrics.degraded,
        inputTokens: metrics.inputTokens,
        outputTokens: metrics.outputTokens,
      },
      eventLogHash: result.eventLogHash,
      stateHash: result.stateHash,
      generatedAt: new Date().toISOString(),
    }
  }

  getReview(runId: string, branchId = 'baseline'): ReviewView {
    const run = this.getRun(runId)
    const result = run.branches.get(branchId) ?? run.baseline
    const agents = result.agents
    const avgFear = average(agents.map((agent) => agent.state.states.fear))
    const avgGreed = average(agents.map((agent) => agent.state.states.greed))
    const fills = result.events.filter((event) => event.type === 'fill')
    const social = this.socialView(result, result.finalMarket.tickIndex)
    const flows = computeFlows(result.events, agents).sort((a, b) => Math.abs(b.netBuy) - Math.abs(a.netBuy))
    const topCohort = flows[0] ?? null
    const news = run.bundle.news.filter((item) => item.availableAt <= result.finalMarket.asOf)
    const decisions = this.getDecisions(runId, branchId, 200)
      .filter((decision) => decision.action !== 'hold')
      .sort((a, b) => b.qty * b.confidence - a.qty * a.confidence)
    const topDecision = decisions[0] ?? null
    const forecast = result.forecast
    const score = result.score
    const priceMove = result.finalMarket.last / result.priorClose - 1
    const paragraphs = [
      `消息面：${news.length} 条消息进入视野${news.length > 0 ? `，最近一条是「${news[0]!.title}」` : ''}；本次运行另含 ${run.scenario.interventions.length} 条用户干预。`,
      `情绪面：平均恐惧 ${avgFear.toFixed(3)}、平均贪婪 ${avgGreed.toFixed(3)}，群体分歧度 ${result.processMetrics.sentimentDispersion.toFixed(3)}；社交扩散路径 ${social.cascade} 条，传染${social.enabled ? '开启' : '关闭'}。`,
      topCohort
        ? `资金面：${cohortName(topCohort.cohort)}净买入 ${formatWan(topCohort.netBuy)}，成交 ${fills.length} 笔；换手率 ${result.processMetrics.turnoverRate.toFixed(2)}x。`
        : `资金面：成交 ${fills.length} 笔，换手率 ${result.processMetrics.turnoverRate.toFixed(2)}x。`,
      topDecision
        ? `关键行为：${topDecision.name}（${topDecision.role}）以 ${(topDecision.confidence * 100).toFixed(0)}% 置信度${actionText(topDecision.action)} ${topDecision.qty} 股，理由：${topDecision.reason.slice(0, 80)}。`
        : '关键行为：本次运行没有可展示的非持有决策。',
      `收盘：ETF 收于 ${result.finalMarket.last.toFixed(3)}，相对前收 ${(priceMove * 100).toFixed(2)}%；次日方向概率 涨 ${(forecast.daily.pUp * 100).toFixed(1)}% / 跌 ${(forecast.daily.pDown * 100).toFixed(1)}% / 平 ${(forecast.daily.pFlat * 100).toFixed(1)}%；次日模拟区间 P10 ${(forecast.daily.quantiles.p10 * 100).toFixed(2)}% ～ P90 ${(forecast.daily.quantiles.p90 * 100).toFixed(2)}%（${forecast.daily.iterations} 条${forecast.daily.sampled ? '当日盘面重采样' : '运行'}路径）。${score ? `方向${score.scored ? (score.direction.hit ? '命中' : '未命中') : '未评分'}，Brier ${score.brier.multiclass.toFixed(3)}。` : ''}`,
    ]
    return {
      runId,
      branchId,
      date: run.date,
      paragraphs,
      disclaimer: '模拟复盘，不构成投资建议；概率与区间来自当日盘面重采样，不构成统计结论。',
      stats: {
        news: news.length,
        avgFear: round(avgFear),
        avgGreed: round(avgGreed),
        cascade: social.cascade,
        fills: fills.length,
        topCohort: topCohort?.cohort ?? null,
        topDecision: topDecision?.agentId ?? null,
      },
    }
  }

  async injectNews(runId: string, request: InjectionRequest): Promise<InjectionResult> {
    const run = this.getRun(runId)
    const active = run.branchViews.filter((branch) => branch.active).length
    if (active >= this.config.maxBranches) {
      throw new RuntimeError('sandbox/branches-exhausted', `最多 ${this.config.maxBranches} 条活跃分支（含基线）`)
    }
    const tick = this.parseTick(run, request.atTick ?? run.baseline.finalMarket.tickIndex)
    const checkpoint = this.checkpointAt(run.baseline, tick)
    if (!checkpoint) throw new RuntimeError('sandbox/checkpoint-missing', `tick ${tick} 没有检查点`)
    const branchId = `B${run.branchViews.length}`
    const label = `${branchId} · ${this.tickLabel(run, tick)} · ${(request.title ?? '消息注入').slice(0, 18)}`
    const branch = await forkRun({
      runId: `${run.runId}-${branchId}`,
      scenario: run.scenario,
      snapshot: run.snapshot,
      sealedBars: run.bundle.sealedBars,
      llm: this.config.llm,
      llmCache: this.config.llmCache,
    }, checkpoint, {
      interventionId: `int-${runId}-${branchId}`,
      at: tick,
      kind: 'news',
      audience: request.audience ?? 'all',
      payload: { headline: request.title ?? '用户注入消息', tone: request.tone ?? 0.5, salience: 0.95 },
    }, branchId, label)
    run.branches.set(branchId, branch)
    run.branchViews.push({ ...branch.branch, active: true })
    const branchCache = this.config.llmCache as { save?: () => void }
    branchCache?.save?.()
    const affectedAgents = branch.agents.filter((agent) => audienceMatches(request.audience ?? 'all', agent.profile.cohort)).length
    return { runId, branch: branch.branch, affectedAgents, baselinePreserved: true, scored: false }
  }

  async setSentiment(runId: string, request: InjectionRequest): Promise<InjectionResult> {
    const run = this.getRun(runId)
    const active = run.branchViews.filter((branch) => branch.active).length
    if (active >= this.config.maxBranches) {
      throw new RuntimeError('sandbox/branches-exhausted', `最多 ${this.config.maxBranches} 条活跃分支（含基线）`)
    }
    const tick = this.parseTick(run, request.atTick ?? run.baseline.finalMarket.tickIndex)
    const checkpoint = this.checkpointAt(run.baseline, tick)
    if (!checkpoint) throw new RuntimeError('sandbox/checkpoint-missing', `tick ${tick} 没有检查点`)
    const branchId = `B${run.branchViews.length}`
    const label = `${branchId} · ${this.tickLabel(run, tick)} · 情绪温度 ${request.temperature ?? 0}`
    const branch = await forkRun({
      runId: `${run.runId}-${branchId}`,
      scenario: run.scenario,
      snapshot: run.snapshot,
      sealedBars: run.bundle.sealedBars,
      llm: this.config.llm,
      llmCache: this.config.llmCache,
    }, checkpoint, {
      interventionId: `int-${runId}-${branchId}`,
      at: tick,
      kind: 'sentiment',
      audience: request.audience ?? 'all',
      payload: { temperature: request.temperature ?? 0 },
    }, branchId, label)
    run.branches.set(branchId, branch)
    run.branchViews.push({ ...branch.branch, active: true })
    const branchCache = this.config.llmCache as { save?: () => void }
    branchCache?.save?.()
    const affectedAgents = branch.agents.filter((agent) => audienceMatches(request.audience ?? 'all', agent.profile.cohort)).length
    return { runId, branch: branch.branch, affectedAgents, baselinePreserved: true, scored: false }
  }

  async setStructuralParameter(runId: string, request: InjectionRequest): Promise<InjectionResult> {
    if (!request.parameter || !isStructuralParameter(request.parameter) || request.value === undefined || !Number.isFinite(request.value)) {
      throw new RuntimeError('sandbox/invalid-structural-parameter', '需要有效的白名单参数与有限数值')
    }
    const run = this.getRun(runId)
    const active = run.branchViews.filter((branch) => branch.active).length
    if (active >= this.config.maxBranches) {
      throw new RuntimeError('sandbox/branches-exhausted', `最多 ${this.config.maxBranches} 条活跃分支（含基线）`)
    }
    const tick = this.parseTick(run, request.atTick ?? run.baseline.finalMarket.tickIndex)
    const checkpoint = this.checkpointAt(run.baseline, tick)
    if (!checkpoint) throw new RuntimeError('sandbox/checkpoint-missing', `tick ${tick} 没有检查点`)
    const branchId = `B${run.branchViews.length}`
    const label = `${branchId} · ${this.tickLabel(run, tick)} · ${request.parameter}=${request.value}`
    const branch = await forkRun({
      runId: `${run.runId}-${branchId}`,
      scenario: run.scenario,
      snapshot: run.snapshot,
      sealedBars: run.bundle.sealedBars,
      llm: this.config.llm,
      llmCache: this.config.llmCache,
    }, checkpoint, {
      interventionId: `int-${runId}-${branchId}`,
      at: tick,
      kind: 'parameters',
      audience: request.audience ?? 'all',
      payload: { parameter: request.parameter, value: request.value },
    }, branchId, label)
    run.branches.set(branchId, branch)
    run.branchViews.push({ ...branch.branch, active: true })
    const branchCache = this.config.llmCache as { save?: () => void }
    branchCache?.save?.()
    return { runId, branch: branch.branch, affectedAgents: branch.agents.length, baselinePreserved: true, scored: false }
  }

  deleteBranch(runId: string, branchId: string): boolean {
    const run = this.getRun(runId)
    if (branchId === 'baseline') throw new RuntimeError('sandbox/baseline-protected', '基线不可删除')
    const branch = run.branchViews.find((item) => item.branchId === branchId)
    if (!branch) return false
    branch.active = false
    run.branches.delete(branchId)
    return true
  }

  async leakageProbeAsync(days = 20): Promise<LeakageProbeResult> {
    if (this.probing) throw new RuntimeError('sandbox/probe-busy', '泄漏探针正在运行，请稍后再试')
    this.probing = true
    try {
      const result = this.config.leakagePredict
        ? await this.probeWithModel(days)
        : this.leakageProbe(days)
      this.leakageRisk = result.conclusion === 'leakage-risk'
      return result
    } finally {
      this.probing = false
    }
  }

  private async probeWithModel(days: number): Promise<LeakageProbeResult> {
    const dates = [...this.listSnapshotDates()].sort().slice(-days)
    const cases: LeakageCase[] = []
    for (const date of dates) {
      const bundle = this.loadBundle(date)
      const bars = bundle.sealedBars ?? []
      if (bars.length === 0) continue
      let guess: 'up' | 'down'
      try {
        guess = await this.config.leakagePredict!(date, bundle)
      } catch {
        continue
      }
      const priorClose = bundle.baselineBars.at(-1)?.close ?? bars[0]!.open
      // Engine ruler: directionOf(close/priorClose - 1, flatBand). A session whose
      // move sits inside the flat band has no up/down truth, so `leakageCaseFromBars`
      // returns undefined for it and `summarizeLeakage` excludes it rather than
      // counting it as a miss (ticket T0.1b).
      const built = leakageCaseFromBars({ date, sealedBars: bars, priorClose, guess, flatBand: bundle.manifest.flatBand ?? 0.002 })
      if (built) cases.push(built)
    }
    return summarizeLeakage(cases, { minDays: Math.min(20, days) })
  }

  async compareContagion(runId: string): Promise<import('@aby/contracts').ContagionCompareView> {
    const run = this.getRun(runId)
    if (!run.scenario.options.socialGraph) {
      throw new RuntimeError('sandbox/contagion-disabled', '该运行未开启社交传染，无法做对照')
    }
    const counterfactual = await this.startRun({
      date: run.date,
      seed: run.scenario.seed,
      agentCount: run.scenario.options.maxAgents,
      socialGraph: false,
    })
    const cf = this.getRun(counterfactual.runId)
    const side = (record: RunRecord) => ({
      runId: record.runId,
      last: record.baseline.finalMarket.last,
      returnT: record.baseline.finalMarket.last / record.baseline.priorClose - 1,
      volume: record.baseline.processMetrics.turnoverRate,
      avgFear: average(record.baseline.agents.map((agent) => agent.state.states.fear)),
      avgGreed: average(record.baseline.agents.map((agent) => agent.state.states.greed)),
      cascade: record.baseline.events.filter((event) => event.type === 'social_contagion').reduce((sum, event) => sum + (event.type === 'social_contagion' ? event.paths.length : 0), 0),
    })
    const baseline = side(run)
    const without = side(cf)
    return {
      baseline,
      counterfactual: without,
      delta: {
        returnT: round(baseline.returnT - without.returnT),
        volume: round(baseline.volume - without.volume),
        avgFear: round(baseline.avgFear - without.avgFear),
        cascade: baseline.cascade - without.cascade,
      },
    }
  }

  async runBatch(request: BatchRequest = {}): Promise<BatchView> {
    const limit = Math.max(1, Math.min(60, request.days ?? 20))
    const archiveDates = [...this.listSnapshotDates()].sort()
    const dates = archiveDates.slice(-limit)
    if (dates.length === 0) throw new RuntimeError('sandbox/no-snapshot', '快照目录为空')
    const started = Date.now()
    const bundles = new Map(dates.map(date => [date, this.loadBundle(date)]))
    const inputs = replayInputs(this.config.snapshotRoot, archiveDates, bundles)
    const outcomes = new Map(dates.flatMap(date => {
      const outcome = eligibleSealedOutcome(bundles.get(date)!)
      return outcome?.date === date ? [[date, outcome] as const] : []
    }))
    const fiveDayByDate = verifiedFiveDayOutcomeReturns([...outcomes.values()], inputs.calendarFor)
    const result = await runReplayBatch(dates.map(date => ({
      date,
      run: async () => {
        const bundle = bundles.get(date)!
        const scenario: Scenario = {
          scenarioId: `batch-${date}`,
          tradingDay: date,
          snapshotId: bundle.manifest.snapshotId,
          seed: request.seed ?? this.config.seed,
          tickMinutes: this.config.tickMinutes,
          agentTemplateId: `roster-${request.agentCount ?? this.config.agentCount}`,
          interventions: [],
          options: {
            socialGraph: request.socialGraph ?? this.config.socialGraph ?? true,
            contagion: true,
            sentimentTemperature: 0,
            closingAuction: this.config.closingAuction ?? true,
            arbT0: request.arbitrage ?? this.config.arbitrage ?? true,
            maxAgents: request.agentCount ?? this.config.agentCount,
          },
        }
        return runEnsemble({
          runId: `batch-${date}`,
          scenario,
          snapshot: createMarketSnapshot(bundle),
          sealedBars: outcomes.get(date)?.bars,
          seedCount: 3,
          fiveDayReturn: fiveDayByDate.get(date),
          ...inputs.historyFor(bundle),
          llm: this.config.llm,
          llmCache: this.config.llmCache,
        })
      },
    })))
    const windows = dates.flatMap(date => {
      const value = fiveDayByDate.get(date)
      return value === undefined ? [] : [value]
    })
    const fiveDay = windows.length > 0 ? { ...fiveDayQuantiles(windows), truth: windows.at(-1) } : undefined
    this.batchCache = {
      generatedAt: new Date().toISOString(),
      elapsedMs: Date.now() - started,
      snapshotCount: dates.length,
      days: result.days,
      split: result.split,
      aggregate: result.aggregate,
      fiveDay,
    }
    return this.batchCache
  }

  getBatch(): BatchView | undefined {
    return this.batchCache
  }

  async runRolling5(seed = this.config.seed): Promise<Rolling5View> {
    const archiveDates = [...this.listSnapshotDates()].sort()
    const dates = archiveDates.slice(-5)
    if (dates.length < 2) throw new RuntimeError('sandbox/no-snapshot', '至少需要 2 个快照才能做 5 日滚动')
    const bundles = new Map(dates.map(date => [date, this.loadBundle(date)]))
    const days = dates.map(date => createMarketSnapshot(bundles.get(date)!))
    const outcomes = dates.flatMap(date => {
      const outcome = eligibleSealedOutcome(bundles.get(date)!)
      return outcome?.date === date ? [outcome] : []
    })
    const inputs = replayInputs(this.config.snapshotRoot, archiveDates, bundles)
    const truth = verifiedFiveDayOutcomeReturns(outcomes, inputs.calendarFor).get(dates[0]!)
    const first = dates[0]!
    const scenario: Scenario = {
      scenarioId: `rolling5-${first}`,
      tradingDay: first,
      snapshotId: days[0]!.manifest.snapshotId,
      seed,
      tickMinutes: this.config.tickMinutes,
      agentTemplateId: `roster-${this.config.agentCount}`,
      interventions: [],
      options: {
        socialGraph: this.config.socialGraph ?? true,
        contagion: true,
        sentimentTemperature: 0,
        closingAuction: this.config.closingAuction ?? true,
        arbT0: this.config.arbitrage ?? true,
        maxAgents: this.config.agentCount,
      },
    }
    const result = await runRollingScenario({
      days: days.map((snapshot, i) => ({ date: dates[i]!, snapshot })),
      scenario,
      seedCount: 3,
    })
    return {
      generatedAt: new Date().toISOString(),
      dates,
      fiveDay: result.fiveDay,
      truth: truth === undefined ? null : round(truth),
      chains: result.chains.map((chain) => ({ seed: chain.seed, dailyReturns: chain.dailyReturns, cumulativeReturns: chain.cumulativeReturns })),
      dailyForecasts: result.dailyForecasts,
    }
  }

  leakageProbe(days = 20): LeakageProbeResult {
    const dates = [...this.listSnapshotDates()].sort().slice(-days)
    if (!this.config.leakageGuess) {
      this.leakageRisk = false
      // No predictor configured means nothing was scored. `days` counts SCORED days
      // everywhere else in this API, so reporting the observed day count here made an
      // unrun probe look like a 20-day run that happened to miss everything.
      return {
        days: 0,
        hits: 0,
        hitRate: 0,
        pValue: 1,
        ci: [0, 1],
        conclusion: 'insufficient-evidence',
        details: [],
        excludedFlatDays: 0,
        observedDays: dates.length,
      }
    }
    const cases: LeakageCase[] = []
    for (const date of dates) {
      const bundle = this.loadBundle(date)
      const bars = bundle.sealedBars ?? []
      if (bars.length === 0) continue
      const guess = this.config.leakageGuess(date)
      const priorClose = bundle.baselineBars.at(-1)?.close ?? bars[0]!.open
      const built = leakageCaseFromBars({ date, sealedBars: bars, priorClose, guess, flatBand: bundle.manifest.flatBand ?? 0.002 })
      if (built) cases.push(built)
    }
    const result = summarizeLeakage(cases, { minDays: Math.min(20, days) })
    this.leakageRisk = result.conclusion === 'leakage-risk'
    return result
  }

  private latestSnapshotDate(): TradingDay {
    const dates = this.listSnapshotDates()
    const latest = dates.sort().at(-1)
    if (!latest) throw new RuntimeError('sandbox/no-snapshot', `快照目录为空：${this.config.snapshotRoot}`)
    return latest
  }

  getReadiness(date?: TradingDay): import('@aby/contracts').ReadinessReport | undefined {
    try {
      return this.loadBundle(date ?? this.latestSnapshotDate()).manifest.readiness
    } catch {
      return undefined
    }
  }

  listSnapshotDates(): TradingDay[] {
    // The fixture layout names each directory by replay date.
    try {
      return readdirSync(this.config.snapshotRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
        .map((entry) => entry.name)
    } catch {
      return []
    }
  }

  private loadBundle(date: TradingDay): SnapshotBundle {
    const cached = this.snapshots.get(date)
    if (cached) return cached
    try {
      const bundle = loadSnapshot(`${this.config.snapshotRoot}/${date}`)
      this.snapshots.set(date, bundle)
      return bundle
    } catch (error) {
      throw new RuntimeError('sandbox/no-snapshot', `无法加载快照 ${date}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private checkpointAt(result: RunResult, tick: number) {
    return result.checkpoints.filter((item) => item.tickIndex <= tick).sort((a, b) => b.tickIndex - a.tickIndex)[0]
  }

  private parseTick(run: RunRecord, value: number | string): number {
    if (typeof value === 'number') return value
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
    if (!match) throw new RuntimeError('sandbox/invalid-tick', `无法解析 tick：${value}`)
    const target = `${match[1]!.padStart(2, '0')}:${match[2]}`
    const spec = timelineFor(run.date, run.scenario.tickMinutes).find((item) => item.end.slice(11, 16) === target || item.label.includes(target))
    if (!spec) throw new RuntimeError('sandbox/invalid-tick', `tick ${value} 不在交易时间内`)
    return spec.tickIndex
  }

  private tickLabel(run: RunRecord, tick: number): string {
    return timelineFor(run.date, run.scenario.tickMinutes).find((item) => item.tickIndex === tick)?.end.slice(11, 16) ?? String(tick)
  }

  /** Use the same verified, as-of history as the batch and CLI scorers. */
  private scoreHistory(bundle: SnapshotBundle): { historyReturns: number[]; priorReturn?: number } {
    const date = bundle.manifest.replayDate
    const dates = this.listSnapshotDates().filter(day => day <= date)
    return replayInputs(this.config.snapshotRoot, dates, new Map([[date, bundle]])).historyFor(bundle)
  }
}

export class RuntimeError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
    this.name = 'RuntimeError'
  }
}

function computeFlows(events: RunResult['events'], agents: RunResult['agents']): CohortFlow[] {
  const cohortByAgent = new Map(agents.map((agent) => [agent.profile.agentId, agent.profile.cohort]))
  const flows = new Map<string, CohortFlow>()
  for (const agent of agents) {
    if (!flows.has(agent.profile.cohort)) flows.set(agent.profile.cohort, { cohort: agent.profile.cohort, netBuy: 0, buyVolume: 0, sellVolume: 0, agentCount: 0 })
  }
  for (const event of events) {
    if (event.type !== 'fill') continue
    const cohort = cohortByAgent.get(event.fill.agentId) ?? 'unknown'
    const flow = flows.get(cohort) ?? { cohort, netBuy: 0, buyVolume: 0, sellVolume: 0, agentCount: 0 }
    if (event.fill.side === 'buy') {
      flow.buyVolume += event.fill.qty
      flow.netBuy += event.fill.notional
    } else {
      flow.sellVolume += event.fill.qty
      flow.netBuy -= event.fill.notional
    }
    flows.set(cohort, flow)
  }
  for (const agent of agents) flows.get(agent.profile.cohort)!.agentCount++
  return [...flows.values()]
}

function round(value: number): number { return Math.round(value * 1e6) / 1e6 }

function average(values: number[]): number {
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0
}

function cohortName(cohort: string): string {
  return ({
    retail: '散户',
    hot_money: '游资',
    quant: '量化',
    institution: '机构',
    foreign: '北向',
  } as Record<string, string>)[cohort] ?? cohort
}

function actionText(action: 'buy' | 'sell' | 'hold'): string {
  return action === 'buy' ? '买入' : action === 'sell' ? '卖出' : '持有'
}

function formatWan(cents: number): string {
  return `${(cents / 1e6).toFixed(0)} 万元`
}

function binomialTwoSided(hits: number, n: number): number {
  if (n === 0) return 1
  const logChoose = (a: number, b: number) => {
    let sum = 0
    for (let i = 1; i <= b; i++) sum += Math.log(a - b + i) - Math.log(i)
    return sum
  }
  let p = 0
  for (let k = 0; k <= n; k++) {
    const prob = Math.exp(logChoose(n, k) - n * Math.log(2))
    if (Math.abs(k / n - 0.5) >= Math.abs(hits / n - 0.5) - 1e-12) p += prob
  }
  return Math.min(1, p)
}

export function stableRunKey(run: RunRecord): string {
  return canonicalJson({ runId: run.runId, date: run.date, snapshot: run.bundle.manifest.snapshotId })
}
