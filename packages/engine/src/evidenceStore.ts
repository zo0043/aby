import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalJson, sha256Hex } from '@aby/contracts'
import { directionOf, multiclassBrier, UNIFORM_3CLASS_BRIER, type Direction } from './scoring.ts'
import { blockBootstrapCI, effectiveSampleSize, suggestBlockMean, type BlockBootstrapCI, type EffectiveSampleSize } from './blockBootstrap.ts'
import { deriveSeed } from './rng.ts'

/**
 * Append-only, hash-chained ledger of forward predictions and their realised truth.
 *
 * Why a ledger and not a table of numbers: a hit rate is only evidence if it cannot be
 * edited retroactively. Every record carries `prev` (the previous record's hash) and
 * `hash = sha256(canonicalJson(record without hash))`, so {@link EvidenceStore.verifyChain}
 * localises the first tampered line instead of merely saying "something is off".
 *
 * The store never mutates a line. Reconciliation — attaching the realised return, the hit
 * and the Brier score — appends a second record that points at the forecast it settles
 * (`reconciling`). Reads fold the two; the raw chain stays auditable.
 */

/**
 * Documented null-information Brier for a three-class alphabet (uniform p = 1/3). Aliased to
 * the scoring module's constant rather than re-typed, so the baseline the score reports and
 * the reference this ledger compares against can never drift apart.
 */
export const NULL_INFORMATION_BRIER = UNIFORM_3CLASS_BRIER

/**
 * Design floor for the hit-rate test. Below this many reconciled days, `>= 0.75` is the
 * smallest hit rate that a one-sided test can certify, so the honest verdict is
 * `insufficient_power` — never "promising".
 */
export const MIN_DAYS_FOR_POWER = 20
export const POWER_ALPHA = 0.05
/**
 * Pre-specified effect size used for the power statement: to have 80% power against a true
 * hit rate of 0.70 (vs the coin-flip null) a one-sided α=0.05 exact test needs n = 37.
 */
export const POWER_TARGET_HIT_RATE = 0.7
export const DAYS_FOR_80_PERCENT_POWER = 37
/** A per-day forecast whose flat band was not recorded still needs a default. */
const DEFAULT_FLAT_BAND = 0.002
const GENESIS = '0'.repeat(64)

export type Provenance = 'pre_session' | 'post_hoc'
export type EvidenceKind = 'append' | 'reconcile'

export interface EvidenceDraft {
  date: string
  runKey: string
  paramsSha: string
  engineSha: string
  pUp: number
  pDown: number
  pFlat: number
  provenance: Provenance
}

export interface EvidenceRecord extends EvidenceDraft {
  kind: EvidenceKind
  /** 0-based chain position; equals the line index in the ledger file. */
  seq: number
  appendedAt: string
  /** Previous record's hash, or the genesis sentinel for the first record. */
  prev: string
  hash: string
  /** Set on a `reconcile` record: the forecast it settles. */
  reconciling?: { date: string; runKey: string }
  reconciledAt?: string
  realizedReturn?: number
  hit?: boolean
  brier?: number
  crps?: number
}

export interface ReconcileInput {
  date: string
  /** Optional: resolved from the single pending forecast for that date when omitted. */
  runKey?: string
  realizedReturn: number
  provenance?: Provenance
  flatBand?: number
  crps?: number
  reconciledAt?: string
}

export type PowerVerdictName = 'significant' | 'not_significant' | 'insufficient_power'

/**
 * Bootstrap seed for the authoritative verdict. Derived from the settled dates so the same
 * ledger always produces the same interval: a verdict that changed between two reads of an
 * unchanged ledger would be unauditable.
 */
const BLOCK_BOOTSTRAP_SEED = 0x5eed_1ed6
/** Replicates for the ledger verdict — enough that the grid floor (1/2001) is below alpha. */
const BLOCK_BOOTSTRAP_REPLICATES = 2000
/**
 * Effective-independent-observation floor. Below this the interval is too wide for any verdict,
 * so the block verdict reports `insufficient_power` even if the raw interval happens to exclude
 * the null on a lucky draw. This is the guard that stops a thin sample from ever reading as
 * encouraging.
 */
export const MIN_EFFECTIVE_DAYS = MIN_DAYS_FOR_POWER

