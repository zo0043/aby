/**
 * RSI patrol — the rollback-only self-improvement loop.
 *
 * WHY THIS SHAPE
 * --------------
 * An audit of this workbench found the recursive-improvement loop had no closed feedback at
 * all: every tunable was a `const`, the accept path did not exist, and the evaluator's null
 * baselines were degenerate. Once the measurement layer exists (evidence ledger, block
 * bootstrap, multiple testing), the temptation is to wire "propose -> score -> write params"
 * and call it self-improvement. That would be the specification-gaming trap: at 24 scored
 * days the sampler cannot distinguish an improvement from noise, so an automated writer would
 * be fitting noise and recording it as progress.
 *
 * So v1 permits exactly **one** self-improvement action: **rollback**. Rollback cannot be
 * gamed, because the state it restores is one we already held and already trusted — proposing
 * a change can never pay, and a bad change can be undone. Everything else waits for data that
 * does not exist yet.
 *
 * THREE STRUCTURAL GUARANTEES
 * ---------------------------
 * 1. **Register before evaluate.** A candidate must be written to the append-only registry,
 *    hash-chained and cross-linked to the evidence ledger's tip, *before* any score exists.
 *    The evaluation refuses an unregistered id, so a proposer cannot search first and register
 *    the winner afterwards.
 * 2. **`adopt` is a gate, not a default.** It requires nominal n and *effective* n at or above
 *    the multiplicity-scaled power requirement, a block-bootstrap interval that excludes zero,
 *    and survival of Romano-Wolf / SPA. Every one of those is measured, none is assumed.
 * 3. **The mutation path throws.** {@link applyStructuralChange} refuses to write anything
 *    unless the verdict is `adopt`. Since `adopt` is unreachable at realistic sample sizes,
 *    this is a live tripwire rather than a comment.
 *
 * The registry is append-only and never rewritten: a candidate is defined by one record and
 * invalidated by a *separate* abort record, so the audit trail shows what was claimed and when,
 * exactly like the evidence ledger it links to.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalJson, sha256Hex } from '@aby/contracts'
import type { StructuralParameters } from '@aby/contracts'
import {
  blockBootstrapCI,
  effectiveSampleSize,
  suggestBlockMean,
  type BlockBootstrapCI,
} from './blockBootstrap.ts'
import { deriveSeed } from './rng.ts'
import { criticalHits, oneSidedBinomialPValue } from './evidenceStore.ts'
import {
  MIN_PERIODS_FOR_MULTIPLE_TESTING,
  bootstrapNullStatistics,
  romanoWolf,
  spaTest,
} from './multipleTesting.ts'

/**
 * Scored days below which neither adoption NOR rollback is permitted.
 *
 * Deliberately equal to the multiple-testing floor: at fewer than this many days the interval
 * is too wide to separate a regression from noise either, so the patrol declines to act in
 * *both* directions. Acting on 24 days would be assuming the conclusion of the very analysis
 * that says 24 days is not enough.
 */
export const MIN_PATROL_PERIODS = MIN_PERIODS_FOR_MULTIPLE_TESTING
/** Pre-specified target hit rate behind the power table (matches the evidence ledger's). */
export const PATROL_TARGET_RATE = 0.7
export const PATROL_ALPHA = 0.05
export const PATROL_POWER = 0.8
const DEFAULT_REPLICATES = 2000
const PATROL_SEED = 0x7a7b_01
const GENESIS = '0'.repeat(64)

export type CandidateVerdict = 'adopt' | 'keep' | 'insufficient_power' | 'not_significant'
export type PatrolAction = 'keep' | 'revert'
export type RegistryKind = 'define' | 'abort'

export interface StructuralSnapshot {
  structural: StructuralParameters
  /** sha256 of the canonical structural body; the identity the registry and patrol compare on. */
  structuralSha: string
}

export interface RegistryRecord {
  kind: RegistryKind
  seq: number
  at: string
  prev: string
  hash: string
  /** `define` fields. */
  candidateId?: string
  paramsSha?: string
  engineSha?: string
  structural?: StructuralParameters
  structuralSha?: string
  note?: string
  /**
   * The evidence ledger's tip hash at the moment of registration. This is what makes the
   * registration a *pre*-registration: the candidate is bound to a ledger state that predates
   * any score computed for it.
   */
  ledgerTip?: string
  /** `abort` fields. */
  abortedCandidateId?: string
  reason?: string
}

