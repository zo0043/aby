import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SseEvent, StateView } from '@aby/contracts'

export interface SseHubOptions {
  /** Frames kept per run/branch for Last-Event-ID replay. */
  ringSize?: number
  /** SSE comment heartbeat interval. Spec: 15s. */
  heartbeatMs?: number
  /** How often the hub checks the runtime state signature. */
  pollMs?: number
}

interface SseFrame {
  id: number
  name: string
  event: SseEvent
}

interface SseClient {
  runId: string
  branchId: string
  res: ServerResponse
}

interface Pump {
  poll: ReturnType<typeof setInterval>
  heartbeat: ReturnType<typeof setInterval>
  signature: string
  error?: string
}

/** Hello payload: transported as an `event: hello` frame whose data still matches contracts `SseEvent`. */
export interface SseHelloPayload {
  hello: true
  serverSeq: number
  state: StateView
}

const keyOf = (runId: string, branchId: string): string => `${runId}::${branchId}`

/**
 * Returns a cheap version marker for a StateView. The engine run is synchronous today, so
 * tick/market/branch changes are the only observable mutations; if the engine later streams
 * ticks this signature changes with them.
 */
export function stateSignature(state: StateView): string {
  return [
    state.tick,
    state.market.last,
    state.market.volume,
    state.branches.map((branch) => `${branch.branchId}:${branch.active ? 1 : 0}`).join(','),
    state.news.length,
    state.agents.length,
  ].join('|')
}

/**
 * In-memory fan-out for `/api/runs/:id/events`: monotonic ids, per run/branch ring buffer,
 * Last-Event-ID / since replay, hello + full snapshot fallback, 15s heartbeat and a ref-counted
 * state watcher that never touches run execution (disconnect cannot cancel a run).
 */
export class SseHub {
  private sequence = 0
  private readonly ringSize: number
  private readonly heartbeatMs: number
  private readonly pollMs: number
  private readonly frames = new Map<string, SseFrame[]>()
  private readonly pumps = new Map<string, Pump>()
  private readonly clients = new Set<SseClient>()
  private readonly getState: (runId: string, branchId: string) => StateView
  private closed = false

  constructor(getState: (runId: string, branchId: string) => StateView, options: SseHubOptions = {}) {
    this.getState = getState
    this.ringSize = Math.max(1, options.ringSize ?? 200)
    this.heartbeatMs = Math.max(10, options.heartbeatMs ?? 15_000)
    this.pollMs = Math.max(10, options.pollMs ?? 1_000)
  }

  get subscriberCount(): number {
    return this.clients.size
  }

  get lastId(): number {
    return this.sequence
  }

