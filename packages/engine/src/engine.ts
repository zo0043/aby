import type {
  Agent,
  Bar,
  BasisState,
  Branch,
  Checkpoint,
  EngineEvent,
  Fill,
  Forecast,
  InformationPacket,
  Intervention,
  LlmClient,
  LlmDecisionResponse,
  LlmMetrics,
  MarketSnapshot,
  MarketTick,
  MarketView,
  NewsItem,
  OrderIntent,
  PcfSnapshot,
  Price,
  ProcessMetrics,
  RunResult,
  Scenario,
  Score,
  Session,
  StructuralParameters,
  TickIndex,
  TradingDay,
} from '@aby/contracts'
import { canonicalJson, clamp, sha256Hex } from '@aby/contracts'
import { createRoster, keyTickTimes } from './agents.ts'
import {
  applyFill,
  cashOf,
  feeBreakdown,
  limitPrices,
  marginRatio,
  markToMarket,
  portfolioEquity,
  roundPrice,
  sellableOf,
} from './constraints.ts'
import { executeClosingAuction } from './auction.ts'
import { averageSealed, evaluateSeal, SealQueue } from './sealQueue.ts'
import { buildInformationPacket, aggregateTone, audienceMatches } from './information.ts'
import { analyzeWithLlm, LlmInvalidOutputError, type LlmCacheStore } from './llm.ts'
import { executeOrders } from './matching.ts'
import { computeProcessMetrics, explainProcessDistortion } from './metrics.ts'
import { planPressureSale, pressureEquity } from './pressure.ts'
import { applyStructuralParameter, DEFAULT_STRUCTURAL_PARAMETERS, isStructuralParameter } from './structural.ts'
import { instrumentSpec } from './instrument.ts'
import { shortCapacityFor } from './constraints.ts'
import { advanceBasis, DEFAULT_BASIS_STATE, futuresPrice } from './basis.ts'
import { advanceMarket, createInitialMarket, estimateBaselineVol, estimateDepth, estimateOvernightGap, openingReferencePrice, recentVolatility, tickTargetVol, volRegimeMultiplier, type MarketLimits } from './pricing.ts'
import { calibrateImpact, structuralWithImpactSource } from './impact.ts'
import {
  decideQty,
  participationFactor,
  scoreActions,
  targetWeightFor,
  updateBehaviorStage,
  updateRedemptionPressure,
  updatePsychology,
} from './psychology.ts'
import { deriveSeed, Rng } from './rng.ts'
import { sampleScenarioBands, tickReturns } from './forecast.ts'
import { makeForecast, realizedPath, realizedReturn, scoreForecast } from './scoring.ts'
import {
  actionsFromFills,
  buildSocialGraph,
  groupState,
  propagateContagion,
  propagateTone,
  refreshSocialStress,
  type ContagionSignal,
  type SocialAction,
  type SocialGraph,
} from './social.ts'
import { applyArbOrderSide, computeIndex, computeNav, planArbitrage } from './basket.ts'
import { planStateSupport, type StatePlayerState } from './statePlayer.ts'
import { timelineFor, type TickSpec } from './time.ts'

export interface ScenarioPredictionInput {
  runId?: string
  scenario: Scenario
  snapshot: MarketSnapshot
  agents?: Agent[]
  llm?: LlmClient
  llmCache?: LlmCacheStore
  forkFrom?: Checkpoint
  branch?: Branch
  signal?: AbortSignal
  onEvent?: (event: EngineEvent) => void
  onCheckpoint?: (checkpoint: Checkpoint, events: EngineEvent[]) => void
  checkpointEveryTick?: boolean
  startSeq?: number
  reuseLlm?: boolean
}

export interface SettlementInput {
  sealedBars?: Bar[]
  historyReturns?: number[]
  priorReturn?: number
  fiveDayReturn?: number
}

export interface RunScenarioInput extends ScenarioPredictionInput, SettlementInput {}

export type ScenarioPrediction = Omit<RunResult, 'score'> & {
  processDistortion: Score['processDistortion']
}

interface CohortFlow {
  buy: number
  sell: number
}

interface SimulationState {
  agents: Agent[]
  market: MarketTick
  limits: MarketLimits
  priceHistory: number[]
  events: EngineEvent[]
  seq: number
  lastCohortFlow: Record<string, CohortFlow>
  socialSignals: Map<string, ContagionSignal>
  lastActions: Map<string, SocialAction>
  sealQueue: SealQueue
  averageSealed: number
  basket?: BasketState
  llmMetrics: LlmMetrics
  statePlayerStates: Map<string, StatePlayerState>
  maxCascadeDepth: number
  pendingOrders: OrderIntent[]
  structural: StructuralParameters
  basis: BasisState
  futures: MarketTick
  futuresLimits: MarketLimits
}

interface BasketState {
  pcf: PcfSnapshot
  weights: Record<string, number>
  basePrices: Record<string, number>
  prices: Record<string, number>
  nav: number
  indexLevel: number
}

function createBasket(
  view: MarketView,
  checkpoint?: Checkpoint,
): BasketState | undefined {
  if (!view.pcf || view.pcf.status !== 'present') return undefined
  const pcf = view.pcf.value
  // Without a unit NAV there is no way to convert index weights into basket shares.
  if (pcf.nav === null) return undefined
  const totalWeight = pcf.constituents.reduce((sum, item) => sum + Math.max(0, item.weight), 0)
  if (totalWeight <= 0 || pcf.creationUnit <= 0) return undefined
  const weights: Record<string, number> = {}
  const basePrices: Record<string, number> = {}
  for (const constituent of pcf.constituents) {
    if (constituent.shares === null || constituent.shares <= 0) continue
    const weight = Math.max(0, constituent.weight) / totalWeight
    weights[constituent.symbol] = weight
    basePrices[constituent.symbol] = Math.round((pcf.nav * pcf.creationUnit * weight / constituent.shares) * 1000) / 1000
  }
  if (Object.keys(basePrices).length === 0) return undefined
  const prices = checkpoint?.basketPrices ? { ...checkpoint.basketPrices } : { ...basePrices }
  return {
    pcf,
    weights,
    basePrices,
    prices,
    nav: checkpoint?.basketNav ?? computeNav(pcf, prices).nav,
    indexLevel: checkpoint?.basketIndex ?? computeIndex(weights, prices, { prices: basePrices, level: 4000 }),
  }
}

export function priorCloseOf(snapshot: MarketSnapshot): number {
  const view = snapshot.slice(snapshot.manifest.baselineAsOf, -1)
  if (view.bars5m.status === 'present' && view.bars5m.value.length > 0) {
    return view.bars5m.value[view.bars5m.value.length - 1]!.close
  }
  if (view.priorClose > 0) return view.priorClose
  throw new Error('MissingCritical: prior close is unavailable for this snapshot')
}

export function baselineBarsOf(snapshot: MarketSnapshot): Bar[] {
  const view = snapshot.slice(snapshot.manifest.baselineAsOf, -1)
  return view.bars5m.status === 'present' ? view.bars5m.value : []
}

export async function runScenario(input: RunScenarioInput): Promise<RunResult> {
  return settlePrediction(await predictScenario(input), input)
}

