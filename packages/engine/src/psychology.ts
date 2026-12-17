import type {
  Agent,
  AgentRole,
  BehaviorStage,
  Beliefs,
  InformationPacket,
  Price,
  States,
  StateChangeReason,
  StructuralParameters,
  TickIndex,
  Traits,
} from '@aby/contracts'
import { clamp } from '@aby/contracts'
import { marginRatio, portfolioEquity } from './constraints.ts'
import { Rng } from './rng.ts'
import { DEFAULT_STRUCTURAL_PARAMETERS } from './structural.ts'

export interface RoleParams {
  riskAversion: [number, number]
  lossAversion: [number, number]
  overconfidence: [number, number]
  herding: [number, number]
  attention: [number, number]
  disposition: [number, number]
  patience: [number, number]
  trust: [number, number]
  cashYuan: [number, number]
  positionRatio: [number, number]
  label: string
}

export const ROLE_PARAMS: Record<AgentRole, RoleParams> = {
  state_stabilizer: { riskAversion: [0.0, 0.05], lossAversion: [0.5, 1.0], overconfidence: [0.1, 0.3], herding: [0.0, 0.05], attention: [0.6, 0.9], disposition: [0.0, 0.05], patience: [0.8, 1.0], trust: [0.6, 0.9], cashYuan: [800_000_000, 1_100_000_000], positionRatio: [0.0, 0.35], label: '国家队护盘' },
  retail_momentum: { riskAversion: [0.05, 0.2], lossAversion: [1.8, 2.5], overconfidence: [0.7, 0.9], herding: [0.7, 0.9], attention: [0.7, 0.95], disposition: [0.3, 0.5], patience: [0.1, 0.25], trust: [0.4, 0.7], cashYuan: [300_000, 2_000_000], positionRatio: [0.45, 0.8], label: '打板/追涨' },
  retail_value: { riskAversion: [0.5, 0.7], lossAversion: [1.5, 2.2], overconfidence: [0.3, 0.5], herding: [0.2, 0.4], attention: [0.3, 0.55], disposition: [0.4, 0.6], patience: [0.7, 0.9], trust: [0.5, 0.8], cashYuan: [500_000, 3_000_000], positionRatio: [0.5, 0.85], label: '价投/定投' },
  retail_trapped: { riskAversion: [0.6, 0.8], lossAversion: [2.0, 3.0], overconfidence: [0.2, 0.4], herding: [0.3, 0.5], attention: [0.2, 0.4], disposition: [0.7, 0.9], patience: [0.6, 0.85], trust: [0.3, 0.6], cashYuan: [100_000, 800_000], positionRatio: [0.7, 0.95], label: '被套/躺平' },
  retail_leverage: { riskAversion: [0.0, 0.1], lossAversion: [1.8, 2.6], overconfidence: [0.7, 0.9], herding: [0.7, 0.9], attention: [0.6, 0.9], disposition: [0.3, 0.5], patience: [0.1, 0.2], trust: [0.4, 0.7], cashYuan: [100_000, 600_000], positionRatio: [0.85, 1.0], label: '融资杠杆' },
  hot_money: { riskAversion: [0.05, 0.25], lossAversion: [1.2, 1.8], overconfidence: [0.6, 0.8], herding: [0.4, 0.6], attention: [0.75, 0.95], disposition: [0.2, 0.4], patience: [0.2, 0.4], trust: [0.5, 0.8], cashYuan: [20_000_000, 100_000_000], positionRatio: [0.2, 0.55], label: '游资/大户' },
  quant: { riskAversion: [0.4, 0.6], lossAversion: [1.0, 1.4], overconfidence: [0.5, 0.7], herding: [0.1, 0.2], attention: [0.8, 1.0], disposition: [0.1, 0.2], patience: [0.4, 0.6], trust: [0.7, 0.9], cashYuan: [50_000_000, 200_000_000], positionRatio: [0.5, 0.75], label: '量化' },
  mutual_fund: { riskAversion: [0.6, 0.8], lossAversion: [1.0, 1.5], overconfidence: [0.3, 0.5], herding: [0.1, 0.3], attention: [0.4, 0.6], disposition: [0.2, 0.35], patience: [0.8, 0.95], trust: [0.6, 0.85], cashYuan: [600_000_000, 1_100_000_000], positionRatio: [0.75, 0.92], label: '公募' },
  insurer: { riskAversion: [0.75, 0.9], lossAversion: [1.0, 1.3], overconfidence: [0.2, 0.4], herding: [0.05, 0.15], attention: [0.2, 0.4], disposition: [0.1, 0.2], patience: [0.9, 1.0], trust: [0.5, 0.8], cashYuan: [600_000_000, 1_100_000_000], positionRatio: [0.8, 0.95], label: '险资' },
  northbound_arb: { riskAversion: [0.4, 0.6], lossAversion: [1.0, 1.3], overconfidence: [0.5, 0.7], herding: [0.1, 0.2], attention: [0.8, 1.0], disposition: [0.1, 0.2], patience: [0.3, 0.5], trust: [0.7, 0.9], cashYuan: [100_000_000, 500_000_000], positionRatio: [0.3, 0.6], label: '北向/套利' },
  quant_statarb: { riskAversion: [0.5, 0.7], lossAversion: [1.0, 1.3], overconfidence: [0.4, 0.6], herding: [0.05, 0.15], attention: [0.85, 1.0], disposition: [0.05, 0.15], patience: [0.5, 0.75], trust: [0.7, 0.9], cashYuan: [200_000_000, 600_000_000], positionRatio: [0.0, 0.2], label: '期现统计套利' },
}

