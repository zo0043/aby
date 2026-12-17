import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type {
  AuditView,
  BatchView,
  ContagionCompareView,
  DecisionView,
  Forecast,
  ProcessMetrics,
  ReadinessReport,
  ReviewView,
  RunStatus,
  ScoreView,
  SeriesPoint,
  StateView,
  StructuralParameters,
} from '@aby/contracts'
import type { IntentView, FlowSeriesPoint, FactorLaneView, PreopenForecastView, ReviewGapView } from './api'
import { modeFromQuery, isCardVisible, isCardPrimary, type PanelMode } from './lib/modes.ts'
import { api, bootstrap, hasToken, isExpiredSession, PanelApiError, sessionHeaders } from './api.ts'
import { useSse, type SseFrame } from './hooks/useSse.ts'
import {
  ACTION_LABEL,
  COHORT_LABEL,
  FACTOR_LABEL,
  buildCloseSummary,
  buildContagionRows,
  formatBatchSplit,
  formatOptionalFixed,
  formatOptionalPct,
  formatPct,
  formatProb,
  formatSocialPath,
  humanizeReason,
  humanizeTagList,
  matchesFilter,
  roleLabel,
  socialPathTime,
  type DecisionFilter,
  type SummaryItem,
} from './lib/insights.ts'

interface ConfigView {
  dates: string[]
  version: string
  origin: string
  readiness?: ReadinessReport
}

interface BaselineView {
  state?: StateView
  series: SeriesPoint[]
  score?: ScoreView
}

const SESSION_LABEL: Record<string, string> = {
  call_auction: '集合竞价',
  morning: '上午',
  noon_break: '午间',
  afternoon: '下午',
  close_auction: '收盘竞价',
  closed: '收盘',
  pre_open: '盘前',
}
const READINESS_LABEL: Record<string, string> = {
  market: '行情',
  weights: '权重',
  moneyflow: '资金流',
  holdings_proxy: '持仓代理',
  news: '新闻',
  sentiment: '情绪',
}
const STATE_LABEL: Record<string, string> = {
  ready: '就绪',
  degraded: '降级',
  missing: '缺失',
  stale: '过期',
  unknown: '未检查',
}
const PROVENANCE_LABEL: Record<string, string> = {
  real: '真实',
  proxy: '派生',
  simulated: '模拟',
}
const AUDIENCE_LABEL: Record<string, string> = {
  all: '公共',
  retail: '仅散户',
  institution: '仅机构',
  northbound: '仅北向',
}
const COLORBLIND_KEY = 'aby-colorblind'
const MAX_DECISIONS = 80
const SIDEBAR_DECISIONS = 8
const SIDEBAR_PATHS = 8
const FULL_PATHS = 16

const LIVE_LABEL: Record<string, string> = {
  idle: '未连接',
  connecting: '连接中',
  live: '实时',
  reconnecting: '重连中',
  polling: '轮询',
  unauthorized: '已过期',
}

const RUN_STATUS_LABEL: Record<RunStatus['status'], string> = {
  running: '运行中',
  paused: '已暂停',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
}
const RUN_STATUS_TAG: Record<RunStatus['status'], string> = {
  running: 'warn-tag',
  paused: 'muted-tag',
  done: 'good',
  failed: 'bad',
  cancelled: 'muted-tag',
}
const SPLIT_LABEL: Record<'train' | 'validation' | 'test', string> = { train: '训练', validation: '验证', test: '测试' }
const PREDICTED_LABEL: Record<'up' | 'down' | 'flat' | 'none', string> = { up: '涨', down: '跌', flat: '平', none: '—' }
const PROCESS_METRICS: Array<{ key: keyof ProcessMetrics; label: string; title: string }> = [
  { key: 'turnoverRate', label: '换手率', title: '成交总量 / 基准日成交量' },
  { key: 'volatility', label: '波动率', title: '逐 tick 收益标准差（%）' },
  { key: 'limitUpCount', label: '涨停 tick', title: '触及涨停的 tick 数' },
  { key: 'volumeVolatilityCorr', label: '量–波相关', title: '成交量与绝对收益的相关系数' },
  { key: 'orderFlowAutocorr', label: '订单流自相关', title: '净失衡的一阶自相关' },
  { key: 'dispositionEffect', label: '处置效应', title: '由平均处置倾向推导' },
  { key: 'herdingIndex', label: '羊群指数', title: '同向成交占比（|买−卖| / 总成交）' },
  { key: 'sentimentDispersion', label: '情绪分歧度', title: 'Agent 情绪均值的标准差' },
  { key: 'polarization', label: '极化度', title: '方向性情绪的分裂程度（0 共识，1 对半）' },
  { key: 'participationRate', label: '参与率', title: '平均每 tick 有非观望决策的 Agent 占比' },
  { key: 'cascadeDepth', label: '级联深度', title: '观察到的最多社交传染跳数' },
  { key: 'forcedLiquidationCount', label: '强平', title: '触发两融强制平仓的 Agent 次数' },
]

/**
 * Readable labels for `Score.baselines`. The engine emits `empiricalFreq` (the zero-information
 * opponent that outputs the empirical label frequencies of as-of-safe history); rendering the raw
 * token would leak an internal identifier into the UI.
 */
const BASELINE_LABEL: Record<string, string> = {
  random: '随机基线',
  hist_freq: '历史频率',
  persistence: '昨日延续',
  empiricalFreq: '经验频率·零信息对手',
}

const DAILY_PROBABILITY_ERROR_TITLE = '逐日 ECE 是上涨概率的绝对误差 |pUp−y|；其样本均值不是池化的分桶校准误差，也不是方向命中率。'

