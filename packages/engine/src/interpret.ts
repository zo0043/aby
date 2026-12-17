/**
 * DS-6: cohort-specific news interpretation and arrival delay.
 *
 * The raw sidecar tone is not a market-wide belief. Institutions, active traders
 * and retail receive the same headline through different channels, at different
 * times, and sometimes read it in opposite directions (e.g. good news sold into
 * strength, rumors treated as contrarian noise).
 *
 * Priors are frozen model parameters, not fitted on the replay day. Explicit
 * NewsItem.interpretations override them; unknown categories retain the legacy
 * behaviour byte-for-byte.
 */

import type { Cohort, Instant, NewsItem } from '@aby/contracts'
import { clamp } from '@aby/contracts'
import { addDays, isTradingDay } from './time.ts'

export interface PriorRow {
  /** tone' = 0.5 + bias + slope * (rawTone - 0.5) */
  bias: number
  slope: number
  lagMinutes: number
  salienceMult: number
  credibilityMult: number
}

export interface InterpretedNews {
  newsId: string
  category: string
  effectiveAt: Instant
  tone: number | null
  rawTone: number | null
  salience: number | null
  credibility: number
}

export const INTERPRET_PRIOR_VERSION = 'prior@2026-12'

/** Source credibility shared by interpretation and packet aggregation. */
export function sourceCredibility(sourceName: string): number {
  if (/新华社|证监会|上交所|深交所|证券时报|中国证券报|人民银行/.test(sourceName)) return 1
  if (/财联社|第一财经|证券日报|中证报|交易所/.test(sourceName)) return 0.85
  if (/用户注入|股吧|论坛|微博/.test(sourceName)) return 0.55
  return 0.7
}

/**
 * Conservative category inference for the current sidecar, which labels every
 * scraped row `news`. Explicit non-generic categories always win. A rumor is
 * identified by source credibility, not by tone.
 */
export function newsCategory(item: NewsItem): string {
  if (item.category && item.category !== 'news') return item.category
  if (sourceCredibility(item.sourceName) <= 0.55) return 'rumor'
  const text = `${item.title} ${item.body ?? ''}`
  if (/降准|降息|央行|人民银行|证监会|监管|产业政策|国常会|政策/.test(text)) return 'policy'
  if (/GDP|CPI|PMI|美联储|人民币|宏观|通胀|就业/.test(text)) return 'macro'
  if (/两融|融资|北向|资金流|净流入|净流出|ETF.*流入|ETF.*流出/.test(text)) return 'liquidity'
  if (/业绩|营收|净利润|公司|个股|上市/.test(text)) return 'company'
  return 'news'
}

const identity = (lagMinutes = 0): PriorRow => ({ bias: 0, slope: 1, lagMinutes, salienceMult: 1, credibilityMult: 1 })

/**
 * Frozen default priors. `news` is the honest fallback for unclassified rows;
 * unlike the old broadcast, it still differentiates arrival time and attention.
 */