export const INFO_POLICY: Record<AgentRole, Record<string, number>> = {
  state_stabilizer: { news: 3, social: 0, moneyflow: 2, fundamentals: 1, premium_basis: 0, orderflow: 2, private: 1, policy: 3 },
  retail_momentum: { news: 3, social: 3, moneyflow: 1, fundamentals: 1, premium_basis: 0, orderflow: 1, private: 3 },
  retail_value: { news: 3, social: 1, moneyflow: 1, fundamentals: 3, premium_basis: 0, orderflow: 1, private: 3 },
  retail_trapped: { news: 2, social: 2, moneyflow: 1, fundamentals: 1, premium_basis: 0, orderflow: 1, private: 3 },
  retail_leverage: { news: 3, social: 3, moneyflow: 1, fundamentals: 0, premium_basis: 0, orderflow: 2, private: 3 },
  hot_money: { news: 3, social: 3, moneyflow: 3, fundamentals: 1, premium_basis: 1, orderflow: 3, private: 3 },
  quant: { news: 3, social: 1, moneyflow: 2, fundamentals: 1, premium_basis: 3, orderflow: 3, private: 3 },
  mutual_fund: { news: 3, social: 1, moneyflow: 2, fundamentals: 3, premium_basis: 2, orderflow: 2, private: 3 },
  insurer: { news: 3, social: 0, moneyflow: 2, fundamentals: 3, premium_basis: 2, orderflow: 1, private: 3 },
  northbound_arb: { news: 3, social: 0, moneyflow: 2, fundamentals: 2, premium_basis: 3, orderflow: 2, private: 3 },
  quant_statarb: { news: 2, social: 0, moneyflow: 1, fundamentals: 1, premium_basis: 3, orderflow: 3, private: 3 },
}

export function sampleTraits(role: AgentRole, rng: Rng): Traits {
  const p = ROLE_PARAMS[role]
  return {
    riskAversion: rng.range(...p.riskAversion),
    lossAversion: rng.range(...p.lossAversion),
    overconfidence: rng.range(...p.overconfidence),
    herding: rng.range(...p.herding),
    attention: rng.range(...p.attention),
    disposition: rng.range(...p.disposition),
    patience: rng.range(...p.patience),
    trust: rng.range(...p.trust),
  }
}

export function initialStates(rng: Rng): States {
  return {
    fear: rng.range(0.08, 0.28),
    greed: rng.range(0.08, 0.32),
    confidence: rng.range(0.42, 0.65),
    stress: rng.range(0.04, 0.16),
    regret: rng.range(0, 0.08),
  }
}