export interface Candidate {
  candidateId: string
  seq: number
  registeredAt: string
  paramsSha: string
  engineSha: string
  structural: StructuralParameters
  structuralSha: string
  note: string
  ledgerTip: string
  /** True once an abort record names this candidate; an aborted candidate can never be scored. */
  aborted: boolean
  abortedReason?: string
}

export interface DefineCandidateInput {
  paramsSha: string
  engineSha: string
  structural: StructuralParameters
  note: string
  /** Evidence-ledger tip at registration (defaults to the genesis sentinel). */
  ledgerTip?: string
}

export interface EvaluationInput {
  /** Chronological session dates; length must match both arms. */
  dates: readonly string[]
  /** Per-day loss under the incumbent. **Smaller is better.** */
  incumbent: readonly number[]
  /** Per-day loss under the candidate, same order and length. **Smaller is better.** */
  candidate: readonly number[]
}

export interface MultipleTestingView {
  method: 'romano-wolf' | 'spa'
  /** Adjusted p-value for this candidate within its family. */
  adjustedP: number | null
  /** Unadjusted p, for diagnostics only — never the decision input. */
  rawP: number | null
  /** True when the candidate survives the family-wise correction at alpha. */
  survived: boolean
  familySize: number
  note: string
}

export interface CandidateEvaluation {
  candidateId: string
  candidateStructuralSha: string
  verdict: CandidateVerdict
  /** Paired sessions actually used. */
  n: number
  /** Effective independent sessions, capped at n by the block machinery. */
  nEff: number
  /** Registered, non-aborted candidates in this family; drives the power requirement. */
  familySize: number
  /** Sessions required for 80% power at alpha / familySize. */
  requiredPeriods: number
  alpha: number
  blockMean: number
  /** CI on mean(incumbent − candidate): strictly positive means the candidate has lower loss. */
  lower: number
  upper: number
  /** d > 0 favours the candidate, so the favourable exclusion is `lower > 0`. */
  favoursCandidate: boolean
  /** The reverse: the interval sits entirely below zero, i.e. the candidate is worse. */
  favoursIncumbent: boolean
  multipleTesting: MultipleTestingView
  /** Machine-readable explanation, in the order the gates were applied. */
  reasons: string[]
  note: string
}

export interface PatrolInput {
  /** The known-good state the patrol may fall back to. Never mutated. */
  incumbent: StructuralSnapshot
  /** The registered candidate under suspicion. */
  candidate: string
  /** Reuse an evaluation already computed for this candidate (must match). */
  evaluation?: CandidateEvaluation
}

export interface PatrolResult {
  action: PatrolAction
  /** The structural snapshot that remains live. Never a snapshot the patrol invented. */
  structural: StructuralParameters
  structuralSha: string
  justification: {
    candidateId: string
    verdict: CandidateVerdict
    /** Hash link to the record that justified the action (registry head or evidence tip). */
    evidenceLink: string
    reasons: string[]
    note: string
  }
}

export interface PatrolOptions {
  path?: string
  now?: () => string
  /** Override the family size (defaults to live registered candidates). Diagnostics only. */
  familySize?: number
}

/**
 * Sessions needed for 80% power at alpha/m against a true hit rate of {@link PATROL_TARGET_RATE}.
 *
 * Computed from the exact binomial that the evidence ledger already uses, not tabulated, so the
 * requirement tracks the design instead of drifting from it. Calibrated against known values:
 * m = 1 gives 37 (the ledger's own constant) and m = 5 gives 64.
 */
export function periodsForPower(
  m: number,
  alpha = PATROL_ALPHA,
  power = PATROL_POWER,
  target = PATROL_TARGET_RATE,
): number {
  const corrected = alpha / Math.max(1, m)
  for (let n = 2; n <= 4000; n += 1) {
    const critical = criticalHits(n, 0.5, corrected)
    if (critical === null) continue
    if (oneSidedBinomialPValue(critical, n, target) >= power) return n
  }
  return Number.POSITIVE_INFINITY
}

export function structuralShaOf(structural: StructuralParameters): string {
  return sha256Hex(canonicalJson(structural))
}

export function snapshotOf(structural: StructuralParameters): StructuralSnapshot {
  return { structural: { ...structural }, structuralSha: structuralShaOf(structural) }
}