/**
 * The verdict the loop is allowed to act on.
 *
 * It replaces the iid binomial as the decision input because hit outcomes are serially
 * dependent ({@link blockBootstrap} measures and corrects for it), and because a corrected
 * interval can be wider than the exact binomial's implicit one. The binomial is still computed
 * and reported as {@link EvidenceSummary.power} for reference — but a caller that consults it
 * instead of this is choosing the optimistic number.
 */
export interface BlockBootstrapVerdict {
  /** Discriminator: exactly one verdict per summary is authoritative, and it is this one. */
  authoritative: true
  /** The per-day series bootstrapped (hit indicators, chronological). */
  series: 'hit_indicator'
  n: number
  /** Effective independent observations, capped at n by construction. */
  nEff: number
  inflation: number
  /** Lag-1 autocorrelation of the hit indicator series, as measured. */
  acf1: number
  blockMean: number
  level: number
  observed: number
  lower: number
  upper: number
  /** 0.5: the coin-flip null, matching the binomial's null so the two are comparable. */
  nullValue: number
  excludesNull: boolean
  verdict: PowerVerdictName
  note: string
}

export interface PowerVerdict {
  n: number
  hits: number
  alpha: number
  oneSided: boolean
  /** Null hypothesis hit rate for this test (coin flip). */
  nullHitRate: number
  /** Smallest hit count that clears alpha at this n; null when n = 0. */
  criticalHits: number | null
  /** Design floor: criticalHits / n, i.e. the smallest hit rate this n can certify. */
  minimumDetectableHitRate: number | null
  /** Exact one-sided binomial p-value of the observed hit count. */
  pValue: number | null
  significant: boolean
  /** Power of this design against a true hit rate of {@link POWER_TARGET_HIT_RATE}. */
  achievedPower: number | null
  /** n needed for 80% power at the target hit rate (fixed, documented constant). */
  requiredNFor80PercentPower: number
  verdict: PowerVerdictName
  note: string
}

export interface EvidenceSummary {
  /** Reconciled days: the only days that count as evidence. */
  n: number
  /** Appended forecasts still waiting for their truth. Never counted in `n`. */
  pending: number
  hits: number
  hitRate: number | null
  meanBrier: number | null
  meanCrps: number | null
  /** meanBrier − 2/3; negative means better than a three-class uniform prior. */
  brierVsNull: number | null
  nullInformationBrier: number
  /**
   * REFERENCE ONLY — the exact iid binomial. Assumes independent days, which the measured
   * per-tick dependence contradicts, so this number is **never** the decision input. Read
   * {@link blockBootstrap} instead.
   */
  power: PowerVerdict
  /** AUTHORITATIVE — block-bootstrap verdict that accounts for serial dependence. */
  blockBootstrap: BlockBootstrapVerdict
  /** Convenience alias for `blockBootstrap.verdict`; the single field a gate should branch on. */
  authoritativeVerdict: PowerVerdictName
  chainIntact: boolean
  /** First broken chain index, or null when the chain verifies. */
  brokenAt: number | null
}

/** Exact one-sided binomial tail P(X >= hits) for X ~ Binomial(n, p0) on log scale. */
export function oneSidedBinomialPValue(hits: number, n: number, p0: number): number {
  if (n <= 0) return 1
  if (hits <= 0) return 1
  if (hits > n) return 0
  if (!(p0 > 0 && p0 < 1)) return p0 <= 0 ? (0 as number) : 1
  const logChoose = (a: number, b: number): number => {
    let sum = 0
    for (let index = 1; index <= b; index += 1) sum += Math.log(a - b + index) - Math.log(index)
    return sum
  }
  let tail = 0
  for (let k = hits; k <= n; k += 1) {
    tail += Math.exp(logChoose(n, k) + k * Math.log(p0) + (n - k) * Math.log(1 - p0))
  }
  return Math.min(1, Math.max(0, tail))
}

/** Smallest hit count at which the one-sided test rejects the coin flip at `alpha`. */
export function criticalHits(n: number, p0 = 0.5, alpha = POWER_ALPHA): number | null {
  if (n <= 0) return null
  for (let hits = 0; hits <= n; hits += 1) {
    if (oneSidedBinomialPValue(hits, n, p0) <= alpha) return hits
  }
  return null
}