export function App() {
  const query = useMemo(() => new URLSearchParams(location.search), [])
  const full = query.get('view') === 'full'
  const [panelMode, setPanelMode] = useState<PanelMode>(() => modeFromQuery(location.search))
  const [config, setConfig] = useState<ConfigView>()
  const [date, setDate] = useState('2026-01-06')
  const [runId, setRunId] = useState(query.get('run') ?? '')
  const [branchId, setBranchId] = useState(query.get('branch') ?? 'baseline')
  const [tick, setTick] = useState<number | undefined>(() => {
    const raw = query.get('tick') ?? query.get('t')
    if (raw === null || raw === '') return undefined
    const value = Number(raw)
    return Number.isFinite(value) ? value : undefined
  })
  const [state, setState] = useState<StateView>()
  const [series, setSeries] = useState<SeriesPoint[]>([])
  const [decisions, setDecisions] = useState<DecisionView[]>([])
  const [score, setScore] = useState<ScoreView>()
  const [audit, setAudit] = useState<AuditView>()
  const [review, setReview] = useState<ReviewView>()
  const [baseline, setBaseline] = useState<BaselineView>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [authExpired, setAuthExpired] = useState(false)
  const [ready, setReady] = useState(false)
  const [colorblind, setColorblind] = useState(() => localStorage.getItem(COLORBLIND_KEY) === '1')
  const [decisionFilter, setDecisionFilter] = useState<DecisionFilter>()
  const [fullFallback, setFullFallback] = useState<string>()
  const [injectTitle, setInjectTitle] = useState('监管传闻扰动市场')
  const [injectTone, setInjectTone] = useState(0.2)
  const [injectAudience, setInjectAudience] = useState<'all' | 'retail' | 'institution' | 'northbound'>('all')
  const [injectTick, setInjectTick] = useState('14:05')
  const [temperature, setTemperature] = useState(0)
  const [structuralParam, setStructuralParam] = useState<keyof StructuralParameters>('impactCoefficient')
  const [structuralValue, setStructuralValue] = useState(1.5)
  const [socialGraph, setSocialGraph] = useState(true)
  const [runs, setRuns] = useState<RunStatus[]>([])
  const [intent, setIntent] = useState<IntentView>()
  const [preopen, setPreopen] = useState<PreopenForecastView>()
  const [reviewGap, setReviewGap] = useState<ReviewGapView>()
  const [impact, setImpact] = useState<{ date: string; coefficient: number; estimate: { lambda: number; intercept: number; r2: number; bars: number; volumePriceCorr: number; method: string } | null; default: number }>()
  const [beliefCurve, setBeliefCurve] = useState<{ runId: string; date: string; frozenAt: string; snapshots: Array<{ tick: number; at: string; sessionSoFar: { realized: number; remaining: { pUp: number; pDown: number; pFlat: number; quantiles: { p10: number; p50: number; p90: number }; samples: number[]; flatBand: number; iterations: number }; close: { pUp: number; pDown: number; pFlat: number; quantiles: { p10: number; p50: number; p90: number }; samples: number[]; flatBand: number; iterations: number } }; provenance: 'model-internal-trajectory' }> }>()
  const [factorLanes, setFactorLanes] = useState<FactorLaneView>()
  const [flowSeries, setFlowSeries] = useState<FlowSeriesPoint[]>()
  const [currentStatus, setCurrentStatus] = useState<RunStatus>()
  const [contagion, setContagion] = useState<ContagionCompareView>()
  const [contagionBusy, setContagionBusy] = useState(false)
  const [contagionError, setContagionError] = useState('')
  const [batchDays, setBatchDays] = useState('20')
  const [batch, setBatch] = useState<BatchView>()
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchError, setBatchError] = useState('')
  const versionRef = useRef('')
  const decisionRef = useRef<HTMLElement>(null)
  const compareRef = useRef<HTMLElement>(null)

  const init = useCallback(async () => {
    setBusy(true)
    setError('')
    try {
      await bootstrap()
      const cfg = await api.config()
      setConfig(cfg)
      void api.impact().then(setImpact).catch(() => undefined)
      const nextRuns = await api.runs()
      setRuns(nextRuns)
      const runFromQuery = new URLSearchParams(location.search).get('run')
      // 打开面板即看到完整图表：优先选最新「已完成」的 run；运行中的 run 只在
      // 进度条里呈现，不作为默认选中（running 时 /state 不可读，选中只会得到空卡片）。
      const lastDone = [...nextRuns].reverse().find((run) => run.status === 'done')
      const targetId = runFromQuery ?? lastDone?.runId ?? nextRuns[nextRuns.length - 1]?.runId
      if (targetId) setRunId(targetId)
      setCurrentStatus(nextRuns.find((run) => run.runId === (targetId ?? '')))
      setDate(lastDone?.date ?? nextRuns[nextRuns.length - 1]?.date ?? cfg.dates[cfg.dates.length - 1] ?? '2026-01-06')
      setAuthExpired(false)
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setError(messageOf(caught))
    } finally {
      setBusy(false)
      setReady(true)
    }
  }, [])

  useEffect(() => { void init() }, [init])

  const refresh = useCallback(async (options: { quiet?: boolean } = {}) => {
    if (!runId) return
    // Only completed runs are readable through /state; active runs 400 until they finish.
    if (currentStatus?.runId === runId && currentStatus.status !== 'done') {
      if (!options.quiet) setBusy(false)
      return
    }
    if (!options.quiet) {
      setBusy(true)
      setError('')
    }
    try {
      const [nextState, nextSeries] = await Promise.all([
        api.state(runId, branchId, tick),
        api.series(runId, branchId),
      ])
      const [nextDecisions, nextScore] = await Promise.all([
        settle(api.decisions(runId, branchId, MAX_DECISIONS)),
        settle(api.score(runId, branchId)),
      ])
      const nextReview = await settle(api.review(runId, branchId))
      const nextAudit = await settle(api.audit(runId, branchId))
      const nextIntent = await settle(api.intent(runId, branchId))
      const nextFlowSeries = await settle(api.flowSeries(runId, branchId))
      const nextPreopen = await settle(api.preopen(runId))
      const nextGap = await settle(api.reviewGap(runId, branchId))
      const nextBelief = await settle(api.beliefCurve(runId, branchId))
      const nextFactorLanes = await settle(api.factorLanes(runId, branchId))
      setState(nextState)
      setSeries(nextSeries)
      if (nextDecisions) setDecisions(nextDecisions)
      if (nextScore) setScore(nextScore)
      if (nextReview) setReview(nextReview)
      if (nextIntent) setIntent(nextIntent)
      if (nextFlowSeries) setFlowSeries(nextFlowSeries)
      if (nextPreopen) setPreopen(nextPreopen)
      if (nextGap) setReviewGap(nextGap)
      if (nextBelief) setBeliefCurve(nextBelief)
      if (nextFactorLanes) setFactorLanes(nextFactorLanes)
      versionRef.current = stateVersion(nextState)
      setAuthExpired(false)
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setError(messageOf(caught))
    } finally {
      if (!options.quiet) setBusy(false)
    }
  }, [runId, branchId, tick, currentStatus?.runId, currentStatus?.status])

  useEffect(() => { void refresh() }, [refresh])

  // Runs list is the source of truth for run lifecycle (running/done/failed); state only exists after completion.
  const refreshRuns = useCallback(async (): Promise<RunStatus[]> => {
    try {
      const list = await api.runs()
      setRuns(list)
      if (runId) {
        const found = list.find((run) => run.runId === runId)
        setCurrentStatus((previous) => {
          if (found) return found
          // Active runs vanish from the list once cancelled; keep a terminal marker instead of polling forever.
          if (previous?.runId === runId) {
            if (previous.status === 'running') return { ...previous, status: 'cancelled' }
            if (previous.status === 'cancelled' || previous.status === 'failed') return previous
          }
          return undefined
        })
      }
      return list
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      return []
    }
  }, [runId])

  useEffect(() => {
    if (!ready) return
    void refreshRuns()
  }, [ready, refreshRuns])

  const anyRunning = runs.some((run) => run.status === 'running') || currentStatus?.status === 'running'
  useEffect(() => {
    if (!anyRunning || authExpired) return
    const timer = setInterval(() => {
      void refreshRuns().then((list) => {
        const found = list.find((run) => run.runId === runId)
        if (found?.status === 'done') void refresh({ quiet: true })
      })
    }, 2_500)
    return () => clearInterval(timer)
  }, [anyRunning, authExpired, refreshRuns, refresh, runId])

  // Cached batch survives reloads; a 404 simply means no batch has been run yet.
  useEffect(() => {
    if (!ready || !runId) return
    let alive = true
    void (async () => {
      try {
        const view = await api.getBatch()
        if (alive) setBatch(view)
      } catch (caught) {
        if (isExpiredSession(caught)) setAuthExpired(true)
        else if (!(caught instanceof PanelApiError && caught.status === 404)) {
          if (alive) setBatchError(messageOf(caught))
        }
      }
    })()
    return () => { alive = false }
  }, [ready, runId])

  useEffect(() => {
    setContagion(undefined)
    setContagionError('')
  }, [runId])

  const onSseFrame = useCallback((frame: SseFrame) => {
    const event = frame.data
    if (event.type === 'error') {
      const payload = event.payload as { code?: string; message?: string } | undefined
      // 运行中的 run 在 /state 侧不可读（run-not-found 属预期）：进度条已呈现状态，
      // 不再弹红条；只有真正的面板关闭错误之外的错误才提示。
      if (payload?.code === 'sandbox/panel-closed') return
      if (/run .* 不存在|not-found/i.test(payload?.message ?? '')) return
      setError(`实时流：${payload?.message ?? '未知错误'}`)
      return
    }
    if (event.type !== 'state') return
    const payload = event.payload as { state?: StateView } | StateView
    const next = (payload as { state?: StateView }).state ?? (payload as StateView)
    if (!next?.runId || next.runId !== runId || next.branchId !== branchId) return
    const version = stateVersion(next)
    if (version === versionRef.current) return
    versionRef.current = version
    if (tick === undefined) setState(next)
    void refresh({ quiet: true })
  }, [runId, branchId, tick, refresh])

  const sse = useSse({
    // 运行中的 run 在 /state 侧不可读，SSE 只会报错——等 done 后再开流（轮询已覆盖进度）。
    url: runId && currentStatus?.status !== 'running' ? api.eventsUrl(runId, branchId) : null,
    enabled: Boolean(runId) && !authExpired && currentStatus?.status !== 'running',
    headers: sessionHeaders,
    onEvent: onSseFrame,
    onUnauthorized: () => setAuthExpired(true),
  })

  // Polling fallback while the SSE stream is down or still handshaking.
  useEffect(() => {
    if (!runId || authExpired || sse.status === 'live') return
    const timer = setInterval(() => { void refresh({ quiet: true }) }, 6_000)
    return () => clearInterval(timer)
  }, [runId, authExpired, sse.status, refresh])

  useEffect(() => {
    if (!runId || branchId === 'baseline') {
      setBaseline(undefined)
      return
    }
    let alive = true
    void (async () => {
      try {
        const [baseState, baseSeries, baseScore] = await Promise.all([
          settle(api.state(runId, 'baseline')),
          settle(api.series(runId, 'baseline')),
          settle(api.score(runId, 'baseline')),
        ])
        if (!alive) return
        setBaseline({ state: baseState, series: baseSeries ?? [], score: baseScore })
      } catch (caught) {
        if (isExpiredSession(caught)) setAuthExpired(true)
      }
    })()
    return () => { alive = false }
  }, [runId, branchId])

  // URL is the deep-link source of truth: run/branch/tick are mirrored with replaceState.
  useEffect(() => {
    if (!ready) return
    const params = new URLSearchParams(location.search)
    if (runId) params.set('run', runId)
    else params.delete('run')
    params.set('branch', branchId)
    if (tick === undefined) params.delete('tick')
    else params.set('tick', String(tick))
    params.delete('t')
    params.delete('ticket')
    params.delete('token')
    const next = `${location.pathname}?${params.toString()}`
    if (next !== `${location.pathname}${location.search}`) history.replaceState({}, '', next)
  }, [ready, runId, branchId, tick])

  useEffect(() => {
    const root = document.documentElement
    if (colorblind) root.dataset.cb = '1'
    else delete root.dataset.cb
    localStorage.setItem(COLORBLIND_KEY, colorblind ? '1' : '0')
  }, [colorblind])

  useEffect(() => {
    const requested = new URLSearchParams(location.search).get('theme')
    const fallback = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
    document.documentElement.dataset.theme = requested === 'light' || requested === 'dark' ? requested : fallback
  }, [])

  async function onRun() {
    if (!hasToken()) {
      setAuthExpired(true)
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const marketReady = config?.readiness?.market.state === 'ready'
      if (!marketReady && !window.confirm('行情数据未就绪；继续运行只用于检查流程，结果不可当作有效预测。继续？')) {
        setBusy(false)
        return
      }
      const status = await api.start({ date, mode: 'replay', socialGraph, confirmReadiness: !marketReady })
      versionRef.current = ''
      setRunId(status.runId)
      setCurrentStatus(status)
      setBranchId('baseline')
      setTick(undefined)
      setDecisionFilter(undefined)
      setContagion(undefined)
      setNotice(`已运行 ${status.runId} · 社交传染${socialGraph ? '开启' : '关闭'}`)
      setAuthExpired(false)
      void refreshRuns()
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setError(messageOf(caught))
      setBusy(false)
    }
  }

  async function onContagionAb() {
    if (!runId) return
    setContagionBusy(true)
    setContagionError('')
    setError('')
    try {
      const view = await api.contagionAb(runId)
      setContagion(view)
      setNotice(`无传染对照完成：${view.counterfactual.runId}`)
      void refreshRuns()
      requestAnimationFrame(() => compareRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setContagionError(messageOf(caught))
    } finally {
      setContagionBusy(false)
    }
  }

  async function onBatch() {
    const days = Math.max(2, Math.min(30, Math.round(Number(batchDays) || 20)))
    setBatchBusy(true)
    setBatchError('')
    setError('')
    try {
      const view = await api.runBatch({ days, socialGraph })
      setBatch(view)
      setBatchDays(String(days))
      setNotice(`批量回放完成：${view.snapshotCount} 日 · 用时 ${(view.elapsedMs / 1000).toFixed(2)}s`)
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setBatchError(messageOf(caught))
    } finally {
      setBatchBusy(false)
    }
  }

  async function onCancelRun(target: string) {
    setError('')
    try {
      const result = await api.cancelRun(target)
      setNotice(result.cancelled ? `已取消 ${target}` : `${target} 已结束，无需取消`)
      if (target === runId) {
        setCurrentStatus((previous) => previous ? { ...previous, status: 'cancelled' } : previous)
        setState(undefined)
        setSeries([])
        setScore(undefined)
        setDecisions([])
      }
      await refreshRuns()
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setError(messageOf(caught))
    }
  }

  async function onResumeRun(target: string) {
    setBusy(true)
    setError('')
    try {
      const status = await api.resumeRun(target)
      versionRef.current = ''
      setRunId(status.runId)
      setCurrentStatus(status)
      setBranchId('baseline')
      setTick(undefined)
      setDecisionFilter(undefined)
      setContagion(undefined)
      setNotice(status.recovered ? `${target} 已从检查点恢复` : `${target} 已恢复`)
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setError(messageOf(caught))
    } finally {
      setBusy(false)
    }
  }

  function onSelectRun(next: RunStatus) {
    setRunId(next.runId)
    setCurrentStatus(next)
    setBranchId('baseline')
    setTick(undefined)
    setDecisionFilter(undefined)
    setContagion(undefined)
    if (next.status !== 'done') {
      // Active/failed runs have no readable state yet; keep the previous run's data off screen.
      setState(undefined)
      setSeries([])
      setScore(undefined)
      setDecisions([])
    }
    setNotice(`已切换 ${next.runId}`)
  }

  async function onInject() {
    if (!runId) return
    setBusy(true)
    setError('')
    try {
      const result = await api.inject(runId, { runId, atTick: injectTick, title: injectTitle, tone: injectTone, audience: injectAudience })
      setBranchId(result.branch.branchId)
      setTick(undefined)
      setDecisionFilter(undefined)
      setNotice(`${result.branch.label} 已创建；基线保留，分支不计分。`)
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setError(messageOf(caught))
    } finally {
      setBusy(false)
    }
  }

  async function onSentiment() {
    if (!runId) return
    setBusy(true)
    setError('')
    try {
      const result = await api.sentiment(runId, { runId, atTick: injectTick, temperature })
      setBranchId(result.branch.branchId)
      setTick(undefined)
      setDecisionFilter(undefined)
      setNotice(`${result.branch.label} 已创建；基线保留，分支不计分。`)
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setError(messageOf(caught))
    } finally {
      setBusy(false)
    }
  }

  async function onStructural() {
    if (!runId) return
    setBusy(true)
    setError('')
    try {
      const result = await api.parameters(runId, { runId, atTick: injectTick, parameter: structuralParam, value: structuralValue })
      setBranchId(result.branch.branchId)
      setTick(undefined)
      setDecisionFilter(undefined)
      setNotice(`${result.branch.label} 已创建；基线保留，分支不计分。`)
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setError(messageOf(caught))
    } finally {
      setBusy(false)
    }
  }

  async function onDeleteBranch(id: string) {
    if (!runId) return
    setBusy(true)
    try {
      await api.deleteBranch(runId, id)
      if (branchId === id) setBranchId('baseline')
      setNotice(`${id} 已删除，基线不受影响。`)
    } catch (caught) {
      if (isExpiredSession(caught)) setAuthExpired(true)
      else setError(messageOf(caught))
    } finally {
      setBusy(false)
    }
  }

  async function retrySession() {
    setAuthExpired(false)
    setError('')
    await init()
    void refresh()
  }

  function buildLink(view: 'sidebar' | 'full'): string {
    const params = new URLSearchParams(location.search)
    params.set('view', view)
    if (runId) params.set('run', runId)
    else params.delete('run')
    params.set('branch', branchId)
    if (tick === undefined) params.delete('tick')
    else params.set('tick', String(tick))
    params.delete('ticket')
    params.delete('token')
    return `${location.pathname}?${params.toString()}`
  }

  function openFull() {
    const url = new URL(buildLink('full'), location.href)
    // noopener windows do not inherit sessionStorage; hand the token over in the fragment and strip it on load.
    const stored = sessionStorage.getItem('aby-sandbox-token')
    if (stored) url.hash = new URLSearchParams({ token: stored }).toString()
    const target = url.toString()
    // Per spec a noopener/noreferrer window.open returns null even on success, so blocking cannot be
    // detected from the return value; expose an explicit same-tab fallback next to the notice instead.
    window.open(target, '_blank', 'noopener,noreferrer')
    setFullFallback(target)
    setNotice('已在新窗口打开全屏（noopener, noreferrer）。若新窗口被拦截，点「本页全屏」继续。')
    window.setTimeout(() => setFullFallback(undefined), 10_000)
  }

  async function copyLink() {
    const url = new URL(buildLink(full ? 'full' : 'sidebar'), location.href).toString()
    try {
      await navigator.clipboard.writeText(url)
      setNotice('链接已复制（不含会话 token，需在已打开面板的浏览器里使用）。')
    } catch {
      setNotice(`复制失败，请手动复制：${url}`)
    }
  }

  function focusDecisions(filter: DecisionFilter) {
    setDecisionFilter(filter)
    requestAnimationFrame(() => {
      decisionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
  }

  const summary = useMemo<SummaryItem[]>(() => {
    if (!state || series.length === 0) return []
    return buildCloseSummary({
      series,
      baselineSeries: baseline?.series,
      flows: state.flows,
      forecast: state.forecast,
      branchLabel: branchId === 'baseline' ? '基线' : branchId,
    })
  }, [state, series, baseline, branchId])

  const canCompare = Boolean(runId)
    && state?.social?.enabled !== false
    && (currentStatus ? currentStatus.status === 'done' : state?.tick === 47)
  const batchDaysValue = Math.max(2, Math.min(30, Math.round(Number(batchDays) || 20)))

  if (authExpired) {
    return (
      <div className="app view-sidebar">
        <header className="topbar">
          <div className="brand">
            <div className="brand-mark">沙</div>
            <div><h1>A 股博弈沙盘</h1><p className="muted">本地研究面板 · loopback</p></div>
          </div>
        </header>
        <section className="card expired-card" role="alert">
          <div className="eyebrow">会话已过期</div>
          <h2>会话已过期，请从 /sandbox 重新打开</h2>
          <p className="muted">面板 token 只保存在本标签页且会过期；重新执行 <code>/sandbox</code>（或 <code>/sandbox url</code>）会签发新的一次性 ticket。</p>
          <div className="today-actions">
            <button className="primary big" onClick={() => void retrySession()}>重试连接</button>
            <button className="ghost" onClick={() => void copyLink()}>复制当前链接</button>
          </div>
        </section>
      </div>
    )
  }

  return (
    <div className={`app ${full ? 'view-full' : 'view-sidebar'}`}>
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">沙</div>
          <div>
            <h1>A 股博弈沙盘</h1>
            <p className="muted">{state ? `${state.date} · ${state.session === 'closed' ? '收盘' : SESSION_LABEL[state.session] ?? state.session}` : '数据 → 情绪 → 订单 → 价格'}</p>
          </div>
        </div>
        <div className="top-actions">
          <select value={date} onChange={(event) => setDate(event.target.value)} aria-label="推演日">
            {(config?.dates ?? []).map((day) => <option key={day} value={day}>{day}</option>)}
          </select>
          <button className="primary" onClick={onRun} disabled={busy}>运行复盘</button>
          <div className="run-option">
            <label className="check-field">
              <input type="checkbox" checked={socialGraph} onChange={(event) => setSocialGraph(event.target.checked)} />
              <span>社交传染</span>
            </label>
            <span className="run-hint">完成后可做无传染 A/B 对照</span>
          </div>
          {canCompare && (
            <button className="ghost" onClick={() => void onContagionAb()} disabled={busy || contagionBusy}>
              {contagionBusy ? '对照计算中…' : '无传染对照'}
            </button>
          )}
          {currentStatus?.status === 'running' && (
            <button className="ghost" onClick={() => void onCancelRun(currentStatus.runId)}>取消运行</button>
          )}
          {currentStatus?.recovered && <span className="chip recovered-chip">已从检查点恢复</span>}
          <span className={`live-chip ${sse.status}`} title="SSE 实时流状态；失败时自动回退轮询">
            <i aria-hidden="true" />{LIVE_LABEL[sse.status] ?? sse.status}
          </span>
          <button className="ghost" aria-pressed={colorblind} onClick={() => setColorblind((value) => !value)}>
            色盲模式：{colorblind ? '开' : '关'}
          </button>
          <button className="ghost" onClick={() => void copyLink()}>复制链接</button>
          {full
            ? <button className="ghost" onClick={() => { location.href = buildLink('sidebar') }}>收起</button>
            : <button className="ghost" onClick={openFull}>全屏 ↗</button>}
          {!full && fullFallback && (
            <button className="ghost fallback-full" onClick={() => { location.href = fullFallback }}>本页全屏</button>
          )}
        </div>
      </header>

      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner notice">{notice}</div>}
      {busy && <div className="progress">计算中…</div>}
      {currentStatus?.status === 'running' && (
        <div className="banner running-banner" role="status">
          <span>运行中 · tick {currentStatus.tick} / 47 · {Math.round(currentStatus.progress * 100)}%</span>
          <button className="ghost small" onClick={() => void onCancelRun(currentStatus.runId)}>取消运行</button>
        </div>
      )}
      {(contagionBusy || contagion || contagionError) && (
        <ContagionCompareCard
          view={contagion}
          busy={contagionBusy}
          error={contagionError}
          innerRef={compareRef}
          onClose={() => { setContagion(undefined); setContagionError('') }}
        />
      )}

      {runId && !full && <JumpNav />}
      {!runId ? (
        <TodayCard date={date} readiness={config?.readiness} onRun={onRun} busy={busy} />
      ) : (
        <>
          <div style={{ display: 'flex', gap: 6, padding: '6px 0' }} data-mode-switcher="">
            {(['after', 'pre', 'review'] as const).map((m) => (
              <button key={m} className={`ghost ${panelMode === m ? 'primary' : ''}`} onClick={() => { setPanelMode(m); const params = new URLSearchParams(location.search); params.set('mode', m); history.replaceState({}, '', `${location.pathname}?${params.toString()}`) }}>
                {m === 'after' ? '盘后推演' : m === 'pre' ? '盘前预测' : '复盘'}
              </button>
            ))}
            <button className={`ghost ${panelMode === 'all' ? 'primary' : ''}`} onClick={() => { setPanelMode('all'); const params = new URLSearchParams(location.search); params.delete('mode'); history.replaceState({}, '', `${location.pathname}${params.toString() ? '?' + params.toString() : ''}`) }}>全部</button>
          </div>
          <div className="workspace" data-panel-mode={panelMode}>
          <aside className="column left">
            <BranchPanel
              state={state}
              active={branchId}
              onSelect={(id) => { setBranchId(id); setTick(undefined); setDecisionFilter(undefined) }}
              onDelete={onDeleteBranch}
            />
            <RunsPanel
              runs={runs}
              active={runId}
              busy={busy}
              onSelect={onSelectRun}
              onCancel={(id) => void onCancelRun(id)}
              onResume={(id) => void onResumeRun(id)}
            />
            {branchId !== 'baseline' && (
              <BranchCompareCard state={state} series={series} baseline={baseline} score={score} />
            )}
            <TimelinePanel state={state} series={series} tick={tick} onTick={setTick} />
            <ReadinessPanel readiness={state?.readiness} missing={state?.missing} impact={impact} />
            <AgentPanel state={state} />
          </aside>

          <main className="column center">
            <PriceChart series={series} market={state?.market} />
            <FlowPanel state={state} />
            <IntentCard intent={intent} flowSeries={flowSeries} />
            <FactorLaneCard view={factorLanes} />
            <BasisCard basis={state?.basis} futures={state?.futures} />
            <PreopenCard forecast={preopen} />
            <CloseSummaryCard items={summary} onFilter={focusDecisions} />
            <ReviewCard review={review} />
            <ReviewGapBoard gap={reviewGap} />
            <BeliefCurveCard curve={beliefCurve} />
            <SentimentChart series={series} />
            <DecisionStream
              decisions={decisions}
              max={full ? MAX_DECISIONS : SIDEBAR_DECISIONS}
              filter={decisionFilter}
              onClear={() => setDecisionFilter(undefined)}
              innerRef={decisionRef}
            />
          </main>

          <aside className="column right">
            <InjectionPanel
              injectTick={injectTick}
              setInjectTick={setInjectTick}
              title={injectTitle}
              setTitle={setInjectTitle}
              tone={injectTone}
              setTone={setInjectTone}
              audience={injectAudience}
              setAudience={setInjectAudience}
              temperature={temperature}
              setTemperature={setTemperature}
              structuralParam={structuralParam}
              setStructuralParam={setStructuralParam}
              structuralValue={structuralValue}
              setStructuralValue={setStructuralValue}
              onInject={onInject}
              onSentiment={onSentiment}
              onStructural={onStructural}
              series={series}
              branchCount={state?.branches.length ?? 1}
              busy={busy}
            />
            <ForecastCard forecast={state?.forecast} />
            <SocialCard state={state} series={series} full={full} />
            <BasketCard state={state} />
            <ScoreCard score={score} />
            <AuditCard audit={audit} structural={state?.structural} />
            <BatchCard
              view={batch}
              busy={batchBusy}
              error={batchError}
              days={batchDays}
              daysValue={batchDaysValue}
              setDays={setBatchDays}
              onRun={() => void onBatch()}
              disabled={busy}
            />
            <NewsPanel state={state} />
          </aside>
        </div>
        </>
      )}
    </div>
  )
}

function TodayCard({ date, readiness, onRun, busy }: { date: string; readiness?: ReadinessReport; onRun: () => void; busy: boolean }) {
  return (
    <section className="today-card">
      <div className="eyebrow">今日卡片</div>
      <h2>今天还没跑</h2>
      <p className="muted">用 {date} 之前的可见数据推演当天，结束后对照真实结果。预测只是沙盘副产物。</p>
      <div className="today-actions">
        <button className="primary big" onClick={onRun} disabled={busy}>运行复盘</button>
        <span className="hint">主路径：运行复盘；推演下一交易日作为次按钮</span>
      </div>
      <div className="readiness-grid">
        {Object.keys(READINESS_LABEL).map((key) => {
          const item = readiness?.[key as keyof ReadinessReport]
          return (
            <div className={`readiness ${item?.state ?? 'unknown'}`} key={key}>
              <i />
              <span>{READINESS_LABEL[key]}</span>
              <b>{item ? item.state : '未检查'}</b>
            </div>
          )
        })}
      </div>
      <div className="today-foot muted">六类数据就绪灯在运行后来自快照 manifest；缺失不会被填成 0。</div>
    </section>
  )
}

const JUMP_TARGETS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'card-forecast', label: '次日方向' },
  { id: 'card-score', label: '结果对照' },
  { id: 'card-price', label: '分时' },
  { id: 'card-timeline', label: 'tick' },
  { id: 'card-flow', label: '资金流' },
  { id: 'card-decisions', label: '决策' },
  { id: 'card-inject', label: '注入' },
  { id: 'card-news', label: '消息' },
]