export async function predictScenario(input: ScenarioPredictionInput): Promise<ScenarioPrediction> {
  const { scenario, snapshot } = input
  const branch: Branch = input.branch ?? {
    branchId: 'baseline',
    runId: input.runId ?? `run-${scenario.tradingDay}-${scenario.seed}`,
    createdAtTick: -1,
    trigger: 'baseline',
    label: '基线',
    scored: true,
  }
  const runId = input.runId ?? branch.runId
  const baselineBars = baselineBarsOf(snapshot)
  const priorClose = priorCloseOf(snapshot)
  const limits = limitPrices(priorClose, '510300')
  // T2.3: overnight gap from the T-1 close-to-open information set only
  // (prior-session bars + a seed derived from this run). The opening call
  // auction clears around this level, so the gap is a consequence of
  // information the engine could have had before the open — never of T-day data.
  const overnightGap = estimateOvernightGap({
    priorClose,
    baselineBars,
    seed: deriveSeed(scenario.seed, scenario.tradingDay, 'overnight-gap'),
  })
  const openingReference = openingReferencePrice(priorClose, overnightGap.gap, limits)
  const baselineVol = estimateBaselineVol(baselineBars)
  // T0.4: the calibrated coefficient comes from a within-day-demeaned
  // √-impact elasticity when that estimate is valid; otherwise the documented
  // DEFAULT constant is used. `impactSource` records which path ran so run
  // artifacts can never present the constant as a measurement. The retired
  // mean|r|/σ "lambda" is NOT an input (see impact.ts degeneracy proof).
  const impactCalibration = calibrateImpact(baselineBars, snapshot.manifest.baselineTradeDate, baselineVol)
  const calibratedImpactCoefficient = impactCalibration.coefficient
  const depth = estimateDepth(baselineBars)
  // T2.1: day-level vol-of-vol draw, once per run from the run's own seed. It
  // reads (scenario seed, trading day) only — never the sealed T-day bars — so
  // the volatility target stays a genuine as-of forecast plus state.
  const volRegime = volRegimeMultiplier(deriveSeed(scenario.seed, scenario.tradingDay, 'vol-regime'))
  const baselineVolume = baselineBars.reduce((sum, bar) => sum + bar.volume, 0)
  const agents = input.agents
    ? structuredClone(input.agents)
    : createRoster({
        priorClose,
        baselineDay: snapshot.manifest.baselineTradeDate,
        seed: scenario.seed,
        agentCount: scenario.options.maxAgents > 0 ? scenario.options.maxAgents : 30,
        futuresBook: scenario.options.futuresBook === true,
      })
  const timeline = timelineFor(scenario.tradingDay, scenario.tickMinutes, { closingAuction: scenario.options.closingAuction })
    .filter((tick) => !input.forkFrom || tick.tickIndex > input.forkFrom.tickIndex)
  const firstTimelineTick = timeline[0]
  const openingView = snapshot.slice(
    firstTimelineTick?.asOf ?? snapshot.manifest.readinessAsOf,
    firstTimelineTick?.tickIndex ?? input.forkFrom?.tickIndex ?? -1,
  )
  const navAnchor = openingView.nav?.status === 'present' ? openingView.nav.value.nav : undefined
  const startMarket = input.forkFrom
    ? structuredClone(input.forkFrom.market)
    : createInitialMarket('510300', priorClose, limits, snapshot.manifest.baselineAsOf, navAnchor)
  const priceHistory = input.forkFrom?.priceHistory
    ? [...input.forkFrom.priceHistory]
    : baselineBars.map((bar) => bar.close)
  if (!input.forkFrom?.priceHistory && input.forkFrom) priceHistory.push(input.forkFrom.market.last)
  const sealQueue = new SealQueue()
  for (const order of input.forkFrom?.queue ?? []) sealQueue.enqueue(order)
  const restoredSocial = new Map<string, ContagionSignal>(
    Object.entries(input.forkFrom?.socialSignals ?? {}).map(([agentId, signal]) => [agentId, {
      peerBuy: signal.peerBuy,
      peerSell: signal.peerSell,
      paths: signal.paths ?? [],
    }]),
  )
  const basket = createBasket(openingView, input.forkFrom)
  const basis: BasisState = input.forkFrom?.basis ? { ...input.forkFrom.basis } : { ...DEFAULT_BASIS_STATE }
  const initialFuturesPrice = futuresPrice(priorClose, basis.basis)
  const futuresLimits = limitPrices(initialFuturesPrice, 'IF')
  const futures: MarketTick = input.forkFrom?.futures
    ? structuredClone(input.forkFrom.futures)
    : createInitialMarket('IF', initialFuturesPrice, futuresLimits, snapshot.manifest.baselineAsOf)
  const state: SimulationState = {
    agents: input.forkFrom ? structuredClone(input.forkFrom.agents) : agents,
    market: startMarket,
    limits,
    priceHistory,
    events: [],
    seq: input.startSeq ?? 0,
    lastCohortFlow: input.forkFrom?.lastCohortFlow ?? {},
    socialSignals: restoredSocial,
    lastActions: new Map(),
    sealQueue,
    averageSealed: input.forkFrom?.averageSealed ?? input.forkFrom?.market.sealedVolume ?? 0,
    basket,
    llmMetrics: { calls: 0, cacheHits: 0, degraded: 0, inputTokens: 0, outputTokens: 0 },
    statePlayerStates: new Map<string, StatePlayerState>(),
    maxCascadeDepth: input.forkFrom?.maxCascadeDepth ?? 0,
    pendingOrders: input.forkFrom?.pendingOrders ?? [],
    structural: input.forkFrom?.structural
      ? { ...input.forkFrom.structural }
      : structuralWithImpactSource(DEFAULT_STRUCTURAL_PARAMETERS, {
        coefficient: calibratedImpactCoefficient,
        source: impactCalibration.source,
      }),
    basis,
    futures,
    futuresLimits,
  }
  const socialGraph: SocialGraph | undefined = scenario.options.socialGraph ? buildSocialGraph(state.agents) : undefined
  const checkpoints: Checkpoint[] = []
  const llmCache = input.llmCache ?? new Map<string, LlmDecisionResponse>()
  const marketTicks: MarketTick[] = []
  const allFills: Fill[] = []
  const branchId = branch.branchId
  const interventions = [...scenario.interventions]
  const tradingDay = scenario.tradingDay

  if (input.forkFrom) {
    checkpoints.push(structuredClone(input.forkFrom))
  }

  for (const tick of timeline) {
    throwIfAborted(input.signal)
    const view = snapshot.slice(tick.asOf, tick.tickIndex)
    // DS-8 S2: advance the synthetic basis BEFORE decisions, then publish the
    // futures quote, so the stat-arb seat sees this tick's basis rather than the
    // previous one (a one-tick lag kept it permanently inside the trigger band).
    state.basis = advanceBasis(state.basis, new Rng(deriveSeed(scenario.seed, scenario.tradingDay, 'basis', tick.tickIndex)))
    const liveFuturesPrice = roundPrice(futuresPrice(state.market.last, state.basis.basis), 'IF')
    state.futuresLimits = limitPrices(state.market.last * 1000, 'IF')
    state.futures = {
      ...state.futures,
      tickIndex: tick.tickIndex,
      asOf: tick.asOf,
      last: liveFuturesPrice,
      open: state.futures.last,
      high: Math.max(state.futures.last, liveFuturesPrice),
      low: Math.min(state.futures.last, liveFuturesPrice),
      limitState: 'none',
      iopv: state.market.last * 1000,
      premium: state.basis.basis,
    }
    const tickInterventions = interventions.filter((item) => item.at === tick.tickIndex)
    // DS-7: structural interventions take effect before this tick's decisions.
    for (const intervention of tickInterventions) {
      if (intervention.kind !== 'parameters') continue
      const name = intervention.payload.parameter
      const value = intervention.payload.value
      if (!name || !isStructuralParameter(name) || value === undefined) {
        throw new Error(`invalid structural intervention ${intervention.interventionId}`)
      }
      state.structural = applyStructuralParameter(state.structural, name, value)
    }
    const extraNews = buildInterventionNews(tickInterventions, tick.asOf, tick.tickIndex)
    if (socialGraph) refreshSocialStress(socialGraph, state.agents)
    const toneMap = socialGraph && scenario.options.contagion ? propagateTone(socialGraph, state.agents) : undefined
    const orders: OrderIntent[] = state.pendingOrders.map((order) => ({
      ...order,
      tickIndex: tick.tickIndex,
      type: order.type === 'auction' ? 'limit' : order.type,
    }))
    state.pendingOrders = []
    const peerPnl = peerCohortPnlRatio(state.agents, state.market.last)
    const orderFlow = Object.values(state.lastCohortFlow).reduce(
      (total, flow) => ({ buy: total.buy + flow.buy, sell: total.sell + flow.sell }),
      { buy: 0, sell: 0 },
    )
    const decisions: Array<{ agent: Agent; decision: import('@aby/contracts').DecisionRecord }> = []

    for (const agent of state.agents) {
      if (agent.profile.role === 'state_stabilizer') continue
      throwIfAborted(input.signal)
      const temperature = interventionTemperatureFor(scenario, interventions, tick.tickIndex, agent.profile.cohort)
      const packet = buildInformationPacket(agent, {
        view,
        market: state.market,
        tickIndex: tick.tickIndex,
        history: state.priceHistory,
        extraNews,
        orderFlow,
      })
      pushEvent(state, branchId, tick, 'packet', {
        agentId: agent.profile.agentId,
        packetHash: packet.hash,
        missing: packet.flags.missingChannels,
      }, input.onEvent)
      const tone = aggregateTone(packet.news, agent.profile.traits.trust)
      const social = scenario.options.contagion ? state.socialSignals.get(agent.profile.agentId) : undefined
      const peer = social
        ? { buy: social.peerBuy, sell: social.peerSell }
        : peerSignal(state.lastCohortFlow, agent.profile.cohort, scenario.options.contagion)
      const mtm = markToMarket(agent, state.market.last)
      updateRedemptionPressure(agent, mtm.pnlRatio, peerPnl(agent), state.structural.redemptionSensitivity)
      updateBehaviorStage(agent, state.market.last, tick.tickIndex, state.structural)
      const dayStartEquity = Math.max(1, agent.state.portfolio.dayStartEquity ?? agent.profile.initialCash)
      const realizedLoss = clamp(-agent.state.portfolio.realizedPnlDay / dayStartEquity, 0, 1)
      const update = updatePsychology(agent, {
        ret: packet.market.ret1,
        ret5: packet.market.ret5,
        vol: packet.market.vol20,
        tone: tone.tone,
        negative: tone.negative,
        positive: tone.positive,
        peerBuy: peer.buy,
        peerSell: peer.sell,
        peerTone: toneMap?.get(agent.profile.agentId),
        drawdown: mtm.drawdown,
        realizedLoss,
        pnlRatio: mtm.pnlRatio,
        temperature,
        last: state.market.last,
        missing: packet.flags.missingChannels.length,
      }, tick.tickIndex)
      if (Object.keys(update.delta).length > 0) {
        pushEvent(state, branchId, tick, 'state_delta', {
          agentId: agent.profile.agentId,
          delta: update.delta,
          cause: update.reason,
          detail: update.factors.join(',') || 'decay',
        }, input.onEvent)
      }

      const decision = await decideForAgent({
        agent,
        packet,
        tick,
        rng: new Rng(deriveSeed(scenario.seed, scenario.tradingDay, agent.profile.agentId, tick.tickIndex, 'decide')),
        llm: input.llm,
        llmCache,
        reuseLlm: input.reuseLlm,
        state,
        scenario,
        branchId,
        signal: input.signal,
        onEvent: input.onEvent,
        temperature,
        tickMinutes: scenario.tickMinutes,
        maxQty: Math.floor(depth / 8 / 100) * 100,
      })
      decisions.push({ agent, decision })
      if (decision.action !== 'hold' && decision.qty > 0) {
        const auctionSession = tick.session === 'call_auction' || tick.session === 'close_auction'
        const order: OrderIntent = {
          orderId: `ord-${agent.profile.agentId}-${tick.tickIndex}-${state.seq}`,
          agentId: agent.profile.agentId,
          tickIndex: tick.tickIndex,
          symbol: '510300',
          side: decision.action,
          qty: decision.qty,
          type: auctionSession ? 'auction' : 'market',
          limitPrice: auctionSession
            ? auctionLimitPrice(decision.action, decision.confidence, state.market.last, state.limits)
            : undefined,
          tif: 'day',
          conviction: decision.confidence,
          decisionId: decision.decisionId,
        }
        decision.orderIds.push(order.orderId)
        orders.push(order)
        agent.state.lastTrade = { tickIndex: tick.tickIndex, side: decision.action }
        pushEvent(state, branchId, tick, 'order_intent', { intent: order }, input.onEvent)
      }
      pushEvent(state, branchId, tick, 'decision', { agentId: agent.profile.agentId, decision }, input.onEvent)
    }

    if (scenario.options.arbT0) {
      const arbAgent = state.agents.find((agent) => agent.profile.role === 'northbound_arb')
      if (arbAgent) {
        const price = state.market.last
        const cash = cashOf(arbAgent)
        const equity = portfolioEquity(arbAgent, price)
        const holdings = sellableOf(arbAgent)
        const maxUnits = Math.max(0, Math.floor(Math.min(cash, equity * 0.08) / (price * 100)))
        const plan = planArbitrage({
          etfPrice: price,
          nav: state.market.iopv ?? price,
          cashCents: cash,
          creationUnit: 1,
          maxUnits,
          threshold: 0.0015,
          t0: true,
          etfHoldings: holdings,
          // DS-8 S2: the basket premium is mechanically ~0 here, so the futures
          // basis is the only non-degenerate arbitrage trigger.
          basis: state.basis.basis,
        })
        const side = applyArbOrderSide(plan)
        const qty = Math.floor(plan.units / 100) * 100
        if (side && qty > 0) {
          const decision: import('@aby/contracts').DecisionRecord = {
            decisionId: `arb-${arbAgent.profile.agentId}-${tick.tickIndex}-${state.seq}`,
            agentId: arbAgent.profile.agentId,
            tickIndex: tick.tickIndex,
            action: side,
            qty,
            reason: plan.trigger === 'basis'
              ? `期现套利：基差 ${(state.basis.basis * 10000).toFixed(1)}bp，${side === 'buy' ? '买入 ETF 腿' : '卖出 ETF 腿'}`
              : `ETF 套利：溢价 ${(plan.premium * 100).toFixed(2)}%，${side === 'buy' ? '买入折价 ETF' : '卖出溢价 ETF'}`,
            confidence: 0.7,
            factors: ['arbitrage', plan.constrainedBy],
            orderIds: [],
            contributions: plan.trigger === 'basis'
              ? { basis: side === 'buy' ? state.basis.basis : -state.basis.basis }
              : { 'etf-premium': side === 'buy' ? -plan.premium : plan.premium },
            intentAction: side,
            intentQty: plan.units,
            constraints: plan.constrainedBy === 'none' ? [] : [`arb-${plan.constrainedBy}`],
            behaviorStage: arbAgent.state.behaviorStage,
          }
          const arbAuction = tick.session === 'call_auction' || tick.session === 'close_auction'
          const order: OrderIntent = {
            orderId: `arb-ord-${arbAgent.profile.agentId}-${tick.tickIndex}`,
            agentId: arbAgent.profile.agentId,
            tickIndex: tick.tickIndex,
            symbol: '510300',
            side,
            qty,
            type: arbAuction ? 'auction' : 'market',
            limitPrice: arbAuction ? auctionLimitPrice(side, 0.7, state.market.last, state.limits) : undefined,
            tif: 'day',
            conviction: 0.7,
            decisionId: decision.decisionId,
          }
          decision.orderIds.push(order.orderId)
          orders.push(order)
          arbAgent.state.lastTrade = { tickIndex: tick.tickIndex, side }
          pushEvent(state, branchId, tick, 'decision', { agentId: arbAgent.profile.agentId, decision }, input.onEvent)
          pushEvent(state, branchId, tick, 'order_intent', { intent: order }, input.onEvent)
        }
      }
    }

    if (scenario.options.arbT0) {
      const stabilizer = state.agents.find((agent) => agent.profile.role === 'state_stabilizer')
      if (stabilizer) {
        const price = state.market.last
        const cash = cashOf(stabilizer)
        const holdings = sellableOf(stabilizer)
        const state0 = state.statePlayerStates.get(stabilizer.profile.agentId)
          ?? { deployedToday: 0, declineRun: 0, active: false }
        const decision = planStateSupport({
          agent: stabilizer,
          market: state.market,
          priorClose,
          state: state0,
          config: { dailyBudgetFraction: state.structural.stateSupportBudgetFraction },
          cash,
          sellable: holdings,
          rng: () => new Rng(deriveSeed(scenario.seed, scenario.tradingDay, stabilizer.profile.agentId, tick.tickIndex, 'state-player', 'rng')).normal(),
        })
        state.statePlayerStates.set(stabilizer.profile.agentId, state0)
        if (decision.action !== 'hold' && decision.qty > 0) {
          const auction = tick.session === 'call_auction' || tick.session === 'close_auction'
          const order: OrderIntent = {
            orderId: `state-ord-${stabilizer.profile.agentId}-${tick.tickIndex}`,
            agentId: stabilizer.profile.agentId,
            tickIndex: tick.tickIndex,
            symbol: '510300',
            side: decision.action,
            qty: decision.qty,
            type: auction ? 'auction' : 'market',
            limitPrice: auction ? auctionLimitPrice(decision.action, 0.7, state.market.last, state.limits) : undefined,
            tif: 'day',
            conviction: decision.confidence,
            decisionId: `state-${stabilizer.profile.agentId}-${tick.tickIndex}-${state.seq}`,
          }
          decision.orderIds = [order.orderId]
          decision.decisionId = decision.decisionId ?? `state-dec-${stabilizer.profile.agentId}-${tick.tickIndex}-${state.seq}`
          orders.push(order)
          stabilizer.state.lastTrade = { tickIndex: tick.tickIndex, side: decision.action }
          pushEvent(state, branchId, tick, 'decision', { agentId: stabilizer.profile.agentId, decision: { ...decision, contributions: { 'policy-trigger': decision.confidence }, intentAction: decision.action, constraints: [], factors: [decision.trigger] } }, input.onEvent)
          pushEvent(state, branchId, tick, 'order_intent', { intent: order }, input.onEvent)
        } else {
          pushEvent(state, branchId, tick, 'decision', { agentId: stabilizer.profile.agentId, decision: { ...decision, contributions: {}, intentAction: decision.action, constraints: [], factors: [decision.trigger] } }, input.onEvent)
        }
      }
    }

    const limitSide = state.market.limitState
    const sealedNow: OrderIntent[] = []
    const regularOrders: OrderIntent[] = []
    for (const order of orders) {
      const shouldSeal = (limitSide === 'up' && order.side === 'buy') || (limitSide === 'down' && order.side === 'sell')
      if (shouldSeal) sealedNow.push(order)
      else regularOrders.push(order)
    }
    const isClosingAuction = tick.session === 'close_auction' && scenario.options.closingAuction
    const isAuction = tick.session === 'call_auction' || isClosingAuction
    const auctionResult = isAuction
      ? executeClosingAuction({
          orders: regularOrders,
          agents: state.agents,
          market: state.market,
          limits: state.limits,
          tickIndex: tick.tickIndex,
          tradingDay,
          // The overnight gap belongs to the OPENING call auction only; the
          // closing auction clears around the last traded price as before.
          referencePrice: tick.session === 'call_auction' ? openingReference : undefined,
        })
      : undefined
    const continuousResult = isAuction
      ? undefined
      : executeOrders({
          orders: regularOrders,
          agents: state.agents,
          market: state.market,
          limits: state.limits,
          tickIndex: tick.tickIndex,
          tradingDay,
          depthShares: depth,
        })
    const matching = auctionResult ?? {
      ...continuousResult!,
      clearingPrice: undefined as number | undefined,
    }
    const residuals = auctionResult ? auctionResult.unfilled : continuousResult!.residuals
    state.pendingOrders = residuals
      .filter((order) => order.tif === 'day')
      .map((order) => ({ ...order, tickIndex: tick.tickIndex + 1, type: order.type === 'auction' ? 'limit' : order.type }))
    const tickFills: Fill[] = [...matching.fills]
    const sealFills: Fill[] = []
    const sealAvailable = limitSide === 'up' ? matching.sellVolume : limitSide === 'down' ? matching.buyVolume : 0
    if (limitSide !== 'none' && sealAvailable > 0) {
      const queueMatches = state.sealQueue.match(sealAvailable)
      const queuePrice = limitSide === 'up' ? state.limits.limitUp : state.limits.limitDown
      for (const [index, queueMatch] of queueMatches.entries()) {
        const agent = state.agents.find((item) => item.profile.agentId === queueMatch.order.agentId)
        if (!agent) continue
        let qty = queueMatch.qty
        if (queueMatch.order.side === 'buy') qty = Math.floor(qty / 100) * 100
        else qty = Math.min(qty, sellableOf(agent))
        if (qty <= 0) continue
        const notional = Math.round(queuePrice * qty * 100)
        if (queueMatch.order.side === 'buy' && notional + feeBreakdown('buy', notional, queueMatch.order.symbol).total > cashOf(agent)) continue
        const fill: Fill = {
          fillId: `seal-${queueMatch.order.orderId}-${tick.tickIndex}-${index}`,
          orderId: queueMatch.order.orderId,
          agentId: queueMatch.order.agentId,
          tickIndex: tick.tickIndex,
          symbol: queueMatch.order.symbol,
          side: queueMatch.order.side,
          qty,
          price: queuePrice,
          notional,
          fees: feeBreakdown(queueMatch.order.side, notional, queueMatch.order.symbol),
          liquidity: 'maker',
          remainingQty: Math.max(0, queueMatch.order.qty - qty),
        }
        applyFill(agent, fill, tradingDay)
        sealFills.push(fill)
        tickFills.push(fill)
        pushEvent(state, branchId, tick, 'seal_fill', { fill, queuePosition: index + 1 }, input.onEvent)
      }
    }
    for (const order of sealedNow) state.sealQueue.enqueue(order)
    let limitBreakAdjustment = 0
    if (limitSide !== 'none') {
      const sealState = evaluateSeal({
        previousSealed: state.market.sealedVolume ?? 0,
        matchedVolume: sealFills.reduce((sum, fill) => sum + fill.qty, 0),
        averageSealed: state.averageSealed,
        sellPressure: matching.sellVolume,
        capPerTick: Math.floor(depth / 8),
      })
      limitBreakAdjustment = sealState.priceAdjustment
      if (sealState.broken) {
        pushEvent(state, branchId, tick, 'limit_break', {
          symbol: '510300',
          side: limitSide,
          sealedVolume: sealState.sealedVolume,
          priceAdjustment: sealState.priceAdjustment,
        }, input.onEvent)
        state.sealQueue.clear()
      }
    }
    state.averageSealed = averageSealed(state.averageSealed, state.sealQueue.total)
    // DS-8 S2: the synthetic futures book is matched in its own pass so the ETF
    // limit/seal/auction machinery stays untouched. Fills only reach seats that
    // trade IF and never enter the ETF process metrics.
    const futuresFills: Fill[] = []
    if (scenario.options.futuresBook === true) {
      const statArb = state.agents.filter((agent) => agent.profile.role === 'quant_statarb')
      const pricesBySymbol = { '510300': state.market.last, IF: state.futures.last }
      const futuresOrders: OrderIntent[] = []
      for (const agent of statArb) {
        const equity = portfolioEquity(agent, state.market.last, pricesBySymbol)
        // The futures leg needs its own margin: the ETF long is not collateral
        // here, so an over-invested seat simply cannot post the short.
        const futuresCash = Math.max(0, cashOf(agent) - Math.round(equity * 0.1))
        const holding = agent.state.portfolio.lots.find((lot) => lot.symbol === 'IF')
        const long = holding?.sellable ?? 0
        const shortCap = shortCapacityFor(agent, 'IF', state.futures.last, pricesBySymbol)
        const capUnits = Math.max(0, Math.floor(Math.min(futuresCash, equity * 0.5) / (state.futures.last * instrumentSpec('IF').multiplier)))
        const plan = planArbitrage({
          etfPrice: state.futures.last,
          nav: state.market.last * 1000,
          cashCents: futuresCash,
          creationUnit: 1,
          maxUnits: capUnits,
          threshold: 0.002,
          t0: true,
          etfHoldings: long,
          basis: state.basis.basis,
        })
        const side = applyArbOrderSide(plan)
        if (!side) continue
        // A sell may open a short: planArbitrage only sees long inventory, so it
        // reports units=0 on the sell side — the short capacity is the real cap.
        const allowed = side === 'sell' ? long + shortCap : capUnits
        const requested = side === 'sell' ? (plan.units > 0 ? plan.units : capUnits) : plan.units
        const qty = Math.min(requested, allowed)
        if (qty <= 0) continue
        futuresOrders.push({
          orderId: `fut-ord-${agent.profile.agentId}-${tick.tickIndex}`,
          agentId: agent.profile.agentId,
          tickIndex: tick.tickIndex,
          symbol: 'IF',
          side,
          qty,
          type: 'market',
          tif: 'day',
          conviction: 0.7,
          decisionId: `fut-${agent.profile.agentId}-${tick.tickIndex}`,
        })
      }
      if (futuresOrders.length > 0) {
        const futuresMatch = executeOrders({
          orders: futuresOrders,
          agents: state.agents,
          market: state.futures,
          limits: state.futuresLimits,
          tickIndex: tick.tickIndex,
          tradingDay,
          depthShares: 5_000,
        })
        futuresFills.push(...futuresMatch.fills)
        for (const fill of futuresFills) {
          pushEvent(state, branchId, tick, 'fill', { fill }, input.onEvent)
        }
        state.futures = {
          ...state.futures,
          volume: futuresFills.reduce((sum, fill) => sum + fill.qty, 0),
          amount: futuresFills.reduce((sum, fill) => sum + fill.notional, 0),
          participants: new Set(futuresFills.map((fill) => fill.agentId)).size,
        }
      }
    }
    const forced = enforcePressureSales(state, tick, tradingDay, branchId, Math.floor(depth / 8 / 100) * 100, state.structural, input.onEvent)
    tickFills.push(...forced.fills)
    for (const rejection of matching.rejections) {
      pushEvent(state, branchId, tick, 'order_rejected', { rejection }, input.onEvent)
    }
    for (const fill of tickFills) {
      if (!sealFills.includes(fill)) pushEvent(state, branchId, tick, 'fill', { fill }, input.onEvent)
      allFills.push(fill)
    }
    // Cohort flow is a per-tick signal: the design says the peer ratio computed
    // at the end of a tick takes effect on the next one, not as an all-run total.
    state.lastCohortFlow = cohortFlows(tickFills, state.agents)
    const socialActions = actionsFromFills(state.agents, tickFills, (agent) => portfolioEquity(agent, state.market.last), state.market.last)
    state.lastActions = socialActions
    let cascadeDepth = 0
    if (socialGraph && scenario.options.contagion) {
      refreshSocialStress(socialGraph, state.agents)
      state.socialSignals = propagateContagion(socialGraph, socialActions, tick.tickIndex)
      const paths = [...state.socialSignals.values()]
        .flatMap((signal) => signal.paths)
        .sort((a, b) => b.follow - a.follow || b.weight - a.weight)
        .slice(0, 12)
      cascadeDepth = paths.reduce((max, path) => Math.max(max, path.depth ?? 1), 0)
      state.maxCascadeDepth = Math.max(state.maxCascadeDepth, cascadeDepth)
      if (paths.length > 0) {
        pushEvent(state, branchId, tick, 'social_contagion', { paths }, input.onEvent)
      }
    } else {
      state.socialSignals.clear()
    }
    const group = groupState(state.agents, socialActions, cascadeDepth)
    pushEvent(state, branchId, tick, 'group_state', {
      sentimentTemperature: group.sentimentTemperature,
      dispersion: group.dispersion,
      herdingIndex: group.herdingIndex,
      fragility: group.fragility,
      polarization: group.polarization,
      participation: group.participation,
      cascadeDepth: group.cascadeDepth,
    }, input.onEvent)
    const nextMarket = advanceMarket({
      impactCoefficient: state.structural.impactCoefficient,
      previous: state.market,
      symbol: '510300',
      tickIndex: tick.tickIndex,
      session: tick.session,
      asOf: tick.asOf,
      fills: tickFills.map((fill) => ({ qty: fill.qty, notional: fill.notional, agentId: fill.agentId })),
      netImbalance: matching.netImbalance - forced.sellVolume,
      baselineVol,
      volatility: tickTargetVol(baselineVol, state.priceHistory, volRegime),
      // T2.2: the same path is the anchor for the transitory (reverting) component.
      priceHistory: state.priceHistory,
      limits: state.limits,
      rng: new Rng(deriveSeed(scenario.seed, scenario.tradingDay, tick.tickIndex, 'market')),
      depthShares: depth,
      closingAuction: isClosingAuction,
      // The opening gap is already in the auction reference. Keep the public
      // print and fills on the same clearing price, even when the book draws
      // the print away from that reference.
      clearingPrice: matching.clearingPrice,
      priceAdjustment: limitBreakAdjustment,
    })
    nextMarket.sealedVolume = nextMarket.limitState === 'none' ? 0 : state.sealQueue.total
    if (basket) {
      const marketReturn = state.market.last > 0 ? nextMarket.last / state.market.last - 1 : 0
      const basketRng = new Rng(deriveSeed(scenario.seed, scenario.tradingDay, tick.tickIndex, 'basket'))
      for (const constituent of basket.pcf.constituents) {
        const previous = basket.prices[constituent.symbol]
        if (previous === undefined || previous <= 0) continue
        basket.prices[constituent.symbol] = Math.round(previous * (1 + marketReturn * 0.9 + basketRng.normal() * 0.0015) * 1000) / 1000
      }
      basket.nav = computeNav(basket.pcf, basket.prices).nav
      basket.indexLevel = computeIndex(basket.weights, basket.prices, { prices: basket.basePrices, level: 4000 })
      nextMarket.iopv = basket.nav
      nextMarket.premium = basket.nav > 0 ? Math.round((nextMarket.last / basket.nav - 1) * 1e6) / 1e6 : 0
    }
    updateSocialCredibility(state, nextMarket.last, socialActions)
    state.market = nextMarket
    state.priceHistory.push(nextMarket.last)
    marketTicks.push(nextMarket)
    pushEvent(state, branchId, tick, 'tick', { market: nextMarket }, input.onEvent)
    // DS-8 S2: mark the futures quote to the new ETF print (basis unchanged).
    const markedFutures = roundPrice(futuresPrice(nextMarket.last, state.basis.basis), 'IF')
    state.futuresLimits = limitPrices(nextMarket.last * 1000, 'IF')
    state.futures = {
      ...state.futures,
      high: Math.max(state.futures.high, markedFutures),
      low: Math.min(state.futures.low, markedFutures),
      last: markedFutures,
      iopv: nextMarket.last * 1000,
      premium: state.basis.basis,
    }
    pushEvent(state, branchId, tick, 'basis', { basis: { ...state.basis }, futures: structuredClone(state.futures) }, input.onEvent)
    if (tick.tickIndex === timeline[timeline.length - 1]?.tickIndex) {
      pushEvent(state, branchId, tick, 'close', {
        market: nextMarket,
        dailyReturn: nextMarket.last / priorClose - 1,
      }, input.onEvent)
    }
    if (nextMarket.limitState === 'up' || nextMarket.limitState === 'down') {
      pushEvent(state, branchId, tick, 'limit_touch', {
        symbol: '510300',
        side: nextMarket.limitState,
        sealedVolume: nextMarket.sealedVolume ?? 0,
      }, input.onEvent)
    }
    for (const intervention of tickInterventions) {
      pushEvent(state, branchId, tick, 'intervention', { intervention }, input.onEvent)
    }
    for (const decision of decisions) {
      const price = state.market.last
      decision.agent.state.memory.recentDecisions.push(`${tick.label} ${decision.decision.action} ${decision.decision.reason.slice(0, 40)}`)
      if (decision.agent.state.memory.recentDecisions.length > 8) decision.agent.state.memory.recentDecisions.shift()
      decision.agent.state.memory.summary = `最近决策 ${decision.decision.action} @${price.toFixed(3)}`
      decision.agent.state.memory.updatedAt = tick.asOf
    }
    if (input.checkpointEveryTick !== false) {
      const metrics = computeProcessMetrics(state.agents, marketTicks, allFills, baselineVolume, state.maxCascadeDepth)
      const stateHash = sha256Hex(canonicalJson({ agents: state.agents, market: nextMarket, tick: tick.tickIndex }))
      const checkpointId = `cp-${branchId}-${tick.tickIndex}`
      const checkpoint: Checkpoint = {
        checkpointId,
        branchId,
        tickIndex: tick.tickIndex,
        asOf: tick.asOf,
        stateHash,
        agents: structuredClone(state.agents),
        market: structuredClone(nextMarket),
        queue: state.sealQueue.orders(),
        eventSeq: state.seq,
        llmCacheDigest: sha256Hex([...llmCache.keys()].sort().join('|')),
        processMetrics: metrics,
        priceHistory: [...state.priceHistory],
        socialSignals: Object.fromEntries([...state.socialSignals.entries()].map(([agentId, signal]) => [agentId, {
          peerBuy: signal.peerBuy,
          peerSell: signal.peerSell,
          paths: signal.paths,
        }])),
        lastCohortFlow: Object.fromEntries(Object.entries(state.lastCohortFlow).map(([cohort, flow]) => [cohort, { ...flow }])),
        averageSealed: state.averageSealed,
        basketPrices: state.basket ? { ...state.basket.prices } : undefined,
        basketNav: state.basket?.nav,
        basketIndex: state.basket?.indexLevel,
        pendingOrders: state.pendingOrders.map((order) => ({ ...order })),
        maxCascadeDepth: state.maxCascadeDepth,
        structural: { ...state.structural },
        basis: { ...state.basis },
        futures: structuredClone(state.futures),
      }
      checkpoints.push(checkpoint)
      pushEvent(state, branchId, tick, 'checkpoint', { checkpointId, stateHash }, input.onEvent)
      checkpoint.eventSeq = state.seq
      input.onCheckpoint?.(checkpoint, state.events)
    }
  }

  const processMetrics = computeProcessMetrics(state.agents, marketTicks, allFills, baselineVolume, state.maxCascadeDepth)
  const processDistortion = explainProcessDistortion(processMetrics, baselineVol, snapshot.manifest.processThresholds)
  const dailyReturn = state.market.last / priorClose - 1
  // The run itself is one outcome, not a distribution: resample this session's own
  // five-minute returns so the panel can show a band instead of three equal quantiles.
  const sessionReturns = tickReturns([priorClose, ...marketTicks.map((tick) => tick.last)])
  const tickShock = clamp(0.55 * baselineVol + 0.45 * recentVolatility(state.priceHistory), 0.0004, 0.03)
  const scenarioSeed = deriveSeed(scenario.seed, scenario.tradingDay, 'forecast')
  const bands = sampleScenarioBands({ intradayReturns: sessionReturns, tickVol: tickShock, seedBase: scenarioSeed, sessions: 5 })
  const forecasts = makeForecast({
    runId,
    branchId,
    asOf: state.market.asOf,
    returns: [dailyReturn],
    scenarios: bands.daily,
    fiveDayScenarios: bands.fiveDay,
    paths: bands.dailyPaths,
    pathTicks: bands.dailyPaths[0]?.length,
    seeds: [scenario.seed],
    llmReused: Boolean(input.llm && (state.llmMetrics.cacheHits > 0 || (state.llmMetrics.analysisCacheHits ?? 0) > 0)),
    flatBand: snapshot.manifest.flatBand ?? 0.002,
  })
  const stateHash = sha256Hex(canonicalJson({ agents: state.agents, market: state.market, tick: state.market.tickIndex }))
  return {
    runId,
    scenario,
    branch,
    events: state.events,
    agents: state.agents,
    priorClose,
    finalMarket: state.market,
    forecast: forecasts,
    processDistortion,
    stateHash,
    eventLogHash: sha256Hex(canonicalJson(state.events)),
    checkpoints,
    processMetrics,
    llmMetrics: { ...state.llmMetrics },
  }
}

