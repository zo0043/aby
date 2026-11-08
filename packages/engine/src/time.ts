import type { Instant, Session, TickIndex, TradingDay } from '@aby/contracts'

export interface TickSpec {
  tickIndex: TickIndex
  session: Session
  start: Instant
  end: Instant
  asOf: Instant
  label: string
}

/** Approximate 2026 mainland holidays; weekends are handled separately. */
const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-02',
  '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20',
  '2026-04-06',
  '2026-05-01', '2026-05-04', '2026-05-05',
  '2026-06-19',
  '2026-09-25',
  '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07',
])

export function isTradingDay(day: TradingDay): boolean {
  const date = new Date(`${day}T12:00:00+08:00`)
  if (Number.isNaN(date.getTime())) return false
  const weekday = date.getUTCDay()
  if (weekday === 0 || weekday === 6) return false
  return !HOLIDAYS.has(day)
}

export function nextTradingDay(day: TradingDay): TradingDay {
  let cursor = day
  for (let i = 0; i < 20; i++) {
    cursor = addDays(cursor, 1)
    if (isTradingDay(cursor)) return cursor
  }
  throw new Error(`no trading day after ${day}`)
}

export function previousTradingDay(day: TradingDay): TradingDay {
  let cursor = day
  for (let i = 0; i < 20; i++) {
    cursor = addDays(cursor, -1)
    if (isTradingDay(cursor)) return cursor
  }
  throw new Error(`no trading day before ${day}`)
}

export function addDays(day: TradingDay, amount: number): TradingDay {
  const date = new Date(`${day}T00:00:00+08:00`)
  date.setUTCDate(date.getUTCDate() + amount)
  return new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function stamp(day: TradingDay, minutes: number): Instant {
  const hour = Math.floor(minutes / 60)
  const minute = minutes % 60
  return `${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`
}

export interface TimelineOptions {
  closingAuction?: boolean
}

/**
 * 5-minute replay: one call-auction marker at tick -1, then 48 continuous bars
 * (24 morning + 24 afternoon). 1-minute demo: 240 bars.
 */
export function buildTimeline(day: TradingDay, tickMinutes: 1 | 5, options: TimelineOptions = {}): TickSpec[] {
  const specs: TickSpec[] = [{
    tickIndex: -1,
    session: 'call_auction',
    start: stamp(day, 9 * 60 + 15),
    end: stamp(day, 9 * 60 + 25),
    asOf: stamp(day, 9 * 60 + 25),
    label: '集合竞价',
  }]
  const blocks: Array<{ session: Session; start: number; end: number }> = [
    { session: 'morning', start: 9 * 60 + 30, end: 11 * 60 + 30 },
    { session: 'afternoon', start: 13 * 60, end: 15 * 60 },
  ]
  let index = 0
  for (const block of blocks) {
    for (let minute = block.start; minute < block.end; minute += tickMinutes) {
      const endMinute = minute + tickMinutes
      const closing = options.closingAuction === true && block.session === 'afternoon' && (minute >= 14 * 60 + 57 || endMinute >= 15 * 60)
      specs.push({
        tickIndex: index++,
        session: closing ? 'close_auction' : block.session,
        start: stamp(day, minute),
        end: stamp(day, endMinute),
        asOf: stamp(day, endMinute),
        label: closing ? '收盘竞价' : `${stamp(day, minute).slice(11, 16)}-${stamp(day, endMinute).slice(11, 16)}`,
      })
    }
  }
  return specs
}

export function timelineFor(day: TradingDay, tickMinutes: 1 | 5, options: TimelineOptions = {}): TickSpec[] {
  return buildTimeline(day, tickMinutes, options)
}

const SESSION_WINDOWS: Array<[number, number]> = [
  [9 * 60 + 30, 11 * 60 + 30],
  [13 * 60, 15 * 60],
]

/**
 * Minutes of continuous auction that actually elapsed between two instants.
 *
 * Information decays with *market* time, not wall-clock time: a policy
 * headline released at 17:00 the previous evening is the main driver of the
 * next open, while twelve hours of sleep have passed. Anything published
 * outside a session starts aging at the next bell.
 */
export function tradingMinutesBetween(from: Instant, to: Instant): number {
  const start = Date.parse(from)
  const end = Date.parse(to)
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return 0
  const firstDay = from.slice(0, 10)
  const lastDay = to.slice(0, 10)
  let minutes = 0
  let cursor = firstDay
  for (let guard = 0; guard < 80; guard++) {
    if (isTradingDay(cursor)) {
      for (const [openMinute, closeMinute] of SESSION_WINDOWS) {
        const windowStart = Date.parse(stamp(cursor, openMinute))
        const windowEnd = Date.parse(stamp(cursor, closeMinute))
        minutes += Math.max(0, (Math.min(windowEnd, end) - Math.max(windowStart, start)) / 60_000)
      }
    }
    if (cursor === lastDay) break
    cursor = addDays(cursor, 1)
  }
  return Math.round(minutes)
}