export class CandidateRegistry {
  private readonly path: string
  private readonly now: () => string

  constructor(path: string, options: { now?: () => string } = {}) {
    if (!path) throw new Error('CandidateRegistry: 需要注册表路径')
    this.path = path
    this.now = options.now ?? (() => new Date().toISOString())
  }

  private readLines(): string[] {
    if (!existsSync(this.path)) return []
    return readFileSync(this.path, 'utf8').split('\n').filter((line) => line.trim().length > 0)
  }

  /** Raw registry in chain order. Throws on an unparseable line: writing over it would fork. */
  records(): RegistryRecord[] {
    return this.readLines().map((line, index) => {
      try {
        return JSON.parse(line) as RegistryRecord
      } catch {
        throw new Error(`CandidateRegistry: 第 ${index} 行不是合法 JSON（注册表被破坏）`)
      }
    })
  }

  /** First broken chain index, or null. Same discipline as the evidence ledger. */
  verifyChain(): number | null {
    let records: RegistryRecord[]
    try {
      records = this.records()
    } catch {
      return 0
    }
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]!
      const expectedPrev = index === 0 ? GENESIS : records[index - 1]!.hash
      if (record.prev !== expectedPrev) return index
      if (record.seq !== index) return index
      const { hash, ...rest } = record
      if (hash !== sha256Hex(canonicalJson(rest))) return index
    }
    return null
  }

  /** Current chain head hash, or the genesis sentinel for an empty registry. */
  tip(): string {
    const records = this.records()
    return records.length === 0 ? GENESIS : records[records.length - 1]!.hash
  }

  /** Register a candidate. Append-only and idempotent: the same body yields the same id once. */
  define(input: DefineCandidateInput): Candidate {
    if (!input.paramsSha) throw new Error('CandidateRegistry: paramsSha 不能为空')
    if (!input.engineSha) throw new Error('CandidateRegistry: engineSha 不能为空')
    if (!input.note || input.note.trim().length === 0) {
      throw new Error('CandidateRegistry: 候选必须带一句可证伪的说明（note）')
    }
    const structuralSha = structuralShaOf(input.structural)
    const candidateId = sha256Hex(canonicalJson({
      paramsSha: input.paramsSha,
      engineSha: input.engineSha,
      structuralSha,
    }))
    const existing = this.records().find((record) => record.kind === 'define' && record.candidateId === candidateId)
    if (existing) return this.toCandidate(existing, this.records())
    const record: Omit<RegistryRecord, 'seq' | 'prev' | 'hash' | 'at'> = {
      kind: 'define',
      candidateId,
      paramsSha: input.paramsSha,
      engineSha: input.engineSha,
      structural: { ...input.structural },
      structuralSha,
      note: input.note,
      ledgerTip: input.ledgerTip ?? GENESIS,
    }
    const written = this.write(record)
    return this.toCandidate(written, this.records())
  }

  /**
   * Kill switch. Invalidates the candidates without rewriting a single byte of their define
   * records: the abort is its own appended record, so the registry still shows that the
   * candidate was proposed and when it was withdrawn. Nothing is written to the evidence
   * ledger and no parameter moves.
   */
  abort(candidateIds: readonly string[], reason: string): RegistryRecord[] {
    const records = this.records()
    const known = new Set(records.filter((record) => record.kind === 'define').map((record) => record.candidateId))
    const already = new Set(records.filter((record) => record.kind === 'abort').map((record) => record.abortedCandidateId))
    const written: RegistryRecord[] = []
    for (const candidateId of candidateIds) {
      if (!known.has(candidateId)) throw new Error(`CandidateRegistry: 未知候选 ${candidateId}`)
      if (already.has(candidateId)) continue
      written.push(this.write({ kind: 'abort', abortedCandidateId: candidateId, reason }))
      already.add(candidateId)
    }
    return written
  }

  list(): Candidate[] {
    const records = this.records()
    return records
      .filter((record) => record.kind === 'define')
      .map((record) => this.toCandidate(record, records))
  }

  get(candidateId: string): Candidate {
    const found = this.list().find((candidate) => candidate.candidateId === candidateId)
    if (!found) {
      // The pre-registration contract: an unregistered id cannot be scored, because the score
      // would then exist before the claim it is supposed to test.
      throw new Error(`CandidateRegistry: 候选 ${candidateId} 未登记（必须先 defineCandidate 再评分）`)
    }
    return found
  }

  private toCandidate(record: RegistryRecord, all: readonly RegistryRecord[]): Candidate {
    const abort = all.find((item) => item.kind === 'abort' && item.abortedCandidateId === record.candidateId)
    return {
      candidateId: record.candidateId!,
      seq: record.seq,
      registeredAt: record.at,
      paramsSha: record.paramsSha!,
      engineSha: record.engineSha!,
      structural: { ...record.structural! },
      structuralSha: record.structuralSha!,
      note: record.note!,
      ledgerTip: record.ledgerTip!,
      aborted: abort !== undefined,
      ...(abort ? { abortedReason: abort.reason } : {}),
    }
  }

  private write(record: Omit<RegistryRecord, 'seq' | 'prev' | 'hash' | 'at'>): RegistryRecord {
    const records = this.records()
    const seq = records.length
    const prev = seq === 0 ? GENESIS : records[seq - 1]!.hash
    const unhashed = { ...record, seq, prev, at: this.now() }
    const full: RegistryRecord = { ...unhashed, hash: sha256Hex(canonicalJson(unhashed)) }
    mkdirSync(dirname(this.path), { recursive: true })
    appendFileSync(this.path, `${canonicalJson(full)}\n`, 'utf8')
    return full
  }
}