export interface EnsemblePredictionInput extends ScenarioPredictionInput {
  seedCount?: number
}

export interface EnsembleInput extends EnsemblePredictionInput, SettlementInput {}

export function settlePrediction(prediction: ScenarioPrediction, input: SettlementInput): RunResult {
  const { processDistortion, ...run } = prediction
  const { sealedBars } = input
  return {
    ...run,
    score: {
      ...scoreForecast(run.forecast, realizedReturn(sealedBars, run.priorClose), run.branch.scored, run.processMetrics, undefined, {
        priorReturn: input.priorReturn,
        historyReturns: input.historyReturns,
        fiveDayReturn: input.fiveDayReturn,
        realizedPath: realizedPath(sealedBars, run.priorClose),
      }),
      processDistortion,
      processDistorted: processDistortion !== undefined,
    },
  }
}

export async function runEnsemble(input: EnsembleInput): Promise<RunResult> {
  return settlePrediction(await predictEnsemble(input), input)
}

export async function predictEnsemble(input: EnsemblePredictionInput): Promise<ScenarioPrediction> {
  const seeds = Array.from({ length: input.seedCount ?? 3 }, (_, index) => input.scenario.seed + index)
  const llmCache = input.llmCache ?? new Map<string, LlmDecisionResponse>()
  const reuseLlm = Boolean(input.llm) && seeds.length > 1
  const results: ScenarioPrediction[] = []
  for (const [index, seed] of seeds.entries()) {
    results.push(await predictScenario({
      snapshot: input.snapshot,
      agents: input.agents,
      llm: input.llm,
      forkFrom: input.forkFrom,
      branch: input.branch,
      signal: input.signal,
      checkpointEveryTick: input.checkpointEveryTick,
      startSeq: input.startSeq,
      scenario: { ...input.scenario, seed },
      llmCache,
      reuseLlm,
      runId: `${input.runId ?? 'run'}-s${seed}`,
      onEvent: index === 0 ? input.onEvent : undefined,
      onCheckpoint: index === 0 ? input.onCheckpoint : undefined,
    }))
  }
  const main = results[0]!
  const returns = results.map((result) => result.finalMarket.last / result.priorClose - 1)
  const reusedAcrossSeeds = results.slice(1).some((result) => (result.llmMetrics?.cacheHits ?? 0) > 0 || (result.llmMetrics?.analysisCacheHits ?? 0) > 0)
  // Each seed resamples its own session, so pooling the paths covers both sources of
  // spread: which session the agents would have produced, and what repeats of it look like.
  const scenarios = results.flatMap((result) => (result.forecast.daily.sampled ? result.forecast.daily.samples : []))
  const fiveDayScenarios = results.flatMap((result) => (result.forecast.fiveDay?.sampled ? result.forecast.fiveDay.samples : []))
  const paths = results.flatMap((result) => result.forecast.daily.paths ?? [])
  const forecast = makeForecast({
    runId: main.runId,
    branchId: main.branch.branchId,
    asOf: main.finalMarket.asOf,
    returns,
    scenarios,
    fiveDayScenarios,
    paths,
    pathTicks: paths[0]?.length,
    seeds,
    llmReused: reusedAcrossSeeds,
    flatBand: input.snapshot.manifest.flatBand ?? 0.002,
  })
  const llmMetrics = results.reduce<LlmMetrics>((sum, result) => {
    const metrics = result.llmMetrics
    if (!metrics) return sum
    return {
      calls: sum.calls + metrics.calls,
      cacheHits: sum.cacheHits + metrics.cacheHits,
      degraded: sum.degraded + metrics.degraded,
      inputTokens: sum.inputTokens + metrics.inputTokens,
      outputTokens: sum.outputTokens + metrics.outputTokens,
      analysisCalls: (sum.analysisCalls ?? 0) + (metrics.analysisCalls ?? 0),
      analysisCacheHits: (sum.analysisCacheHits ?? 0) + (metrics.analysisCacheHits ?? 0),
      analysisDegraded: (sum.analysisDegraded ?? 0) + (metrics.analysisDegraded ?? 0),
    }
  }, { calls: 0, cacheHits: 0, degraded: 0, inputTokens: 0, outputTokens: 0, analysisCalls: 0, analysisCacheHits: 0, analysisDegraded: 0 })
  // The first seed owns the published state, events and their hashes; only the forecast and LLM metrics aggregate seeds.
  return { ...main, runId: input.runId ?? main.runId, forecast, llmMetrics }
}