export const INTERPRET_PRIOR: Record<string, Partial<Record<Cohort, PriorRow>>> = {
  policy: {
    institution: { bias: 0.02, slope: 0.9, lagMinutes: 0, salienceMult: 1, credibilityMult: 1.2 },
    quant: { bias: 0.02, slope: 0.9, lagMinutes: 0, salienceMult: 1, credibilityMult: 1.2 },
    retail: { bias: 0, slope: 1.2, lagMinutes: 45, salienceMult: 1.3, credibilityMult: 1 },
    hot_money: { bias: 0, slope: 1.1, lagMinutes: 10, salienceMult: 1.2, credibilityMult: 1 },
    foreign: { bias: 0, slope: 0.8, lagMinutes: 5, salienceMult: 0.9, credibilityMult: 1 },
  },
  macro: {
    institution: { bias: 0, slope: 1, lagMinutes: 0, salienceMult: 1, credibilityMult: 1.1 },
    quant: { bias: 0, slope: 1, lagMinutes: 0, salienceMult: 1, credibilityMult: 1.1 },
    retail: { bias: 0, slope: 0.8, lagMinutes: 60, salienceMult: 0.9, credibilityMult: 1 },
    hot_money: { bias: 0, slope: 0.9, lagMinutes: 15, salienceMult: 1, credibilityMult: 1 },
    foreign: { bias: 0, slope: 1, lagMinutes: 0, salienceMult: 1, credibilityMult: 1.1 },
  },
  company_good: {
    institution: { bias: -0.08, slope: 0.7, lagMinutes: 0, salienceMult: 0.9, credibilityMult: 1.1 },
    quant: { bias: -0.05, slope: 0.9, lagMinutes: 0, salienceMult: 1, credibilityMult: 1 },
    retail: { bias: 0.05, slope: 1.3, lagMinutes: 30, salienceMult: 1.3, credibilityMult: 0.9 },
    hot_money: { bias: 0, slope: 1, lagMinutes: 10, salienceMult: 1.1, credibilityMult: 1 },
    foreign: { bias: -0.03, slope: 0.9, lagMinutes: 5, salienceMult: 1, credibilityMult: 1 },
  },
  company_bad: {
    institution: { bias: 0, slope: 1.2, lagMinutes: 0, salienceMult: 1.2, credibilityMult: 1.1 },
    quant: { bias: 0, slope: 1.2, lagMinutes: 0, salienceMult: 1.2, credibilityMult: 1.1 },
    retail: { bias: -0.02, slope: 0.4, lagMinutes: 120, salienceMult: 0.5, credibilityMult: 1 },
    hot_money: { bias: -0.06, slope: -0.8, lagMinutes: 15, salienceMult: 1.1, credibilityMult: 1 },
    foreign: { bias: 0, slope: 1.1, lagMinutes: 5, salienceMult: 1.1, credibilityMult: 1 },
  },
  liquidity: {
    institution: { bias: 0, slope: 1.1, lagMinutes: 0, salienceMult: 1.1, credibilityMult: 1.1 },
    quant: { bias: 0, slope: 1.2, lagMinutes: 0, salienceMult: 1.2, credibilityMult: 1.1 },
    retail: { bias: 0, slope: 0.6, lagMinutes: 90, salienceMult: 0.8, credibilityMult: 1 },
    // Active traders react to flow immediately; identity keeps legacy tests and
    // avoids adding delay where the raw signal is already time-sensitive.
    hot_money: identity(0),
    foreign: { bias: 0, slope: 1, lagMinutes: 0, salienceMult: 1, credibilityMult: 1 },
  },
  rumor: {
    institution: { bias: -0.03, slope: -0.5, lagMinutes: 30, salienceMult: 0.6, credibilityMult: 0.3 },
    quant: { bias: -0.03, slope: -0.5, lagMinutes: 30, salienceMult: 0.6, credibilityMult: 0.3 },
    retail: { bias: 0, slope: 1.4, lagMinutes: 20, salienceMult: 1.4, credibilityMult: 0.9 },
    hot_money: { bias: 0.02, slope: 0.9, lagMinutes: 5, salienceMult: 1.1, credibilityMult: 0.7 },
    foreign: { bias: 0, slope: 0.2, lagMinutes: 30, salienceMult: 0.5, credibilityMult: 0.3 },
  },
  news: {
    institution: identity(0),
    quant: identity(0),
    retail: { bias: 0, slope: 1.1, lagMinutes: 45, salienceMult: 1.05, credibilityMult: 1 },
    hot_money: identity(0),
    foreign: identity(0),
  },
}

function stamp(day: string, minutes: number): Instant {
  const hour = Math.floor(minutes / 60)
  const minute = minutes % 60
  return `${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`
}

/** Add market minutes, skipping lunch, nights, weekends and holidays. */
export function addTradingMinutes(from: Instant, minutes: number): Instant {
  if (!Number.isFinite(minutes) || minutes <= 0) return from
  let remaining = Math.round(minutes)
  let day = from.slice(0, 10)
  for (let guard = 0; guard < 80 && remaining > 0; guard += 1) {
    if (!isTradingDay(day)) {
      day = addDays(day, 1)
      continue
    }
    for (const [open, close] of [[9 * 60 + 30, 11 * 60 + 30], [13 * 60, 15 * 60]] as Array<[number, number]>) {
      const start = Date.parse(stamp(day, open))
      const end = Date.parse(stamp(day, close))
      const cursor = Math.max(start, Date.parse(from))
      if (cursor >= end) continue
      const available = Math.round((end - cursor) / 60_000)
      if (remaining <= available) return stamp(day, open + Math.round((cursor - start) / 60_000) + remaining)
      remaining -= available
    }
    day = addDays(day, 1)
  }
  return from
}

/** Interpret one headline for one cohort; null means it has not arrived yet. */
export function interpretNews(item: NewsItem, cohort: Cohort, asOf: Instant): InterpretedNews | null {
  const category = newsCategory(item)
  const priorKey = category === 'company' && item.tone !== null
    ? (item.tone < 0.5 ? 'company_bad' : 'company_good')
    : category
  const prior = INTERPRET_PRIOR[priorKey]?.[cohort] ?? identity(0)
  const explicit = item.interpretations?.[cohort]
  const lagMinutes = Math.max(0, explicit?.lagMinutes ?? prior.lagMinutes)
  const effectiveAt = addTradingMinutes(item.availableAt, lagMinutes)
  if (Date.parse(asOf) < Date.parse(effectiveAt)) return null
  const rawTone = item.tone
  const tone = rawTone === null
    ? null
    : explicit?.tone !== undefined
      ? clamp(explicit.tone, 0, 1)
      : clamp(0.5 + prior.bias + prior.slope * (rawTone - 0.5), 0, 1)
  const salienceMult = explicit?.salienceMult ?? prior.salienceMult
  const credibilityMult = explicit?.credibilityMult ?? prior.credibilityMult
  return {
    newsId: item.newsId,
    category,
    effectiveAt,
    tone,
    rawTone,
    salience: item.salience === null ? null : clamp(item.salience * salienceMult, 0, 1),
    credibility: clamp(sourceCredibility(item.sourceName) * credibilityMult, 0, 1),
  }
}