export function initialBeliefs(price: Price, rng: Rng): Beliefs {
  return {
    expectedReturn: 0,
    uncertainty: rng.range(0.008, 0.025),
    perceivedTone: 0.5,
    perceivedCrowd: 0.5,
    perceivedInstitution: 0.5,
    anchorPrice: price,
  }
}

export interface PsychSignal {
  ret: number
  ret5: number
  vol: number
  tone: number
  negative: number
  positive: number
  peerBuy: number
  peerSell: number
  peerTone?: number
  drawdown: number
  realizedLoss: number
  pnlRatio: number
  temperature: number
  last: Price
  missing: number
}

export interface PsychUpdate {
  delta: Partial<States>
  factors: string[]
  reason: StateChangeReason
}

const ROLE_DECAY: Record<AgentRole, { fear: number; greed: number; confidence: number; stress: number; regret: number }> = {
  state_stabilizer: { fear: 0.92, greed: 0.8, confidence: 0.9, stress: 0.7, regret: 0.9 },
  retail_momentum: { fear: 0.8, greed: 0.82, confidence: 0.86, stress: 0.8, regret: 0.86 },
  retail_value: { fear: 0.9, greed: 0.9, confidence: 0.92, stress: 0.88, regret: 0.92 },
  retail_trapped: { fear: 0.92, greed: 0.91, confidence: 0.93, stress: 0.9, regret: 0.94 },
  retail_leverage: { fear: 0.78, greed: 0.8, confidence: 0.84, stress: 0.76, regret: 0.84 },
  hot_money: { fear: 0.82, greed: 0.84, confidence: 0.87, stress: 0.8, regret: 0.86 },
  quant: { fear: 0.88, greed: 0.88, confidence: 0.94, stress: 0.9, regret: 0.9 },
  mutual_fund: { fear: 0.92, greed: 0.91, confidence: 0.94, stress: 0.92, regret: 0.92 },
  insurer: { fear: 0.94, greed: 0.93, confidence: 0.95, stress: 0.94, regret: 0.94 },
  northbound_arb: { fear: 0.86, greed: 0.86, confidence: 0.92, stress: 0.88, regret: 0.9 },
  quant_statarb: { fear: 0.9, greed: 0.88, confidence: 0.95, stress: 0.92, regret: 0.88 },
}