export async function forkRun(
  input: RunScenarioInput,
  checkpoint: Checkpoint,
  intervention: Intervention,
  branchId: string,
  label: string,
): Promise<RunResult> {
  const branch: Branch = {
    branchId,
    runId: input.runId ?? `run-${input.scenario.tradingDay}-${input.scenario.seed}`,
    parentBranchId: checkpoint.branchId,
    forkCheckpointId: checkpoint.checkpointId,
    createdAtTick: checkpoint.tickIndex,
    trigger: intervention.kind,
    label,
    scored: false,
  }
  const scenario: Scenario = {
    ...input.scenario,
    scenarioId: `${input.scenario.scenarioId}-${branchId}`,
    interventions: [...input.scenario.interventions.filter((item) => item.at <= checkpoint.tickIndex), { ...intervention, at: Math.max(checkpoint.tickIndex + 1, intervention.at) }],
  }
  return runEnsemble({ ...input, scenario, branch, forkFrom: checkpoint, seedCount: 3 })
}

interface DecideInput {
  agent: Agent
  packet: InformationPacket
  tick: TickSpec
  rng: Rng
  llm?: LlmClient
  llmCache: LlmCacheStore
  reuseLlm?: boolean
  state: SimulationState
  scenario: Scenario
  branchId: string
  signal?: AbortSignal
  temperature: number
  tickMinutes: 1 | 5
  maxQty: number
  onEvent?: (event: EngineEvent) => void
}

