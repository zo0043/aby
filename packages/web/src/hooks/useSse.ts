import { useEffect, useRef, useState } from 'react'
import type { SseEvent } from '@aby/contracts'

export type SseStatus = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'polling' | 'unauthorized'

export interface SseFrame {
  id?: number
  event: string
  data: SseEvent
}

export interface UseSseOptions {
  url: string | null
  enabled: boolean
  headers: () => Record<string, string>
  onEvent: (frame: SseFrame) => void
  onUnauthorized?: () => void
  retryMs?: number
  pollingAfter?: number
}

interface ParsedFrame {
  id?: number
  event: string
  data?: string
}

/** Parse one SSE block (`id:`, `event:`, `data:`, `:` comments) without EventSource. */
export function parseSseBlock(block: string): ParsedFrame | undefined {
  let id: number | undefined
  let event = 'message'
  const data: string[] = []
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '' || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'id') {
      const numeric = Number(value)
      if (Number.isFinite(numeric)) id = numeric
    } else if (field === 'event') {
      event = value || 'message'
    } else if (field === 'data') {
      data.push(value)
    }
  }
  if (data.length === 0) return undefined
  return { id, event, data: data.join('\n') }
}

/**
 * Live state stream over `fetch` + ReadableStream (EventSource cannot send the token header).
 * Reconnects with Last-Event-ID/since; falls back to `polling` status after repeated failures so
 * the caller can poll. A 401 surfaces as `unauthorized` and stops retrying.
 */
export function useSse(options: UseSseOptions): { status: SseStatus; lastId: number | undefined } {
  const { url, enabled, retryMs = 2_000, pollingAfter = 3 } = options
  const [status, setStatus] = useState<SseStatus>('idle')
  const [lastId, setLastId] = useState<number | undefined>(undefined)
  const optionsRef = useRef(options)
  optionsRef.current = options
  const lastIdRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    if (!enabled || !url) {
      setStatus('idle')
      return
    }
    lastIdRef.current = undefined
    setLastId(undefined)
    let stopped = false
    let failures = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined

    const schedule = (delay: number): void => {
      if (stopped) return
      timer = setTimeout(() => { void connect() }, delay)
    }

    const connect = async (): Promise<void> => {
      if (stopped) return
      controller = new AbortController()
      const since = lastIdRef.current
      const target = new URL(url, location.href)
      if (since !== undefined) target.searchParams.set('since', String(since))
      setStatus(failures === 0 ? 'connecting' : failures >= pollingAfter ? 'polling' : 'reconnecting')
      try {
        const response = await fetch(target.toString(), {
          headers: {
            accept: 'text/event-stream',
            ...(since !== undefined ? { 'last-event-id': String(since) } : {}),
            ...optionsRef.current.headers(),
          },
          cache: 'no-store',
          signal: controller.signal,
        })
        if (response.status === 401 || response.status === 403) {
          setStatus('unauthorized')
          optionsRef.current.onUnauthorized?.()
          return
        }
        if (!response.ok || !response.body) throw new Error(`SSE ${response.status}`)
        failures = 0
        setStatus('live')
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!stopped) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let boundary = buffer.indexOf('\n\n')
          while (boundary >= 0) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            const parsed = parseSseBlock(block)
            if (parsed?.data) {
              try {
                const event = JSON.parse(parsed.data) as SseEvent
                if (parsed.id !== undefined) {
                  lastIdRef.current = parsed.id
                  setLastId(parsed.id)
                }
                optionsRef.current.onEvent({ id: parsed.id, event: parsed.event, data: event })
              } catch {
                // Ignore malformed payloads; heartbeat/comments never reach here.
              }
            }
            boundary = buffer.indexOf('\n\n')
          }
        }
        throw new Error('stream closed')
      } catch {
        if (stopped) return
        failures += 1
        setStatus(failures >= pollingAfter ? 'polling' : 'reconnecting')
        controller?.abort()
        schedule(failures >= pollingAfter ? Math.max(retryMs * 2, 5_000) : retryMs)
        return
      }
      if (!stopped) schedule(retryMs)
    }

    void connect()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      controller?.abort()
    }
  }, [url, enabled, retryMs, pollingAfter])

  return { status, lastId }
}
