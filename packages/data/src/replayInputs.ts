import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SnapshotBundle, SnapshotManifest, TradingDay } from '@aby/contracts'

const DAY_MS = 86_400_000
const SYMBOL = '510300'
const CALENDAR = 'baseline/calendar.jsonl'
const DAILY = 'baseline/daily.jsonl'

export interface ReplayInputs {
  /** Proven SSE sessions between the first and last supplied replay dates. */
  calendar: TradingDay[]
  /** Return [] when the requested span is unproved. By default also verify coverage back to the first archive's baseline. */
  calendarFor(dates: readonly TradingDay[], includeBaseline?: boolean): TradingDay[]
  historyFor(bundle: SnapshotBundle): { historyReturns: number[]; priorReturn?: number }
}

interface DailyObservation {
  day: number
  close: number
  available: number
}

interface ArchiveInputs {
  day: number
  baselineDay: number
  calendar: Map<number, boolean | null>
  daily: DailyObservation[]
}

function civilDay(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN
  const day = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value ? day : NaN
}

function isoDay(day: number): TradingDay {
  return new Date(day).toISOString().slice(0, 10)
}

function instant(value: unknown): number {
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    && Number.isFinite(civilDay(value.slice(0, 10)))
    ? Date.parse(value) : NaN
}

/** Read only the fixed baseline artifacts, and parse the exact bytes that were checked. */
function verifiedRows(dir: string, manifest: SnapshotManifest, path: typeof DAILY | typeof CALENDAR): Array<Record<string, unknown>> {
  try {
    const entries = manifest.files.filter((entry) => entry.path === path)
    const entry = entries[0]
    if (entries.length !== 1 || !entry || entry.format !== 'jsonl' || entry.visibility !== 'baseline'
      || entry.schema !== (path === CALENDAR ? 'calendar@1.0.0' : 'daily_bar@1.0.0')
      || !/^[a-f0-9]{64}$/.test(entry.sha256)) return []
    const file = join(dir, path)
    if (!lstatSync(file).isFile()) return []
    const bytes = readFileSync(file)
    if (bytes.length !== entry.bytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) return []
    const lines = bytes.toString('utf8').split('\n').filter((line) => line.trim())
    if (lines.length !== entry.rows) return []
    const rows: unknown[] = lines.map((line) => JSON.parse(line))
    return rows.every((row) => row && typeof row === 'object' && !Array.isArray(row))
      ? rows as Array<Record<string, unknown>> : []
  } catch {
    return []
  }
}

function addCalendarDay(calendar: Map<number, boolean | null>, day: number, open: boolean | null) {
  // Contradictory official entries are unknown, never a majority vote.
  calendar.set(day, calendar.has(day) && calendar.get(day) !== open ? null : open)
}

function archiveInputs(root: string, date: TradingDay, bundle?: SnapshotBundle): ArchiveInputs | undefined {
  const day = civilDay(date)
  if (!Number.isFinite(day)) return undefined
  const dir = join(root, date)
  try {
    if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, 'baseline')).isDirectory()) return undefined
    const manifestPath = join(dir, 'manifest.json')
    if (!lstatSync(manifestPath).isFile()) return undefined
    const manifest: SnapshotManifest = bundle?.manifest ?? JSON.parse(readFileSync(manifestPath, 'utf8'))
    const baselineDay = civilDay(manifest.baselineTradeDate)
    if (manifest.fixture || manifest.replayDate !== date || !(baselineDay < day)
      || !manifest.market?.symbols?.includes(SYMBOL) || !Array.isArray(manifest.files)) return undefined

    const calendar = new Map<number, boolean | null>()
    for (const row of verifiedRows(dir, manifest, CALENDAR)) {
      const clockDay = civilDay(row.tradeDate)
      if (row.exchange === 'SSE' && row.source === 'baostock' && row.sourceMark === 'real'
        && typeof row.isTradingDay === 'boolean' && Number.isFinite(clockDay)) {
        addCalendarDay(calendar, clockDay, row.isTradingDay)
      }
    }
    const daily: DailyObservation[] = []
    for (const row of verifiedRows(dir, manifest, DAILY)) {
      const clockDay = civilDay(row.tradeDate)
      const available = instant(row.availableAt)
      if (row.symbol === SYMBOL && row.sourceMark === 'real' && clockDay <= baselineDay
        && typeof row.close === 'number' && Number.isFinite(row.close) && row.close > 0
        && available >= Date.parse(`${row.tradeDate}T15:00:00+08:00`)) {
        daily.push({ day: clockDay, close: row.close, available })
      }
    }
    return { day, baselineDay, calendar, daily }
  } catch {
    return undefined
  }
}