function JumpNav() {
  return (
    <nav className="jump-nav" aria-label="面板内跳转">
      {JUMP_TARGETS.map((target) => (
        <button
          key={target.id}
          onClick={() => { document.getElementById(target.id)?.scrollIntoView({ block: 'start' }) }}
        >
          {target.label}
        </button>
      ))}
    </nav>
  )
}

function BranchPanel({ state, active, onSelect, onDelete }: { state?: StateView; active: string; onSelect: (id: string) => void; onDelete: (id: string) => void }) {
  const [pendingDelete, setPendingDelete] = useState<string>()
  return (
    <section className="card" id="card-branch">
      <div className="card-head"><h3>分支</h3><span className="chip">基线固定第一行</span></div>
      <div className="branch-list">
        {(state?.branches ?? []).map((branch) => (
          <div key={branch.branchId} className={`branch ${branch.branchId === active ? 'active' : ''}`}>
            <button className="branch-main" onClick={() => onSelect(branch.branchId)} aria-pressed={branch.branchId === active}>
              <span className="branch-name">{branch.label}</span>
              <span className={`tag ${branch.scored ? 'score' : 'muted-tag'}`}>{branch.scored ? '计分' : '不计分'}</span>
            </button>
            {branch.branchId !== 'baseline' && branch.active && (
              <button
                className={`ghost tiny branch-delete ${pendingDelete === branch.branchId ? 'confirm' : ''}`}
                aria-label={pendingDelete === branch.branchId ? `再次点击确认删除分支 ${branch.label}` : `删除分支 ${branch.label}`}
                onClick={() => {
                  if (pendingDelete === branch.branchId) {
                    setPendingDelete(undefined)
                    onDelete(branch.branchId)
                    return
                  }
                  setPendingDelete(branch.branchId)
                  window.setTimeout(() => setPendingDelete((value) => (value === branch.branchId ? undefined : value)), 4000)
                }}
              >
                {pendingDelete === branch.branchId ? '确认删除' : '删除'}
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="muted small">提交注入时自动停在当前 tick 并分叉；基线保留。删除只影响该分支，不改动基线事件流。</div>
    </section>
  )
}

function RunsPanel({ runs, active, busy, onSelect, onCancel, onResume }: {
  runs: RunStatus[]
  active: string
  busy: boolean
  onSelect: (run: RunStatus) => void
  onCancel: (id: string) => void
  onResume: (id: string) => void
}) {
  const recent = [...runs].reverse().slice(0, 6)
  return (
    <section className="card runs-card" id="card-runs">
      <div className="card-head"><h3>运行记录</h3><span className="chip">最近 {recent.length}</span></div>
      <div className="runs-list">
        {recent.length === 0 && <div className="muted small">暂无运行记录。</div>}
        {recent.map((run) => (
          <div className={`run-row ${run.runId === active ? 'active' : ''}`} key={run.runId}>
            <button className="run-main" onClick={() => onSelect(run)} title={run.runId}>
              <span className="run-date">{run.date}</span>
              <span className={`tag ${RUN_STATUS_TAG[run.status] ?? 'muted-tag'}`}>{RUN_STATUS_LABEL[run.status] ?? run.status}</span>
              {run.recovered && <span className="tag muted-tag">已从检查点恢复</span>}
            </button>
            {run.status === 'running' && (
              <button className="ghost small run-action" onClick={() => onCancel(run.runId)} disabled={busy}>取消</button>
            )}
            {run.status === 'failed' && (
              <button className="ghost small run-action" onClick={() => onResume(run.runId)} disabled={busy}>恢复</button>
            )}
          </div>
        ))}
      </div>
      <div className="muted small">运行中可取消；失败且留有检查点的运行可恢复。</div>
    </section>
  )
}

function ContagionCompareCard({ view, busy, error, innerRef, onClose }: {
  view?: ContagionCompareView
  busy: boolean
  error: string
  innerRef: RefObject<HTMLElement>
  onClose: () => void
}) {
  return (
    <section className="card compare-ab" ref={innerRef}>
      <div className="card-head">
        <h3>无传染 A/B 对照</h3>
        <div className="head-tags">
          <span className="chip">同一日 · 同种子</span>
          <button className="ghost small" onClick={onClose}>关闭</button>
        </div>
      </div>
      {busy && <div className="muted small" role="status">正在用同一日、同种子运行无社交传染对照组…</div>}
      {error && <div className="warn-text">{error}</div>}
      {view && (
        <>
          <div className="table-scroll">
            <table className="data-table ab-table">
              <caption className="visually-hidden">同种子基线与无传染对照组的指标差值</caption>
              <thead>
                <tr><th scope="col">指标</th><th scope="col">基线</th><th scope="col">无传染</th><th scope="col">差值</th></tr>
              </thead>
              <tbody>
                {buildContagionRows(view).map((row) => (
                  <tr key={row.key}>
                    <th scope="row">{row.label}</th>
                    <td data-label="基线">{row.baseline}</td>
                    <td data-label="无传染">{row.counterfactual}</td>
                    <td data-label="差值" className={row.direction}>{row.delta}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="muted small">
            基线 {view.baseline.runId} · 无传染 {view.counterfactual.runId}；差值为「基线 − 无传染」，只作机制对照，不参与评分。
          </div>
        </>
      )}
    </section>
  )
}

function BasketCard({ state }: { state?: StateView }) {
  const basket = state?.basket
  if (!basket) {
    return (
      <section className="card basket-card" id="card-basket">
        <div className="card-head"><h3>ETF 篮子</h3><span className="chip">代理</span></div>
        <div className="muted small">当前快照没有可见 PCF，篮子 NAV 与指数缺失。</div>
      </section>
    )
  }
  return (
    <section className="card basket-card" id="card-basket">
      <div className="card-head">
        <h3>ETF 篮子</h3>
        <span className="chip">{basket.fallback ? '权重代理' : 'PCF'}</span>
      </div>
      <div className="score-grid">
        <div><span className="muted">篮子 NAV</span><b>{basket.nav.toFixed(3)}</b></div>
        <div><span className="muted">溢价</span><b className={basket.premium >= 0 ? 'up' : 'down'}>{formatPct(basket.premium)}</b></div>
        <div><span className="muted">指数</span><b>{basket.indexLevel.toFixed(2)}</b></div>
        <div><span className="muted">基准</span><b>{basket.baseLevel.toFixed(0)}</b></div>
      </div>
      <div className="basket-list">
        {basket.constituents.slice(0, 20).map((item) => (
          <div className="basket-row" key={item.symbol}>
            <span>{item.symbol}</span>
            <span className="muted">{(item.weight * 100).toFixed(2)}%</span>
            <b>{item.price.toFixed(2)}</b>
          </div>
        ))}
      </div>
      <div className="muted small">NAV = Σ 持仓市值 / 申赎单位；溢价驱动北向套利订单。fixture PCF 仅覆盖 {basket.constituents.length} 只成分股，标为代理。</div>
    </section>
  )
}

function SocialCard({ state, series, full }: { state?: StateView; series: SeriesPoint[]; full: boolean }) {
  const social = state?.social
  const limit = full ? FULL_PATHS : SIDEBAR_PATHS
  const paths = (social?.paths ?? []).slice(-limit).reverse()
  const nameOf = useMemo(() => {
    const names = new Map((state?.agents ?? []).map((agent) => [agent.agentId, agent.name]))
    return (id: string) => names.get(id)
  }, [state?.agents])
  const depthText = (social?.depthHistogram ?? []).map((item) => `${item.depth}跳×${item.count}`).join(' · ')
  const rootsText = (social?.roots ?? []).slice(0, 3).map((item) => nameOf(item.agentId) ?? item.agentId).join('、')
  return (
    <section className="card social-card" id="card-social">
      <div className="card-head">
        <h3>社交传染</h3>
        <span className={`tag ${social?.enabled ? 'good' : 'muted-tag'}`}>
          {social ? (social.enabled ? '已开启' : '已关闭') : '—'}
        </span>
      </div>
      {!social ? (
        <div className="muted small">运行后显示扩散路径。</div>
      ) : !social.enabled ? (
        <div className="muted">本次运行关闭社交传染</div>
      ) : (
        <>
          <div className="social-meta">
            <span>扩散路径</span><b>{social.cascade}</b>
            <span>最大深度</span><b>{social.maxDepth ?? '—'}</b>
            <span className="muted">传染</span><b>{social.contagion ? '开' : '关'}</b>
          </div>
          <div className="social-meta">
            <span>深度分布</span><b title={depthText || '暂无'}>{depthText || '—'}</b>
            <span>主要源头</span><b title={rootsText || '暂无'}>{rootsText || '—'}</b>
          </div>
          {paths.length === 0 ? (
            <div className="muted small">暂无社交传染路径（未超过跟随阈值）。</div>
          ) : (
            <div className={`social-paths ${full ? 'tall' : ''}`}>
              {paths.map((path, index) => (
                <div className="social-path" key={`${path.tick}-${path.source}-${path.target}-${index}`}>
                  <span className="social-when">{socialPathTime(series, path.tick) ?? `t${path.tick}`}</span>
                  <span
                    className="social-line"
                    title={`${path.source} → ${path.target} · ${path.side} · weight ${path.weight} · tick ${path.tick}`}
                  >
                    {formatSocialPath(path, nameOf)}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="muted small">follow 为接收者跟随概率；显示最近 {paths.length} / {social.paths.length} 条。</div>
        </>
      )}
    </section>
  )
}

export function BatchCard(props: {
  view?: BatchView
  busy: boolean
  error: string
  days: string
  daysValue: number
  setDays: (value: string) => void
  onRun: () => void
  disabled: boolean
}) {
  const view = props.view
  return (
    <section className="card batch-card" id="card-batch">
      <div className="card-head"><h3>批量回放</h3><span className="chip">训练 / 验证 / 测试</span></div>
      <div className="batch-controls">
        <label className="field batch-days">
          <span>回放天数</span>
          <input
            type="number"
            min={2}
            max={30}
            step={1}
            value={props.days}
            onChange={(event) => props.setDays(event.target.value)}
            aria-label="回放天数"
          />
        </label>
        <button className="primary" onClick={props.onRun} disabled={props.busy || props.disabled}>
          {props.busy ? '回放中…' : `运行 ${props.daysValue} 日回放`}
        </button>
      </div>
      <div className="muted small">按时间顺序切分训练/验证/测试；使用当前「社交传染」开关。</div>
      {props.busy && <div className="batch-loading" role="status">正在逐日回放，可能需要数秒…</div>}
      {props.error && <div className="warn-text">{props.error}</div>}
      {view && (
        <div className="batch-result">
          <div className="batch-grid">
            <div><span>计分日</span><b>{view.aggregate.scoredDays}</b></div>
            <div><span>命中率</span><b>{formatOptionalPct(view.aggregate.hitRate)}</b></div>
            <div><span>平均 Brier</span><b>{formatOptionalFixed(view.aggregate.meanBrier)}</b></div>
            <div title={DAILY_PROBABILITY_ERROR_TITLE}><span>上涨概率平均绝对误差</span><b>{formatOptionalFixed(view.aggregate.meanEce)}</b></div>
            <div title="按桶样本加权；同样受 3 种子投票离散化影响，仅作管线自检，不代表校准能力。"><span>池化 ECE</span><b>{formatOptionalFixed(view.aggregate.pooledEce)}</b></div>
          </div>
          <div className="muted small">
            切分：{formatBatchSplit(view.aggregate.bySplit)} · 快照 {view.snapshotCount} · 用时 {(view.elapsedMs / 1000).toFixed(2)}s
          </div>
          {view.fiveDay && (
            <>
              <div className="five-day">
                <span>5 日累计 · 历史对照窗口</span>
                <b>P10 {formatPct(view.fiveDay.p10)}</b>
                <b>P50 {formatPct(view.fiveDay.p50)}</b>
                <b>P90 {formatPct(view.fiveDay.p90)}</b>
                {view.fiveDay.truth != null && <b>最近完整窗口 {formatPct(view.fiveDay.truth)}</b>}
                <span className="muted">窗口数 {view.fiveDay.samples.length}</span>
              </div>
              <div className="muted small">来自回放快照的结果窗口，可能重叠或含夹具；不是预测区间，也不是滚动沙盘的模拟链样本范围。</div>
            </>
          )}
          <details className="batch-details">
            <summary>逐日明细（{view.days.length} 日）</summary>
            <div className="table-scroll">
              <table className="data-table batch-table">
                <caption className="visually-hidden">逐日回放的切分、预测、当日真实收益、T+4 累计真实收益、命中与 Brier</caption>
                <thead>
                  <tr><th scope="col">日期</th><th scope="col">切分</th><th scope="col">预测</th><th scope="col">真实</th><th scope="col" title="T..T+4 累计真值">T+4</th><th scope="col">命中</th><th scope="col">Brier</th></tr>
                </thead>
                <tbody>
                  {view.days.map((day) => (
                    <tr key={day.date} title={day.blockedReason ?? undefined}>
                      <th scope="row">{day.date}</th>
                      <td data-label="切分">{SPLIT_LABEL[day.split]}</td>
                      <td data-label="预测">{PREDICTED_LABEL[day.predicted]}</td>
                      <td data-label="真实" className={day.realizedReturn === null ? '' : day.realizedReturn >= 0 ? 'up' : 'down'}>
                        {day.realizedReturn === null ? '—' : formatPct(day.realizedReturn)}
                      </td>
                      <td data-label="T+4" className={day.realizedFiveDayReturn == null ? '' : day.realizedFiveDayReturn >= 0 ? 'up' : 'down'}>
                        {day.realizedFiveDayReturn == null ? '—' : formatPct(day.realizedFiveDayReturn)}
                      </td>
                      <td data-label="命中">{day.hit === null ? '—' : day.hit ? '命中' : '未中'}</td>
                      <td data-label="Brier">{day.brier === null ? '—' : day.brier.toFixed(3)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </div>
      )}
    </section>
  )
}

function BranchCompareCard({ state, series, baseline, score }: { state?: StateView; series: SeriesPoint[]; baseline?: BaselineView; score?: ScoreView }) {
  const baseSeries = baseline?.series ?? []
  const dayBase = baseSeries[0]?.last
  const baseLast = baseSeries.at(-1)?.last ?? baseline?.state?.market.last
  const branchLast = series.at(-1)?.last ?? state?.market.last
  const baseReturn = dayBase !== undefined && baseLast !== undefined ? baseLast / dayBase - 1 : undefined
  const branchReturn = dayBase !== undefined && branchLast !== undefined ? branchLast / dayBase - 1 : undefined
  const baseScored = baseline?.score?.score.scored
  const branchScored = score?.score.scored ?? state?.score?.scored
  const branchLabel = state?.branches.find((branch) => branch.branchId === state.branchId)?.label ?? state?.branchId ?? '分支'
  const loading = baseline === undefined
  return (
    <section className="card compare-card" id="card-branch-compare">
      <div className="card-head"><h3>基线 vs 分支</h3><span className="chip">{loading ? '加载基线…' : '同一 09:25 基准'}</span></div>
      <div className="compare-grid">
        <span />
        <b>基线</b>
        <b title={branchLabel}>分支</b>
        <span>终价</span>
        <b>{formatPrice(baseLast)}</b>
        <b>{formatPrice(branchLast)}</b>
        <span>日收益</span>
        <b className={signClass(baseReturn)}>{formatPctOrDash(baseReturn)}</b>
        <b className={signClass(branchReturn)}>{formatPctOrDash(branchReturn)}</b>
        <span>pUp</span>
        <b>{formatProbOrDash(baseline?.state?.forecast?.daily.pUp)}</b>
        <b>{formatProbOrDash(state?.forecast?.daily.pUp)}</b>
        <span>评分</span>
        <b title={baseline?.score?.score.blockedReason ?? ''}>{baseScored === undefined ? '—' : baseScored ? '计分' : '不可评分'}</b>
        <b title={score?.score.blockedReason ?? state?.score?.blockedReason ?? ''}>{branchScored === undefined ? '—' : branchScored ? '计分' : '不计分'}</b>
      </div>
      <div className="muted small">反事实分支只做对照，不参与评分；收益均相对当日 09:25 复核。</div>
    </section>
  )
}

function TimelinePanel({ state, series, tick, onTick }: { state?: StateView; series: SeriesPoint[]; tick?: number; onTick: (tick?: number) => void }) {
  const points = series.filter((point) => point.tick >= 0)
  const live = state?.tick ?? 47
  const current = tick ?? live
  const clock = (index: number) => points.find((point) => point.tick === index)?.at.slice(11, 16) ?? `${index}`
  // A window centred on the selected tick; the tail of the session is only right when you are at it.
  const centre = points.findIndex((point) => point.tick === current)
  const from = centre < 0 ? Math.max(0, points.length - 8) : Math.max(0, Math.min(centre - 3, points.length - 8))
  const window = points.slice(from, from + 8)
  return (
    <section className="card" id="card-timeline">
      <div className="card-head">
        <h3>时间轴</h3>
        <span className="chip">{tick === undefined ? `实时 · ${clock(live)}` : `查看 ${clock(current)}`}</span>
      </div>
      <div className="timeline">
        <input
          type="range"
          min={-1}
          max={47}
          value={tick ?? live}
          aria-label="时间轴"
          aria-valuetext={tick === undefined ? `实时 ${clock(live)}` : `查看 ${clock(current)}`}
          onChange={(event) => onTick(Number(event.target.value))}
        />
        <div className="timeline-labels"><span>09:25 竞价</span><span>11:30 午收</span><span>15:00 收盘</span></div>
      </div>
      <div className="ticks" role="group" aria-label="附近时刻">
        {window.map((point) => (
          <button
            key={point.tick}
            className={`tick ${point.tick === current ? 'active' : ''} ${point.limitState !== 'none' ? 'warn' : ''}`}
            aria-pressed={point.tick === current}
            onClick={() => onTick(point.tick)}
          >
            {point.at.slice(11, 16)}
          </button>
        ))}
      </div>
      <div className="timeline-actions">
        <button className="ghost small" onClick={() => onTick(undefined)}>回到实时</button>
        <button className="ghost small" onClick={() => onTick(-1)}>看竞价</button>
      </div>
    </section>
  )
}

function ReadinessPanel({ readiness, missing, impact }: { readiness?: ReadinessReport; missing?: string[]; impact?: { date: string; coefficient: number; estimate: { lambda: number; intercept: number; r2: number; bars: number; volumePriceCorr: number; method: string } | null; default: number } }) {
  const entries = Object.entries(readiness ?? {})
  return (
    <section className="card" id="card-readiness">
      <div className="card-head"><h3>数据就绪</h3><span className="chip">真实 / 派生 / 模拟</span></div>
      <div className="readiness-list">
        {entries.map(([key, item]) => (
          <div className="readiness-row" key={key}>
            <span className={`dot ${item.state}`} aria-hidden="true" />
            <span>{READINESS_LABEL[key] ?? key}</span>
            <b>{STATE_LABEL[item.state] ?? item.state}</b>
            <span className={`provenance ${item.sourceMark}`}>{PROVENANCE_LABEL[item.sourceMark] ?? item.sourceMark}</span>
          </div>
        ))}
      </div>
      {missing && missing.length > 0 && (
        <div className="warn-text">缺失/降级：{missing.map((key) => READINESS_LABEL[key] ?? key).join('、')}。这些通道不会被填成 0，Agent 会按「读不到」处理。</div>
      )}
      {impact && (
        <div className="readiness-row" data-impact-row="">
          <span className="dot ready" aria-hidden="true" />
          <span>冲击系数（价格形成）</span>
          <b>{impact.coefficient.toFixed(2)}</b>
          <span className="provenance {impact.estimate ? 'real' : 'proxy'}">{impact.estimate ? '测量' : '假设'}</span>
        </div>
      )}
      {impact?.estimate && (
        <div className="muted small">由 {impact.estimate.bars} 根 5m bars 标定（volume-proxy OLS）：λ={impact.estimate.lambda.toFixed(6)}、基准变动={impact.estimate.intercept.toFixed(6)}、R²={impact.estimate.r2.toFixed(3)}、量价相关={impact.estimate.volumePriceCorr.toFixed(3)}。无信号时回落假设值 {impact.default}。</div>
      )}
      <div className="muted small">来源：<b>真实</b>=公开源抓取；<b>派生</b>=规则算出（如词表情感分、持仓代理）；<b>模拟</b>=夹具或合成。降级时先跑侧车刷新，再看是否本来就无公开数据。</div>
    </section>
  )
}

function AgentPanel({ state }: { state?: StateView }) {
  const top = useMemo(() => [...(state?.agents ?? [])].sort((a, b) => Math.abs(b.pnlDay) - Math.abs(a.pnlDay)).slice(0, 10), [state])
  return (
    <section className="card" id="card-agents">
      <div className="card-head"><h3>Agent</h3><span className="chip">Top {top.length} / {state?.agents.length ?? 0}</span></div>
      <div className="agent-list">
        {top.map((agent) => (
          <div className="agent-row" key={agent.agentId}>
            <div className="agent-id">
              <b>{agent.name}</b>
              <span>{COHORT_LABEL[agent.cohort] ?? agent.cohort} · {roleLabel(agent.role)}</span>
            </div>
            <div className="agent-pnl" data-sign={agent.pnlDay >= 0 ? 'up' : 'down'}>{formatWan(agent.pnlDay)}</div>
            <div className="mini-bars">
              <i className="fear" style={{ width: `${agent.states.fear * 100}%` }} title={`恐惧 ${agent.states.fear.toFixed(2)}`} />
              <i className="greed" style={{ width: `${agent.states.greed * 100}%` }} title={`贪婪 ${agent.states.greed.toFixed(2)}`} />
            </div>
            <div className="agent-reason muted" title={agent.lastReason ?? ''}>{humanizeTagList(agent.lastReason) ?? '—'}</div>
            <div className="agent-meta">
              <span>现金 {formatWan(agent.cash)}</span>
              <span>持仓 {formatWanShares(agent.positionQty)}</span>
              <span title="压力">压力 {agent.states.stress.toFixed(2)}</span>
              <span title="后悔">后悔 {agent.states.regret.toFixed(2)}</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

function FlowPanel({ state }: { state?: StateView }) {
  const flows = useMemo(
    () => [...(state?.flows ?? [])].sort((a, b) => Math.abs(b.netBuy) - Math.abs(a.netBuy)),
    [state],
  )
  return (
    <section className="card" id="card-flow">
      <div className="card-head"><h3>分层资金流</h3><span className="chip">{flows.length} 类</span></div>
      {flows.length === 0 ? (
        <div className="muted">运行后按 Agent 类型聚合买入、卖出与净买入。</div>
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <caption className="visually-hidden">按 Agent 类型统计的净买入、买入、卖出、净持仓与人数</caption>
            <thead><tr><th scope="col">类型</th><th scope="col">净买入</th><th scope="col">买入</th><th scope="col">卖出</th><th scope="col">净持仓</th><th scope="col">人数</th></tr></thead>
            <tbody>
              {flows.map((flow) => (
                <tr key={flow.cohort}>
                  <td data-label="类型">{COHORT_LABEL[flow.cohort] ?? flow.cohort}</td>
                  <td data-label="净买入" className={flow.netBuy >= 0 ? 'up' : 'down'}>{formatWan(flow.netBuy)}</td>
                  <td data-label="买入">{formatWanShares(flow.buyVolume)}</td>
                  <td data-label="卖出">{formatWanShares(flow.sellVolume)}</td>
                  <td data-label="净持仓" className={flow.buyVolume >= flow.sellVolume ? 'up' : 'down'}>{formatWanShares(flow.buyVolume - flow.sellVolume)}</td>
                  <td data-label="人数">{flow.agentCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="muted small">净买入为金额（万元），买入/卖出/净持仓为份额（万份）；红=净买、绿=净卖。</div>
    </section>
  )
}

function PriceChart({ series, market }: { series: SeriesPoint[]; market?: StateView['market'] }) {
  const points = series.length > 0 ? series : []
  const width = 720
  const height = 240
  const pad = 24
  const prices = points.map((point) => point.last)
  const min = Math.min(...prices, market?.last ?? 0)
  const max = Math.max(...prices, market?.last ?? 0)
  const span = Math.max(0.001, max - min)
  const x = (index: number) => pad + (index / Math.max(1, points.length - 1)) * (width - pad * 2)
  const y = (price: number) => height - pad - ((price - min) / span) * (height - pad * 2)
  const path = points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${x(index).toFixed(1)} ${y(point.last).toFixed(1)}`).join(' ')
  const area = `${path} L ${x(points.length - 1)} ${height - pad} L ${x(0)} ${height - pad} Z`
  // The first point is the 09:25 call auction only on the baseline; a branch's series starts at
  // its fork tick, so the same arithmetic would silently report a partial-session move as the day's.
  const fromAuction = (points[0]?.tick ?? 0) < 0
  const anchor = points[0]?.last ?? 0
  const change = anchor > 0 ? (market?.last ?? 0) / anchor - 1 : 0
  const up = change >= 0
  const color = up ? 'var(--up)' : 'var(--down)'
  const anchorLabel = points.length === 0 ? '' : fromAuction ? '自 09:25 竞价' : `自分叉点 ${points[0]!.at.slice(11, 16)}`
  return (
    <section className="card chart-card" id="card-price">
      <div className="card-head">
        <div><h3>510300 · 分时</h3><span className="muted small">{points.length} ticks · {fromAuction ? '全天分时' : '分叉后分时'} · 走势{points.length > 1 ? (up ? '上涨' : '下跌') : '未知'}</span></div>
        <div className="price-now">{market?.last.toFixed(3) ?? '—'}<span className={up ? 'up' : 'down'}>{points.length > 1 ? `${up ? '涨' : '跌'} ${Math.abs(change * 100).toFixed(2)}%` : ''}</span></div>
      </div>
      {points.length > 1 && <div className="chart-anchor muted small">涨跌幅基准：{anchorLabel}（{anchor.toFixed(3)}）；全天相对前收的口径见「真实结果对照」。</div>}
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="510300 分时图">
        <defs>
          <linearGradient id="priceFill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor={color} stopOpacity="0.22" />
            <stop offset="1" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0, 1, 2, 3].map((line) => <line key={line} x1={pad} x2={width - pad} y1={pad + line * (height - pad * 2) / 3} y2={pad + line * (height - pad * 2) / 3} stroke="#232d3a" strokeDasharray="3 5" />)}
        {points.length > 1 && <path d={area} fill="url(#priceFill)" />}
        {points.length > 1 && <path d={path} fill="none" stroke={color} strokeWidth="2" />}
        {points.filter((point) => point.limitState !== 'none').map((point) => <circle key={point.tick} cx={x(points.indexOf(point))} cy={y(point.last)} r="3" fill="#ffcf8a" />)}
      </svg>
      <div className="chart-axis"><span>{min.toFixed(3)}</span><span>成交量 {points.reduce((sum, point) => sum + point.volume, 0).toLocaleString()}</span><span>{max.toFixed(3)}</span></div>
    </section>
  )
}

function SentimentChart({ series }: { series: SeriesPoint[] }) {
  const points = series.filter((point) => point.tick >= 0)
  const width = 720
  const height = 130
  const pad = 18
  const line = (key: 'fear' | 'greed') => points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${(pad + (index / Math.max(1, points.length - 1)) * (width - pad * 2)).toFixed(1)} ${(height - pad - point[key] * (height - pad * 2)).toFixed(1)}`).join(' ')
  return (
    <section className="card chart-card" id="card-sentiment">
      <div className="card-head"><h3>群体情绪</h3><span className="chip">恐惧 / 贪婪（附文字）</span></div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="群体情绪曲线">
        <line x1={pad} x2={width - pad} y1={height / 2} y2={height / 2} stroke="#232d3a" strokeDasharray="3 5" />
        {points.length > 1 && <path d={line('fear')} fill="none" stroke="var(--down)" strokeWidth="2" strokeDasharray="5 4" />}
        {points.length > 1 && <path d={line('greed')} fill="none" stroke="var(--up)" strokeWidth="2" />}
      </svg>
      <div className="legend"><span><i className="fear-dot" />恐惧（虚线）</span><span><i className="greed-dot" />贪婪（实线）</span><span>分歧度 {points.at(-1)?.dispersion.toFixed(3) ?? '—'}</span></div>
    </section>
  )
}


/** P2-1：盘后意图反演——6 种博弈形态 + 四层资金「真实 vs 沙盘」方向对照。 */
/** DS-8 S1：风格因子车道——单 ETF 账户的横截面分解，不是额外可交易标的。 */
function FactorLaneCard({ view }: { view?: FactorLaneView }) {
  if (!view) return <section className="card" id="card-factor-lanes"><h3>风格因子车道</h3><div className="muted">运行完成后生成。</div></section>
  const latest = view.points.at(-1)
  const labels: Record<string, string> = { large_value: '大盘价值', large_growth: '大盘成长', mid_small: '中小盘', residual: '残差' }
  return (
    <section className="card" id="card-factor-lanes" data-factor-lanes="">
      <div className="card-head"><h3>风格因子车道</h3><span className="chip">{view.sourceMark === 'real' ? '真实指数校准' : '模拟校准'}</span></div>
      <div className="muted small">单 ETF 账户的横截面分解；车道不是额外可交易标的。残差车道用于使 exposure 加权收益回到 ETF 收益。</div>
      {latest && (
        <table style={{ width: '100%', fontSize: 'var(--fs-xs)', borderCollapse: 'collapse' }}>
          <thead><tr><th style={{ textAlign: 'left' }}>车道</th><th>暴露</th><th>累计净流</th><th>当日收益</th><th>校准</th></tr></thead>
          <tbody>
            {latest.lanes.map((lane) => (
              <tr key={lane.laneId}>
                <td>{labels[lane.laneId]}</td>
                <td style={{ textAlign: 'right' }}>{(lane.exposure * 100).toFixed(1)}%</td>
                <td style={{ textAlign: 'right' }}>{(lane.flowCents / 1e10).toFixed(2)} 亿</td>
                <td style={{ textAlign: 'right' }}>{(lane.returnToday * 100).toFixed(2)}%</td>
                <td style={{ textAlign: 'right' }}>{lane.calibration.sourceMark === 'real' ? `β=${lane.calibration.beta.toFixed(2)}` : '假设'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {latest && <div className="muted small">tick {latest.tick} · ETF 累计 {(latest.etfReturn * 100).toFixed(2)}% · 暴露合计 {(latest.lanes.reduce((sum, lane) => sum + lane.exposure, 0) * 100).toFixed(1)}%</div>}
    </section>
  )
}

/** DS-8 S2：合成期货参考盘——基差是模型假设，不是真实 IF 行情。 */
function BasisCard({ basis, futures }: { basis?: import('@aby/contracts').BasisState; futures?: import('@aby/contracts').MarketTick }) {
  return (
    <section className="card" id="card-basis" data-basis-card="">
      <div className="card-head"><h3>合成期货基差</h3><span className="chip">{basis?.sourceMark === 'real' ? '真实校准' : '模型假设'}</span></div>
      {basis && futures ? (
        <>
          <div className="muted small">IF 参考价 {futures.last.toFixed(2)} · 现货×1000 {futures.iopv?.toFixed(2)} · 基差 {(basis.basis * 10_000).toFixed(1)} bp</div>
          <div className="muted small">均值回归 κ={basis.meanReversion.toFixed(3)} / 5m · 波动 σ={basis.vol.toFixed(4)} · 无套利带 ±100bp</div>
          <div className="muted small">当前仅作价格发现与套利信号参考，尚无真实 IF 行情或双腿持仓。</div>
        </>
      ) : <div className="muted">运行完成后生成。</div>}
    </section>
  )
}

function IntentCard({ intent, flowSeries }: { intent?: IntentView; flowSeries?: FlowSeriesPoint[] }) {
  if (!intent) return <section className="card" id="card-intent"><h3>意图反演</h3><div className="muted">运行完成后生成。</div></section>
  const directionOf = (value: number | null | undefined) => (value === null || value === undefined ? '—' : value > 0 ? '流入' : value < 0 ? '流出' : '持平')
  const yi = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${(v / 1e8).toFixed(2)} 亿`)
  const agreements = intent.layers.filter((layer) => layer.agreement !== null)
  const agreed = agreements.filter((layer) => layer.agreement).length
  return (
    <section className="card" id="card-intent" data-intent-card="">
      <div className="card-head">
        <h3>盘后意图反演</h3>
        <span className="chip" title="可推断=数据直接支撑；假设=模型推断">模拟 · 推断</span>
      </div>
      {intent.patterns.length === 0 && <div className="muted">当日资金流形态不典型，未匹配到已定义的博弈形态。</div>}
      {intent.patterns.map((pattern) => (
        <div key={pattern.name} data-pattern={pattern.name} style={{ marginBottom: 8 }}>
          <div>
            <strong>{pattern.name}</strong>
            <span className="chip" style={{ marginLeft: 8 }}>{pattern.grade === 'inferable' ? '可推断' : '假设'}</span>
            <span className="muted" style={{ marginLeft: 8 }}>强度 {(pattern.strength * 100).toFixed(0)}%</span>
          </div>
          {pattern.evidence.map((item, index) => (
            <div key={index} className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
              · {item.dataset}.{item.field} = {item.value}（{item.note}）
            </div>
          ))}
        </div>
      ))}
      <table style={{ width: '100%', fontSize: 'var(--fs-xs)', borderCollapse: 'collapse' }} data-intent-layers="">
        <thead><tr><th style={{ textAlign: 'left' }}>层级</th><th>真实</th><th>沙盘</th><th>一致</th><th>映射估计</th></tr></thead>
        <tbody>
          {intent.layers.map((layer) => (
            <tr key={layer.role}>
              <td>{layer.role}</td>
              <td style={{ textAlign: 'right' }}>{directionOf(layer.netFlowReal)} {yi(layer.netFlowReal)}</td>
              <td style={{ textAlign: 'right' }}>{directionOf(layer.netFlowSim)} {yi(layer.netFlowSim)}</td>
              <td style={{ textAlign: 'center' }}>{layer.agreement === null ? '—' : layer.agreement ? '✓' : '✗'}</td>
              <td style={{ textAlign: 'center' }}>
                {layer.mappedShare
                  ? `${layer.mappedShare.bucket} ${layer.mappedShare.value.toFixed(2)} [${layer.mappedShare.ci[0].toFixed(2)}, ${layer.mappedShare.ci[1].toFixed(2)}]`
                  : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {intent.cohortMapping && (
        <div className="muted" style={{ fontSize: 'var(--fs-xs)' }} data-cohort-mapping="">
          映射拟合：{intent.cohortMapping.method} · 窗口 {intent.cohortMapping.windowDays} 日 ·
          条件数 {Number.isFinite(intent.cohortMapping.conditionNumber) ? intent.cohortMapping.conditionNumber.toFixed(1) : '∞'} ·
          尺度比中位数 {intent.cohortMapping.diagnostics.scaleRatioMedian === null ? '—' : intent.cohortMapping.diagnostics.scaleRatioMedian.toFixed(3)} ·
          LODO MAPE {intent.cohortMapping.diagnostics.lodoMape === null ? '—' : (intent.cohortMapping.diagnostics.lodoMape * 100).toFixed(1) + '%'}。
          {intent.cohortMapping.note}
        </div>
      )}
      {agreements.length > 0 && (
        <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
          层级方向一致 {agreed}/{agreements.length}（真实资金为分档口径，映射是假设）
        </div>
      )}
      {flowSeries && flowSeries.length > 0 && (
        <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 6 }}>
          逐 tick 分层资金序列已就绪（{flowSeries.length} 行，/flow-series）——泳道图见 P2-1 phase 2。
        </div>
      )}
      {intent.unknowable.map((item) => (
        <div key={item} className="muted" style={{ fontSize: 'var(--fs-xs)' }}>⚠ {item}</div>
      ))}
    </section>
  )
}


/** P2-2：开盘情景假设与日终方向票分别显示。 */
export function PreopenCard({ forecast }: { forecast?: PreopenForecastView }) {
  if (!forecast) return <section className="card" id="card-preopen"><h3>盘前情景预测</h3><div className="muted">运行完成后生成。</div></section>
  return (
    <section className="card" id="card-preopen" data-preopen-card="">
      <div className="card-head"><h3>盘前情景预测</h3><span className="chip">冻结 {forecast.date}</span></div>
      <div className="muted small">{`日终方向投票（模拟种子，拉普拉斯平滑）：涨 ${formatProb(forecast.model.pUp)} · 平 ${formatProb(forecast.model.pFlat)} · 跌 ${formatProb(forecast.model.pDown)}`}</div>
      <div className="muted small">开盘情景概率未估计；下列开盘区间是假设。</div>
      {forecast.scenarios.map((scenario) => (
        <div key={scenario.id} data-scenario={scenario.id} style={{ marginBottom: 8 }}>
          <div>
            <strong>{scenario.label}</strong>
            <span className="muted" style={{ marginLeft: 8 }}>
              {`开盘假设 ${scenario.openRange[0].toFixed(2)}%~${scenario.openRange[1].toFixed(2)}%`}
            </span>
          </div>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>触发：{scenario.triggers.join('；')}（{scenario.narrative}）</div>
        </div>
      ))}
      <div className="muted small">全体模拟样本（非开盘情景条件分位）：P10 {formatPct(forecast.model.quantiles.p10)} / P50 {formatPct(forecast.model.quantiles.p50)} / P90 {formatPct(forecast.model.quantiles.p90)}</div>
      {forecast.caveats.filter((caveat) => caveat !== '情景概率来自当日盘面重采样路径的聚类，不是外推').map((caveat) => (
        <div key={caveat} className="muted" style={{ fontSize: 'var(--fs-xs)' }}>⚠ {caveat}</div>
      ))}
    </section>
  )
}


/** P2-3：复盘差距板——预测带 vs 实际路径 + 四维归因。 */

/** DS-2：信念演进曲线——模型内信念轨迹（非真实数据后验，UI 明示）。 */
function BeliefCurveCard({ curve }: { curve?: { runId: string; date: string; frozenAt: string; snapshots: Array<{ tick: number; at: string; sessionSoFar: { realized: number; remaining: { pUp: number; pDown: number; pFlat: number; quantiles: { p10: number; p50: number; p90: number }; samples: number[]; flatBand: number; iterations: number }; close: { pUp: number; pDown: number; pFlat: number; quantiles: { p10: number; p50: number; p90: number }; samples: number[]; flatBand: number; iterations: number } }; provenance: 'model-internal-trajectory' }> } }) {
  if (!curve) return <section className="card" id="card-belief"><h3>信念演进</h3><div className="muted">运行完成后生成。</div></section>
  const rows = curve.snapshots.filter((snapshot) => snapshot.sessionSoFar.close.samples.length > 0)
  const lines: string[] = []
  for (let index = 1; index < curve.snapshots.length; index += 1) {
    const previous = curve.snapshots[index - 1]!
    const current = curve.snapshots[index]!
    if (current.sessionSoFar.close.samples.length === 0) continue
    const delta = current.sessionSoFar.close.pDown - previous.sessionSoFar.close.pDown
    if (Math.abs(delta) < 0.1) continue
    lines.push(`tick ${current.tick} 模型${delta > 0 ? '更看跌' : '更看涨'}：跌概率 ${(previous.sessionSoFar.close.pDown * 100).toFixed(0)}% → ${(current.sessionSoFar.close.pDown * 100).toFixed(0)}%`)
  }
  return (
    <section className="card" id="card-belief" data-belief-card="">
      <div className="card-head">
        <h3>信念演进</h3>
        <span className="chip" title="模型在自身模拟世界里各时点的信念；不是根据真实行情更新的后验">模型内信念轨迹</span>
      </div>
      <div className="muted small">每个快照 = 当日盘面重采样分布（tick 0/1 样本不足故留空）；曲线显示模型在自己的模拟会话中，「当期认为收盘落在哪」如何演进。非真实数据后验。</div>
      {rows.length === 0 && <div className="muted">样本不足，未生成轨迹。</div>}
      {rows.map((snapshot) => (
        <div key={snapshot.tick} className="belief-row" data-belief-tick={snapshot.tick}>
          <span className="belief-tick">tick {snapshot.tick}</span>
          <span className="belief-realized">已实现 {(snapshot.sessionSoFar.realized * 100).toFixed(2)}%</span>
          <span className="belief-band">
            全日收盘 P10 {(snapshot.sessionSoFar.close.quantiles.p10 * 100).toFixed(2)}% ～
            P50 {(snapshot.sessionSoFar.close.quantiles.p50 * 100).toFixed(2)}% ～
            P90 {(snapshot.sessionSoFar.close.quantiles.p90 * 100).toFixed(2)}%
          </span>
          <span className="belief-prob">跌 {(snapshot.sessionSoFar.close.pDown * 100).toFixed(0)}%</span>
        </div>
      ))}
      {lines.length > 0 && (
        <div className="muted small">修正轨迹：{lines.join('；')}</div>
      )}
    </section>
  )
}

function formatPathCoverage(value?: number | null): string {
  return value == null ? '不可估' : `${(value * 100).toFixed(0)}%`
}

export function ReviewGapBoard({ gap }: { gap?: ReviewGapView }) {
  if (!gap) return <section className="card" id="card-gap"><h3>复盘差距</h3><div className="muted">运行完成后生成。</div></section>
  if (!gap.scored) {
    return (
      <section className="card" id="card-gap">
        <div className="card-head"><h3>复盘差距</h3></div>
        <div className="muted">{gap.blockedReason ? `评分被阻断：${gap.blockedReason}` : '尚未评分（sealed 未就绪）'}</div>
      </section>
    )
  }
  const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(2)}%`)
  return (
    <section className="card" id="card-gap" data-gap-board="">
      <div className="card-head"><h3>复盘差距</h3><span className="chip">{gap.date}</span>
        {gap.pathScore?.normalizedCrps != null && (
          <span className="chip" title="CRPS ÷ 当日已实现平均绝对变动；越低越好，跨日可比">路径分 {gap.pathScore.normalizedCrps.toFixed(2)}</span>
        )}
      </div>
      {gap.pathScore && gap.pathScore.pathsUsed > 0 && (
        <div className="muted small" data-gap-path-score="">
          {`路径分布评分：CRPS ${gap.pathScore.crps?.toFixed(5) ?? '不可估'}｜归一化 ${gap.pathScore.normalizedCrps?.toFixed(2) ?? '不可估'}｜逐 tick 带覆盖 ${formatPathCoverage(gap.pathScore.coverage)}（${gap.pathScore.ticksScored}/${gap.pathScore.ticksTotal}）｜路径 ${gap.pathScore.pathsUsed} 条`}
          {gap.pathScore.lowVariation ? '｜当日近乎无波动，归一化比值不可估' : ''}
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
        <div><div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>方向预测</div><strong>{gap.direction.predicted ?? '—'}{gap.direction.hit ? ' ✓' : ''}</strong></div>
        <div><div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>实际</div><strong>{pct(gap.realized)}</strong></div>
        <div><div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>幅度误差(vs p50)</div><strong>{gap.magnitudeError === null ? '—' : pct(gap.magnitudeError)}</strong></div>
        <div><div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>带内覆盖</div><strong>{gap.path.bandCoverage === null ? '—' : `${(gap.path.bandCoverage * 100).toFixed(0)}%`}</strong></div>
      </div>
      <div style={{ marginTop: 8 }}>
        <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>预测带：P10 {pct(gap.quantiles?.p10)} / P50 {pct(gap.quantiles?.p50)} / P90 {pct(gap.quantiles?.p90)}｜实际逐 tick 落在带内 {gap.path.inBand} 次、带外 {gap.path.outBand} 次</div>
      </div>
      <div style={{ marginTop: 8 }}>
        <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>分层资金归因（真实 vs 沙盘方向）</div>
        {gap.attribution.layers.map((layer) => (
          <div key={layer.role} style={{ fontSize: 'var(--fs-xs)' }}>
            {layer.role}：真实 {layer.directionReal} / 沙盘 {layer.directionSim} {layer.agreement === null ? '' : layer.agreement ? '✓' : '✗'}
          </div>
        ))}
        <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>当日新闻（盘前可见）：</div>
        {gap.attribution.news.map((item, index) => (
          <div key={index} style={{ fontSize: 'var(--fs-xs)' }}>· [{item.availableAt.slice(5, 16)}] tone={item.tone ?? '—'} {item.title}</div>
        ))}
        {gap.attribution.processDistorted && (
          <div style={{ fontSize: 'var(--fs-xs)', color: '#c9a227' }}>⚠ 过程失真：模拟波动超出真实基线阈值带，幅度归因仅供参考</div>
        )}
      </div>
      {gap.caveats.map((caveat) => (
        <div key={caveat} className="muted" style={{ fontSize: 'var(--fs-xs)' }}>⚠ {caveat}</div>
      ))}
    </section>
  )
}

function ReviewCard({ review }: { review?: ReviewView }) {
  if (!review || review.paragraphs.length === 0) {
    return <section className="card" id="card-review"><h3>收盘复盘</h3><div className="muted">运行完成后生成。</div></section>
  }
  return (
    <section className="card review-card" id="card-review">
      <div className="card-head"><h3>收盘复盘</h3><span className="chip">模拟叙事</span></div>
      {review.paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
      <div className="muted review-disclaimer">{review.disclaimer}</div>
    </section>
  )
}

function CloseSummaryCard({ items, onFilter }: { items: SummaryItem[]; onFilter: (filter: DecisionFilter) => void }) {
  if (items.length === 0) {
    return <section className="card summary-card" id="card-summary"><div className="card-head"><h3>收盘总结</h3></div><div className="muted">运行完成后生成。</div></section>
  }
  return (
    <section className="card summary-card" id="card-summary">
      <div className="card-head"><h3>收盘总结</h3><span className="chip">客户端推导 · 无 LLM</span></div>
      <div className="summary-list">
        {items.map((item) => (
          <div className="summary-item" key={item.id}>
            <b>{item.title}</b>
            {item.lines.map((line, index) => <p className="muted small" key={index}>{line}</p>)}
            {item.links.length > 0 && (
              <div className="summary-links">
                {item.links.map((link) => (
                  <button key={link.label} className="link-btn" onClick={() => onFilter(link.filter)}>{link.label}</button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}

function DecisionStream({ decisions, max, filter, onClear, innerRef }: {
  decisions: DecisionView[]
  max: number
  filter?: DecisionFilter
  onClear: () => void
  innerRef: RefObject<HTMLElement>
}) {
  const visible = decisions.filter((decision) => matchesFilter(decision, filter)).slice(-max).reverse()
  return (
    <section className="card decision-card" id="card-decisions" ref={innerRef}>
      <div className="card-head">
        <h3>决策流</h3>
        <span className="chip">{filter ? `筛选：${filter.label} · ${visible.length} 条` : `最近 ${visible.length} / ${decisions.length} 条`}</span>
      </div>
      {filter && <button className="ghost small clear-filter" onClick={onClear}>清除筛选</button>}
      <div className="decision-list">
        {visible.length === 0 && <div className="muted">{filter ? '当前筛选没有匹配的决策。' : '还没有决策。'}</div>}
        {visible.map((decision) => (
          <div className={`decision-row ${filter ? 'highlight' : ''}`} key={decision.seq} data-seq={decision.seq}>
            <div className="decision-time">{decision.at.slice(11, 16)}</div>
            <div className="decision-main">
              <div>
                <b>{decision.name}</b><span className="muted small"> · {roleLabel(decision.role)} · 置信 {(decision.confidence * 100).toFixed(0)}%</span>
                <span className={`action ${decision.action}`}>{actionLabel(decision.action)}</span>
                <span className={`tag ${decision.llm?.degraded ? 'bad' : ''}`}>{decision.llm ? (decision.llm.degraded ? 'LLM 降级' : 'LLM') : '规则'}</span>
                {decision.constraints?.includes('t1-locked') && <span className="tag warn">T+1 锁定</span>}
                {decision.behaviorStage && decision.behaviorStage !== 'normal' && <span className="tag muted-tag">{decision.behaviorStage}</span>}
                {decision.action !== 'hold' && <span className={`tag ${decision.filled ? 'good' : 'warn'}`}>{decision.filled ? '已成交' : '未成交'}</span>}
              </div>
              <div className="muted small reason" title={decision.reason}>{humanizeReason(decision.reason, decision.role)}</div>
              <details className="decision-detail">
                <summary>触发与成交详情</summary>
                <div>{decision.factors.length > 0 ? decision.factors.join(' · ') : '无额外触发因子'}</div>
                {decision.contributions && (
                  <div className="muted small">
                    分数来源：{Object.entries(decision.contributions)
                      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
                      .slice(0, 5)
                      .map(([key, value]) => `${FACTOR_LABEL[key] ?? key} ${value >= 0 ? '+' : ''}${value.toFixed(2)}`)
                      .join(' · ')}
                  </div>
                )}
                {decision.intentAction && decision.intentAction !== decision.action && (
                  <div className="muted small">意图 {ACTION_LABEL[decision.intentAction]}，受约束未执行{decision.constraints?.length ? `（${decision.constraints.join('、')}）` : ''}</div>
                )}
                <div className="muted small">置信度 {decision.confidence.toFixed(2)}{decision.packetHash ? ` · 信息包 ${decision.packetHash.slice(0, 12)}…` : ''}</div>
                <div className="muted small">{decision.reason}</div>
                {decision.analysis && (
                  <div className="muted small" data-decision-analysis="">
                    {decision.analysis.degraded
                      ? `LLM 叙事分析降级（${decision.analysis.model}），交易决策保持规则内核。`
                      : `LLM 叙事（不参与交易）：${decision.analysis.narrative ?? '—'}${decision.analysis.anomalies?.length ? `；异常：${decision.analysis.anomalies.join('、')}` : ''}${decision.analysis.scenarioTags?.length ? `；情景：${decision.analysis.scenarioTags.join('、')}` : ''}`}
                  </div>
                )}
              </details>
            </div>
            <div className="decision-qty">{decision.qty > 0 ? `${decision.qty.toLocaleString()} 份` : '—'}</div>
          </div>
        ))}
      </div>
    </section>
  )
}

function InjectionPanel(props: {
  injectTick: string
  setInjectTick: (value: string) => void
  title: string
  setTitle: (value: string) => void
  tone: number
  setTone: (value: number) => void
  audience: 'all' | 'retail' | 'institution' | 'northbound'
  setAudience: (value: 'all' | 'retail' | 'institution' | 'northbound') => void
  temperature: number
  setTemperature: (value: number) => void
  structuralParam: keyof StructuralParameters
  setStructuralParam: (value: keyof StructuralParameters) => void
  structuralValue: number
  setStructuralValue: (value: number) => void
  onInject: () => void
  onSentiment: () => void
  onStructural: () => void
  series: SeriesPoint[]
  branchCount: number
  busy: boolean
}) {
  const clocks = props.series.filter((point) => point.tick >= 0).map((point) => point.at.slice(11, 16))
  const nextBranch = `B${props.branchCount + 1}`
  const where = props.injectTick.trim() || '当前 tick'
  return (
    <section className="card inject-card" id="card-inject">
      <div className="card-head"><h3>干预台</h3><span className="chip">注入即分叉</span></div>
      <label className="field"><span>注入时刻</span>
        <select value={props.injectTick} onChange={(event) => props.setInjectTick(event.target.value)}>
          <option value="">跟随当前 tick</option>
          {clocks.map((clock) => <option key={clock} value={clock}>{clock}</option>)}
        </select>
      </label>
      <label className="field"><span>消息标题</span><input value={props.title} onChange={(event) => props.setTitle(event.target.value)} placeholder="例如：监管传闻扰动市场" /></label>
      <label className="field"><span>受众</span>
        <select value={props.audience} onChange={(event) => props.setAudience(event.target.value as typeof props.audience)}>
          <option value="all">全体</option><option value="retail">仅散户</option><option value="institution">仅机构</option><option value="northbound">仅北向</option>
        </select>
      </label>
      <label className="field"><span>语气 {props.tone.toFixed(2)}（0=利空 · 0.5=中性 · 1=利多）</span>
        <input type="range" min={0} max={1} step={0.01} value={props.tone} onChange={(event) => props.setTone(Number(event.target.value))} />
      </label>
      <button className="primary" onClick={props.onInject} disabled={props.busy}>注入消息并分叉</button>
      <div className="divider" />
      <label className="field"><span>情绪温度 {props.temperature}（−100 恐慌 · 0 平静 · +100 亢奋）</span>
        <input type="range" min={-100} max={100} value={props.temperature} onChange={(event) => props.setTemperature(Number(event.target.value))} />
      </label>
      <button className="ghost" onClick={props.onSentiment} disabled={props.busy}>调节情绪并分叉</button>
      <div className="divider" />
      <label className="field"><span>结构参数（do-causus）</span>
        <select value={props.structuralParam} onChange={(event) => props.setStructuralParam(event.target.value as keyof StructuralParameters)}>
          <option value="impactCoefficient">价格冲击系数</option>
          <option value="marginMaintenanceRatio">强平维持担保比例</option>
          <option value="redemptionSensitivity">赎回压力敏感度</option>
          <option value="stopLossPct">游资止损线</option>
          <option value="liquidationPct">游资清盘线</option>
          <option value="stateSupportBudgetFraction">国家队日预算比例</option>
        </select>
      </label>
      <label className="field"><span>参数值</span>
        <input type="number" step="0.01" value={props.structuralValue} onChange={(event) => props.setStructuralValue(Number(event.target.value))} />
      </label>
      <button className="ghost" onClick={props.onStructural} disabled={props.busy}>应用参数并分叉</button>
      <div className="muted small">将创建分支 {nextBranch}：在 {where} 停住并分叉，基线保留；分支只做对照，不参与评分。</div>
    </section>
  )
}

export function ForecastCard({ forecast }: { forecast?: Forecast }) {
  if (!forecast) return <section className="card" id="card-forecast"><h3>次日预测</h3><div className="muted">运行后生成。</div></section>
  const { daily } = forecast
  return (
    <section className="card" id="card-forecast">
      <div className="card-head"><h3>次日方向</h3><span className="chip" title="模拟种子日终方向票，拉普拉斯平滑">{`日终方向投票 · ${forecast.seeds.length} 个模拟种子`}</span></div>
      <div className="prob-bars">
        <Prob label="涨" value={daily.pUp} className="up" />
        <Prob label="平" value={daily.pFlat} className="flat" />
        <Prob label="跌" value={daily.pDown} className="down" />
      </div>
      <div className="muted small">
        {daily.sampled ? `当日盘面重采样 · ${daily.iterations} 条路径（不是次日预测区间）`
          : `未重采样 · ${daily.iterations} 次模拟结果${daily.iterations === 1 ? '（点估计）' : '（经验样本）'}，不构成预测区间`}
      </div>
      <div className="quantiles">
        <span>P10 {formatPct(daily.quantiles.p10)}</span>
        <span>P50 {formatPct(daily.medianReturn)}</span>
        <span>P90 {formatPct(daily.quantiles.p90)}</span>
        <span>P10–P90 {formatPct(daily.intervalWidth)}</span>
      </div>
      <div className="muted small">
        LLM 叙事分析跨种子复用：{forecast.llmReusedAcrossSeeds ? '是' : '否'}；模拟输出，不构成统计结论。
      </div>
    </section>
  )
}

function Prob({ label, value, className }: { label: string; value: number; className: string }) {
  return (
    <div className="prob">
      <div className="prob-head"><span className={className}>{label}</span><b>{formatProb(value)}</b></div>
      <div className="prob-track"><i className={className} style={{ width: `${value * 100}%` }} /></div>
    </div>
  )
}

function AuditCard({ audit, structural }: { audit?: AuditView; structural?: StructuralParameters }) {
  if (!audit) return <section className="card"><h3>审计</h3><div className="muted">运行后生成。</div></section>
  return (
    <section className="card" id="card-audit">
      <div className="card-head"><h3>审计</h3><span className="chip">{audit.snapshot.synthetic ? '合成夹具' : '真实快照'}</span></div>
      <div className="readiness-list">
        <div className="readiness-row"><span>快照</span><b title={audit.snapshot.snapshotId}>{audit.snapshot.datasetVersion} · {audit.snapshot.snapshotId.slice(7, 15)}</b></div>
        <div className="readiness-row"><span>计分资格</span><b>{audit.snapshot.scoringAllowed ? '可计入准确率' : '不计入准确率'}</b></div>
        <div className="readiness-row"><span>信息窗口</span><b>{audit.infoWindow.from ? audit.infoWindow.from.slice(5, 16) : '—'} → {audit.infoWindow.to.slice(5, 16)}</b></div>
        <div className="readiness-row"><span>拒绝未来记录</span><b>{audit.rejectedFutureRecords}</b></div>
        <div className="readiness-row"><span>LLM</span><b>调用 {audit.llm.calls} · 缓存 {audit.llm.cacheHits} · 降级 {audit.llm.degraded}</b></div>
        <div className="readiness-row"><span>LLM 叙事分析</span><b>调用 {audit.llm.analysisCalls ?? 0} · 缓存 {audit.llm.analysisCacheHits ?? 0} · 降级 {audit.llm.analysisDegraded ?? 0}（不参与交易）</b></div>
        <div className="readiness-row"><span>Token</span><b>{audit.llm.inputTokens} 入 / {audit.llm.outputTokens} 出</b></div>
        {structural && <div className="readiness-row"><span>结构参数</span><b>冲击 {structural.impactCoefficient.toFixed(2)} · 强平线 {(structural.marginMaintenanceRatio * 100).toFixed(0)}% · 止损 {(structural.stopLossPct * 100).toFixed(0)}%</b></div>}
        <div className="readiness-row"><span>事件哈希</span><b title={audit.eventLogHash}>{audit.eventLogHash.slice(0, 12)}…</b></div>
      </div>
    </section>
  )
}

export function ScoreCard({ score }: { score?: ScoreView }) {
  if (!score) return <section className="card"><h3>评分</h3><div className="muted">运行后生成。</div></section>
  const result = score.score
  const random = result.baselines.find((baseline) => baseline.name === 'random')
  const underBaseline = result.scored && random !== undefined && result.brier.multiclass > random.brier
  const distortion = result.processDistortion
  const distorted = result.processDistorted === true
  return (
    <section className="card score-card" id="card-score">
      <div className="card-head">
        <h3>真实结果对照</h3>
        <div className="head-tags">
          {distorted && <span className="tag warn">过程失真</span>}
          {result.scored
            ? <span className={`tag ${result.direction.hit ? 'hit' : 'miss'}`}>{result.direction.hit ? '✓ 方向命中' : '✗ 未命中'}</span>
            : <span className="tag">不计分</span>}
        </div>
      </div>
      {!result.scored && <div className="warn-text">不可评分：{result.blockedReason === 'counterfactual' ? '反事实分支' : result.blockedReason ?? '缺少真实结果'}</div>}
      {result.path && result.path.pathsUsed > 0 ? (
        <div className="muted small" data-path-score="">
          {`路径分（${result.path.pathsUsed} 条重采样路径 vs 已实现路径）：CRPS ${result.path.crps?.toFixed(5) ?? '不可估'}`}｜
          归一化 <b>{result.path.normalizedCrps?.toFixed(2) ?? '不可估'}</b>（CRPS ÷ 当日已实现平均绝对变动，跨日可比）｜
          {`逐 tick 带覆盖 ${formatPathCoverage(result.path.coverage)}（${result.path.ticksScored}/${result.path.ticksTotal} tick 参评）`}
          {result.path.lowVariation ? '｜当日近乎无波动，归一化比值不可估' : ''}
        </div>
      ) : result.scored ? (
        <div className="muted small">本日无重采样路径（点估计），未产生路径分；方向与 Brier 照常。</div>
      ) : null}
      {result.scored && (
        <>
          <div className="score-grid">
            <div><span className="muted">真实收益</span><b className={result.realized && result.realized.returnT >= 0 ? 'up' : 'down'}>{result.realized ? `${result.realized.returnT >= 0 ? '涨 ' : '跌 '}${formatPct(result.realized.returnT)}` : '—'}</b></div>
            <div><span className="muted">Brier</span><b>{result.brier.multiclass.toFixed(3)}</b></div>
            <div title={DAILY_PROBABILITY_ERROR_TITLE}><span className="muted">上涨概率绝对误差</span><b>{result.calibration.ece.toFixed(3)}</b></div>
            <div><span className="muted">换手率</span><b>{result.process.turnoverRate.toFixed(2)}x</b></div>
          </div>
          {underBaseline && <div className="warn-text">Brier 未跑赢随机基线，评分仅作过程参考。</div>}
          <div className="baselines">
            {result.baselines.map((baseline) => (
              <div key={baseline.name} title={baseline.degraded ? '无可用历史样本，已退化为文档化先验（不是测得的基线）' : `历史样本 ${baseline.sampleSize ?? '—'} 日`}>
                <span>{BASELINE_LABEL[baseline.name] ?? baseline.name}{baseline.degraded ? '（退化）' : ''}</span>
                <b>{baseline.brier.toFixed(3)}</b>
              </div>
            ))}
          </div>
          {result.history && (
            <div className="muted small" data-history="">
              基线历史：n={result.history.n}{result.history.degraded ? '（degraded：无可用历史，基线退化为统一先验）' : ''}
            </div>
          )}
          <div className="section-label">校准分桶（P(涨)）</div>
          {(() => {
            const filled = result.calibration.bins.filter((bin) => bin.count > 0)
            if (filled.length === 0) return <div className="muted small">本次运行没有落入任何有样本的分桶，单日结果不构成校准证据。</div>
            return (
              <>
                <div className="table-scroll">
                  <table className="data-table calib-table">
                    <caption className="visually-hidden">按预测上涨概率分桶的样本数、平均预测与实际频率</caption>
                    <thead>
                      <tr><th scope="col">下界</th><th scope="col">上界</th><th scope="col">样本</th><th scope="col">预测</th><th scope="col">实际</th></tr>
                    </thead>
                    <tbody>
                      {filled.map((bin) => (
                        <tr key={`${bin.lower}-${bin.upper}`} className={bin.count < 5 ? 'insufficient' : ''}>
                          <td data-label="下界">{(bin.lower * 100).toFixed(0)}%</td>
                          <td data-label="上界">{(bin.upper * 100).toFixed(0)}%</td>
                          <td data-label="样本">{bin.count}{bin.count < 5 ? ' · 样本不足' : ''}</td>
                          <td data-label="预测">{`${(bin.predicted * 100).toFixed(0)}%`}</td>
                          <td data-label="实际">{`${(bin.observed * 100).toFixed(0)}%`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {result.calibration.bins.length > filled.length && (
                  <div className="muted small">其余 {result.calibration.bins.length - filled.length} 个分桶本次无样本。</div>
                )}
              </>
            )
          })()}
        </>
      )}
      <div className="section-label">过程指标</div>
      <div className="process-grid">
        {PROCESS_METRICS.map((metric) => (
          <div key={metric.key} title={metric.title}>
            <span>{metric.label}</span>
            <b>{formatProcessValue(metric.key, result.process[metric.key])}</b>
          </div>
        ))}
      </div>
      {distorted && (
        <div className="warn-text">
          过程失真：{distortion === undefined
            ? '引擎判定过程偏离基线'
            : distortion.reason === 'limitUpCount'
              ? `涨停 ${distortion.limitUpCount} tick > ${distortion.thresholds.limitUpCountMax}`
              : `模拟波动率为快照历史基线的 ${distortion.volatilityRatio?.toFixed(2)} 倍，超出 ${distortion.thresholds.volatilityRatioMin}–${distortion.thresholds.volatilityRatioMax} 倍`}。单日结果仅作过程参考。
        </div>
      )}
      <div className="muted small">
        过程判据：涨停 tick &gt; {distortion?.thresholds.limitUpCountMax ?? 10}，或模拟波动率相对快照历史 5 分钟基线超出 {distortion?.thresholds.volatilityRatioMin ?? 0.5}–{distortion?.thresholds.volatilityRatioMax ?? 2} 倍；基线波动率由引擎估计，面板不自行重算。
      </div>
      <details className="glossary">
        <summary>指标说明（怎么读这些数）</summary>
        <dl>
          <div><dt>Brier</dt><dd>三分类概率与真实结果的平均平方误差，越小越好；随机瞎猜约 0.667，跑不赢随机就只当过程参考。</dd></div>
          <div><dt>ECE</dt><dd>池化 ECE 是各概率桶的预测均值与实际上涨频率的绝对差，按桶内样本数加权。逐日误差是 |pUp−y|，它的平均值不是池化校准误差；少量日期或粗概率网格也不足以证明校准质量。</dd></div>
          <div><dt>校准分桶</dt><dd>每行是一段预测概率区间；样本 &lt; 5 的桶标「样本不足」，单日运行通常只有 1 个样本，不能当校准结论。</dd></div>
          <div><dt>换手率</dt><dd>当日成交量 ÷ 基线日成交量；&gt;1 表示比参照日更活跃。</dd></div>
          <div><dt>波动率</dt><dd>逐 tick 收益的标准差（5 分钟一根）。「过程失真」指它相对快照历史 5 分钟基线越界，或涨停 tick 超限。</dd></div>
          <div><dt>羊群指数 / 极化度 / 情绪分歧度</dt><dd>分别是同向下单的聚集程度、恐惧与贪婪两端拉开的程度、Agent 之间情绪的离散度。</dd></div>
          <div><dt>处置效应</dt><dd>卖出里「小赚就跑」占的比例，越高越像真实散户的赢早卖、亏就扛。</dd></div>
          <div><dt>级联深度 / 强平</dt><dd>社交传染最多传了几跳；融资融券维持担保比例跌破线后被强制卖出的次数。</dd></div>
          <div><dt>P10 / P50 / P90</dt><dd>重采样路径收益分布的分位数，只回答「同样的盘面再来一遍会落在哪」，不含未来漂移假设。</dd></div>
          <div><dt>real / proxy / simulated</dt><dd>真实抓取 / 由规则派生（如词表情感分）/ 模拟生成。三者可信度不同，不能混着读。</dd></div>
        </dl>
      </details>
      <div className="muted small">{score.caveats.join('；')}</div>
    </section>
  )
}

function formatProcessValue(key: keyof ProcessMetrics, value?: number): string {
  if (value === undefined) return '—'
  if (key === 'turnoverRate') return `${value.toFixed(2)}x`
  if (key === 'volatility') return `${(value * 100).toFixed(3)}%`
  if (key === 'limitUpCount') return `${value} tick`
  if (key === 'forcedLiquidationCount') return `${value} 次`
  if (key === 'cascadeDepth') return `${value} 跳`
  return value.toFixed(3)
}

function NewsPanel({ state }: { state?: StateView }) {
  const items = (state?.news ?? []).slice(-8).reverse()
  return (
    <section className="card" id="card-news">
      <div className="card-head"><h3>消息</h3><span className="chip">不可信输入已定界</span></div>
      <div className="muted small">情感分 0–1：0.5 为中性，越高越利多。标「派生」的情感分是词表算出的代理值，不是来源自带；未打分保持空，不填 0.5。</div>
      {items.length === 0 ? (
        <div className="muted small">本次运行到当前时刻没有消息进入视野。</div>
      ) : (
        <div className="news-list">
          {items.map((item) => (
            <div className="news-row" key={`${item.newsId}-${item.availableAt}`}>
              <span className={`tone ${item.tone === null ? 'na' : item.tone >= 0.5 ? 'up' : 'down'}`}>{item.tone === null ? '未打分' : item.tone.toFixed(2)}</span>
              <div>
                <div>{item.title}</div>
                <div className="muted small">
                  {item.sourceName ?? '未知来源'} · 发布 {item.publishedAt?.slice(11, 16) ?? '—'} · 可见 {item.availableAt.slice(11, 16)} · 受众 {AUDIENCE_LABEL[item.audience ?? 'all'] ?? item.audience} · 来源 {PROVENANCE_LABEL[item.sourceMark ?? 'real'] ?? item.sourceMark}
                  {item.toneDerived ? ' · 情感派生' : ''}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

async function settle<T>(promise: Promise<T>): Promise<T | undefined> {
  try {
    return await promise
  } catch (caught) {
    if (isExpiredSession(caught)) throw caught
    return undefined
  }
}

function stateVersion(state: StateView): string {
  return [
    state.tick,
    state.market.last,
    state.market.volume,
    state.branches.map((branch) => `${branch.branchId}:${branch.active ? 1 : 0}`).join(','),
    state.news.length,
  ].join('|')
}

function messageOf(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught)
}

function formatPrice(value?: number): string {
  return value === undefined ? '—' : value.toFixed(3)
}

function formatPctOrDash(value?: number): string {
  return value === undefined ? '—' : formatPct(value)
}

function formatProbOrDash(value?: number): string {
  return value === undefined ? '—' : formatProb(value)
}

function signClass(value?: number): string {
  if (value === undefined) return ''
  return value >= 0 ? 'up' : 'down'
}

function actionLabel(action: string): string {
  return action === 'buy' ? '买入' : action === 'sell' ? '卖出' : '观望'
}
function formatWan(cents: number): string {
  return `${(cents / 1_000_000).toFixed(1)} 万`
}

function formatWanShares(shares: number): string {
  return `${(shares / 10_000).toFixed(1)} 万`
}

