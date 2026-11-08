import type {
  AgentSummary,
  AuditView,
  BasketView,
  BatchRequest,
  BatchView,
  DecisionView,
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
import type { Checkpoint, LlmClient, MarketSnapshot, NewsItem, PcfSnapshot, RunResult, SnapshotBundle, TradingDay } from '@aby/contracts'
import type { LlmCacheStore } from '@aby/engine'
import { fiveDayQuantiles, fiveDayTruthWindows, forkRun, priorCloseOf, resumeFromCheckpoint, runEnsemble, runReplayBatch, runRollingScenario, summarizeLeakage, timelineFor, nextTradingDay, audienceMatches } from '@aby/engine'
import { createMarketSnapshot, loadSnapshot } from '@aby/data'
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

export class SandboxRuntime {
  private readonly runs = new Map<string, RunRecord>()
  private readonly snapshots = new Map<TradingDay, SnapshotBundle>()
  private readonly active = new Map<string, { controller: AbortController; status: RunStatus }>()
  private readonly store?: RunStore
  private batchCache?: BatchView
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
    }
    this.store = config.runStorePath ? new RunStore(config.runStorePath) : undefined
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
        ...scoreHistory(bundle),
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
            '概率与分位数为当日盘面重采样的模拟区间，不含未来漂移假设',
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
    const details: LeakageProbeResult['details'] = []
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
      const truth = bars[bars.length - 1]!.close / priorClose - 1 >= 0 ? 'up' : 'down'
      details.push({ date, guess, truth, hit: guess === truth })
    }
    return summarizeLeakage(details, { minDays: Math.min(20, days) })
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
    const dates = [...this.listSnapshotDates()].sort().slice(-limit)
    if (dates.length === 0) throw new RuntimeError('sandbox/no-snapshot', '快照目录为空')
    const started = Date.now()
    const fiveDayByDate = fiveDayTruthWindows(dates.map((date) => {
      const bundle = this.loadBundle(date)
      const bars = bundle.sealedBars ?? []
      const prior = priorCloseOf(createMarketSnapshot(bundle))
      return bars.length > 0 && prior > 0 ? bars[bars.length - 1]!.close / prior - 1 : null
    }))
    const result = await runReplayBatch(dates.map((date, index) => ({
      date,
      run: async () => {
        const bundle = this.loadBundle(date)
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
          sealedBars: bundle.sealedBars,
          seedCount: 3,
          fiveDayReturn: fiveDayByDate[index],
          ...scoreHistory(bundle),
          llm: this.config.llm,
          llmCache: this.config.llmCache,
        })
      },
    })))
    const windows = fiveDayByDate.filter((value): value is number => value !== undefined)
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
    const dates = [...this.listSnapshotDates()].sort().slice(-5)
    if (dates.length < 2) throw new RuntimeError('sandbox/no-snapshot', '至少需要 2 个快照才能做 5 日滚动')
    const days = dates.map((date) => {
      const bundle = this.loadBundle(date)
      return { date, snapshot: createMarketSnapshot(bundle), bundle, sealedBars: bundle.sealedBars }
    })
    const first = days[0]!
    const scenario: Scenario = {
      scenarioId: `rolling5-${first.date}`,
      tradingDay: first.date,
      snapshotId: first.bundle.manifest.snapshotId,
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
      days: days.map((day) => ({ date: day.date, snapshot: day.snapshot, sealedBars: day.sealedBars })),
      scenario,
      seedCount: 3,
    })
    let truth: number | null = 1
    for (const day of days) {
      const bars = day.sealedBars ?? []
      const prior = priorCloseOf(day.snapshot)
      if (bars.length === 0 || !prior) {
        truth = null
        break
      }
      truth *= bars[bars.length - 1]!.close / prior
    }
    return {
      generatedAt: new Date().toISOString(),
      dates,
      fiveDay: result.fiveDay,
      truth: truth === null ? null : round(truth - 1),
      chains: result.chains.map((chain) => ({ seed: chain.seed, dailyReturns: chain.dailyReturns, cumulativeReturns: chain.cumulativeReturns })),
      dailyForecasts: result.dailyForecasts,
    }
  }

  leakageProbe(days = 20): LeakageProbeResult {
    const dates = [...this.listSnapshotDates()].sort().slice(-days)
    if (!this.config.leakageGuess) {
      this.leakageRisk = false
      return {
        days: dates.length,
        hits: 0,
        hitRate: 0,
        pValue: 1,
        ci: [0, 1],
        conclusion: 'insufficient-evidence',
        details: [],
      }
    }
    const details: LeakageProbeResult['details'] = []
    for (const date of dates) {
      const bundle = this.loadBundle(date)
      const bars = bundle.sealedBars ?? []
      if (bars.length === 0) continue
      const guess = this.config.leakageGuess(date)
      const priorClose = bundle.baselineBars.at(-1)?.close ?? bars[0]!.open
      const truth = bars[bars.length - 1]!.close / priorClose - 1 >= 0 ? 'up' : 'down'
      details.push({ date, guess, truth, hit: guess === truth })
    }
    const result = summarizeLeakage(details, { minDays: Math.min(20, days) })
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

function scoreHistory(bundle: SnapshotBundle): { historyReturns: number[]; priorReturn?: number } {
  const bars = bundle.baselineDaily.filter((bar) => bar.availableAt <= bundle.manifest.baselineAsOf)
  const historyReturns = bars
    .slice(1)
    .map((bar, index) => bar.close / bars[index]!.close - 1)
    .filter((value) => Number.isFinite(value))
  return { historyReturns, priorReturn: historyReturns.at(-1) }
}
