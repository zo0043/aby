import type { Agent, AgentRole, States } from '@aby/contracts'
import { clamp } from '@aby/contracts'
import { instrumentSpec } from './instrument.ts'

export interface SocialNode {
  agentId: string
  cohort: Agent['profile']['cohort']
  role: AgentRole
  influence: number
  susceptibility: number
  herding: number
  stress: number
  trust: number
  credibility: number
}

export interface SocialEdge {
  from: string
  to: string
  weight: number
}

export interface SocialGraph {
  nodes: Map<string, SocialNode>
  edges: SocialEdge[]
  incoming: Map<string, SocialEdge[]>
}

export interface SocialAction {
  agentId: string
  side: 'buy' | 'sell' | 'hold'
  strength: number
}

export interface ContagionPath {
  source: string
  target: string
  side: 'buy' | 'sell'
  weight: number
  excess?: number
  follow: number
  root?: string
  depth?: number
  via?: string
}

export interface ContagionSignal {
  peerBuy: number
  peerSell: number
  paths: ContagionPath[]
}

export interface GroupMetrics {
  sentimentTemperature: number
  dispersion: number
  herdingIndex: number
  fragility: number
  polarization: number
  participation: number
  cascadeDepth: number
}

const ROLE_INFLUENCE: Record<AgentRole, number> = {
  state_stabilizer: 0,
  retail_momentum: 0.2,
  retail_value: 0.15,
  retail_trapped: 0.15,
  retail_leverage: 0.25,
  hot_money: 0.8,
  quant: 0.35,
  mutual_fund: 0.45,
  insurer: 0.3,
  northbound_arb: 0.5,
  quant_statarb: 0.25,
}

export function buildSocialGraph(agents: Agent[]): SocialGraph {
  const nodes = new Map<string, SocialNode>()
  for (const agent of agents) {
    const traits = agent.profile.traits
    const credibility = clamp(agent.state.socialCredibility ?? 0.5, 0.2, 1)
    nodes.set(agent.profile.agentId, {
      agentId: agent.profile.agentId,
      cohort: agent.profile.cohort,
      role: agent.profile.role,
      influence: ROLE_INFLUENCE[agent.profile.role] * (0.5 + 0.5 * credibility),
      susceptibility: clamp(0.2 + traits.herding * 0.6 + (1 - traits.trust) * 0.2, 0, 1),
      herding: traits.herding,
      stress: agent.state.states.stress,
      trust: traits.trust,
      credibility,
    })
  }
  const edges: SocialEdge[] = []
  const seen = new Set<string>()
  const addEdge = (from: string, to: string, weight: number): void => {
    if (from === to) return
    const key = `${from}>${to}`
    if (seen.has(key)) return
    seen.add(key)
    edges.push({ from, to, weight: Math.round(weight * 1e6) / 1e6 })
  }
  const retail = agents.filter((agent) => agent.profile.cohort === 'retail')
  const leaders = agents.filter((agent) => agent.profile.role === 'hot_money' || agent.profile.role === 'quant')
  const hotMoney = agents.filter((agent) => agent.profile.role === 'hot_money')
  const institutions = agents.filter((agent) => agent.profile.cohort === 'institution' || agent.profile.cohort === 'foreign')

  // Retail ring: strong local ties plus weaker cross-role bridges (weak ties).
  for (let i = 0; i < retail.length; i++) {
    const source = retail[i]!
    addEdge(source.profile.agentId, retail[(i + 1) % retail.length]!.profile.agentId, 0.34)
    addEdge(source.profile.agentId, retail[(i + 2) % retail.length]!.profile.agentId, 0.18)
    addEdge(source.profile.agentId, retail[(i - 1 + retail.length) % retail.length]!.profile.agentId, 0.12)
    const differentRole = retail.find((candidate, index) => index !== i && candidate.profile.role !== source.profile.role)
    if (differentRole) addEdge(source.profile.agentId, differentRole.profile.agentId, 0.16)
  }

  // Hot-money relay: today's leader seeds tomorrow's leader.
  for (let i = 0; i < hotMoney.length; i++) {
    addEdge(hotMoney[i]!.profile.agentId, hotMoney[(i + 1) % hotMoney.length]!.profile.agentId, 0.26)
    addEdge(hotMoney[i]!.profile.agentId, hotMoney[(i + 2) % hotMoney.length]!.profile.agentId, 0.16)
  }

  // Leaders broadcast to retail; quant is weaker than hot money.
  for (const leader of leaders) {
    const weight = leader.profile.role === 'hot_money' ? 0.14 : 0.08
    for (const follower of retail) addEdge(leader.profile.agentId, follower.profile.agentId, weight)
  }
  for (const leader of leaders) {
    for (const other of leaders) {
      if (other.profile.role !== leader.profile.role) addEdge(leader.profile.agentId, other.profile.agentId, 0.12)
    }
  }

  // Institutions shape the narrative for the most attentive retail and leaders.
  for (const institution of institutions) {
    for (const target of [...retail.slice(0, 8), ...leaders.slice(0, 4)]) {
      addEdge(institution.profile.agentId, target.profile.agentId, 0.1)
    }
  }
  for (const leader of leaders) {
    const target = institutions[leaders.indexOf(leader) % Math.max(1, institutions.length)]
    if (target) addEdge(leader.profile.agentId, target.profile.agentId, 0.08)
  }

  const incoming = new Map<string, SocialEdge[]>()
  for (const edge of edges) {
    const list = incoming.get(edge.to) ?? []
    list.push(edge)
    incoming.set(edge.to, list)
  }
  return { nodes, edges, incoming }
}

