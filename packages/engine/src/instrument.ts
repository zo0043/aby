/** Instrument metadata for the single-ETF book and the synthetic futures reference book. */
export interface InstrumentSpec {
  symbol: string
  kind: 'etf' | 'futures' | 'stock'
  /**
   * Price × qty × multiplier yields CENTS (the codebase-wide notional unit).
   * ETF/stock: 100 shares/lot × 100 fen/yuan = 10,000... kept at 100 because the
   * codebase quotes ETF prices in yuan and treats `price×qty×100` as cents.
   * IF: 300 index points/contract × 100 fen = 30,000.
   */
  multiplier: number
  tickSize: number
  limitPct: number
}

const ETF: InstrumentSpec = { symbol: '510300', kind: 'etf', multiplier: 100, tickSize: 0.001, limitPct: 0.1 }
const FUTURES: InstrumentSpec = { symbol: 'IF', kind: 'futures', multiplier: 30_000, tickSize: 0.2, limitPct: 0.1 }
const STOCK: InstrumentSpec = { symbol: '*', kind: 'stock', multiplier: 100, tickSize: 0.01, limitPct: 0.1 }

export function instrumentSpec(symbol: string): InstrumentSpec {
  if (symbol === ETF.symbol) return ETF
  if (symbol === FUTURES.symbol) return FUTURES
  if (symbol.startsWith('51') || symbol.startsWith('15')) return { ...ETF, symbol }
  return { ...STOCK, symbol }
}

export function isEtfSymbol(symbol: string): boolean {
  return instrumentSpec(symbol).kind === 'etf'
}

export function tickSizeFor(symbol: string): number {
  return instrumentSpec(symbol).tickSize
}
