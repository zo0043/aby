/**
 * Pre-open forecast freeze store (P1-4) + T1.3 reconciliation.
 *
 * The pre-open prediction (generated before the session from T-1 data plus
 * pre-open news) is the reference point for the retrospective comparison, so
 * the FIRST version is immutable: later runs for the same day write new files
 * keyed by runId and never overwrite the original. Without this, a re-run
 * would silently replace the evidence the review mode compares against.
 *
 * T1.3 adds the other half of the loop: {@link ForecastStore.reconcile} settles
 * a frozen forecast against the realised outcome. The frozen payload is never
 * rewritten — reconciliation is written to a SIDECAR file
 * (`<date>/reconciliation.json`) keyed by `forecastId`. That keeps the
 * "immutable evidence" invariant intact while still recording "what the
 * forecast claimed, and what actually happened".
 *
 * T1.4 adds PROVENANCE. A forecast frozen before the session is `pre_session`
 * (its information set genuinely excludes the day); anything computed after
 * the session from a completed run is `post_hoc` and must be excluded from
 * evidence scoring — see {@link isScorable}. The audit found 3 of 4 stored
 * `preopen-forecast.json` were written at 19:43-22:15 Shanghai, i.e. after the
 * close, while still being labelled pre-open. A record without provenance
 * predates this field and is therefore `unmarked`: honest code treats it as
 * not-scorable rather than assuming the good case.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sha256Hex } from '@aby/contracts'
import type { ForecastSnapshot } from '@aby/contracts'

/**
 * When a forecast's information set was closed relative to the session it is
 * asked to predict.
 *
 * - `pre_session`  — frozen before `PRE_SESSION_CUTOFF` on the replay date. The
 *                    only kind that may enter an evidence ledger.
 * - `post_hoc`     — frozen after the session (typically from a completed
 *                    replay run). Its "forecast" already contains the answer.
 * - `unmarked`     — written before provenance existed. Treated as
 *                    not-scorable, never silently promoted to `pre_session`.
 */
export type ForecastProvenance = 'pre_session' | 'post_hoc' | 'unmarked'

/** Local (Asia/Shanghai) wall-clock deadline for a genuine pre-session freeze. */
export const PRE_SESSION_CUTOFF = '09:15'

/** Shared capability status: no trusted, cutoff-bound input capture is wired yet. */
export const FORWARD_EVIDENCE_UNAVAILABLE = Object.freeze({
  available: false,
  reason: 'trusted-preopen-capture-unavailable',
} as const)

/** True only for a forecast that could not have seen the session it predicts. */
export function isScorable(provenance: ForecastProvenance): boolean {
  return provenance === 'pre_session'
}

/** Shanghai offset in ms. Fixed: mainland China has observed no DST since 1991. */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

/** `YYYY-MM-DD` and `HH:MM` on the +08 wall clock for an instant. */
export function shanghaiClock(at: Date): { date: string; time: string } {
  const local = new Date(at.getTime() + SHANGHAI_OFFSET_MS).toISOString()
  return { date: local.slice(0, 10), time: local.slice(11, 16) }
}

/**
 * Classify a freeze instant against the day it claims to predict.
 *
 * Pre-session requires BOTH: the local date equals the replay date, and the
 * local time is strictly before the cut-off. A freeze on an earlier date (a
 * true forward forecast) is also pre-session; a freeze on a later date is
 * emphatically not. `unmarked` only exists for records that never recorded a
 * timestamp at all — see {@link provenanceOfRecord}.
 */
export function resolveProvenance(input: {
  frozenAt: string
  replayDate: string
  cutoff?: string
}): ForecastProvenance {
  const frozen = new Date(input.frozenAt)
  if (!Number.isFinite(frozen.getTime())) return 'unmarked'
  const clock = shanghaiClock(frozen)
  const cutoff = input.cutoff ?? PRE_SESSION_CUTOFF
  if (clock.date < input.replayDate) return 'pre_session'
  if (clock.date > input.replayDate) return 'post_hoc'
  return clock.time < cutoff ? 'pre_session' : 'post_hoc'
}

export interface FrozenForecast {
  forecastId: string
  runId: string
  /** Absent on legacy artifacts whose branch identity is not known. */
  branchId?: string
  /** Distinguishes separate forks with the same branch label after restart. */
  branchRevision?: string
  date: TradingDay
  frozenAt: string
  /** sha256 of the payload at freeze time — detects any post-hoc edit. */
  contentHash: string
  /** T1.4: recorded at freeze time; absent on records written before this field. */
  provenance?: ForecastProvenance
  payload: Record<string, unknown>
}