export function refreshSocialStress(graph: SocialGraph, agents: Agent[]): void {
  for (const agent of agents) {
    const node = graph.nodes.get(agent.profile.agentId)
    if (!node) continue
    const traits = agent.profile.traits
    node.stress = agent.state.states.stress
    node.credibility = clamp(agent.state.socialCredibility ?? 0.5, 0.2, 1)
    node.influence = ROLE_INFLUENCE[agent.profile.role] * (0.5 + 0.5 * node.credibility)
    node.susceptibility = clamp(0.2 + traits.herding * 0.6 + (1 - traits.trust) * 0.2, 0, 1)
    node.trust = traits.trust
  }
}

/** Neighbour-weighted perceived tone: the social half of the two-step news flow. */
export function propagateTone(graph: SocialGraph, agents: Agent[]): Map<string, number> {
  const byId = new Map(agents.map((agent) => [agent.profile.agentId, agent]))
  const result = new Map<string, number>()
  for (const [targetId, node] of graph.nodes) {
    const target = byId.get(targetId)
    if (!target) continue
    let weighted = 0
    let total = 0
    for (const edge of graph.incoming.get(targetId) ?? []) {
      const source = graph.nodes.get(edge.from)
      const sourceAgent = byId.get(edge.from)
      if (!source || !sourceAgent) continue
      const weight = edge.weight * source.influence
      weighted += sourceAgent.state.beliefs.perceivedTone * weight
      total += weight
    }
    const own = target.state.beliefs.perceivedTone
    result.set(targetId, total > 0 ? 0.82 * own + 0.18 * (weighted / total) : own)
  }
  return result
}

export function propagateContagion(
  graph: SocialGraph,
  actions: Map<string, SocialAction>,
  tickIndex: number,
): Map<string, ContagionSignal> {
  const result = new Map<string, ContagionSignal>()
  for (const [targetId, node] of graph.nodes) {
    const incoming = graph.incoming.get(targetId) ?? []
    let buyPressure = 0
    let sellPressure = 0
    const direct: Array<{ path: ContagionPath; side: 'buy' | 'sell' }> = []
    const secondHop: Array<{ path: ContagionPath; side: 'buy' | 'sell' }> = []

    for (const edge of incoming) {
      const sourceNode = graph.nodes.get(edge.from)
      const action = actions.get(edge.from)
      if (!sourceNode || !action || action.side === 'hold') continue
      const contribution = edge.weight * sourceNode.influence * action.strength
      if (action.side === 'buy') buyPressure += contribution
      else sellPressure += contribution
      direct.push({
        side: action.side,
        path: {
          source: edge.from,
          target: targetId,
          side: action.side,
          weight: round(contribution),
          follow: 0,
          root: edge.from,
          depth: 1,
        },
      })
    }

    // Two-hop paths: a non-acting intermediary forwards upstream pressure with decay.
    for (const edge of incoming) {
      const sourceNode = graph.nodes.get(edge.from)
      const sourceAction = actions.get(edge.from)
      if (!sourceNode || (sourceAction && sourceAction.side !== 'hold')) continue
      for (const upstream of graph.incoming.get(edge.from) ?? []) {
        const upstreamNode = graph.nodes.get(upstream.from)
        const upstreamAction = actions.get(upstream.from)
        if (!upstreamNode || !upstreamAction || upstreamAction.side === 'hold') continue
        if (upstream.from === targetId) continue
        const upstreamContribution = upstream.weight * upstreamNode.influence * upstreamAction.strength
        const forwarded = edge.weight * sourceNode.influence * 0.8 * upstreamContribution
        if (upstreamAction.side === 'buy') buyPressure += forwarded
        else sellPressure += forwarded
        secondHop.push({
          side: upstreamAction.side,
          path: {
            source: upstream.from,
            target: targetId,
            side: upstreamAction.side,
            weight: round(forwarded),
            follow: 0,
            root: upstream.from,
            depth: 2,
            via: edge.from,
          },
        })
      }
    }

    const threshold = clamp(0.045 + 0.12 * (1 - node.herding) - 0.02 * node.stress, 0.03, 0.18)
    const net = buyPressure - sellPressure
    let follow = 0
    let dominant: 'buy' | 'sell' | undefined
    if (net > threshold) {
      dominant = 'buy'
      follow = 1 - Math.exp(-8 * (net - threshold))
    } else if (net < -threshold) {
      dominant = 'sell'
      follow = 1 - Math.exp(-8 * (-net - threshold))
    }
    follow = clamp(follow * clamp(0.45 + 0.55 * node.susceptibility, 0, 1) * clamp(0.6 + 0.4 * node.trust, 0, 1), 0, 1)
    const excess = round(Math.max(0, Math.abs(net) - threshold))

    const paths: ContagionPath[] = []
    for (const entry of [...direct, ...secondHop]) {
      if (entry.path.weight <= 0.001) continue
      if (dominant && entry.side !== dominant) continue
      paths.push({
        ...entry.path,
        excess,
        follow: round(follow),
      })
    }
    paths.sort((a, b) => b.follow - a.follow || b.weight - a.weight || (a.depth ?? 1) - (b.depth ?? 1))

    result.set(targetId, {
      peerBuy: dominant === 'buy' ? follow : 0,
      peerSell: dominant === 'sell' ? follow : 0,
      paths: paths.slice(0, 12),
    })
  }
  return result
}