async function decideForAgent(input: DecideInput): Promise<import('@aby/contracts').DecisionRecord> {
  const { agent, packet, tick, rng } = input
  const decisionId = `dec-${agent.profile.agentId}-${tick.tickIndex}-${input.state.seq}`
  // DS-9: the behavior kernel is the only trade decision chain. LLM analysis is
  // a sidecar: it can explain or flag anomalies, never change action/qty/state.
  const decision = ruleDecision(agent, packet, tick, rng, decisionId, input.temperature, input.tickMinutes, input.maxQty)
  if (!input.llm?.analyze || !agent.profile.llmEligible || !keyTickTimes(tick.tickIndex)) return decision
  const price = input.state.market.last
  const buyCapacity = Math.floor(cashOf(agent) / (price * 100) / 100) * 100
  // Seed 0 must also write the reuse key; otherwise later seeds have nothing
  // to reuse. Reads are still restricted to reuseLlm runs.
  const reuseKey = sha256Hex(['analysis-reuse', input.llm.model ?? 'default', agent.profile.agentId, String(tick.tickIndex)].join('|'))
  try {
    const cachedForSeed = input.reuseLlm ? input.llmCache.get(reuseKey) : undefined
    const output = cachedForSeed && 'narrative' in cachedForSeed
      ? { response: cachedForSeed, cacheKey: reuseKey!, model: input.llm.model ?? 'reuse', cacheHit: true }
      : await analyzeWithLlm({
        agentId: agent.profile.agentId,
        role: agent.profile.role,
        packet,
        packetHash: packet.hash,
        decisionPoint: tick.tickIndex,
        client: input.llm,
        cache: input.llmCache,
        context: {
          maxQty: Math.max(sellableOf(agent), buyCapacity),
          last: price,
          limitUp: input.state.limits.limitUp,
          limitDown: input.state.limits.limitDown,
          uncertainty: agent.state.beliefs.uncertainty,
        },
        signal: input.signal,
      })
    input.state.llmMetrics.analysisCalls = (input.state.llmMetrics.analysisCalls ?? 0) + (output.cacheHit ? 0 : 1)
    input.state.llmMetrics.analysisCacheHits = (input.state.llmMetrics.analysisCacheHits ?? 0) + (output.cacheHit ? 1 : 0)
    if (!output.cacheHit) {
      input.state.llmMetrics.inputTokens += output.response.usage?.inputTokens ?? 0
      input.state.llmMetrics.outputTokens += output.response.usage?.outputTokens ?? 0
    }
    if (reuseKey && !(cachedForSeed && 'narrative' in cachedForSeed)) input.llmCache.set(reuseKey, output.response)
    decision.analysis = {
      model: output.model,
      cacheKey: output.cacheKey,
      degraded: false,
      narrative: output.response.narrative,
      anomalies: output.response.anomalies,
      scenarioTags: output.response.scenarioTags,
      confidence: output.response.confidence,
    }
    pushEvent(input.state, input.branchId, tick, 'llm_analysis', { agentId: agent.profile.agentId, analysis: decision.analysis }, input.onEvent)
  } catch (error) {
    input.state.llmMetrics.analysisDegraded = (input.state.llmMetrics.analysisDegraded ?? 0) + 1
    const reason = error instanceof LlmInvalidOutputError
      ? `${error.code}: ${error.message}`
      : error instanceof Error ? error.message : String(error)
    const cacheKey = reuseKey ?? `analysis-${agent.profile.agentId}-${packet.hash.slice(0, 16)}`
    decision.analysis = { model: input.llm.model ?? 'unknown', cacheKey, degraded: true }
    pushEvent(input.state, input.branchId, tick, 'llm_analysis_degraded', { agentId: agent.profile.agentId, cacheKey, reason }, input.onEvent)
  }
  return decision
}

