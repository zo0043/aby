/** P3-4: task-mode definitions — same data, three time perspectives. */
export type PanelMode = 'after' | 'pre' | 'review' | 'all'

export const MODES: PanelMode[] = ['after', 'pre', 'review', 'all']

export function modeFromQuery(search: string): PanelMode {
  const raw = new URLSearchParams(search).get('mode')
  return MODES.includes(raw as PanelMode) ? (raw as PanelMode) : 'all'
}

/** Card visibility per mode (App.tsx card ids). 'all' shows everything (regression baseline). */
export const CARDS_BY_MODE: Record<Exclude<PanelMode, 'all'>, { primary: string[]; hidden: string[] }> = {
  after: {
    primary: ['card-price', 'card-flow', 'card-intent'],
    hidden: ['card-score', 'card-preopen', 'card-batch', 'card-audit', 'card-basket', 'card-social'],
  },
  pre: {
    primary: ['card-preopen', 'card-news'],
    hidden: ['card-price', 'card-flow', 'card-score', 'card-gap', 'card-inject', 'card-summary', 'card-agents'],
  },
  review: {
    primary: ['card-gap', 'card-forecast'],
    hidden: ['card-inject', 'card-preopen'],
  },
}

export function isCardVisible(cardId: string, mode: PanelMode): boolean {
  if (mode === 'all') return true
  const spec = CARDS_BY_MODE[mode]
  if (spec.hidden.includes(cardId)) return false
  return !spec.primary.includes(cardId) || true
}

export function isCardPrimary(cardId: string, mode: PanelMode): boolean {
  if (mode === 'all') return false
  return CARDS_BY_MODE[mode]?.primary.includes(cardId) ?? false
}
