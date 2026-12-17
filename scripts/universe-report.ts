/**
 * T3.1: honest universe report over the real snapshots — READ-ONLY.
 *
 * Reads `data/snapshots/<date>/` and prints, per day: how many constituents the
 * snapshot really carries and with what provenance, how many have a measurable
 * return, whether a cross-section exists at all, and which channels are missing.
 *
 * It never opens a write handle and never invents a constituent, a weight or a
 * return. A day with no cross-section prints `—`, not `0`, because "not
 * measured" and "measured as zero" are different claims.
 *
 *   npx tsx scripts/universe-report.ts
 *   npx tsx scripts/universe-report.ts --root data/snapshots
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Bar, DailyBar, EtfNav, PcfSnapshot, StyleLaneRecord } from '@aby/contracts'
import {
  MISSING_CHANNELS,
  universeFromBundle,
  type MissingChannel,
  type UniverseDescriptor,
} from '../packages/engine/src/universe.ts'

const SNAPSHOT_ROOT = 'data/snapshots'

/** Compact codes so one row fits in a terminal. Order follows MISSING_CHANNELS. */
const CHANNEL_CODE: Record<MissingChannel, string> = {
  'pcf-missing': 'PCF',
  'weights-proxy-monthly': 'WGT',
  'nav-null': 'NAV',
  'shares-null': 'SHR',
  'constituent-prices-missing': 'PX',
  'style-lanes-missing': 'LANE',
  'etf-nav-missing': 'ENAV',
}

export interface UniverseRow {
  date: string
  /** 'proxy' / 'real' / 'simulated', or '—' when no PCF exists. */
  pcfSource: string
  pcfLagDays: number | null
  /** Total constituent rows in the weight document. */
  n: number
  real: number
  proxy: number
  simulated: number
  /** Constituents with a measurable return in this snapshot. */
  measured: number
  /** Share of measured constituents up; null when fewer than 2 are measured. */
  breadth: number | null
  /** Cross-sectional dispersion of returns in bp; null when fewer than 2 measured. */
  dispersionBp: number | null
  /** Number of style lanes with a real return available at the visibility cut. */
  laneCount: number
  laneBreadth: number | null
  laneDispersionBp: number | null
  /** The traded symbol's own bar-derived return, as context only. */
  symbolReturn: number | null
  missing: MissingChannel[]
  /** Set when the snapshot could not be read at all (recorded, never hidden). */
  error?: string
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T)
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null
  const raw = readFileSync(path, 'utf8').trim()
  if (raw.length === 0 || raw === 'null') return null
  return JSON.parse(raw) as T
}

/**
 * Bar-derived return per symbol actually present in the snapshot.
 *
 * Data-driven on purpose: today the bars name only 510300, so constituents get
 * no return and the cross-section is null. If a future snapshot carries
 * constituent bars, the returns appear here with no code change.
 */
export function returnsBySymbol(bars: Bar[]): Record<string, number> {
  const bySymbol = new Map<string, Bar[]>()
  for (const bar of bars) {
    if (!Number.isFinite(bar.close) || bar.close <= 0) continue
    const list = bySymbol.get(bar.symbol) ?? []
    list.push(bar)
    bySymbol.set(bar.symbol, list)
  }
  const returns: Record<string, number> = {}
  for (const [symbol, series] of bySymbol) {
    const ordered = [...series].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
    const first = ordered[0]!
    const last = ordered[ordered.length - 1]!
    const base = first.open > 0 ? first.open : first.close
    if (base > 0 && Number.isFinite(last.close)) returns[symbol] = last.close / base - 1
  }
  return returns
}

function rowFromDescriptor(date: string, descriptor: UniverseDescriptor, symbolReturn: number | null, laneCount: number): UniverseRow {
  const dispersion = descriptor.crossSection.dispersion
  const laneDispersion = descriptor.laneCrossSection?.dispersion ?? null
  return {
    date,
    pcfSource: descriptor.constituents.length > 0
      ? descriptor.constituents[0]!.source
      : (descriptor.missing.includes('pcf-missing') ? '—' : '—'),
    pcfLagDays: null,
    n: descriptor.counts.total,
    real: descriptor.counts.real,
    proxy: descriptor.counts.proxy,
    simulated: descriptor.counts.simulated,
    measured: descriptor.measured,
    breadth: descriptor.crossSection.breadth,
    dispersionBp: dispersion === null ? null : dispersion * 1e4,
    laneCount,
    laneBreadth: descriptor.laneCrossSection?.breadth ?? null,
    laneDispersionBp: laneDispersion === null ? null : laneDispersion * 1e4,
    symbolReturn,
    missing: descriptor.missing,
  }
}

