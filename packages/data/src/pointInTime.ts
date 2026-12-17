import type { Bar, SnapshotBundle, TradingDay } from '@aby/contracts'

const SYMBOL = '510300'
const MORNING_BARS = 24
const SESSION_BARS = 2 * MORNING_BARS
const MINUTE_MS = 60_000
const FIVE_SESSIONS = 5

export interface EligibleSealedOutcome {
  date: TradingDay
  bars: Bar[]
  priorClose: number
  close: number
  /** Required for strict windows; legacy outcomes may omit the prior date. */
  priorDate?: TradingDay
}

/** Evaluate offset-bearing timestamps as instants, never as lexicographic strings. */
function instant(value: string): number {
  return /T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : Number.NaN
}

function validDate(date: TradingDay): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const midnight = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(midnight) && new Date(midnight).toISOString().slice(0, 10) === date
}

function marketMidnight(date: TradingDay): number {
  return Date.parse(`${date}T00:00:00+08:00`)
}

function positive(value: number): boolean {
  return Number.isFinite(value) && value > 0
}

function validPriceBar(bar: Bar): boolean {
  return [bar.open, bar.high, bar.low, bar.close].every(positive)
    && bar.low <= Math.min(bar.open, bar.close)
    && bar.high >= Math.max(bar.open, bar.close)
}

function alignedBar(bar: Bar, date: TradingDay, index: number, midnight: number): boolean {
  const morning = index < MORNING_BARS
  const blockStart = morning ? 9 * 60 + 30 : 13 * 60
  const offset = morning ? index : index - MORNING_BARS
  const start = midnight + (blockStart + 5 * offset) * MINUTE_MS
  const end = start + 5 * MINUTE_MS
  return bar.sourceMark === 'real' && bar.symbol === SYMBOL && bar.tradeDate === date
    && bar.index === index && bar.session === (morning ? 'morning' : 'afternoon') && !bar.isAuction
    && instant(bar.start) === start && instant(bar.end) === end && instant(bar.availableAt) >= end
    && validPriceBar(bar)
}

/**
 * Research eligibility, independent of any score attached to a run. Accepts
 * only a real 510300 regular-session grid in the supplied, already-loaded
 * snapshot, with a real prior close visible at the model's baseline cutoff.
 */
export function eligibleSealedOutcome(bundle: SnapshotBundle, branchId = 'baseline'): EligibleSealedOutcome | undefined {
  const { manifest, sealedBars } = bundle
  const { replayDate: date, baselineTradeDate: priorDate } = manifest
  if (branchId !== 'baseline' || manifest.fixture || manifest.sealed.scoringAllowed !== true
    || !manifest.market.symbols.includes(SYMBOL) || sealedBars?.length !== SESSION_BARS
    || !validDate(date) || !validDate(priorDate) || priorDate >= date) return undefined
  const midnight = marketMidnight(date)
  const baselineCutoff = instant(manifest.baselineAsOf)
  if (!Number.isFinite(baselineCutoff) || baselineCutoff >= midnight + (9 * 60 + 30) * MINUTE_MS) return undefined
  if (!sealedBars.every((bar, index) => alignedBar(bar, date, index, midnight))) return undefined

  const baseline = bundle.baselineBars.at(-1)
  if (!baseline || !alignedBar(baseline, priorDate, SESSION_BARS - 1, marketMidnight(priorDate))
    || !(instant(baseline.availableAt) <= baselineCutoff)) return undefined

  return { date, priorDate, bars: sealedBars, priorClose: baseline.close, close: sealedBars[SESSION_BARS - 1]!.close }
}

/**
 * Legacy T..T+4 close-to-close return, keyed by modeled session T (the
 * decision cutoff is earlier). Callers supply the complete, ascending list
 * of official sessions in the covered range, not just dates with snapshots.
 * No calendar coverage, a missing outcome, or duplicate truth means no label
 * for the affected windows; never stitch across an unobserved session.
 */
export function fiveDayOutcomeReturns(calendar: readonly TradingDay[], outcomes: readonly EligibleSealedOutcome[]): Map<TradingDay, number> {
  const result = new Map<TradingDay, number>()
  if (calendar.some((date, index) => !validDate(date) || (index > 0 && date <= calendar[index - 1]!))) return result

  const byDay = new Map<TradingDay, number | undefined>()
  for (const { date, close, priorClose } of outcomes) {
    byDay.set(date, byDay.has(date) || !positive(close) || !positive(priorClose) ? undefined : close / priorClose)
  }
  for (let start = 0; start + FIVE_SESSIONS <= calendar.length; start++) {
    let cumulative = 1
    for (const date of calendar.slice(start, start + FIVE_SESSIONS)) {
      cumulative *= byDay.get(date) ?? Number.NaN
    }
    if (positive(cumulative)) result.set(calendar[start]!, cumulative - 1)
  }
  return result
}

/** Verify each window's preceding close and five consecutive outcome sessions. */
export function verifiedFiveDayOutcomeReturns(
  outcomes: readonly EligibleSealedOutcome[],
  calendarFor: (dates: readonly TradingDay[], includeBaseline?: boolean) => readonly TradingDay[],
): Map<TradingDay, number> {
  const dates = [...new Set(outcomes.map(outcome => outcome.date))].sort()
  const byDate = new Map<TradingDay, EligibleSealedOutcome[]>()
  for (const outcome of outcomes) {
    const rows = byDate.get(outcome.date) ?? []
    rows.push(outcome)
    byDate.set(outcome.date, rows)
  }
  const result = new Map<TradingDay, number>()
  for (let i = 0; i + FIVE_SESSIONS <= dates.length; i++) {
    const window = dates.slice(i, i + FIVE_SESSIONS)
    const groups = window.map(date => byDate.get(date)!)
    if (groups.some(rows => rows.length !== 1)) continue
    const rows = groups.map(group => group[0]!)
    const first = rows[0]!
    if (!first.priorDate || !validDate(first.priorDate) || first.priorDate >= first.date
      || window.some(date => !validDate(date))) continue

    // Include the anchor explicitly, without requiring the anchor's own prior session.
    const span = [first.priorDate, ...window]
    const calendar = calendarFor(span, false)
    if (calendar.length !== span.length || calendar.some((date, j) => date !== span[j])) continue
    if (rows.some((row, j) => !positive(row.priorClose) || !positive(row.close)
      || row.priorDate !== span[j] || (j > 0 && row.priorClose !== rows[j - 1]!.close))) continue

    // A continuous price chain telescopes to the endpoint ratio.
    const ratio = rows.at(-1)!.close / first.priorClose
    if (positive(ratio)) result.set(first.date, ratio - 1)
  }
  return result
}