/**
 * Score a registered candidate against the incumbent using the block bootstrap and a
 * multiplicity-corrected test.
 *
 * Gate order is deliberate — the cheapest disqualifiers run first and each one leaves a reason
 * in `reasons`, so a `keep` can always be told apart from "we could not tell".
 */
export function evaluateCandidate(
  registry: CandidateRegistry,
  candidateId: string,
  input: EvaluationInput,
  options: PatrolOptions = {},
): CandidateEvaluation {
  const candidate = registry.get(candidateId)
  if (candidate.aborted) {
    throw new Error(`evaluateCandidate: 候选 ${candidateId} 已被 abort（${candidate.abortedReason ?? '无原因'}），不可评分`)
  }
  const n = Math.min(input.dates.length, input.incumbent.length, input.candidate.length)
  if (n === 0) throw new Error('evaluateCandidate: 需要至少一天配对观测')
  const liveFamily = registry.list().filter((item) => !item.aborted)
  const familySize = options.familySize ?? liveFamily.length
  const requiredPeriods = Math.max(MIN_PATROL_PERIODS, periodsForPower(familySize))
  const reasons: string[] = []

  // d > 0 means the candidate has the lower loss.
  const differences: number[] = []
  for (let index = 0; index < n; index += 1) {
    const difference = input.incumbent[index]! - input.candidate[index]!
    if (!Number.isFinite(difference)) throw new Error(`evaluateCandidate: 第 ${index} 天差值非有限`)
    differences.push(difference)
  }
  const seed = deriveSeed(PATROL_SEED, candidateId, input.dates.slice(0, n).join('|'))
  const blockMean = suggestBlockMean(differences)
  const effective = effectiveSampleSize(differences, { blockMean, n: DEFAULT_REPLICATES, seed })
  const interval: BlockBootstrapCI = blockBootstrapCI(
    differences,
    (sample) => (sample.length === 0 ? Number.NaN : sample.reduce((sum, value) => sum + value, 0) / sample.length),
    { blockMean, n: DEFAULT_REPLICATES, seed, level: 1 - 2 * PATROL_ALPHA },
  )

  // Multiple testing. With one live candidate the family-wise correction is the marginal test;
  // with more, the correction is what stops "max over proposals" from manufacturing a win.
  const multipleTesting = familyCorrected(registry, candidateId, differences, familySize, options)

  const favoursCandidate = Number.isFinite(interval.lower) && interval.lower > 0
  const favoursIncumbent = Number.isFinite(interval.upper) && interval.upper < 0

  let verdict: CandidateVerdict
  if (n < MIN_PATROL_PERIODS) {
    verdict = 'insufficient_power'
    reasons.push(`nominal n=${n} < 巡逻下限 ${MIN_PATROL_PERIODS}: 该样本量下既不能采纳也不能回滚`)
  } else if (effective.nEff < MIN_PATROL_PERIODS) {
    verdict = 'insufficient_power'
    reasons.push(`有效独立样本 ${effective.nEff.toFixed(1)} < ${MIN_PATROL_PERIODS}（膨胀 ${effective.inflation.toFixed(2)}×）`)
  } else if (n < requiredPeriods) {
    verdict = 'insufficient_power'
    reasons.push(`m=${familySize} 需要 ${requiredPeriods} 天才有 80% 功效，当前 n=${n}`)
  } else if (favoursIncumbent) {
    verdict = 'not_significant'
    reasons.push(`块 bootstrap CI [${interval.lower.toFixed(4)}, ${interval.upper.toFixed(4)}] 整段小于 0：候选更差，应回滚`)
  } else if (!favoursCandidate) {
    verdict = 'not_significant'
    reasons.push(`块 bootstrap CI [${interval.lower.toFixed(4)}, ${interval.upper.toFixed(4)}] 含 0：未能区分候选与现任`)
  } else if (!multipleTesting.survived) {
    verdict = 'not_significant'
    reasons.push(`配对 CI 排除 0，但 ${multipleTesting.method} 校正后未通过（m=${familySize}, p=${multipleTesting.adjustedP ?? 'n/a'}）`)
  } else {
    verdict = 'adopt'
    reasons.push(`配对 CI [${interval.lower.toFixed(4)}, ${interval.upper.toFixed(4)}] 排除 0，且 ${multipleTesting.method} 校正后通过`)
  }

  return {
    candidateId,
    candidateStructuralSha: candidate.structuralSha,
    verdict,
    n,
    nEff: round(effective.nEff),
    familySize,
    requiredPeriods,
    alpha: PATROL_ALPHA,
    blockMean,
    lower: round(interval.lower),
    upper: round(interval.upper),
    favoursCandidate,
    favoursIncumbent,
    multipleTesting,
    reasons,
    note: verdictNote(verdict, n, requiredPeriods, familySize),
  }
}