export function updatePsychology(agent: Agent, signal: PsychSignal, tickIndex: TickIndex): PsychUpdate {
  const { states, beliefs } = agent.state
  const profile = agent.profile
  const t = profile.traits
  const before = { ...states }
  const decay = ROLE_DECAY[profile.role]
  const attentionSpeed = 0.08 * t.attention
  const patienceSlow = 0.05 * (t.patience - 0.5)
  const rhoF = clamp(decay.fear - attentionSpeed + patienceSlow, 0.68, 0.96)
  const rhoG = clamp(decay.greed - attentionSpeed + patienceSlow, 0.68, 0.96)
  const rhoC = clamp(decay.confidence - attentionSpeed * 0.5 + patienceSlow, 0.72, 0.97)
  const rhoS = clamp(decay.stress - attentionSpeed * 0.7, 0.68, 0.96)
  const rhoR = clamp(decay.regret - attentionSpeed * 0.4, 0.7, 0.97)
  const temp = clamp(signal.temperature / 100, -1, 1)
  const ret = signal.ret
  const neg = clamp(signal.negative, 0, 1)
  const pos = clamp(signal.positive, 0, 1)
  const lossScale = 1 + t.lossAversion / 4
  const trustWeight = 0.6 + 0.4 * t.trust
  const tone = clamp(0.5 + (signal.tone - 0.5) * trustWeight, 0, 1)
  const peerTone = signal.peerTone
  const feeImpact = clamp(-signal.realizedLoss, 0, 1)
  const fearNext = clamp(
    rhoF * states.fear +
      (1 - rhoF) * 0.22 +
      2.4 * Math.max(0, -ret) * lossScale +
      0.12 * neg +
      0.08 * signal.peerSell +
      0.02 * temp -
      0.03 * pos,
    0,
    1,
  )
  const greedNext = clamp(
    rhoG * states.greed +
      (1 - rhoG) * 0.22 +
      2.2 * Math.max(0, ret) +
      0.12 * pos +
      0.08 * signal.peerBuy +
      0.07 * temp -
      0.03 * neg +
      0.1 * t.attention * Math.max(0, signal.ret5),
    0,
    1,
  )
  const confidenceNext = clamp(
    rhoC * states.confidence +
      (1 - rhoC) * 0.5 +
      0.08 * clamp(signal.pnlRatio * 20, -1, 1) +
      0.06 * (tone - 0.5) +
      0.05 * (signal.peerBuy - signal.peerSell) +
      0.02 * (pos - neg) +
      0.02 * temp,
    0,
    1,
  )
  const stressNext = clamp(
    rhoS * states.stress +
      (1 - rhoS) * 0.06 +
      0.35 * Math.abs(ret) * 30 +
      0.25 * Math.max(0, signal.drawdown) +
      0.1 * (1 - signal.pnlRatio) * 0.2 +
      0.08 * signal.missing +
      0.05 * feeImpact,
    0,
    1,
  )
  const lot = agent.state.portfolio.lots[0]
  const equity = Math.max(1, portfolioEquity(agent, signal.last))
  const positionRatio = lot ? (lot.qty * signal.last * 100) / equity : 0
  const missedRally = Math.max(0, signal.ret5) * (1 - clamp(positionRatio, 0, 1))
  const regretNext = clamp(
    rhoR * states.regret +
      (1 - rhoR) * 0.03 +
      0.35 * clamp(signal.realizedLoss, 0, 1) +
      0.12 * Math.max(0, signal.last / beliefs.anchorPrice - 1) * 0.1 +
      0.16 * missedRally,
    0,
    1,
  )
  const signalReturn = clamp(
    0.55 * signal.ret5 + 0.2 * (tone - 0.5) * 0.04 + 0.15 * (signal.peerBuy - signal.peerSell) * 0.01,
    -0.05,
    0.05,
  )
  const learning = clamp(0.12 + t.attention * 0.12, 0.1, 0.3)
  beliefs.expectedReturn = clamp(beliefs.expectedReturn + learning * (signalReturn - beliefs.expectedReturn), -0.08, 0.08)
  beliefs.uncertainty = clamp(
    0.9 * beliefs.uncertainty + 0.1 * (signal.vol * 2.5 + 0.005 + signal.missing * 0.01),
    0.002,
    0.08,
  )
  const socialTone = peerTone === undefined ? tone : 0.78 * tone + 0.22 * peerTone
  beliefs.perceivedTone = clamp(0.7 * beliefs.perceivedTone + 0.3 * socialTone, 0, 1)
  beliefs.perceivedCrowd = clamp(0.75 * beliefs.perceivedCrowd + 0.25 * (0.5 + (signal.peerBuy - signal.peerSell) / 2), 0, 1)
  beliefs.perceivedInstitution = clamp(0.85 * beliefs.perceivedInstitution + 0.15 * (0.5 + (tone - 0.5) * 0.5 * trustWeight), 0, 1)
  beliefs.anchorPrice = Math.round((beliefs.anchorPrice + 0.04 * (signal.last - beliefs.anchorPrice)) * 1000) / 1000

  const next: States = { fear: fearNext, greed: greedNext, confidence: confidenceNext, stress: stressNext, regret: regretNext }
  const delta: Partial<States> = {}
  for (const key of Object.keys(next) as Array<keyof States>) {
    const d = next[key] - before[key]
    if (Math.abs(d) > 1e-9) delta[key] = d
  }
  const factors: string[] = []
  if (Math.abs(ret) > 0.001) factors.push(ret > 0 ? 'positive-return' : 'loss-aversion')
  if (neg > 0.4) factors.push('negative-news')
  if (pos > 0.4) factors.push('positive-news')
  if (signal.peerSell > 0.5) factors.push('herding-sell')
  if (signal.peerBuy > 0.5) factors.push('herding-buy')
  if (signal.drawdown > 0.02) factors.push('drawdown-stress')
  if (signal.missing > 0) factors.push('missing-data-uncertainty')
  if (temp !== 0) factors.push('sentiment-temperature')
  if (peerTone !== undefined && Math.abs(peerTone - tone) > 0.08) factors.push('social-tone')
  const reason: StateChangeReason = factors.includes('negative-news') || factors.includes('positive-news')
    ? 'news'
    : factors.includes('herding-sell') || factors.includes('herding-buy') || factors.includes('social-tone')
      ? 'social'
      : Math.abs(ret) > 0.001
        ? 'return'
        : 'decay'
  agent.state.states = next
  agent.state.lastChange = { tickIndex, reason, detail: factors.join(',') || 'decay' }
  return { delta, factors, reason }
}

