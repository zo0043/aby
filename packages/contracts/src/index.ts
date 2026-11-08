export * from './types.ts'
export * from './api.ts'
export * from './dsh/tools.ts'

export function clamp(value: number, lower: number, upper: number): number {
  return Math.max(lower, Math.min(upper, value))
}
export function roundCents(value: number): number {
  return Math.round(value)
}
export function priceToCents(price: number): number {
  return Math.round(price * 100)
}
export function centsToPrice(cents: number): number {
  return Math.round(cents) / 100
}
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value))
}
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) out[key] = sortValue(source[key])
    return out
  }
  return value
}
export function isoMinute(day: string, hour: number, minute: number): string {
  return `${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`
}
export * from './sha256.ts'