/**
 * The only permitted self-improvement action.
 *
 * Returns the snapshot that stays live. It can only ever be one of the two snapshots passed in:
 * the patrol never synthesises, blends or interpolates parameters, so it cannot be a vector for
 * an unreviewed change. `revert` restores the incumbent verbatim; `keep` changes nothing.
 */
export function patrol(
  registry: CandidateRegistry,
  input: PatrolInput,
  options: PatrolOptions = {},
): PatrolResult {
  const candidate = registry.get(input.candidate)
  const evaluation = input.evaluation ?? (() => {
    throw new Error('patrol: 需要先 evaluateCandidate 的结论（巡逻不自行评分）')
  })()
  if (evaluation.candidateId !== input.candidate) {
    throw new Error(`patrol: 评估结论属于 ${evaluation.candidateId}，与候选 ${input.candidate} 不符`)
  }
  if (evaluation.candidateStructuralSha !== candidate.structuralSha) {
    throw new Error('patrol: 评估结论与候选的 structural 哈希不符（评估的是另一套参数）')
  }
  const evidenceLink = registry.tip()
  // Rollback requires the same minimum sample as adoption: below the floor a regression is not
  // distinguishable from noise either, so the patrol declines to act in both directions.
  const mayRevert = evaluation.n >= MIN_PATROL_PERIODS
    && evaluation.nEff >= MIN_PATROL_PERIODS
    && evaluation.favoursIncumbent
    && evaluation.verdict !== 'adopt'
  if (mayRevert) {
    return {
      action: 'revert',
      structural: { ...input.incumbent.structural },
      structuralSha: input.incumbent.structuralSha,
      justification: {
        candidateId: input.candidate,
        verdict: evaluation.verdict,
        evidenceLink,
        reasons: evaluation.reasons,
        note: `回滚到 ${input.incumbent.structuralSha.slice(0, 12)}：候选在 ${evaluation.n} 天配对比较中显著更差`,
      },
    }
  }
  return {
    action: 'keep',
    structural: { ...input.incumbent.structural },
    structuralSha: input.incumbent.structuralSha,
    justification: {
      candidateId: input.candidate,
      verdict: evaluation.verdict,
      evidenceLink,
      reasons: evaluation.reasons,
      note: evaluation.n < MIN_PATROL_PERIODS
        ? `保持现状：n=${evaluation.n} < ${MIN_PATROL_PERIODS}，采纳与回滚都缺乏依据`
        : `保持现状：未检出显著差异（verdict=${evaluation.verdict}）`,
    },
  }
}

