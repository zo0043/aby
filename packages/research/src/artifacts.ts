import { createHash, randomUUID } from 'node:crypto'
import { constants, linkSync } from 'node:fs'
import { lstat, mkdir, open, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export type ArtifactJson = null | boolean | number | string | readonly ArtifactJson[] | { readonly [key: string]: ArtifactJson }

export interface ArtifactIdentity {
  kind: string
  version: string
  /** Include only inputs that affect this stage, with source and policy versions. */
  dependencies: Readonly<Record<string, ArtifactJson>>
}

export interface ArtifactResult<T extends ArtifactJson> {
  key: string
  hit: boolean
  value: T
}

export type ArtifactHit<T extends ArtifactJson> = ArtifactResult<T> & { hit: true }

const FORMAT_VERSION = 1
const MAX_IDENTITY_BYTES = 64 * 1024
const MAX_RECORD_BYTES = 16 * 1024 * 1024
// Bounded append-only repair avoids racing an unlink/rename against a good commit.
const RECORD_SLOTS = 4
const FLIGHT_LIMIT = 128
const flights = new Map<string, Promise<ArtifactResult<ArtifactJson>>>()
const decoder = new TextDecoder('utf-8', { fatal: true })
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException)?.code

/** Plain JSON only; never let JSON.stringify silently erase a dependency. */
function canonical(value: unknown, maxBytes: number): string {
  const parts: string[] = []
  let length = 0
  const push = (part: string) => {
    length += Buffer.byteLength(part)
    if (length > maxBytes) throw new Error('research artifact exceeds size limit')
    parts.push(part)
  }
  const quote = (value: string) => {
    if (value.length > maxBytes - length) throw new Error('research artifact exceeds size limit')
    push(JSON.stringify(value))
  }
  const visit = (input: unknown, depth: number) => {
    if (depth > 64) throw new Error('research artifact JSON exceeds nesting limit')
    if (input === null || typeof input === 'boolean') return push(String(input))
    if (typeof input === 'string') return quote(input)
    if (typeof input === 'number' && Number.isFinite(input)) return push(String(input))
    if (!input || typeof input !== 'object') throw new Error('research artifact requires plain JSON')
    if (Array.isArray(input)) {
      if (input.length > maxBytes - length) throw new Error('research artifact exceeds size limit')
      if (Reflect.ownKeys(input).length !== input.length + 1) throw new Error('research artifact requires dense JSON arrays')
      push('[')
      for (let i = 0; i < input.length; i++) {
        if (i) push(',')
        const descriptor = Object.getOwnPropertyDescriptor(input, i)
        if (!descriptor || !('value' in descriptor)) throw new Error('research artifact requires dense JSON arrays')
        visit(descriptor.value, depth + 1)
      }
      return push(']')
    }
    const prototype = Object.getPrototypeOf(input)
    if (prototype !== Object.prototype && prototype !== null) throw new Error('research artifact requires plain JSON')
    const keys = Object.keys(input).sort()
    if (keys.length !== Reflect.ownKeys(input).length) throw new Error('research artifact requires plain JSON records')
    push('{')
    for (let i = 0; i < keys.length; i++) {
      if (i) push(',')
      const key = keys[i]!
      const descriptor = Object.getOwnPropertyDescriptor(input, key)!
      if (!('value' in descriptor)) throw new Error('research artifact requires plain JSON records')
      quote(key)
      push(':')
      visit(descriptor.value, depth + 1)
    }
    push('}')
  }
  visit(value, 0)
  return parts.join('')
}

interface Address {
  bytes: string
  key: string
}

function addressFor(identity: ArtifactIdentity): Address {
  const bytes = canonical(identity, MAX_IDENTITY_BYTES)
  const parsed = JSON.parse(bytes) as ArtifactIdentity
  if (!parsed || Object.keys(parsed).length !== 3
    || typeof parsed.kind !== 'string' || !parsed.kind
    || typeof parsed.version !== 'string' || !parsed.version
    || !parsed.dependencies || typeof parsed.dependencies !== 'object' || Array.isArray(parsed.dependencies)) {
    throw new Error('invalid research artifact identity')
  }
  return { bytes, key: digest(bytes) }
}

export function keyFor(identity: ArtifactIdentity): string {
  return addressFor(identity).key
}

async function verified<T extends ArtifactJson>(path: string, address: Address): Promise<ArtifactHit<T> | undefined> {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ELOOP') return undefined
    throw error
  }
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES || stat.size === 0) return undefined
    // Consume at most the reported bytes plus one, even if the file grows.
    const buffer = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== stat.size) return undefined
    try {
      const record = JSON.parse(decoder.decode(buffer.subarray(0, length)))
      if (record?.formatVersion !== FORMAT_VERSION || record.key !== address.key
        || canonical(record.identity, MAX_IDENTITY_BYTES) !== address.bytes
        || digest(canonical(record.value, MAX_RECORD_BYTES)) !== record.valueHash) return undefined
      return { key: address.key, hit: true, value: record.value as T }
    } catch {
      return undefined
    }
  } finally {
    await file.close()
  }
}