function powerAt(critical: number | null, n: number, trueRate: number): number | null {
  if (critical === null || n <= 0) return null
  return oneSidedBinomialPValue(critical, n, trueRate)
}

/**
 * The power verdict for a hit count. This is deliberately blunt: at n = 23 a one-sided
 * α=.05 test needs >= 16 hits, and its power against a true 0.70 is only 0.62, so a
 * non-significant result is reported as `insufficient_power` rather than as evidence that
 * the model has no skill. Significance is never manufactured from a small sample.
 */
export function powerVerdict(n: number, hits: number): PowerVerdict {
  const nullHitRate = 0.5
  const critical = criticalHits(n, nullHitRate)
  const pValue = n <= 0 ? null : oneSidedBinomialPValue(hits, n, nullHitRate)
  const significant = pValue !== null && pValue <= POWER_ALPHA
  const achievedPower = powerAt(critical, n, POWER_TARGET_HIT_RATE)
  const minimumDetectableHitRate = critical === null ? null : critical / n
  let verdict: PowerVerdictName
  if (n < MIN_DAYS_FOR_POWER) {
    verdict = 'insufficient_power'
  } else if (significant) {
    verdict = 'significant'
  } else if (achievedPower !== null && achievedPower < 0.8) {
    verdict = 'insufficient_power'
  } else {
    verdict = 'not_significant'
  }
  const note = n < MIN_DAYS_FOR_POWER
    ? `n=${n} 低于设计下限 ${MIN_DAYS_FOR_POWER}：该样本量下最小可判定命中率为 ${(minimumDetectableHitRate ?? 1).toFixed(3)}，不足以给出任何结论`
    : significant
      ? `n=${n} 命中 ${hits}，单侧 α=${POWER_ALPHA} 下通过（临界 ${critical}），p=${(pValue ?? 1).toFixed(4)}`
      : achievedPower !== null && achievedPower < 0.8
        ? `n=${n} 命中 ${hits} 未通过（临界 ${critical}，p=${(pValue ?? 1).toFixed(4)}），但该设计对真实命中率 ${POWER_TARGET_HIT_RATE} 的功效仅 ${achievedPower.toFixed(2)}：不显著只是样本不足，不能当作「无能力」的证据`
        : `n=${n} 命中 ${hits} 未通过（临界 ${critical}，p=${(pValue ?? 1).toFixed(4)}），功效 ${(achievedPower ?? 0).toFixed(2)}：可判定为无显著优势`
  return {
    n,
    hits,
    alpha: POWER_ALPHA,
    oneSided: true,
    nullHitRate,
    criticalHits: critical,
    minimumDetectableHitRate,
    pValue,
    significant,
    achievedPower,
    requiredNFor80PercentPower: DAYS_FOR_80_PERCENT_POWER,
    verdict,
    note,
  }
}

export interface EvidenceStoreOptions {
  /** Genesis sentinel for the first record; overridable for cross-ledger mirrors. */
  genesis?: string
  /** Clock injection, so tests are deterministic. */
  now?: () => string
}

export class EvidenceStore {
  private readonly path: string
  private readonly genesis: string
  private readonly now: () => string

  constructor(path: string, options: EvidenceStoreOptions = {}) {
    if (!path) throw new Error('EvidenceStore: a ledger path is required')
    this.path = path
    this.genesis = options.genesis ?? GENESIS
    this.now = options.now ?? (() => new Date().toISOString())
  }

  private readLines(): string[] {
    if (!existsSync(this.path)) return []
    return readFileSync(this.path, 'utf8').split('\n').filter((line) => line.trim().length > 0)
  }

  /**
   * Raw ledger, chain order. Reconciliation records are included. Strict: a line that is not
   * valid JSON throws, because writing on top of a corrupt ledger would fork the chain.
   * `verifyChain` is the tolerant reader and reports where it broke.
   */
  list(): EvidenceRecord[] {
    return this.readLines().map((line, index) => {
      try {
        return JSON.parse(line) as EvidenceRecord
      } catch {
        throw new Error(`EvidenceStore: 第 ${index} 行不是合法 JSON（账本被破坏）`)
      }
    })
  }