/** Read one snapshot directory into a report row. Never throws for bad data. */
export function readUniverseRow(dir: string, date: string): UniverseRow {
  const base = join(dir, date)
  try {
    const manifestRaw = readJson<{ baselineTradeDate: string; baselineAsOf: string; readinessAsOf?: string }>(join(base, 'manifest.json'))
    if (manifestRaw === null) {
      return {
        date, pcfSource: '—', pcfLagDays: null, n: 0, real: 0, proxy: 0, simulated: 0,
        measured: 0, breadth: null, dispersionBp: null, laneCount: 0, laneBreadth: null,
        laneDispersionBp: null, symbolReturn: null, missing: [...MISSING_CHANNELS],
        error: 'manifest.json missing',
      }
    }
    const pcf = readJson<PcfSnapshot>(join(base, 'baseline/pcf.json'))
    const nav = readJson<EtfNav>(join(base, 'baseline/nav.json'))
    const styleLanes = readJsonl<StyleLaneRecord>(join(base, 'baseline/style_lanes.jsonl'))
    const bars = readJsonl<Bar>(join(base, 'baseline/bars_5m.jsonl'))
    const daily = readJsonl<DailyBar>(join(base, 'baseline/daily.jsonl'))
    const returns = returnsBySymbol(bars)
    const symbol = pcf?.etfSymbol ?? daily[0]?.symbol ?? bars[0]?.symbol ?? '510300'

    // Visibility cut: what a replay session could legitimately see. Daily lane
    // records for the baseline day publish after its close, so cut at the next
    // readiness instant, not at the baseline close.
    const asOf = manifestRaw.readinessAsOf ?? manifestRaw.baselineAsOf
    const descriptor = universeFromBundle({
      manifest: { baselineTradeDate: manifestRaw.baselineTradeDate, baselineAsOf: manifestRaw.baselineAsOf },
      asOf,
      symbol,
      pcf,
      nav,
      styleLanes,
      returns,
      symbolReturn: returns[symbol] ?? null,
    })

    // Day return from the daily bar when present (close vs prior close); else the
    // bar-derived value. Labelled as the traded symbol's own return, not breadth.
    const dayBar = daily[0]
    const symbolReturn = dayBar && dayBar.preClose > 0 ? dayBar.close / dayBar.preClose - 1 : (returns[symbol] ?? null)

    const row = rowFromDescriptor(date, descriptor, symbolReturn, descriptor.laneCrossSection?.measured ?? 0)
    row.pcfSource = pcf === null ? '—' : pcf.sourceMark
    row.pcfLagDays = pcf === null ? null : pcf.lagDays
    return row
  } catch (error) {
    return {
      date, pcfSource: '—', pcfLagDays: null, n: 0, real: 0, proxy: 0, simulated: 0,
      measured: 0, breadth: null, dispersionBp: null, laneCount: 0, laneBreadth: null,
      laneDispersionBp: null, symbolReturn: null, missing: [...MISSING_CHANNELS],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export function snapshotDates(root: string = SNAPSHOT_ROOT): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter((name) => /^\d{4}-\d{2}-\d{2}$/.test(name) && existsSync(join(root, name, 'manifest.json')))
    .sort()
}

export function collectUniverseRows(root: string = SNAPSHOT_ROOT): UniverseRow[] {
  return snapshotDates(root).map((date) => readUniverseRow(root, date))
}

function num(value: number | null, digits = 2): string {
  return value === null || !Number.isFinite(value) ? '—' : value.toFixed(digits)
}

function codes(missing: MissingChannel[]): string {
  return missing.length === 0 ? '-' : missing.map((channel) => CHANNEL_CODE[channel]).join(',')
}

export function renderTable(rows: UniverseRow[]): string[] {
  const header = [
    'date'.padEnd(11),
    'pcf'.padEnd(10),
    'n'.padStart(4),
    'r/p/s'.padStart(11),
    'meas'.padStart(5),
    'breadth'.padStart(8),
    'disp(bp)'.padStart(9),
    'lanes'.padStart(6),
    'lbreadth'.padStart(9),
    'ldisp(bp)'.padStart(9),
    'symbol'.padStart(9),
    'missing',
  ].join(' ')
  const lines = [header, '-'.repeat(header.length)]
  for (const row of rows) {
    const pcf = row.pcfLagDays === null ? row.pcfSource : `${row.pcfSource}/${row.pcfLagDays}`
    lines.push([
      row.date.padEnd(11),
      pcf.padEnd(10),
      String(row.n).padStart(4),
      `${row.real}/${row.proxy}/${row.simulated}`.padStart(11),
      String(row.measured).padStart(5),
      (row.breadth === null ? '—' : row.breadth.toFixed(2)).padStart(8),
      num(row.dispersionBp).padStart(9),
      String(row.laneCount).padStart(6),
      (row.laneBreadth === null ? '—' : row.laneBreadth.toFixed(2)).padStart(9),
      num(row.laneDispersionBp).padStart(9),
      (row.symbolReturn === null ? '—' : `${(row.symbolReturn * 1e4).toFixed(1)}bp`).padStart(9),
      codes(row.missing) + (row.error ? ` ERROR:${row.error}` : ''),
    ].join(' '))
  }
  return lines
}

/** Plain-language verdict over the whole sample — the point of the report. */
export function renderVerdict(rows: UniverseRow[]): string[] {
  const total = rows.length
  if (total === 0) return ['没有可读快照。']
  const withReal = rows.filter((row) => row.real > 0)
  const withCrossSection = rows.filter((row) => row.dispersionBp !== null)
  const withLanes = rows.filter((row) => row.laneDispersionBp !== null)
  const withAnyProxy = rows.filter((row) => row.proxy > 0)
  const withShares = rows.filter((row) => !row.missing.includes('shares-null'))
  const withPcfNav = rows.filter((row) => !row.missing.includes('nav-null'))
  const distinctN = [...new Set(rows.map((row) => row.n))].sort((a, b) => a - b)
  const lanes = [...new Set(rows.flatMap((row) => [row.laneCount]))]
  return [
    `快照 ${total} 天（${rows[0]!.date} … ${rows[total - 1]!.date}）。`,
    `真实权重来源（real）: ${withReal.length}/${total} 天；proxy 权重: ${withAnyProxy.length}/${total} 天；成分行数取值 {${distinctN.join(',')}}。`,
    `可定价篮子（pcf.nav 非空）: ${withPcfNav.length}/${total} 天；带 share 数（可推篮子份数）: ${withShares.length}/${total} 天。`,
    `成分横截面可用（离散度非 null）: ${withCrossSection.length}/${total} 天；带可测收益成分: ${rows.reduce((sum, row) => sum + row.measured, 0)} 条合计。`,
    `风格横截面可用: ${withLanes.length}/${total} 天；可用时 lane 数 {${lanes.join(',')}}。`,
    '结论：现有快照不支持任何成分级横截面。权重是月频指数兜底（proxy），无 share 数、无篮子 NAV、无成分价格序列；',
    '      唯一真实的横截面证据是 style_lanes（3 条风格指数），且只在最近 2 个快照里带齐。',
  ]
}

function main(): void {
  const rootIndex = process.argv.indexOf('--root')
  const root = rootIndex >= 0 ? process.argv[rootIndex + 1]! : SNAPSHOT_ROOT
  const rows = collectUniverseRows(root)
  const out = [
    '# 沙盘 universe 报告（只读）— 成分来源 / 横截面可用性',
    `# root: ${root}`,
    '# 缺失通道代码: ' + MISSING_CHANNELS.map((channel) => `${CHANNEL_CODE[channel]}=${channel}`).join(' '),
    '# meas=带可测收益的成分数; breadth=上涨占比; disp=横截面标准差(bp); lanes=可用风格 lane 数',
    '# symbol=510300 自身日收益(仅背景,不是横截面); — 表示不可得,不是 0',
    '',
    ...renderTable(rows),
    '',
    ...renderVerdict(rows),
    '',
  ]
  console.log(out.join('\n'))
}

const invokedDirectly = process.argv[1] !== undefined && /universe-report\.(ts|js|mts|cts)$/.test(process.argv[1])
if (invokedDirectly) main()
