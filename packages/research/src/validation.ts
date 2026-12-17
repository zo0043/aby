import { createHash } from 'node:crypto'

export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export function day(value: unknown): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value) return value
  }
  throw new Error('invalid ISO civil date')
}

export function instant(value: unknown): number {
  const m = typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)
  if (!m) throw new Error('invalid offset-bearing instant')
  day(m[1])
  const base = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[6]}`)
  if (!Number.isFinite(base)) throw new Error('invalid offset-bearing instant')
  return base + (m[5] ? Number(`0.${m[5]}`) * 1_000 : 0)
}

export function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid ${label} object`)
  return value as Record<string, unknown>
}

export function keys(value: Record<string, unknown>, expected: readonly string[], label: string) {
  if (Object.keys(value).length !== expected.length || expected.some(key => !Object.hasOwn(value, key)))
    throw new Error(`unexpected keys in ${label}`)
}

export function numberBetween(value: unknown, lower: number, upper: number, label: string, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < lower || value > upper ||
      (integer && !Number.isSafeInteger(value))) throw new Error(`invalid ${label}`)
  return value
}

export function window(value: unknown, label: string) {
  const input = object(value, label)
  keys(input, ['start', 'end'], label)
  const start = day(input.start)
  const end = day(input.end)
  if (start > end) throw new Error(`reversed ${label}`)
  return { start, end }
}