  /** Tolerant read: unparseable lines are skipped so a broken ledger can still be reported. */
  private parseable(): { records: EvidenceRecord[]; brokenAt: number | null } {
    const records: EvidenceRecord[] = []
    let brokenAt: number | null = null
    this.readLines().forEach((line, index) => {
      if (brokenAt !== null) return
      try {
        records.push(JSON.parse(line) as EvidenceRecord)
      } catch {
        brokenAt = index
      }
    })
    return { records, brokenAt }
  }

  /** Append one forward prediction. Duplicate (date, runKey) forecasts are rejected. */
  append(draft: EvidenceDraft): EvidenceRecord {
    validateDraft(draft)
    const records = this.list()
    const duplicate = records.find((record) =>
      record.kind === 'append' && record.date === draft.date && record.runKey === draft.runKey)
    if (duplicate) {
      throw new Error(`EvidenceStore: ${draft.date}/${draft.runKey} 已存在（append-only，请用 reconcile 结算）`)
    }
    return this.write({
      kind: 'append',
      date: draft.date,
      runKey: draft.runKey,
      paramsSha: draft.paramsSha,
      engineSha: draft.engineSha,
      pUp: draft.pUp,
      pDown: draft.pDown,
      pFlat: draft.pFlat,
      provenance: draft.provenance,
    }, records)
  }

  /**
   * Settle a forecast with its realised truth by appending a reconcile record. The net
   * position never mutates the forecast, so the ledger still shows what was claimed before
   * the outcome was known.
   */
  reconcile(input: ReconcileInput): EvidenceRecord {
    if (!Number.isFinite(input.realizedReturn)) {
      throw new Error('EvidenceStore: reconcile 需要有限的 realizedReturn')
    }
    const records = this.list()
    const pending = records.filter((record) =>
      record.kind === 'append'
      && record.date === input.date
      && (input.runKey === undefined || record.runKey === input.runKey))
    if (pending.length === 0) {
      throw new Error(`EvidenceStore: 找不到待结算的预测 ${input.date}/${input.runKey ?? '(任意 runKey)'}`)
    }
    // One forecast per day is the normal case, so the runKey is optional — but an
    // ambiguous day must be named explicitly rather than settling an arbitrary forecast.
    if (pending.length > 1) {
      throw new Error(`EvidenceStore: ${input.date} 有 ${pending.length} 条预测，结算时必须显式给定 runKey`)
    }
    const base = pending[0]!
    const runKey = base.runKey
    const settled = new Set(records
      .filter((record) => record.kind === 'reconcile' && record.reconciling)
      .map((record) => record.reconciling!.runKey))
    if (settled.has(runKey)) {
      throw new Error(`EvidenceStore: ${input.date}/${runKey} 已结算，append-only 账本不接受二次结算`)
    }
    const flatBand = input.flatBand ?? DEFAULT_FLAT_BAND
    const truth: Direction = directionOf(input.realizedReturn, flatBand)
    const probabilities = { up: base.pUp, down: base.pDown, flat: base.pFlat }
    const record: Omit<EvidenceRecord, 'seq' | 'prev' | 'hash' | 'appendedAt'> = {
      kind: 'reconcile',
      date: input.date,
      runKey,
      paramsSha: base.paramsSha,
      engineSha: base.engineSha,
      pUp: base.pUp,
      pDown: base.pDown,
      pFlat: base.pFlat,
      provenance: input.provenance ?? base.provenance,
      reconciling: { date: input.date, runKey },
      reconciledAt: input.reconciledAt ?? this.now(),
      realizedReturn: input.realizedReturn,
      hit: topDirection(probabilities) === truth,
      brier: multiclassBrier(probabilities, truth),
      ...(input.crps !== undefined ? { crps: input.crps } : {}),
    }
    return this.write(record, records)
  }