export interface ActionScore {
  buy: number
  sell: number
  factors: string[]
  dispositionGain: number
  referencePrice: number
  unrealized: number
  contributions: { buy: Record<string, number>; sell: Record<string, number> }
}

/** Cost and peak blended reference point. Costs dominate; the peak captures give-back pain. */
export function referencePrice(agent: Agent): Price {
  const lot = agent.state.portfolio.lots[0]
  if (!lot) return agent.state.beliefs.anchorPrice
  const peak = lot.peakPrice ?? Math.max(lot.costPrice, agent.state.beliefs.anchorPrice)
  return Math.round((0.7 * lot.costPrice + 0.3 * peak) * 1000) / 1000
}

function smoothstep(x: number): number {
  const value = clamp(x, 0, 1)
  return value * value * (3 - 2 * value)
}

export function scoreActions(agent: Agent, packet: InformationPacket, temperature = 0): ActionScore {
  const { states, beliefs, portfolio } = agent.state
  const profile = agent.profile
  const t = profile.traits
  const last = packet.market.last
  const lot = portfolio.lots[0]
  const ref = referencePrice(agent)
  const unrealized = lot ? last / lot.costPrice - 1 : 0
  const relative = lot ? last / Math.max(1e-6, ref) - 1 : 0
  const temp = clamp(temperature / 100, -1, 1)
  const stage = agent.state.behaviorStage ?? 'normal'
  const dispositionGain = lot ? t.disposition * smoothstep(relative / 0.06) * 0.6 : 0
  const breakEvenPull = lot
    ? 0.28 * Math.exp(-(((relative - 0.005) / 0.018) ** 2)) * (profile.role === 'retail_trapped' ? 1.3 : 1)
    : 0
  const lossHold = lot ? t.lossAversion * clamp(-relative, 0, 0.35) * 0.55 : 0
  const fomo = t.attention * Math.max(0, packet.market.ret5) * 45 * (0.5 + states.greed)
  const overconfidence = t.overconfidence * (states.confidence - 0.5) * 0.3
  const riskPenalty = t.riskAversion * beliefs.uncertainty * 10 * (1 - 0.35 * Math.max(0, temp))
  const equity = Math.max(1, portfolioEquity(agent, last))
  const positionValue = portfolio.lots.reduce((sum, item) => sum + item.qty * last * 100, 0)
  const currentWeight = positionValue / equity
  const target = targetWeightFor(agent, last)
  const weightGap = target - currentWeight
  const rebalanceBuy = weightGap > 0.02 ? clamp((weightGap - 0.02) * 2.5, 0, 0.2) : 0
  const rebalanceSell = weightGap < -0.02 ? clamp((-weightGap - 0.02) * 2.5, 0, 0.2) : 0
  const herdingBuy = t.herding * (packet.social ? (packet.social.bullishShare - 0.5) * 0.8 : 0)
  const herdingSell = t.herding * (packet.social ? (packet.social.bearishShare - 0.5) * 0.8 : 0)
  const regretBuy = states.regret * Math.max(0, packet.market.ret5) * 2
  const regretSell = states.regret * Math.max(0, relative) * 1
  const capitulation = stage === 'capitulation' ? 0.5 : stage === 'hopeless' && relative < -0.3 ? 0.25 : 0
  const stageBuy = stage === 'adding' ? 0.2 : stage === 'reenter' ? 0.15 : stage === 'hopeless' ? -0.1 : 0
  const stageSell = stage === 'hopeless' && relative > -0.01
    ? 0.3
    : stage === 'capitulation'
      ? 0.5
      : stage === 'redemption'
        ? 0.25
        : stage === 'retreat'
          ? 0.2
          : 0
  const tempBuy = 0.7 * temp
  const tempSell = -0.45 * temp

  // Channel tilts: how strongly a role weighs a signal, and whether it is readable.
  // An unreadable channel contributes nothing rather than a neutral-looking zero.
  const tilt = (value: number | null, weight: number, scale: number) =>
    value === null ? 0 : clamp(value, -1, 1) * scale * clamp(weight / 3, 0, 1)
  const moneyflowTilt = tilt(packet.signals.moneyflow, packet.channelWeights.moneyflow, 0.12)
  const fundamentalsTilt = tilt(packet.signals.fundamentals, packet.channelWeights.fundamentals, 0.1)
  // Order flow is the shortest-memory signal in the model, so it acts fastest.
  const orderflowTilt = tilt(packet.signals.orderflow, packet.channelWeights.orderflow, 0.15)

  const buyParts: Record<string, number> = {
    base: 0.22,
    'expected-return': beliefs.expectedReturn * 80 * (0.8 + 0.4 * t.patience),
    fomo,
    overconfidence,
    greed: states.greed * 0.45,
    herding: herdingBuy,
    fear: -states.fear * 0.55,
    uncertainty: -riskPenalty,
    'loss-aversion': -t.lossAversion * 0.03,
    regret: regretBuy,
    'sentiment-temperature': tempBuy,
    stage: stageBuy,
    rebalance: rebalanceBuy,
    moneyflow: moneyflowTilt,
    fundamentals: fundamentalsTilt,
    orderflow: orderflowTilt,
  }
  const sellParts: Record<string, number> = {
    'expected-return': -beliefs.expectedReturn * 80 * (0.8 + 0.4 * t.patience),
    fear: states.fear * 0.6,
    stress: states.stress * 0.45,
    'disposition-gain': dispositionGain,
    herding: herdingSell,
    greed: -states.greed * 0.25,
    'loss-aversion': -lossHold,
    'break-even': breakEvenPull,
    regret: regretSell,
    'sentiment-temperature': tempSell,
    stage: stageSell,
    capitulation,
    rebalance: rebalanceSell,
    moneyflow: -moneyflowTilt,
    fundamentals: -fundamentalsTilt,
    orderflow: -orderflowTilt,
  }
  const buy = sum(buyParts)
  const sell = sum(sellParts)
  const factors: string[] = ['utility']
  if (fomo > 0.08) factors.push('fomo')
  if (overconfidence > 0.05) factors.push('overconfidence')
  if (dispositionGain > 0.02) factors.push('disposition-gain')
  if (breakEvenPull > 0.08) factors.push('break-even')
  if (lossHold > 0.05) factors.push('loss-aversion')
  if (regretBuy > 0.03 || regretSell > 0.03) factors.push('regret')
  if (rebalanceBuy > 0.02 || rebalanceSell > 0.02) factors.push('rebalance')
  if (capitulation > 0) factors.push('capitulation')
  if (stage !== 'normal') factors.push('stage')
  if (t.herding > 0.5) factors.push('herding')
  if (riskPenalty > 0.1) factors.push('uncertainty')
  if (temp !== 0) factors.push('sentiment-temperature')
  if (Math.abs(moneyflowTilt) > 0.02) factors.push('moneyflow')
  if (Math.abs(fundamentalsTilt) > 0.02) factors.push('fundamentals')
  if (Math.abs(orderflowTilt) > 0.02) factors.push('orderflow')
  return {
    buy,
    sell,
    factors,
    dispositionGain,
    referencePrice: ref,
    unrealized,
    contributions: { buy: roundParts(buyParts), sell: roundParts(sellParts) },
  }
}

