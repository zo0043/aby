import { describe, expect, it } from 'vitest'
import { tradingMinutesBetween } from './time.ts'

describe('tradingMinutesBetween', () => {
  it('counts only continuous-auction minutes', () => {
    expect(tradingMinutesBetween('2026-11-05T09:15:00+08:00', '2026-11-05T14:55:00+08:00')).toBe(235)
    // Morning session 09:30-11:30 plus 15 minutes of the afternoon.
    expect(tradingMinutesBetween('2026-11-05T09:15:00+08:00', '2026-11-05T13:15:00+08:00')).toBe(135)
    expect(tradingMinutesBetween('2026-11-05T11:00:00+08:00', '2026-11-05T14:00:00+08:00')).toBe(90)
  })

  it('freezes the clock overnight, so yesterday evening is one minute ago at the open', () => {
    expect(tradingMinutesBetween('2026-11-04T17:00:00+08:00', '2026-11-05T09:25:00+08:00')).toBe(0)
    expect(tradingMinutesBetween('2026-11-04T23:59:00+08:00', '2026-11-05T09:30:00+08:00')).toBe(0)
  })

  it('skips weekends and the 2026 holiday block', () => {
    expect(tradingMinutesBetween('2026-10-30T15:00:00+08:00', '2026-11-02T09:30:00+08:00')).toBe(0)
    expect(tradingMinutesBetween('2026-09-30T17:00:00+08:00', '2026-10-08T09:30:00+08:00')).toBe(0)
    // Friday close to Monday close is two sessions worth of nothing plus one session.
    expect(tradingMinutesBetween('2026-10-30T15:00:00+08:00', '2026-11-02T14:55:00+08:00')).toBe(235)
  })

  it('is zero for an instant that has not happened yet', () => {
    expect(tradingMinutesBetween('2026-11-05T14:55:00+08:00', '2026-11-05T09:15:00+08:00')).toBe(0)
    expect(tradingMinutesBetween('not-a-time', '2026-11-05T09:15:00+08:00')).toBe(0)
  })

  it('accumulates a full session day per trading day', () => {
    // 14:55 -> 14:55 the next session spans 5 minutes of the old close plus
    // the whole of the new day: 240 continuous-auction minutes.
    const oneDay = 240
    for (const [from, to, days] of [
      ['2026-11-03T14:55:00+08:00', '2026-11-04T14:55:00+08:00', 1],
      ['2026-11-02T14:55:00+08:00', '2026-11-05T14:55:00+08:00', 3],
    ] as const) {
      expect(tradingMinutesBetween(from, to)).toBe(oneDay * days)
    }
  })
})
