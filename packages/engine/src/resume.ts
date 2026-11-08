import type { Checkpoint, EngineEvent, RunResult } from '@aby/contracts'
import { canonicalJson, sha256Hex } from '@aby/contracts'
import { runScenario, type RunScenarioInput } from './engine.ts'

export interface ResumeInput extends RunScenarioInput {
  checkpoint: Checkpoint
  priorEvents?: EngineEvent[]
  priorCheckpoints?: Checkpoint[]
}

/**
 * Continue a crashed run from its last durable checkpoint. The resumed segment
 * starts at the checkpoint's event sequence so merging with the prior log
 * preserves continuity and the same eventLogHash as an uninterrupted run.
 */
export async function resumeFromCheckpoint(input: ResumeInput): Promise<RunResult> {
  const { checkpoint, priorEvents = [], priorCheckpoints = [], ...runInput } = input
  const result = await runScenario({
    ...runInput,
    forkFrom: checkpoint,
    startSeq: checkpoint.eventSeq,
    branch: runInput.branch ?? {
      branchId: checkpoint.branchId,
      runId: runInput.runId ?? `run-${runInput.scenario.tradingDay}-${runInput.scenario.seed}`,
      createdAtTick: -1,
      trigger: 'baseline',
      label: '基线',
      scored: true,
    },
  })
  const events = [
    ...priorEvents.filter((event) => event.seq <= checkpoint.eventSeq),
    ...result.events,
  ]
  const checkpoints = [
    ...priorCheckpoints.filter((item) => item.tickIndex <= checkpoint.tickIndex),
    ...result.checkpoints.filter((item) => item.tickIndex > checkpoint.tickIndex),
  ]
  return {
    ...result,
    events,
    checkpoints,
    eventLogHash: sha256Hex(canonicalJson(events)),
  }
}

export class SandboxCancelledError extends Error {
  readonly code = 'sandbox/cancelled'
  constructor() {
    super('run cancelled')
    this.name = 'SandboxCancelledError'
  }
}

export function isCancellation(error: unknown): boolean {
  return error instanceof SandboxCancelledError || (error instanceof Error && error.message === 'sandbox/cancelled')
}
