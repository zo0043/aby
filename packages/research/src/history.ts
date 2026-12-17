import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalJson } from '../../contracts/src/index.ts'
import type { DayBar } from './study.ts'
import { day, instant, keys, numberBetween, object, sha256, window } from './validation.ts'

const identity = {
  schemaVersion: 1, datasetVersion: 'bars-daily-1', symbol: '510300', frequency: 'daily',
  source: 'baostock', sourceMark: 'real', adjustment: 'unadjusted', calendarId: 'SSE',
} as const
const paths = ['daily.jsonl', 'calendar.jsonl'] as const
const limitDays = 20_000

export interface VerifiedHistory {
  batchId: string
  symbol: '510300'
  sourceMark: 'real'
  calendarId: 'SSE'
  query: { start: string; end: string }
  calendarHash: string
  bars: DayBar[]
  sessions: string[]
}

function readArtifact(root: string, name: string, maxBytes: number): Buffer {
  // Open once, refusing symlinks and FIFOs, then check and consume the same file handle.
  const fd = openSync(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxBytes) throw new Error(`invalid history artifact: ${name}`)
    const bytes = Buffer.alloc(stat.size + 1)
    const length = readFileSync(fd, { encoding: null }).copy(bytes)
    if (length !== stat.size || fstatSync(fd).size !== stat.size) throw new Error(`history artifact changed: ${name}`)
    return bytes.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const decodeJson = (bytes: Buffer): unknown => JSON.parse(decoder.decode(bytes))
function rowsOf(bytes: Buffer, rows: number): unknown[] {
  const content = decoder.decode(bytes)
  if (!content.endsWith('\n')) throw new Error('history JSONL is not LF-terminated')
  const lines = content.slice(0, -1).split('\n')
  if (lines.length !== rows) throw new Error('history row count mismatch')
  return lines.map(line => JSON.parse(line) as unknown)
}
const nextDay = (date: string): string => new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10)
const equalsWindow = (actual: unknown, start: string, end: string, label: string) => {
  const parsed = window(actual, label)
  if (parsed.start !== start || parsed.end !== end) throw new Error(`incorrect ${label}`)
}

export function verifyHistoryBundle(root: string): VerifiedHistory {
  const manifest = object(decodeJson(readArtifact(root, 'manifest.json', 2 * 1024 * 1024)), 'history manifest')
  keys(manifest, [...Object.keys(identity), 'query', 'returned', 'chunks', 'files', 'errors', 'batchId'], 'history manifest')
  for (const [k, value] of Object.entries(identity)) {
    if (manifest[k] !== value) throw new Error(`unsupported history manifest ${k}`)
  }
  if (!Array.isArray(manifest.errors) || manifest.errors.length !== 0) throw new Error('incomplete history bundle')
  const query = window(manifest.query, 'history query')
  const civilDays = (Date.parse(query.end) - Date.parse(query.start)) / 86_400_000 + 1
  if (civilDays > limitDays) throw new Error('history window exceeds limit')
  const returned = window(manifest.returned, 'history returned window')
  if (!Array.isArray(manifest.files) || manifest.files.length !== paths.length) throw new Error('invalid history file list')
  const files = paths.map((path, index) => {
    const entry = object((manifest.files as unknown[])[index], 'history file')
    keys(entry, ['path', 'sha256', 'rows'], 'history file')
    if (entry.path !== path || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256))
      throw new Error('invalid history file name or checksum')
    return { path, sha256: entry.sha256, rows: numberBetween(entry.rows, 1, civilDays, 'history row count', true) }
  })
  if (!Array.isArray(manifest.chunks) || manifest.chunks.length === 0 || manifest.chunks.length > civilDays)
    throw new Error('invalid history chunks')
  let cursor = query.start
  const chunks = manifest.chunks.map(value => {
    const chunk = object(value, 'history chunk')
    keys(chunk, ['query', 'returned', 'rowCount', 'fetchedAt', 'calendarFetchedAt'], 'history chunk')
    const range = window(chunk.query, 'chunk query')
    if (range.start !== cursor || range.end > query.end) throw new Error('history chunks do not cover the query')
    const days = (Date.parse(range.end) - Date.parse(range.start)) / 86_400_000 + 1
    if (days > 366) throw new Error('history chunk is too long')
    const rowCount = numberBetween(chunk.rowCount, 0, days, 'chunk row count', true)
    const returned = chunk.returned === null ? null : window(chunk.returned, 'chunk returned window')
    if ((rowCount === 0) !== (returned === null) ||
        (returned !== null && (returned.start < range.start || returned.end > range.end)))
      throw new Error('invalid history chunk returned range')
    instant(chunk.fetchedAt)
    instant(chunk.calendarFetchedAt)
    cursor = nextDay(range.end)
    return { query: range, returned, rowCount, fetchedAt: chunk.fetchedAt as string, calendarFetchedAt: chunk.calendarFetchedAt as string }
  })
  if (chunks.at(-1)!.query.end !== query.end) throw new Error('incomplete history chunk range')
  const batchId = 'sha256:' + sha256(canonicalJson({ ...identity, query, returned, chunks, files, errors: [] }))
  if (manifest.batchId !== batchId) throw new Error('history manifest batchId mismatch')

  const [dailyRows, calendarRows] = files.map(entry => {
    const bytes = readArtifact(root, entry.path, 32 * 1024 * 1024)
    if (sha256(bytes) !== entry.sha256) throw new Error(`history checksum mismatch: ${entry.path}`)
    return rowsOf(bytes, entry.rows)
  })
  if (calendarRows!.length !== civilDays) throw new Error('incomplete history calendar')

  cursor = query.start
  let dailyIndex = 0
  let chunkIndex = 0
  let chunkBegin = 0
  const bars: DayBar[] = []
  const sessions: string[] = []
  for (const value of calendarRows!) {
    const chunk = chunks[chunkIndex]!
    const row = object(value, 'calendar row')
    const tradeDate = day(row.tradeDate)
    if (tradeDate !== cursor || row.exchange !== 'SSE' || row.source !== 'baostock' || row.sourceMark !== 'real' ||
      typeof row.isTradingDay !== 'boolean' || instant(row.fetchedAt) !== instant(chunk.calendarFetchedAt) ||
      row.halfDay !== false || row.openTime !== (row.isTradingDay ? '09:30' : null) ||
      row.closeTime !== (row.isTradingDay ? '15:00' : null))
      throw new Error('invalid or non-contiguous history calendar')
    const raw = object(row.raw, 'raw calendar row')
    if (raw.calendar_date !== tradeDate || String(raw.is_trading_day).trim() !== (row.isTradingDay ? '1' : '0'))
      throw new Error(`history calendar parity mismatch for ${tradeDate}`)
    if (row.isTradingDay) {
      if (dailyIndex >= dailyRows!.length) throw new Error('daily history does not match open sessions')
      bars.push(dailyBar(dailyRows![dailyIndex++], tradeDate, chunk.fetchedAt))
      sessions.push(tradeDate)
    }
    if (tradeDate === chunk.query.end) {
      if (chunk.rowCount !== dailyIndex - chunkBegin ||
        (chunk.returned && (chunk.returned.start !== sessions[chunkBegin] || chunk.returned.end !== sessions[dailyIndex - 1])))
        throw new Error('history chunk metadata does not match its daily rows')
      chunkBegin = dailyIndex
      chunkIndex++
    }
    cursor = nextDay(cursor)
  }
  if (dailyIndex !== dailyRows!.length || sessions.length === 0) throw new Error('daily history does not match open sessions')
  equalsWindow(manifest.returned, sessions[0]!, sessions.at(-1)!, 'returned history')
  return { batchId, query, calendarHash: files[1]!.sha256, sourceMark: 'real', symbol: '510300', calendarId: 'SSE', bars, sessions }
}

