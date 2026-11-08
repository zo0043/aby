import type { OrderIntent, Shares } from '@aby/contracts'

export interface SealEntry {
  order: OrderIntent
  enqueuedSeq: number
  filledQty: Shares
}

export interface SealMatch {
  order: OrderIntent
  qty: Shares
}

export interface SealState {
  sealedVolume: Shares
  broken: boolean
  matchedVolume: Shares
}

export class SealQueue {
  private entries: SealEntry[] = []
  private sequence = 0

  get size(): number {
    return this.entries.length
  }

  get total(): Shares {
    return this.entries.reduce((sum, entry) => sum + Math.max(0, entry.order.qty - entry.filledQty), 0)
  }

  enqueue(order: OrderIntent): void {
    if (order.qty <= 0) return
    const existing = this.entries.find((entry) => entry.order.orderId === order.orderId)
    if (existing) existing.order = { ...existing.order, qty: Math.max(existing.order.qty, order.qty) }
    else this.entries.push({ order: { ...order }, enqueuedSeq: ++this.sequence, filledQty: 0 })
  }

  match(availableVolume: Shares): SealMatch[] {
    let remaining = Math.max(0, Math.floor(availableVolume))
    const matches: SealMatch[] = []
    for (const entry of this.entries) {
      if (remaining <= 0) break
      const openQty = Math.max(0, entry.order.qty - entry.filledQty)
      const qty = Math.min(openQty, remaining)
      if (qty <= 0) continue
      entry.filledQty += qty
      remaining -= qty
      matches.push({ order: entry.order, qty })
    }
    this.entries = this.entries.filter((entry) => entry.order.qty - entry.filledQty > 0)
    return matches
  }

  orders(): OrderIntent[] {
    return this.entries.map((entry) => ({ ...entry.order, qty: Math.max(0, entry.order.qty - entry.filledQty) }))
  }

  clear(): void {
    this.entries = []
  }
}

export function evaluateSeal(input: {
  previousSealed: Shares
  matchedVolume: Shares
  averageSealed: Shares
  sellPressure: Shares
  capPerTick: Shares
  gamma?: number
}): SealState & { priceAdjustment: number } {
  const sealedVolume = Math.max(0, input.previousSealed - input.matchedVolume)
  const broken = input.previousSealed > 0 &&
    (sealedVolume < 0.3 * Math.max(1, input.averageSealed) || input.sellPressure > 2 * Math.max(1, input.capPerTick))
  return {
    sealedVolume,
    broken,
    matchedVolume: input.matchedVolume,
    priceAdjustment: broken ? -(input.gamma ?? 0.01) : 0,
  }
}

export function averageSealed(previous: number, current: number, alpha = 0.2): number {
  if (previous <= 0) return current
  return previous * (1 - alpha) + current * alpha
}