/**
 * T1.3: the settled outcome for one frozen forecast. Kept in a sidecar so the
 * canonical forecast bytes stay byte-identical to what was frozen.
 */
export interface Reconciliation {
  forecastId: string
  date: TradingDay
  runId: string
  /** Provenance as recomputed from the frozen instant, not as claimed later. */
  provenance: ForecastProvenance
  reconciledAt: string
  /** Sealed close / prior close − 1 from the snapshot. */
  realizedReturn: number
  /** The day's direction under the engine's flat band. */
  realizedDirection: 'up' | 'down' | 'flat'
  /** Top-probability direction equals the realised direction. */
  hit: boolean
  /** Three-class Brier of the frozen probabilities against the realised direction. */
  brier: number
  /** Realised return minus the frozen p50, when the payload carried quantiles. */
  magnitudeError: number | null
  crps: number | null
  flatBand: number
  /** sha256 of the frozen payload this reconciliation settles — refuses drift. */
  frozenContentHash: string
}

export interface ReconcileInput {
  forecastId: string
  realizedReturn: number
  flatBand: number
  crps?: number | null
  now?: () => Date
}

type TradingDay = string
type ArtifactKind = 'preopen-forecast' | 'belief-curve'
const BASELINE = 'baseline'

/** DS-2: a frozen belief trajectory (canonical baseline first). */
export interface BeliefCurveRecord {
  runId: string
  /** Absent on legacy artifacts whose branch identity is not known. */
  branchId?: string
  /** Distinguishes separate forks with the same branch label after restart. */
  branchRevision?: string
  date: TradingDay
  frozenAt: string
  contentHash: string
  snapshots: ForecastSnapshot[]
}

function directionOf(value: number, flatBand: number): 'up' | 'down' | 'flat' {
  if (!Number.isFinite(value)) return 'flat'
  if (value > flatBand) return 'up'
  if (value < -flatBand) return 'down'
  return 'flat'
}

/** Multiclass Brier over the three-class alphabet. Mirrors the engine's scoring. */
function multiclassBrier(probabilities: Record<'up' | 'down' | 'flat', number>, truth: 'up' | 'down' | 'flat'): number {
  return (['up', 'down', 'flat'] as const)
    .reduce((sum, label) => sum + (probabilities[label] - (label === truth ? 1 : 0)) ** 2, 0)
}

function topDirection(probabilities: Record<'up' | 'down' | 'flat', number>): 'up' | 'down' | 'flat' {
  return (['up', 'down', 'flat'] as Array<'up' | 'down' | 'flat'>)
    .sort((a, b) => probabilities[b] - probabilities[a])[0]!
}

export class ForecastStore {
  private readonly root: string
  private readonly cutoff: string

  constructor(root: string, options: { cutoff?: string } = {}) {
    this.root = resolve(root)
    this.cutoff = options.cutoff ?? PRE_SESSION_CUTOFF
  }

  private dirFor(date: TradingDay): string {
    return join(this.root, date)
  }

  /** The canonical path is preopen-forecast.json WITHOUT a runId suffix. */
  private firstPathFor(date: TradingDay): string {
    return join(this.dirFor(date), 'preopen-forecast.json')
  }

  private artifactPaths(kind: ArtifactKind, date: TradingDay, runId: string, branchId: string, branchRevision?: string): string[] {
    const dir = this.dirFor(date)
    const scoped = join(dir, `${kind}.v2-${sha256Hex(JSON.stringify([runId, branchId, branchRevision]))}.json`)
    if (branchId !== BASELINE) return [scoped]
    const canonical = join(dir, `${kind}.json`)
    const legacyRunPath = /^[A-Za-z0-9._-]+$/.test(runId) ? [join(dir, `${kind}.${runId}.json`)] : []
    return [canonical, ...legacyRunPath, scoped]
  }

  private readArtifact<R extends { date: TradingDay; runId: string; branchId?: string; branchRevision?: string }>(
    paths: string[],
    read: (path: string) => R | undefined,
    date: TradingDay,
    runId: string,
    branchId?: string,
    branchRevision?: string,
  ): R | undefined {
    for (const path of paths) {
      const record = read(path)
      if (record?.date === date && record.runId === runId && record.branchId === branchId && record.branchRevision === branchRevision) return record
    }
    return undefined
  }

  private writeArtifact(kind: ArtifactKind, date: TradingDay, runId: string, branchId: string, branchRevision: string | undefined, record: unknown): void {
    const path = this.artifactPaths(kind, date, runId, branchId, branchRevision).find((candidate) => !existsSync(candidate))
    if (!path) throw new Error(`freeze: 文件已存在，拒绝覆盖 (${date}/${runId}/${branchId})`)
    mkdirSync(this.dirFor(date), { recursive: true })
    writeFileSync(path, JSON.stringify(record, null, 1) + '\n', { encoding: 'utf-8', flag: 'wx' })
  }