/**
 * Disposable local cache, under a caller-owned root, not a run or evidence store.
 * A same-filesystem hard link publishes a synced, verified staging inode only
 * if the target is unoccupied. No lock or staging file can count as a hit.
 */
export class ResearchArtifactCache {
  private readonly dir: string

  constructor(root: string) {
    this.dir = join(resolve(root), 'research-artifacts-v' + FORMAT_VERSION)
  }

  async read<T extends ArtifactJson>(identity: ArtifactIdentity): Promise<ArtifactHit<T> | undefined> {
    return this.readAddress<T>(addressFor(identity))
  }

  getOrCompute<T extends ArtifactJson>(
    identity: ArtifactIdentity,
    compute: () => T | Promise<T>,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<ArtifactResult<T>> {
    return this.resolveRequest(identity, compute, signal)
  }

  private async resolveRequest<T extends ArtifactJson>(
    identity: ArtifactIdentity, compute: () => T | Promise<T>, signal?: AbortSignal,
  ): Promise<ArtifactResult<T>> {
    signal?.throwIfAborted()
    const address = addressFor(identity)
    // Independent cancellation must not cancel or inherit another caller's work.
    if (signal) return this.computeOrRead(address, compute, signal)
    const flightKey = join(this.dir, address.key)
    const current = flights.get(flightKey)
    if (current) return current as Promise<ArtifactResult<T>>
    if (flights.size >= FLIGHT_LIMIT) return this.computeOrRead(address, compute)
    const flight = this.computeOrRead(address, compute)
    flights.set(flightKey, flight)
    try {
      return await flight
    } finally {
      flights.delete(flightKey)
    }
  }

  private async directoryExists(): Promise<boolean> {
    try {
      if (!(await lstat(this.dir)).isDirectory()) throw new Error('research artifact directory is not a regular directory')
      return true
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false
      throw error
    }
  }

  private path(key: string, slot: number): string {
    return join(this.dir, key + (slot ? '.repair-' + slot : '') + '.json')
  }

  private async readAddress<T extends ArtifactJson>(address: Address): Promise<ArtifactHit<T> | undefined> {
    if (!await this.directoryExists()) return undefined
    for (let slot = 0; slot < RECORD_SLOTS; slot++) {
      const hit = await verified<T>(this.path(address.key, slot), address)
      if (hit) return hit
    }
  }

  private async computeOrRead<T extends ArtifactJson>(
    address: Address, compute: () => T | Promise<T>, signal?: AbortSignal,
  ): Promise<ArtifactResult<T>> {
    const hit = await this.readAddress<T>(address)
    signal?.throwIfAborted()
    if (hit) return hit

    const value = await compute()
    signal?.throwIfAborted()
    const payload = canonical(value, MAX_RECORD_BYTES)
    const bytes = '{"formatVersion":' + FORMAT_VERSION + ',"identity":' + address.bytes
      + ',"key":"' + address.key + '","valueHash":"' + digest(payload) + '","value":' + payload + '}\n'
    if (Buffer.byteLength(bytes) > MAX_RECORD_BYTES) throw new Error('research artifact exceeds size limit')

    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    if (!await this.directoryExists()) throw new Error('research artifact directory disappeared')
    signal?.throwIfAborted()
    const staged = join(this.dir, '.' + randomUUID() + '.tmp')
    const file = await open(staged, 'wx', 0o600)
    try {
      try {
        await file.writeFile(bytes)
        await file.sync()
      } finally {
        await file.close()
      }
      const stagedRecord = await verified<T>(staged, address)
      if (!stagedRecord) throw new Error('research artifact failed verification before publish')
      for (let slot = 0; slot < RECORD_SLOTS; slot++) {
        signal?.throwIfAborted()
        const path = this.path(address.key, slot)
        // Cancellation and publication are ordered on this JS thread.
        try {
          linkSync(staged, path)
        } catch (error) {
          if (errorCode(error) !== 'EEXIST') throw error
          const winner = await verified<T>(path, address)
          signal?.throwIfAborted()
          if (winner) return winner
          continue
        }
        const directory = await open(this.dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        try {
          await directory.sync()
        } finally {
          await directory.close()
        }
        return { ...stagedRecord, hit: false }
      }
      throw new Error('research artifact repair slots exhausted')
    } finally {
      await unlink(staged)
    }
  }
}