export function ruleDecision(
  agent: Agent,
  packet: InformationPacket,
  tick: TickSpec,
  rng: Rng,
  decisionId: string,
  temperature = 0,
  tickMinutes: 1 | 5 = 5,
  maxQty = Number.POSITIVE_INFINITY,
): import('@aby/contracts').DecisionRecord {
  const score = scoreActions(agent, packet, temperature)
  let buy = score.buy
  let sell = score.sell
  const role = agent.profile.role
  const lot = agent.state.portfolio.lots[0]
  const unrealized = lot ? packet.market.last / lot.costPrice - 1 : 0
  const relative = lot ? packet.market.last / score.referencePrice - 1 : 0
  const ret5 = packet.market.ret5
  const stage = agent.state.behaviorStage ?? 'normal'
  const redemptionPressure = agent.state.redemptionPressure ?? 0
  switch (role) {
    case 'quant': {
      // P3-3: hft provides liquidity (negative autocorrelation), factor chases drift
      // (positive). One mixed role cancelled the other's signature — orderFlowAutocorr
      // flipped sign across days precisely because these two were pooled.
      const style = agent.profile.style ?? 'hft'
      if (style === 'hft') {
        const positionValue = lot ? lot.qty * packet.market.last * 100 : 0
        const equity = Math.max(1, portfolioEquity(agent, packet.market.last))
        const target = targetWeightFor(agent, packet.market.last)
        const weight = positionValue / equity
        if (ret5 < -0.0015 && weight < target) {
          buy = Math.max(buy, sell + 0.12, 0.32)
          sell = Math.min(sell, 0.18)
        }
        if (ret5 > 0.0015 && weight > target) {
          sell = Math.max(sell, buy + 0.12, 0.32)
          buy = Math.min(buy, 0.18)
        }
      } else {
        if (ret5 < -0.002) buy += 0.2
        if (ret5 > 0.002) buy += 0.35
        if (ret5 > 0.006) sell += 0.2
      }
      break
    }
    case 'retail_value':
      if (lot && packet.market.last < agent.state.beliefs.anchorPrice * 0.985) buy += 0.35
      if (ret5 < -0.01) buy += 0.2
      if (unrealized > 0.08) sell += 0.2
      break
    case 'retail_trapped':
      if (relative > -0.02 && relative < 0.03) sell += 0.35
      if (agent.state.states.stress > 0.8) sell += 0.4
      if (stage !== 'adding' && stage !== 'capitulation') sell -= 0.2
      break
    case 'retail_leverage':
      if (unrealized < -0.05) sell += 0.5
      if (agent.state.states.greed > 0.7) buy += 0.15
      break
    case 'hot_money': {
      // P3-3 seat styles: board chases strength, relay rides sentiment, scalp fades dips.
      const style = agent.profile.style ?? 'relay'
      if (style === 'board') {
        if (ret5 > 0.004 && packet.market.limitState !== 'up') buy += 0.5
        if (ret5 < -0.004) sell += 0.4
      } else if (style === 'relay') {
        if (ret5 > 0.003 && packet.market.limitState !== 'up') buy += 0.35
        if (packet.social && packet.social.bullishShare > 0.55) buy += 0.2
        if (agent.state.states.fear > 0.6) sell += 0.3
      } else {
        if (ret5 < -0.003 && packet.market.limitState !== 'down') buy += 0.3
        if (ret5 > 0.005) sell += 0.35
        // Sentiment-aware: a hot tape keeps scalpers holding instead of fading.
        const temp = clamp(temperature / 100, -1, 1)
        sell -= Math.max(0, temp) * 0.25
        buy += Math.max(0, temp) * 0.15
      }
      break
    }
    case 'northbound_arb':
      if (packet.market.premium !== undefined && packet.market.premium < -0.002) buy += 0.4
      if (packet.market.premium !== undefined && packet.market.premium > 0.002) sell += 0.4
      break
    case 'mutual_fund':
      if (redemptionPressure < 0.4 && lot && packet.market.last < agent.state.beliefs.anchorPrice * 0.999) {
        buy += 0.6
        sell *= 0.6
      } else if (redemptionPressure < 0.4 && ret5 < -0.006) buy += 0.35
      if (redemptionPressure > 0.5) {
        buy = 0
        sell += 0.2 + redemptionPressure * 0.5
      }
      if (ret5 > 0.02) sell += 0.1
      break
    case 'insurer':
      if (ret5 < -0.0005 || (lot && packet.market.last < agent.state.beliefs.anchorPrice * 0.999)) {
        buy = Math.max(buy, sell + 0.25, 0.45)
        sell *= 0.35
      } else if (lot && packet.market.last < agent.state.beliefs.anchorPrice * 0.98) {
        buy += 0.6
        sell *= 0.6
      }
      if (ret5 > 0.02) sell += 0.1
      break
    default:
      break
  }
  if (stage === 'adding') {
    buy += 0.25
    sell -= 0.1
  } else if (stage === 'hopeless') {
    buy *= 0.3
    if (relative > -0.01) sell += 0.35
    else sell -= 0.1
  } else if (stage === 'capitulation') {
    buy = 0
    sell += 0.6
  } else if (stage === 'reenter') {
    // DS-5: trapped holders reaching cost release supply instead of re-adding.
    buy = 0
    sell += 0.3
  } else if (stage === 'redemption') {
    buy = 0
    sell += 0.25
  } else if (stage === 'retreat') {
    buy = 0
    sell += 0.2
  } else if (stage === 'margin_call') {
    buy = 0
    sell += 0.5
  } else if (stage === 'stop_loss') {
    buy = 0
    sell += 0.5
  } else if (stage === 'liquidation') {
    buy = 0
    sell += 0.8
  }
  buy += rng.normal() * 0.04
  sell += rng.normal() * 0.04
  const hasPosition = Boolean(lot && lot.qty > 0)
  const positionValue = hasPosition ? lot!.qty * packet.market.last * 100 : 0
  const equity = Math.max(1, portfolioEquity(agent, packet.market.last))
  const invested = positionValue / equity
  const targetMax = role === 'retail_leverage'
    ? 0.98
    : role === 'retail_momentum' || role === 'retail_value' || role === 'retail_trapped'
      ? 0.9
      : role === 'hot_money'
        ? 0.75
        : role === 'quant'
          ? 0.8
          : 0.95
  if (invested > targetMax) {
    buy = 0
    sell += 0.18
  } else if (invested > targetMax - 0.08) {
    buy *= 0.35
  }
  buy *= clamp(agent.state.portfolio.cash / Math.max(1, agent.profile.initialCash * 0.15), 0.15, 1.1)
  // Thresholds scale with the role's attention trait: high-attention roles (hot
  // money, quant, northbound) act on smaller score gaps — that is the mechanism
  // by which they dominate intraday turnover in real ETF markets. Patient roles
  // (insurer, retail_value) keep the base thresholds, so raising participation
  // comes from behaviour, not from one global knob.
  const attention = clamp(agent.profile.traits.attention, 0, 1)
  const thresholdScale = clamp(0.95 - attention, 0.4, 0.9)
  const buyWithPosition = 0.10 * thresholdScale
  const buyEdge = 0.028 * thresholdScale
  const sellFloor = 0.075 * thresholdScale
  const noPosition = 0.07 * thresholdScale
  let action: 'buy' | 'sell' | 'hold' = 'hold'
  if (!hasPosition) {
    if (buy > noPosition && buy > sell) action = 'buy'
  } else if (buy > buyWithPosition && buy > sell + buyEdge) {
    action = 'buy'
  } else if (sell > sellFloor && sell > buy) {
    action = 'sell'
  }
  const strength = Math.abs((action === 'buy' ? buy - sell : sell - buy)) * (action === 'hold' ? 0 : 1)
  const sinceLastTrade = agent.state.lastTrade ? tick.tickIndex - agent.state.lastTrade.tickIndex : 99
  // Cooldown also scales with attention: tick-level actors (quant/hot-money)
  // re-enter every tick, patient allocators sit out multiple ticks. Without
  // this, patience alone froze 80%+ of agents out of most ticks.
  const cooldownTicks = Math.max(1, Math.round(agent.profile.traits.patience * 2 * (1.4 - attention)))
  if (sinceLastTrade < cooldownTicks) {
    return {
      decisionId,
      agentId: agent.profile.agentId,
      tickIndex: tick.tickIndex,
      action: 'hold',
      qty: 0,
      reason: `交易冷却：${role} 的 ${action} 意图被 patience 抑制`,
      confidence: 0.5,
      factors: ['cooldown', role, `intent-${action}`],
      packetHash: packet.hash,
      orderIds: [],
      stateBefore: { ...agent.state.states },
      stateAfter: { ...agent.state.states },
      contributions: action === 'sell' ? score.contributions.sell : score.contributions.buy,
      intentAction: action,
      intentQty: 0,
      constraints: ['cooldown'],
      behaviorStage: stage,
    }
  }
  const participation = participationFactor(tick.tickIndex, tickMinutes)
  let qty = action === 'hold'
    ? 0
    : decideQty(agent, action, packet.market.last, rng, participation, maxQty, strength)
  let intentAction: 'buy' | 'sell' | 'hold' = action
  let intentQty = qty
  const constraints: string[] = []
  if (action === 'sell' && sellableOf(agent) <= 0) {
    intentAction = 'sell'
    intentQty = hasPosition ? lot!.qty : 0
    constraints.push('t1-locked')
    action = 'hold'
    qty = 0
  } else if (action === 'buy' && qty <= 0) {
    intentAction = 'buy'
    intentQty = 0
    constraints.push(agent.state.portfolio.cash < packet.market.last * 100 ? 'insufficient-cash' : 'target-reached')
    action = 'hold'
    qty = 0
  }
  const factors = [...score.factors, role]
  if (stage !== 'normal') factors.push(`stage-${stage}`)
  if (constraints.length > 0) factors.push(...constraints)
  if (action === 'hold') factors.push('wait')
  const confidence = clamp(Math.max(buy, sell), 0, 1)
  const contributions = intentAction === 'sell' ? score.contributions.sell : score.contributions.buy
  const reason = constraints.includes('t1-locked')
    ? `T+1 锁定：${score.factors.slice(0, 3).join('/')}`
    : `${role} ${action === 'buy' ? '看多' : action === 'sell' ? '卖出' : '观望'}：${factors.slice(0, 4).join('/')}`
  return {
    decisionId,
    agentId: agent.profile.agentId,
    tickIndex: tick.tickIndex,
    action,
    qty,
    reason,
    confidence,
    factors,
    packetHash: packet.hash,
    orderIds: [],
    stateBefore: { ...agent.state.states },
    stateAfter: { ...agent.state.states },
    contributions,
    intentAction,
    intentQty,
    constraints,
    behaviorStage: stage,
  }
}

