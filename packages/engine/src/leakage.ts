import type { LeakageProbeResult, TradingDay } from '@aby/contracts'

export interface LeakageCase {
  date: TradingDay
  truth: 'up' | 'down'
  guess: 'up' | 'down'
}

export interface LeakageOptions {
  minDays?: number
  alpha?: number
}

export function summarizeLeakage(
  cases: LeakageCase[],
  options: LeakageOptions = {},
): LeakageProbeResult {
  const minDays = options.minDays ?? 20
  const alpha = options.alpha ?? 0.05
  const details = cases.map((item) => ({ date: item.date, guess: item.guess, truth: item.truth, hit: item.guess === item.truth }))
  const hits = details.filter((item) => item.hit).length
  const n = details.length
  const hitRate = n > 0 ? hits / n : 0
  const pValue = n > 0 ? binomialTwoSided(hits, n) : 1
  const ci = wilsonInterval(hits, n)
  const conclusion = n < minDays
    ? 'insufficient-evidence'
    : pValue < alpha && hitRate > 0.5
      ? 'leakage-risk'
      : 'low-risk'
  return {
    days: n,
    hits,
    hitRate: round(hitRate),
    pValue: round(pValue),
    ci: [round(ci[0]), round(ci[1])],
    conclusion,
    details,
  }
}

export async function runLeakageProbe(
  cases: Array<{ date: TradingDay; truth: 'up' | 'down' }>,
  predict: (item: { date: TradingDay }) => Promise<'up' | 'down'> | 'up' | 'down',
  options: LeakageOptions = {},
): Promise<LeakageProbeResult> {
  const details: LeakageCase[] = []
  for (const item of cases.slice(0, options.minDays ?? 20)) {
    const guess = await predict({ date: item.date })
    details.push({ date: item.date, truth: item.truth, guess })
  }
  return summarizeLeakage(details, options)
}

export function binomialTwoSided(hits: number, n: number): number {
  if (n <= 0) return 1
  const logChoose = (a: number, b: number): number => {
    let sum = 0
    for (let i = 1; i <= b; i++) sum += Math.log(a - b + i) - Math.log(i)
    return sum
  }
  const observedDeviation = Math.abs(hits / n - 0.5)
  let p = 0
  for (let k = 0; k <= n; k++) {
    if (Math.abs(k / n - 0.5) >= observedDeviation - 1e-12) {
      p += Math.exp(logChoose(n, k) - n * Math.log(2))
    }
  }
  return p > 1 - 1e-9 ? 1 : Math.min(1, p)
}

export function wilsonInterval(hits: number, n: number, z = 1.959963984540054): [number, number] {
  if (n <= 0) return [0, 1]
  const p = hits / n
  const denominator = 1 + z * z / n
  const center = (p + z * z / (2 * n)) / denominator
  const margin = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / denominator
  return [Math.max(0, center - margin), Math.min(1, center + margin)]
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6
}