function normalizedPrice(raw: unknown): number {
  const text = typeof raw === 'string' ? raw.trim().replace(/[,%]/g, '') : ''
  const decimal = /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
  const price = typeof raw === 'number' ? raw : decimal.test(text) ? Number(text) : NaN
  if (!(price > 0) || !Number.isFinite(price)) return NaN
  // Python round(float, 3) uses half-even, whereas toFixed uses half-up.
  // A binary float can be at a decimal .0005 midpoint only at odd sixteenths.
  if (price * 16 % 2 === 1 && Math.floor(price * 1000) % 2 === 0) return Math.floor(price * 1000) / 1000
  return Number(price.toFixed(3))
}

function dailyBar(input: unknown, tradeDate: string, chunkFetchedAt: string): DayBar {
  const row = object(input, 'daily history row')
  const raw = object(row.raw, 'raw daily history')
  const status = raw.tradestatus ?? ''
  if (raw.date !== tradeDate || row.tradeDate !== tradeDate || row.symbol !== '510300' || row.sourceMark !== 'real' ||
    row.availabilityKind !== 'proxy' || raw.code !== 'sh.510300' || raw.adjustflag !== '3' ||
    !['', '0', '1'].includes(status as string) || row.isTradable !== (status === '' ? null : status === '1'))
    throw new Error(`invalid daily history identity or status for ${tradeDate}`)
  const availableAt = instant(row.availableAt)
  const marketAt = instant(row.marketAt)
  const fetchedAt = instant(row.fetchedAt)
  if (marketAt !== instant(`${tradeDate}T15:00:00+08:00`) ||
    availableAt !== instant(`${tradeDate}T15:30:00+08:00`) ||
    fetchedAt < marketAt || fetchedAt !== instant(chunkFetchedAt)) throw new Error(`invalid daily clocks for ${tradeDate}`)
  const low = numberBetween(row.low, Number.MIN_VALUE, Number.MAX_VALUE, 'daily low')
  const high = numberBetween(row.high, low, Number.MAX_VALUE, 'daily high')
  const open = numberBetween(row.open, low, high, 'daily open')
  const close = numberBetween(row.close, low, high, 'daily close')
  if (normalizedPrice(raw.low) !== low || normalizedPrice(raw.high) !== high ||
      normalizedPrice(raw.open) !== open || normalizedPrice(raw.close) !== close)
    throw new Error(`history OHLC parity mismatch for ${tradeDate}`)
  return { tradeDate, open, close, availableAt: row.availableAt as string, isTradable: row.isTradable as boolean | null }
}