function applyEmotionAdjustment(agent: Agent, emotion: Partial<import('@aby/contracts').States>): void {
  for (const key of Object.keys(emotion) as Array<keyof import('@aby/contracts').States>) {
    const value = emotion[key]
    if (typeof value === 'number') agent.state.states[key] = clamp(agent.state.states[key] * 0.85 + value * 0.15, 0, 1)
  }
}

function applyBeliefAdjustment(agent: Agent, update: Partial<import('@aby/contracts').Beliefs>): void {
  for (const key of Object.keys(update) as Array<keyof import('@aby/contracts').Beliefs>) {
    const value = update[key]
    if (typeof value === 'number') {
      const current = agent.state.beliefs[key]
      agent.state.beliefs[key] = key === 'anchorPrice' ? current * 0.9 + value * 0.1 : current * 0.9 + value * 0.1
    }
  }
}

function auctionLimitPrice(side: 'buy' | 'sell', conviction: number, last: Price, limits: MarketLimits): Price {
  const offset = 0.001 + 0.004 * clamp(conviction, 0, 1)
  const raw = side === 'buy' ? last * (1 + offset) : last * (1 - offset)
  return roundPrice(clamp(raw, limits.limitDown, limits.limitUp), '510300')
}

function buildInterventionNews(interventions: Intervention[], asOf: string, tickIndex: number): NewsItem[] {
  return interventions
    .filter((item) => item.kind === 'news' && item.payload.headline)
    .map((item, index) => ({
      newsId: `inject-${tickIndex}-${index}`,
      title: item.payload.headline!,
      body: item.payload.headline!,
      sourceName: '用户注入',
      symbols: ['510300'],
      category: 'intervention',
      tone: clamp(item.payload.tone ?? 0.5, 0, 1),
      salience: clamp(item.payload.salience ?? 0.9, 0, 1),
      publishedAt: asOf,
      availableAt: asOf,
      sourceMark: 'simulated',
      untrusted: true,
      audience: item.audience,
    }))
}