export function targetWeightFor(agent: Agent, price: Price): number {
  const role = agent.profile.role
  const cap = role === 'retail_leverage'
    ? 1
    : role === 'retail_trapped'
      ? 0.95
      : role === 'hot_money'
        ? 0.75
        : role === 'quant'
          ? 0.8
          : role === 'northbound_arb'
            ? 0.6
            : role === 'mutual_fund'
              ? 0.98
              : role === 'insurer'
                ? 0.99
                : 0.9
  const floor = role === 'mutual_fund'
    ? 0.95
    : role === 'insurer'
      ? 0.98
      : role === 'retail_value'
        ? 0.67
        : role === 'retail_trapped'
          ? 0.82
          : role === 'retail_leverage'
            ? 0.92
            : role === 'quant'
              ? 0.62
              : role === 'northbound_arb'
                ? 0.45
                : role === 'hot_money'
                  ? 0.37
                  : 0.62
  const t = agent.profile.traits
  const conviction = clamp(0.45 + 0.55 * clamp(agent.state.beliefs.expectedReturn * 80 + (agent.state.states.greed - agent.state.states.fear) * 0.5, -1, 1), 0.05, 1)
  const riskCapacity = clamp(0.95 - 0.8 * t.riskAversion, 0.12, 0.95)
  return clamp(floor + (cap - floor) * riskCapacity * conviction, floor, cap)
}

