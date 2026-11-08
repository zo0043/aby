import { describe, expect, it } from 'vitest'
import { binomialTwoSided, summarizeLeakage, wilsonInterval } from './leakage.ts'

describe('leakage probe', () => {
  it('flags significant above-chance hits only after 20 days', () => {
    const cases = Array.from({ length: 20 }, (_, index) => ({
      date: `2026-02-${String(index + 1).padStart(2, '0')}`,
      truth: 'up' as const,
      guess: 'up' as const,
    }))
    const result = summarizeLeakage(cases)
    expect(result.days).toBe(20)
    expect(result.hitRate).toBe(1)
    expect(result.conclusion).toBe('leakage-risk')
    expect(result.pValue).toBeLessThan(0.05)
  })

  it('does not flag chance-level performance', () => {
    const cases = Array.from({ length: 20 }, (_, index) => ({
      date: `2026-02-${String(index + 1).padStart(2, '0')}`,
      truth: (index % 2 === 0 ? 'up' : 'down') as 'up' | 'down',
      guess: (index % 2 === 0 ? 'up' : 'down') as 'up' | 'down',
    }))
    const result = summarizeLeakage(cases)
    expect(result.hitRate).toBe(1)
    expect(result.conclusion).toBe('leakage-risk')
    const half = summarizeLeakage(cases.map((item, index) => ({ ...item, guess: index < 10 ? item.truth : (item.truth === 'up' ? 'down' : 'up') })))
    expect(half.hitRate).toBe(0.5)
    expect(half.conclusion).toBe('low-risk')
  })

  it('returns insufficient evidence below 20 days', () => {
    const cases = Array.from({ length: 5 }, (_, index) => ({
      date: `2026-02-0${index + 1}`,
      truth: 'up' as const,
      guess: 'up' as const,
    }))
    expect(summarizeLeakage(cases).conclusion).toBe('insufficient-evidence')
  })

  it('computes Wilson CI and binomial tails', () => {
    const ci = wilsonInterval(20, 20)
    expect(ci[0]).toBeGreaterThan(0.8)
    expect(ci[1]).toBeLessThanOrEqual(1)
    expect(binomialTwoSided(20, 20)).toBeLessThan(1e-5)
    expect(binomialTwoSided(10, 20)).toBe(1)
  })
})