  subscribe(req: IncomingMessage, res: ServerResponse, runId: string, branchId: string, since?: number): void {
    if (this.closed) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: { code: 'sandbox/unavailable', message: 'event hub closed' } }))
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    const client: SseClient = { runId, branchId, res }
    this.clients.add(client)
    const key = keyOf(runId, branchId)
    const buffer = this.frames.get(key) ?? []
    const replayable = since !== undefined && buffer.length > 0 && since >= buffer[0]!.id - 1 && since <= this.sequence
    try {
      if (!replayable) {
        this.sendHello(client, key)
      } else {
        for (const frame of buffer) {
          if (frame.id > since) this.writeFrame(client, frame)
        }
        const lastState = [...buffer].reverse().find((frame) => frame.event.type === 'state' && !(frame.event.payload as SseHelloPayload | undefined)?.hello)
        const current = this.getState(runId, branchId)
        if (!lastState || stateSignature(lastState.event.payload as StateView) !== stateSignature(current)) {
          this.publish(runId, branchId, current)
        }
      }
      this.ensurePump(runId, branchId)
    } catch (error) {
      this.sendEvent(client, 'error', {
        type: 'error',
        runId,
        branchId,
        tick: 0,
        at: new Date().toISOString(),
        payload: { code: codeOf(error), message: messageOf(error) },
      })
      this.detach(client)
      return
    }
    const drop = (): void => this.detach(client)
    req.on('close', drop)
    req.on('error', drop)
  }

  close(): void {
    this.closed = true
    for (const pump of this.pumps.values()) {
      clearInterval(pump.poll)
      clearInterval(pump.heartbeat)
    }
    this.pumps.clear()
    for (const client of this.clients) {
      this.sendEvent(client, 'error', {
        type: 'error',
        runId: client.runId,
        branchId: client.branchId,
        tick: 0,
        at: new Date().toISOString(),
        payload: { code: 'sandbox/panel-closed', message: 'panel server closed' },
      })
      client.res.end()
    }
    this.clients.clear()
    this.frames.clear()
  }

  private detach(client: SseClient): void {
    if (!this.clients.delete(client)) return
    if (!client.res.writableEnded) client.res.end()
    const key = keyOf(client.runId, client.branchId)
    if ([...this.clients].some((item) => keyOf(item.runId, item.branchId) === key)) return
    const pump = this.pumps.get(key)
    if (pump) {
      clearInterval(pump.poll)
      clearInterval(pump.heartbeat)
      this.pumps.delete(key)
    }
  }

  private ensurePump(runId: string, branchId: string): void {
    const key = keyOf(runId, branchId)
    if (this.pumps.has(key)) return
    const pump: Pump = {
      poll: setInterval(() => { this.tick(runId, branchId) }, this.pollMs),
      heartbeat: setInterval(() => { this.ping(key) }, this.heartbeatMs),
      signature: stateSignature(this.getState(runId, branchId)),
    }
    pump.poll.unref?.()
    pump.heartbeat.unref?.()
    this.pumps.set(key, pump)
  }

  private tick(runId: string, branchId: string): void {
    const key = keyOf(runId, branchId)
    const pump = this.pumps.get(key)
    if (!pump || this.closed) return
    let state: StateView
    try {
      state = this.getState(runId, branchId)
    } catch (error) {
      const message = messageOf(error)
      if (pump.error !== message) {
        pump.error = message
        this.broadcast(key, 'error', {
          type: 'error',
          runId,
          branchId,
          tick: 0,
          at: new Date().toISOString(),
          payload: { code: codeOf(error), message },
        })
      }
      return
    }
    pump.error = undefined
    const signature = stateSignature(state)
    if (signature === pump.signature) return
    pump.signature = signature
    this.publish(runId, branchId, state)
  }

  private sendHello(client: SseClient, key: string): void {
    const state = this.getState(client.runId, client.branchId)
    const payload: SseHelloPayload = { hello: true, serverSeq: this.sequence, state }
    const event: SseEvent<SseHelloPayload> = {
      type: 'state',
      runId: client.runId,
      branchId: client.branchId,
      tick: state.tick,
      at: new Date().toISOString(),
      payload,
    }
    this.writeFrame(client, { id: this.sequence, name: 'hello', event })
    const pump = this.pumps.get(key)
    if (pump) pump.signature = stateSignature(state)
  }

  private publish(runId: string, branchId: string, state: StateView): void {
    const key = keyOf(runId, branchId)
    this.sequence += 1
    const event: SseEvent<StateView> = {
      type: 'state',
      runId,
      branchId,
      tick: state.tick,
      at: new Date().toISOString(),
      payload: state,
    }
    const frame: SseFrame = { id: this.sequence, name: 'state', event }
    const buffer = this.frames.get(key) ?? []
    buffer.push(frame)
    while (buffer.length > this.ringSize) buffer.shift()
    this.frames.set(key, buffer)
    for (const client of this.clients) {
      if (keyOf(client.runId, client.branchId) !== key) continue
      this.writeFrame(client, frame)
    }
  }

  private broadcast(key: string, name: string, event: SseEvent): void {
    this.sequence += 1
    const frame: SseFrame = { id: this.sequence, name, event }
    const buffer = this.frames.get(key) ?? []
    buffer.push(frame)
    while (buffer.length > this.ringSize) buffer.shift()
    this.frames.set(key, buffer)
    for (const client of this.clients) {
      if (keyOf(client.runId, client.branchId) === key) this.writeFrame(client, frame)
    }
  }

  private ping(key: string): void {
    for (const client of this.clients) {
      if (keyOf(client.runId, client.branchId) !== key) continue
      if (!client.res.writableEnded) client.res.write(': ping\n\n')
    }
  }

  private sendEvent(client: SseClient, name: string, event: SseEvent): void {
    this.writeFrame(client, { id: this.sequence, name, event })
  }

  private writeFrame(client: SseClient, frame: SseFrame): void {
    if (client.res.writableEnded) return
    client.res.write(`id: ${frame.id}\nevent: ${frame.name}\ndata: ${JSON.stringify(frame.event)}\n\n`)
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : 'sandbox/event-error'
}