  /**
   * First broken chain index, or null when the chain verifies end to end. A line that is not
   * valid JSON, a wrong `prev`, a wrong `seq` and a body that does not hash back to its own
   * `hash` all count as a break at that index — the caller gets a location, not a boolean.
   */
  verifyChain(): number | null {
    const { records, brokenAt } = this.parseable()
    if (brokenAt !== null) return brokenAt
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]!
      const expectedPrev = index === 0 ? this.genesis : records[index - 1]!.hash
      if (record.prev !== expectedPrev) return index
      if (record.seq !== index) return index
      const { hash, ...rest } = record
      if (hash !== hashOf(rest)) return index
    }
    return null
  }

  /**
   * Folds the chain into evidence: only reconciled days count towards `n`. Every number
   * carries its sample size and a power verdict — an n=23 ledger reports
   * `insufficient_power`, not a hit rate presented as skill.
   */
  summarize(): EvidenceSummary {
    const records = this.parseable().records
    const brokenAt = this.verifyChain()
    const reconciles = new Map<string, EvidenceRecord>()
    for (const record of records) {
      if (record.kind !== 'reconcile' || !record.reconciling) continue
      reconciles.set(keyOf(record.reconciling.date, record.reconciling.runKey), record)
    }
    const bases = records.filter((record) => record.kind === 'append')
    const settled = bases
      .map((base) => reconciles.get(keyOf(base.date, base.runKey)))
      .filter((record): record is EvidenceRecord => record !== undefined)
    const n = settled.length
    const pending = bases.length - n
    const hits = settled.filter((record) => record.hit === true).length
    const brierValues = settled.map((record) => record.brier).filter((value): value is number => typeof value === 'number')
    const crpsValues = settled.map((record) => record.crps).filter((value): value is number => typeof value === 'number')
    const meanBrier = brierValues.length > 0 ? brierValues.reduce((sum, value) => sum + value, 0) / brierValues.length : null
    const blockBootstrap = summarizeWithBlockBootstrap(settled)
    return {
      n,
      pending,
      hits,
      hitRate: n > 0 ? hits / n : null,
      meanBrier,
      meanCrps: crpsValues.length > 0 ? crpsValues.reduce((sum, value) => sum + value, 0) / crpsValues.length : null,
      brierVsNull: meanBrier === null ? null : meanBrier - NULL_INFORMATION_BRIER,
      nullInformationBrier: NULL_INFORMATION_BRIER,
      power: powerVerdict(n, hits),
      blockBootstrap,
      authoritativeVerdict: blockBootstrap.verdict,
      chainIntact: brokenAt === null,
      brokenAt,
    }
  }

  private write(record: Omit<EvidenceRecord, 'seq' | 'prev' | 'hash' | 'appendedAt'>, records: EvidenceRecord[]): EvidenceRecord {
    // A single-writer append: one canonical line per record, never a rewrite.
    const seq = records.length
    const prev = seq === 0 ? this.genesis : records[seq - 1]!.hash
    const unhashed = { ...record, seq, prev, appendedAt: this.now() }
    const full: EvidenceRecord = { ...unhashed, hash: hashOf(unhashed) }
    mkdirSync(dirname(this.path), { recursive: true })
    appendFileSync(this.path, `${canonicalJson(full)}\n`, 'utf8')
    return full
  }
}

function keyOf(date: string, runKey: string): string {
  return `${date}\u0000${runKey}`
}

/**
 * Block-bootstrap verdict over the chronological hit-indicator series.
 *
 * Two corrections relative to the exact binomial, both of which can only widen the interval
 * or lower the effective sample — never the reverse:
 *   1. Blocks: adjacent days are resampled together at the dependence-adjusted block length,
 *      so a run of same-direction days is not counted as independent evidence.
 *   2. Effective n: {@link effectiveSampleSize} caps nEff at the nominal n, so a negatively
 *      autocorrelated sample cannot buy extra credit from a 23-point rho estimate.
 *
 * The verdict is deliberately blunt about the floor: below {@link MIN_EFFECTIVE_DAYS}
 * effective observations it is `insufficient_power` even when the interval excludes the null.
 */