function combinedCalendar(archives: Iterable<ArchiveInputs>, through = Infinity): Map<number, boolean | null> {
  const calendar = new Map<number, boolean | null>()
  for (const archive of archives) {
    if (archive.day > through) continue
    for (const [day, open] of archive.calendar) addCalendarDay(calendar, day, open)
  }
  return calendar
}

/** Index each archive's verified baseline inputs once; never load any sealed outcome. */
export function replayInputs(
  root: string,
  dates: readonly TradingDay[],
  bundles?: ReadonlyMap<TradingDay, SnapshotBundle>,
): ReplayInputs {
  const archives = new Map<number, ArchiveInputs>()
  for (const date of new Set(dates)) {
    const input = archiveInputs(root, date, bundles?.get(date))
    if (input) archives.set(input.day, input)
  }
  const official = combinedCalendar(archives.values())

  function calendarFor(requested: readonly TradingDay[], includeBaseline = true): TradingDay[] {
    const days = requested.map(civilDay).sort((a, b) => a - b)
    if (!days.length || days.some((day) => official.get(day) !== true)) return []
    const start = days[0]!
    const end = days.at(-1)!
    const from = includeBaseline ? archives.get(start)?.baselineDay ?? start : start
    const sessions: TradingDay[] = []
    for (let day = from; day <= end; day += DAY_MS) {
      const open = official.get(day)
      if (open == null) return []
      if (open && day >= start) sessions.push(isoDay(day))
    }
    return sessions
  }

  function historyFor(bundle: SnapshotBundle): ReturnType<ReplayInputs['historyFor']> {
    const { replayDate, readinessAsOf, baselineTradeDate, fixture } = bundle.manifest
    const day = civilDay(replayDate)
    const max = Date.parse(`${replayDate}T09:15:00+08:00`)
    const cutoff = Math.min(max, readinessAsOf == null ? max : instant(readinessAsOf))
    const result: ReturnType<ReplayInputs['historyFor']> = { historyReturns: [] }
    if (fixture || !Number.isFinite(day) || !Number.isFinite(cutoff)) return result
    const calendar = combinedCalendar(archives.values(), day)
    const observed = new Map<number, { available: number; close: number | null }>()
    for (const archive of archives.values()) {
      if (archive.day > day) continue
      for (const row of archive.daily) {
        if (row.day >= day || row.available > cutoff) continue
        const existing = observed.get(row.day)
        if (!existing || row.available < existing.available) observed.set(row.day, row)
        else if (row.available === existing.available && row.close !== existing.close) {
          observed.set(row.day, { available: row.available, close: null })
        }
      }
    }

    let previousDay: number | undefined
    let previousSession: number | undefined
    let priorCandidate: number | undefined
    for (const d of [...calendar.keys()].sort((a, b) => a - b)) {
      if (d > day) break
      const open = calendar.get(d)
      if (open == null || previousDay === undefined || d - previousDay !== DAY_MS) {
        previousSession = undefined
        priorCandidate = undefined
      }
      previousDay = d
      if (open !== true) continue
      if (d === day) {
        if (previousSession === civilDay(baselineTradeDate) && priorCandidate !== undefined) {
          result.priorReturn = priorCandidate
        }
        break
      }

      const currentClose = observed.get(d)?.close
      const previousClose = previousSession === undefined ? undefined : observed.get(previousSession)?.close
      const value = currentClose != null && previousClose != null ? currentClose / previousClose - 1 : NaN
      priorCandidate = Number.isFinite(value) ? value : undefined
      if (priorCandidate !== undefined) result.historyReturns.push(priorCandidate)
      previousSession = d
    }
    return result
  }

  return { calendar: calendarFor(dates), calendarFor, historyFor }
}