  /** T1.3: sidecar holding settlements. Never inside the forecast file itself. */
  private reconciliationPathFor(date: TradingDay): string {
    return join(this.dirFor(date), 'reconciliation.json')
  }

  private readVerified(path: string): FrozenForecast | undefined {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as FrozenForecast
      if (!parsed?.payload || !parsed.frozenAt || sha256Hex(JSON.stringify(parsed.payload)) !== parsed.contentHash) return undefined
      return this.withResolvedProvenance(parsed)
    } catch {
      return undefined
    }
  }

  /**
   * A record written before T1.4 carries no provenance field. Resolve it from
   * the frozen instant so old artifacts are classified honestly rather than
   * assumed pre-session. An unparseable instant becomes `unmarked`.
   */
  private withResolvedProvenance(record: FrozenForecast): FrozenForecast {
    const derived = resolveProvenance({ frozenAt: record.frozenAt, replayDate: record.date, cutoff: this.cutoff })
    // A stored tag is authoritative (it was written by the freezer); otherwise derive.
    return { ...record, provenance: record.provenance ?? derived }
  }

  /**
   * Freeze one run/branch exactly once. Only a baseline can occupy the day's
   * canonical slot; a legacy file is archive material, not a cache hit.
   */
  freeze(
    date: TradingDay,
    runId: string,
    payload: Record<string, unknown>,
    options: { provenance?: ForecastProvenance; now?: () => Date; branchId?: string; branchRevision?: string } = {},
  ): FrozenForecast {
    const branchId = options.branchId ?? BASELINE
    const { branchRevision } = options
    const existing = this.forecast(date, runId, branchId, branchRevision)
    if (existing) return existing
    const contentHash = sha256Hex(JSON.stringify(payload))
    const frozenAt = (options.now ?? (() => new Date()))().toISOString()
    const provenance = options.provenance ?? resolveProvenance({ frozenAt, replayDate: date, cutoff: this.cutoff })
    const record: FrozenForecast = {
      forecastId: `fc-${date}-${sha256Hex(JSON.stringify([date, runId, branchId, branchRevision])).slice(0, 12)}`,
      runId,
      branchId,
      ...(branchRevision === undefined ? {} : { branchRevision }),
      date,
      frozenAt,
      contentHash,
      provenance,
      payload,
    }
    this.writeArtifact('preopen-forecast', date, runId, branchId, branchRevision, record)
    return record
  }

  /** A frozen forecast with explicit branch identity, not a legacy archive lookup. */
  forecast(date: TradingDay, runId: string, branchId = BASELINE, branchRevision?: string): FrozenForecast | undefined {
    const paths = this.artifactPaths('preopen-forecast', date, runId, branchId, branchRevision)
    return this.readArtifact(paths, (path) => this.readVerified(path), date, runId, branchId, branchRevision)
  }

  /** The canonical (first-frozen) forecast for a day, or undefined. */
  first(date: TradingDay): FrozenForecast | undefined {
    const path = this.firstPathFor(date)
    if (!existsSync(path)) return undefined
    return this.readVerified(path)
  }

  /**
   * T1.3: settle a frozen forecast against its outcome.
   *
   * Refuses to run when the frozen payload changed underneath it (contentHash
   * mismatch), so a settlement can never be attached to a different forecast
   * than the one that was frozen. Idempotent: an unchanged re-reconcile returns
   * the stored record; a changed one is refused rather than silently rewritten.
   */
  reconcile(date: TradingDay, input: ReconcileInput): Reconciliation {
    const target = this.first(date)
    if (!target) throw new Error(`reconcile: ${date} 没有已冻结的预测（先 freeze）`)
    if (input.forecastId !== target.forecastId) {
      throw new Error(`reconcile: forecastId 不匹配（${input.forecastId} ≠ ${target.forecastId}）`)
    }
    if (!Number.isFinite(input.realizedReturn)) {
      throw new Error('reconcile: realizedReturn 必须是有限数')
    }
    const existing = this.readReconciliation(date)
    if (existing) {
      const sameSettlement = existing.frozenContentHash === target.contentHash
        && existing.realizedReturn === input.realizedReturn
      if (sameSettlement) return existing
      throw new Error(`reconcile: ${date} 已结算且结果不同（冻结载荷或真值已变），拒绝覆盖`)
    }
    const model = target.payload.model as { pUp?: number; pDown?: number; pFlat?: number; quantiles?: { p50?: number } } | undefined
    if (!model || ![model.pUp, model.pDown, model.pFlat].every((value) => typeof value === 'number')) {
      throw new Error(`reconcile: ${date} 的冻结载荷缺少 pUp/pDown/pFlat，无法评分`)
    }
    const probabilities = { up: model.pUp!, down: model.pDown!, flat: model.pFlat! }
    const realizedDirection = directionOf(input.realizedReturn, input.flatBand)
    const p50 = model.quantiles?.p50
    const record: Reconciliation = {
      forecastId: target.forecastId,
      date,
      runId: target.runId,
      provenance: target.provenance ?? 'unmarked',
      reconciledAt: (input.now ?? (() => new Date()))().toISOString(),
      realizedReturn: input.realizedReturn,
      realizedDirection,
      hit: topDirection(probabilities) === realizedDirection,
      brier: multiclassBrier(probabilities, realizedDirection),
      magnitudeError: typeof p50 === 'number' ? input.realizedReturn - p50 : null,
      crps: input.crps ?? null,
      flatBand: input.flatBand,
      frozenContentHash: target.contentHash,
    }
    // Atomic write: a torn sidecar would be indistinguishable from "never settled".
    const path = this.reconciliationPathFor(date)
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(record, null, 1) + '\n', 'utf-8')
    renameSync(tmp, path)
    return record
  }

  /** The stored settlement for a day, or undefined when not yet reconciled. */
  readReconciliation(date: TradingDay): Reconciliation | undefined {
    const path = this.reconciliationPathFor(date)
    if (!existsSync(path)) return undefined
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as Reconciliation
    } catch {
      return undefined
    }
  }

  /** Days that have a frozen forecast but no settlement yet. */
  unreconciledDates(): TradingDay[] {
    if (!existsSync(this.root)) return []
    return readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .filter((date) => this.first(date) !== undefined && this.readReconciliation(date) === undefined)
  }

  /** DS-2: freeze a belief-curve snapshot list for one run/branch. */
  freezeBeliefCurve(date: TradingDay, runId: string, snapshots: ForecastSnapshot[], branchId = BASELINE, branchRevision?: string): BeliefCurveRecord {
    const cached = this.beliefCurve(date, runId, branchId, branchRevision)
    if (cached) return cached
    const record: BeliefCurveRecord = {
      runId,
      branchId,
      ...(branchRevision === undefined ? {} : { branchRevision }),
      date,
      frozenAt: new Date().toISOString(),
      contentHash: sha256Hex(JSON.stringify(snapshots)),
      snapshots,
    }
    this.writeArtifact('belief-curve', date, runId, branchId, branchRevision, record)
    return record
  }

  /** With an explicit branch, legacy archives never count as a cache hit. */
  beliefCurve(date: TradingDay, runId: string, branchId?: string, branchRevision?: string): BeliefCurveRecord | undefined {
    const paths = this.artifactPaths('belief-curve', date, runId, branchId ?? BASELINE, branchRevision)
    const read = (path: string): BeliefCurveRecord | undefined => {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf-8')) as BeliefCurveRecord
        return Array.isArray(parsed?.snapshots) && sha256Hex(JSON.stringify(parsed.snapshots)) === parsed.contentHash ? parsed : undefined
      } catch {
        return undefined
      }
    }
    return this.readArtifact(paths, read, date, runId, branchId ?? BASELINE, branchRevision)
      ?? (branchId === undefined && branchRevision === undefined ? this.readArtifact(paths, read, date, runId) : undefined)
  }

  /** Baseline and legacy forecasts for a day, canonical first. */
  list(date: TradingDay): FrozenForecast[] {
    const dir = this.dirFor(date)
    if (!existsSync(dir)) return []
    const out: FrozenForecast[] = []
    const canonical = this.firstPathFor(date)
    if (existsSync(canonical)) {
      const record = this.readVerified(canonical)
      if (record && (record.branchId === undefined || record.branchId === BASELINE)) out.push(record)
    }
    const suffixed = readdirSync(dir)
      .filter((name) => name.startsWith('preopen-forecast.') && name.endsWith('.json'))
      .sort()
    for (const name of suffixed) {
      const runId = name.slice('preopen-forecast.'.length, -'.json'.length)
      if (!runId || !/^[A-Za-z0-9._-]+$/.test(runId)) continue
      const record = this.readVerified(join(dir, name))
      if (record && (record.branchId === undefined || record.branchId === BASELINE)) out.push(record)
    }
    return out
  }
}