function interventionTemperatureFor(scenario: Scenario, interventions: Intervention[], tickIndex: number, cohort: string): number {
  let value = scenario.options.sentimentTemperature
  const halfLifeTicks = scenario.tickMinutes === 1 ? 30 : 6
  for (const item of interventions) {
    if (item.kind !== 'sentiment' || item.at > tickIndex) continue
    if (!audienceMatches(item.audience, cohort as Agent['profile']['cohort'])) continue
    const decay = Math.pow(0.5, (tickIndex - item.at) / halfLifeTicks)
    value += (item.payload.temperature ?? 0) * decay
  }
  return clamp(value, -100, 100)
}

function peerSignal(flows: Record<string, CohortFlow>, cohort: string, contagion: boolean): { buy: number; sell: number } {
  if (!contagion) return { buy: 0, sell: 0 }
  const flow = flows[cohort] ?? { buy: 0, sell: 0 }
  const total = flow.buy + flow.sell
  if (total <= 0) return { buy: 0, sell: 0 }
  return { buy: flow.buy / total, sell: flow.sell / total }
}

/**
 * DS-5: enforce constraint-driven sales after regular matching. Because this
 * runs on the remaining sellable position, a discretionary sale earlier in the
 * same tick cannot be double-counted. Limit-down blocks execution but not the
 * stage, so the constraint resumes on the next tradable tick.
 */
function enforcePressureSales(
  state: SimulationState,
  tick: TickSpec,
  tradingDay: TradingDay,
  branchId: string,
  liquidityCap: number,
  structural: StructuralParameters,
  onEvent?: (event: EngineEvent) => void,
): { fills: Fill[]; sellVolume: number } {
  const fills: Fill[] = []
  let sellVolume = 0
  const price = state.market.last
  for (const agent of state.agents) {
    const plan = planPressureSale(agent, price, liquidityCap, structural)
    if (!plan) continue
    agent.state.behaviorStage = plan.stage
    if (state.market.limitState === 'down') continue
    const qty = Math.min(plan.qty, sellableOf(agent))
    if (qty <= 0) continue
    const debt = agent.state.portfolio.marginDebt ?? 0
    const equity = pressureEquity(agent, price)
    const ratio = marginRatio(agent, price)
    const notional = Math.round(price * qty * instrumentSpec('510300').multiplier)
    const fill: Fill = {
      fillId: `pressure-${plan.kind}-${agent.profile.agentId}-${tick.tickIndex}`,
      orderId: `pressure-${plan.kind}-${agent.profile.agentId}-${tick.tickIndex}`,
      agentId: agent.profile.agentId,
      tickIndex: tick.tickIndex,
      symbol: '510300',
      side: 'sell',
      qty,
      price,
      notional,
      fees: feeBreakdown('sell', notional, '510300'),
      liquidity: 'taker',
      remainingQty: 0,
    }
    applyFill(agent, fill, tradingDay)
    if (plan.kind === 'margin_call' && agent.state.portfolio.cash >= (agent.state.portfolio.marginDebt ?? 0)) {
      agent.state.portfolio.cash -= agent.state.portfolio.marginDebt ?? 0
      agent.state.portfolio.marginDebt = 0
    }
    fills.push(fill)
    sellVolume += qty
    pushEvent(state, branchId, tick, 'pressure_liquidation', {
      agentId: agent.profile.agentId,
      kind: plan.kind,
      qty,
      price,
      equity,
      reason: plan.reason,
      ...(ratio !== undefined ? { ratio: Math.round(ratio * 1e6) / 1e6 } : {}),
      ...(agent.profile.role === 'mutual_fund' ? { pressure: agent.state.redemptionPressure ?? 0 } : {}),
    }, onEvent)
    // Backward-compatible event for existing audits and behavior tests.
    if (plan.kind === 'margin_call' && ratio !== undefined) {
      pushEvent(state, branchId, tick, 'margin_call', {
        agentId: agent.profile.agentId,
        qty,
        price,
        debt,
        equity,
        ratio: Math.round(ratio * 1e6) / 1e6,
      }, onEvent)
    }
  }
  return { fills, sellVolume }
}

function updateSocialCredibility(state: SimulationState, nextPrice: Price, actions: Map<string, SocialAction>): void {
  const previous = state.market.last
  if (previous <= 0) return
  const ret = nextPrice / previous - 1
  if (Math.abs(ret) < 1e-9) return
  for (const agent of state.agents) {
    const action = actions.get(agent.profile.agentId)
    if (!action || action.side === 'hold') continue
    const correct = (action.side === 'buy' && ret > 0) || (action.side === 'sell' && ret < 0)
    const credibility = agent.state.socialCredibility ?? 0.5
    agent.state.socialCredibility = clamp(
      credibility + (correct ? 0.03 * (1 - credibility) : -0.03 * credibility),
      0.2,
      1,
    )
  }
}

/** Peer average of cohort PnL ratios, excluding the agent itself; reads state without mutating it. */
export function peerCohortPnlRatio(agents: Agent[], price: Price): (agent: Agent) => number {
  const totals = new Map<string, { sum: number; count: number }>()
  const self = new Map<string, number>()
  for (const agent of agents) {
    const pnl = (portfolioEquity(agent, price) - agent.profile.initialCash) / Math.max(1, agent.profile.initialCash)
    const entry = totals.get(agent.profile.cohort) ?? { sum: 0, count: 0 }
    entry.sum += pnl
    entry.count += 1
    totals.set(agent.profile.cohort, entry)
    self.set(agent.profile.agentId, pnl)
  }
  return (agent: Agent) => {
    const entry = totals.get(agent.profile.cohort)
    if (!entry || entry.count <= 1) return 0
    return (entry.sum - (self.get(agent.profile.agentId) ?? 0)) / (entry.count - 1)
  }
}

function cohortFlows(fills: Fill[], agents: Agent[]): Record<string, CohortFlow> {
  const byId = new Map(agents.map((agent) => [agent.profile.agentId, agent]))
  const flows: Record<string, CohortFlow> = {}
  for (const fill of fills) {
    const agent = byId.get(fill.agentId)
    if (!agent) continue
    const flow = flows[agent.profile.cohort] ?? { buy: 0, sell: 0 }
    if (fill.side === 'buy') flow.buy += fill.qty
    else flow.sell += fill.qty
    flows[agent.profile.cohort] = flow
  }
  return flows
}

function pushEvent(
  state: SimulationState,
  branchId: string,
  tick: TickSpec,
  type: EngineEvent['type'],
  payload: Record<string, unknown>,
  onEvent?: (event: EngineEvent) => void,
): void {
  const event = {
    seq: ++state.seq,
    branchId,
    tickIndex: tick.tickIndex,
    at: tick.asOf,
    session: tick.session,
    type,
    ...payload,
  } as EngineEvent
  state.events.push(event)
  onEvent?.(event)
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('sandbox/cancelled')
}