/** U-shaped intraday participation: open/close high, lunch low. */
export function participationFactor(tickIndex: number, tickMinutes: 1 | 5 = 5): number {
  const total = tickMinutes === 1 ? 240 : 48
  const progress = clamp(tickIndex / Math.max(1, total - 1), 0, 1)
  const open = Math.exp(-progress / 0.08)
  const close = Math.exp(-(1 - progress) / 0.08)
  return 0.8 + 0.45 * Math.max(open, close)
}

export function updateBehaviorStage(agent: Agent, price: Price, tickIndex: TickIndex, structural: StructuralParameters = DEFAULT_STRUCTURAL_PARAMETERS): BehaviorStage {
  const portfolio = agent.state.portfolio
  const lot = portfolio.lots[0]
  const role = agent.profile.role
  const current = agent.state.behaviorStage ?? 'normal'
  if (!lot || lot.qty <= 0) {
    agent.state.behaviorStage = 'normal'
    return 'normal'
  }
  const relative = price / lot.costPrice - 1
  const stress = agent.state.states.stress
  const equity = Math.max(1, portfolioEquity(agent, price))
  let next: BehaviorStage = current
  if (role === 'retail_trapped') {
    if (current === 'capitulation') {
      next = relative > -0.02 ? 'reenter' : 'hopeless'
    } else if (current === 'hopeless') {
      next = relative > -0.02 ? 'reenter' : 'hopeless'
    } else if (relative < -0.25 && stress > 0.75) {
      next = 'capitulation'
    } else if (relative < -0.08 && relative > -0.25 && stress < 0.55 && portfolio.cash > equity * 0.05) {
      next = 'adding'
    } else if (current === 'adding' && (relative > -0.02 || portfolio.cash < equity * 0.05)) {
      next = 'reenter'
    } else {
      next = 'normal'
    }
  } else if (role === 'retail_leverage') {
    const ratio = marginRatio(agent, price)
    next = ratio !== undefined && ratio < structural.marginMaintenanceRatio ? 'margin_call' : 'normal'
  } else if (role === 'mutual_fund') {
    next = (agent.state.redemptionPressure ?? 0) > 0.6 ? 'redemption' : 'normal'
  } else if (role === 'hot_money') {
    // DS-5: hot money carries the closest existing proxy for a private-style
    // risk budget. Price constraints dominate fear; recovery above -8% clears
    // the stop, while -15% is a hard liquidation line.
    if (relative <= -structural.liquidationPct + 1e-12) next = 'liquidation'
    else if (relative <= -structural.stopLossPct + 1e-12) next = 'stop_loss'
    else if (relative > -0.08) next = agent.state.states.fear > 0.75 ? 'retreat' : 'normal'
    else next = current === 'stop_loss' || current === 'liquidation' ? current : 'normal'
  } else {
    next = 'normal'
  }
  agent.state.behaviorStage = next
  return next
}

export function updateRedemptionPressure(agent: Agent, pnlRatio: number, peerPnlRatio = 0, sensitivity = 1): number {
  if (agent.profile.role !== 'mutual_fund') return 0
  const current = agent.state.redemptionPressure ?? 0
  const underperformance = clamp(-pnlRatio * 12 * sensitivity, 0, 1)
  const peerGap = clamp((peerPnlRatio - pnlRatio) * 15 * sensitivity, 0, 1)
  const next = clamp(0.85 * current + 0.13 * underperformance + 0.02 * peerGap, 0, 1)
  agent.state.redemptionPressure = next
  return next
}