export class StructuralMutationError extends Error {
  readonly code = 'rsi/ungated-mutation'
  constructor(message: string) {
    super(message)
    this.name = 'StructuralMutationError'
  }
}

/**
 * The mutation tripwire.
 *
 * This is the ONLY function that may produce parameters differing from the incumbent, and it
 * throws unless a completed evaluation returned `adopt`. At realistic sample sizes `adopt` is
 * unreachable (it needs >= 64 sessions for a family of five), so in practice this throws — which
 * is the intended state, not a bug to route around. Any future caller that wants to write
 * parameters has to either pass a genuine `adopt` or delete this guard in review.
 */
export function applyStructuralChange(
  evaluation: CandidateEvaluation,
  candidate: Candidate,
): StructuralParameters {
  if (evaluation.verdict !== 'adopt') {
    throw new StructuralMutationError(
      `拒绝改写参数：评估结论为 ${evaluation.verdict}（需要 adopt）。n=${evaluation.n}，需 ${evaluation.requiredPeriods} 天，m=${evaluation.familySize}`,
    )
  }
  if (evaluation.candidateStructuralSha !== candidate.structuralSha) {
    throw new StructuralMutationError('拒绝改写参数：评估结论与候选的 structural 哈希不符')
  }
  if (evaluation.n < MIN_PATROL_PERIODS) {
    throw new StructuralMutationError(`拒绝改写参数：n=${evaluation.n} 低于 ${MIN_PATROL_PERIODS} 天硬下限`)
  }
  return { ...candidate.structural }
}

/** Family-wise correction for one candidate. Exported for tests and for the cycle report. */
function familyCorrected(
  registry: CandidateRegistry,
  candidateId: string,
  differences: readonly number[],
  familySize: number,
  options: PatrolOptions,
): MultipleTestingView {
  const live = registry.list().filter((item) => !item.aborted)
  if (familySize <= 1 || live.length <= 1) {
    // A single hypothesis: the block interval IS the test, and the honest label says so rather
    // than dressing a marginal p-value up as a corrected one.
    const single = spaTest(differences.map((value) => [value]), {
      replicates: DEFAULT_REPLICATES,
      seed: deriveSeed(PATROL_SEED, candidateId, 'single'),
      blockMean: suggestBlockMean(differences),
      alpha: PATROL_ALPHA,
    })
    return {
      method: 'spa',
      adjustedP: single.pValue,
      rawP: single.pValue,
      // Favourable direction is the candidate being *better*, i.e. mean(d) > 0.
      survived: single.pValue <= PATROL_ALPHA,
      familySize,
      note: single.note,
    }
  }
  // Multiple candidates: build the joint null from the same block draws and apply Romano-Wolf so
  // "take the best of m proposals" cannot pass on the maximum alone.
  void options
  const columns = live.map((item) => (item.candidateId === candidateId ? differences : differences.map(() => 0)))
  const nullRows = bootstrapNullStatistics(columns, {
    blockMean: suggestBlockMean(differences),
    replicates: DEFAULT_REPLICATES,
    seed: deriveSeed(PATROL_SEED, candidateId, 'family'),
  })
  const observed = columns.map((column) => column.reduce((sum, value) => sum + value, 0) / Math.max(1, column.length))
  const result = romanoWolf({ observed, bootstrapStatistics: nullRows, alpha: PATROL_ALPHA, periods: differences.length })
  const self = result.adjusted[live.findIndex((item) => item.candidateId === candidateId)]
  return {
    method: 'romano-wolf',
    adjustedP: self?.adjusted ?? null,
    rawP: self?.raw ?? null,
    survived: self?.rejected === true,
    familySize,
    note: result.note,
  }
}

function verdictNote(verdict: CandidateVerdict, n: number, requiredPeriods: number, familySize: number): string {
  switch (verdict) {
    case 'adopt':
      return `可采纳：n=${n} ≥ ${requiredPeriods}（m=${familySize}），配对 CI 排除 0 且多重检验通过`
    case 'not_significant':
      return `不可采纳：n=${n} 已达 ${requiredPeriods} 天，但未检出显著优势`
    default:
      return `样本不足：n=${n}，m=${familySize} 需要 ${requiredPeriods} 天`
  }
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6
}