export function actionsFromFills(
  agents: Agent[],
  fills: Array<{ agentId: string; side: 'buy' | 'sell'; qty: number; symbol?: string; notional?: number }>,
  equityOf: (agent: Agent) => number,
  price = 1,
): Map<string, SocialAction> {
  const actions = new Map<string, SocialAction>()
  const byId = new Map(agents.map((agent) => [agent.profile.agentId, agent]))
  const totals = new Map<string, { buy: number; sell: number; notional: number }>()
  for (const fill of fills) {
    const current = totals.get(fill.agentId) ?? { buy: 0, sell: 0, notional: 0 }
    if (fill.side === 'buy') current.buy += fill.qty
    else current.sell += fill.qty
    current.notional += fill.notional ?? fill.qty * price * instrumentSpec(fill.symbol ?? '510300').multiplier
    totals.set(fill.agentId, current)
  }
  for (const agent of agents) {
    const flow = totals.get(agent.profile.agentId)
    if (!flow) {
      actions.set(agent.profile.agentId, { agentId: agent.profile.agentId, side: 'hold', strength: 0 })
      continue
    }
    const side = flow.buy >= flow.sell ? 'buy' : 'sell'
    const equity = Math.max(1, equityOf(byId.get(agent.profile.agentId) ?? agent))
    actions.set(agent.profile.agentId, {
      agentId: agent.profile.agentId,
      side,
      strength: clamp((flow.notional / equity) * 20, 0.05, 1),
    })
  }
  return actions
}

export function aggregateGroupMetrics(agents: Agent[]): GroupMetrics {
  if (agents.length === 0) {
    return { sentimentTemperature: 0, dispersion: 0, herdingIndex: 0, fragility: 0, polarization: 0, participation: 0, cascadeDepth: 0 }
  }
  let temperature = 0
  let fragility = 0
  let positive = 0
  const directions: number[] = []
  for (const agent of agents) {
    const direction = agent.state.states.greed - agent.state.states.fear
    directions.push(direction)
    temperature += direction
    if (agent.state.states.stress > 0.7) fragility++
    if (direction >= 0) positive++
  }
  const mean = directions.reduce((sum, value) => sum + value, 0) / agents.length
  let variance = 0
  for (const direction of directions) variance += (direction - mean) ** 2
  const sharePositive = positive / agents.length
  return {
    sentimentTemperature: round(temperature / agents.length),
    dispersion: round(Math.sqrt(variance / agents.length)),
    herdingIndex: 0,
    fragility: round(fragility / agents.length),
    polarization: round(4 * sharePositive * (1 - sharePositive)),
    participation: 0,
    cascadeDepth: 0,
  }
}

export function herdingIndex(actions: Map<string, SocialAction>): number {
  let buy = 0
  let sell = 0
  for (const action of actions.values()) {
    if (action.side === 'buy') buy += action.strength
    else if (action.side === 'sell') sell += action.strength
  }
  const total = buy + sell
  if (total <= 0) return 0
  return round(Math.abs(buy - sell) / total)
}

export function groupState(
  agents: Agent[],
  actions?: Map<string, SocialAction>,
  cascadeDepth = 0,
): GroupMetrics & { states: Partial<States> } {
  const metrics = aggregateGroupMetrics(agents)
  let participation = 0
  if (actions && actions.size > 0) {
    let active = 0
    for (const action of actions.values()) if (action.side !== 'hold') active++
    participation = active / actions.size
  }
  return {
    ...metrics,
    herdingIndex: actions ? herdingIndex(actions) : 0,
    participation: round(participation),
    cascadeDepth,
    states: {},
  }
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6
}