export function decideQty(
  agent: Agent,
  action: 'buy' | 'sell',
  price: Price,
  rng: Rng,
  participation = 1,
  maxQty = Number.POSITIVE_INFINITY,
  /** Normalised signal strength (|score gap|, 0..~0.6) driving the trade channel. */
  signalStrength = 0,
): number {
  const { portfolio } = agent.state
  const equity = Math.max(1, portfolioEquity(agent, price))
  const positionValue = portfolio.lots.reduce((sum, lot) => sum + lot.qty * price * 100, 0)
  const target = targetWeightFor(agent, price)
  const currentWeight = positionValue / equity
  const liquidityCap = Math.max(0, Math.floor(Math.min(maxQty, Number.MAX_SAFE_INTEGER) / 100) * 100)
  // Trade channel: active roles translate conviction into immediate order size.
  // Rebalance channel (the gap-based terms below) only handles drift back to the
  // target weight; without this channel momentum/hot-money roles sit idle for the
  // whole session whenever they are already at target weight (participation ~0.04).
  const intensity = clamp(agent.profile.traits.attention, 0, 1)
  const conviction = clamp(signalStrength * (0.4 + 0.9 * intensity), 0, 0.9)
  const tradeChannel = equity * 0.055 * conviction * clamp(participation, 0.5, 1.5) * rng.range(0.85, 1.15)
  if (action === 'buy') {
    const gap = target - currentWeight
    const desired = gap > 0.02 ? (gap - 0.02) * equity * 0.2 : 0
    const cashBuffer = Math.max(0, portfolio.cash - equity * 0.05 - 500)
    const budget = Math.min(
      Math.max(desired, tradeChannel),
      cashBuffer,
      liquidityCap * price * 100,
    ) * clamp(participation, 0.5, 1.5) * rng.range(0.9, 1.1)
    return Math.max(0, Math.floor(budget / (price * 100) / 100) * 100)
  }
  const sellable = portfolio.lots.reduce((sum, lot) => sum + lot.sellable, 0)
  if (sellable <= 0) return 0
  // Rebalance outside a tolerance band, with extra urgency only under stress/disposition.
  const gap = currentWeight - target
  const rebalanceValue = gap > 0.02 ? (gap - 0.02) * equity * 0.2 * clamp(participation, 0.5, 1.5) : 0
  // "Extra" means it accelerates a sale the agent already wants, so it scales with how
  // far above target the position actually is. As a standalone term
  // (`Math.max(rebalanceValue, urgency)`) it manufactured a sale of up to 6% of equity
  // per decision for any stressed agent even at or below target weight, which is what
  // drove the realized sell share to 0.72-0.99 against the documented ~0.53.
  const overweight = clamp(gap / 0.05, 0, 1)
  const urgency = positionValue * overweight * clamp(agent.state.states.stress * 0.08 + agent.profile.traits.disposition * 0.03, 0, 0.08)
  const desiredValue = Math.max(
    Math.min(Math.max(rebalanceValue, urgency), equity * 0.06, liquidityCap * price * 100),
    // Sell side of the trade channel: conviction sells also move now, not only
    // when the position drifts above target (mirrors the buy-side trade channel).
    Math.min(equity * 0.2 * conviction, liquidityCap * price * 100, sellable * price * 100),
  )
  const desired = Math.floor(desiredValue / (price * 100) / 100) * 100
  return Math.min(liquidityCap, sellable, Math.max(0, desired), Math.floor(sellable * 0.45 / 100) * 100)
}

function sum(parts: Record<string, number>): number {
  let total = 0
  for (const value of Object.values(parts)) total += value
  return total
}

function roundParts(parts: Record<string, number>): Record<string, number> {
  const result: Record<string, number> = {}
  for (const [key, value] of Object.entries(parts)) {
    result[key] = Math.round(value * 1e6) / 1e6
  }
  return result
}