export function summarizeWithBlockBootstrap(settled: EvidenceRecord[]): BlockBootstrapVerdict {
  // Chronological order matters: autocorrelation is undefined on an unordered set.
  const ordered = [...settled].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const series = ordered.map((record) => (record.hit === true ? 1 : 0))
  const n = series.length
  const level = 0.95
  const nullValue = 0.5
  if (n === 0) {
    return {
      authoritative: true,
      series: 'hit_indicator',
      n: 0,
      nEff: 0,
      inflation: 1,
      acf1: 0,
      blockMean: 1,
      level,
      observed: Number.NaN,
      lower: Number.NaN,
      upper: Number.NaN,
      nullValue,
      excludesNull: false,
      verdict: 'insufficient_power',
      note: '账本无已结算日：没有任何证据，verdict 只能是不足',
    }
  }
  const seed = deriveSeed(BLOCK_BOOTSTRAP_SEED, ...ordered.map((record) => `${record.date}:${record.hit === true ? 1 : 0}`))
  const blockMean = suggestBlockMean(series)
  const effective = effectiveSampleSize(series, { blockMean, n: BLOCK_BOOTSTRAP_REPLICATES, seed })
  const interval: BlockBootstrapCI = blockBootstrapCI(
    series,
    (sample) => (sample.length === 0 ? Number.NaN : sample.reduce((sum, value) => sum + value, 0) / sample.length),
    { blockMean, n: BLOCK_BOOTSTRAP_REPLICATES, seed, level },
  )
  const excludesNull = Number.isFinite(interval.lower) && interval.lower > nullValue
  const nEff = effective.nEff
  // Power of the *effective* design, so a shrunken nEff is reflected in the verdict.
  const effectivePower = powerVerdict(Math.round(nEff), Math.round(nEff * interval.statistic)).achievedPower

  let verdict: PowerVerdictName
  let note: string
  if (nEff < MIN_EFFECTIVE_DAYS) {
    verdict = 'insufficient_power'
    note = `有效独立样本 ${nEff.toFixed(1)}（名义 n=${n}，膨胀 ${effective.inflation.toFixed(2)}×，AC1=${effective.acf[0]?.toFixed(3) ?? '0'}）低于下限 ${MIN_EFFECTIVE_DAYS}：该样本量不足以支撑任何结论`
  } else if (excludesNull) {
    verdict = 'significant'
    note = `块 bootstrap 95% CI [${interval.lower.toFixed(3)}, ${interval.upper.toFixed(3)}] 排除 ${nullValue}（有效 n=${nEff.toFixed(1)}/${n}）`
  } else if (effectivePower === null || effectivePower < 0.8) {
    verdict = 'insufficient_power'
    note = `块 bootstrap 95% CI [${interval.lower.toFixed(3)}, ${interval.upper.toFixed(3)}] 含 ${nullValue}，且该有效样本量的功效 ${(effectivePower ?? 0).toFixed(2)} < 0.8：不显著只是样本不足，不是「无能力」的证据`
  } else {
    verdict = 'not_significant'
    note = `块 bootstrap 95% CI [${interval.lower.toFixed(3)}, ${interval.upper.toFixed(3)}] 含 ${nullValue}，功效 ${(effectivePower ?? 0).toFixed(2)}：可判定为无显著优势`
  }

  return {
    authoritative: true,
    series: 'hit_indicator',
    n,
    nEff: round(nEff),
    inflation: effective.inflation,
    acf1: effective.acf[0] ?? 0,
    blockMean,
    level,
    observed: round(interval.statistic),
    lower: round(interval.lower),
    upper: round(interval.upper),
    nullValue,
    excludesNull,
    verdict,
    note,
  }
}

function hashOf(record: Record<string, unknown> | Omit<EvidenceRecord, 'hash'>): string {
  return sha256Hex(canonicalJson(record))
}

function topDirection(probabilities: Record<Direction, number>): Direction {
  return (['up', 'down', 'flat'] as Direction[]).sort((a, b) => probabilities[b] - probabilities[a])[0]!
}

function validateDraft(draft: EvidenceDraft): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date ?? '')) throw new Error(`EvidenceStore: 非法日期 ${String(draft.date)}`)
  if (!draft.runKey) throw new Error('EvidenceStore: runKey 不能为空')
  if (!draft.paramsSha) throw new Error('EvidenceStore: paramsSha 不能为空')
  if (!draft.engineSha) throw new Error('EvidenceStore: engineSha 不能为空')
  if (draft.provenance !== 'pre_session' && draft.provenance !== 'post_hoc') {
    throw new Error(`EvidenceStore: 非法 provenance ${String(draft.provenance)}`)
  }
  const probabilities = [draft.pUp, draft.pDown, draft.pFlat]
  if (!probabilities.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) {
    throw new Error('EvidenceStore: 概率必须落在 [0,1] 且有限')
  }
  const total = probabilities.reduce((sum, value) => sum + value, 0)
  if (Math.abs(total - 1) > 1e-6) throw new Error(`EvidenceStore: 概率之和必须为 1（实际 ${total}）`)
}
/** Six-decimal rounding, matching the precision the rest of the ledger reports. */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6
}
