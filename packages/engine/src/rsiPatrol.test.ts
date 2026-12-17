import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { Rng } from './rng.ts'
import type { StructuralParameters } from '@aby/contracts'
import {
  CandidateRegistry,
  MIN_PATROL_PERIODS,
  StructuralMutationError,
  applyStructuralChange,
  evaluateCandidate,
  patrol,
  periodsForPower,
  snapshotOf,
  structuralShaOf,
  type EvaluationInput,
} from './rsiPatrol.ts'

const BASE: StructuralParameters = {
  impactCoefficient: 1.5,
  marginMaintenanceRatio: 1.3,
  redemptionSensitivity: 1,
  stopLossPct: 0.1,
  liquidationPct: 0.15,
  stateSupportBudgetFraction: 0.8,
}

let dir: string
let path: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aby-rsi-'))
  path = join(dir, 'candidates.jsonl')
})

function registry(): CandidateRegistry {
  return new CandidateRegistry(path, { now: () => '2026-12-04T00:00:00.000Z' })
}

function define(base = BASE, note = 'hypothesis: tighter stop reduces drawdown') {
  return registry().define({
    paramsSha: 'a'.repeat(64),
    engineSha: 'b'.repeat(64),
    structural: base,
    note,
  })
}

/** Chronological dates, `n` of them. */
function dates(n: number): string[] {
  const out: string[] = []
  for (let index = 0; index < n; index += 1) {
    const date = new Date(Date.UTC(2026, 0, 5))
    date.setUTCDate(date.getUTCDate() + index)
    out.push(date.toISOString().slice(0, 10))
  }
  return out
}

/** Paired arms where the candidate's loss is `effect` lower every day, plus deterministic noise. */
function paired(n: number, effect: number, noise = 0, seed = 42): EvaluationInput {
  const rng = new Rng(seed)
  return {
    dates: dates(n),
    incumbent: Array.from({ length: n }, () => 1),
    candidate: Array.from({ length: n }, () => 1 - effect + (noise === 0 ? 0 : rng.normal() * noise)),
  }
}

describe('periodsForPower is computed from the exact binomial', () => {
  it('matches the ledger constant at m=1 and the m=5 figure the audit computed', () => {
    expect(periodsForPower(1)).toBe(37)
    expect(periodsForPower(5)).toBe(64)
  })

  it('is monotone in the family size', () => {
    const family = [1, 2, 3, 5, 10, 20].map((m) => periodsForPower(m))
    for (let index = 1; index < family.length; index += 1) {
      expect(family[index]!).toBeGreaterThanOrEqual(family[index - 1]!)
    }
  })
})

describe('pre-registration: a candidate must exist before it can be scored', () => {
  it('refuses to evaluate an unregistered id', () => {
    const reg = registry()
    expect(() => evaluateCandidate(reg, 'f'.repeat(64), paired(200, 0.5))).toThrow(/未登记/)
  })

  it('refuses to patrol an unregistered id', () => {
    const reg = registry()
    const candidate = define()
    expect(() => patrol(reg, { incumbent: snapshotOf(BASE), candidate: 'f'.repeat(64) })).toThrow(/未登记/)
  })

  it('is idempotent for the same body and distinct for a different one', () => {
    const reg = registry()
    const first = reg.define({ paramsSha: 'a'.repeat(64), engineSha: 'b'.repeat(64), structural: BASE, note: 'n1' })
    const again = reg.define({ paramsSha: 'a'.repeat(64), engineSha: 'b'.repeat(64), structural: BASE, note: 'n2' })
    expect(again.candidateId).toBe(first.candidateId)
    expect(reg.list()).toHaveLength(1)

    const tweaked = reg.define({
      paramsSha: 'a'.repeat(64),
      engineSha: 'b'.repeat(64),
      structural: { ...BASE, stopLossPct: 0.08 },
      note: 'n3',
    })
    expect(tweaked.candidateId).not.toBe(first.candidateId)
    expect(reg.list()).toHaveLength(2)
  })

  it('rejects a candidate with no falsifiable note', () => {
    expect(() => registry().define({
      paramsSha: 'a'.repeat(64), engineSha: 'b'.repeat(64), structural: BASE, note: '  ',
    })).toThrow(/可证伪/)
  })

  it('keeps the registry hash chain intact as candidates are added', () => {
    const reg = registry()
    define()
    reg.define({
      paramsSha: 'a'.repeat(64), engineSha: 'b'.repeat(64),
      structural: { ...BASE, impactCoefficient: 1.1 }, note: 'n2',
    })
    expect(reg.verifyChain()).toBeNull()
    const records = reg.records()
    expect(records[0]!.prev).toBe('0'.repeat(64))
    expect(records[1]!.prev).toBe(records[0]!.hash)
  })

  it('links registration to the evidence ledger tip that preceded it', () => {
    const reg = registry()
    const candidate = reg.define({
      paramsSha: 'a'.repeat(64),
      engineSha: 'b'.repeat(64),
      structural: BASE,
      note: 'n',
      ledgerTip: 'c'.repeat(64),
    })
    expect(candidate.ledgerTip).toBe('c'.repeat(64))
    expect(reg.records()[0]!.ledgerTip).toBe('c'.repeat(64))
  })
})

describe('THE PIN: at n = 23 the verdict is always insufficient_power', () => {
  it('refuses to adopt an absurdly good candidate at n=23', () => {
    // A candidate that wins on every single day by the entire loss magnitude. If any effect
    // could be adopted, this is it — and it still must not be, because 23 days cannot license it.
    const reg = registry()
    const candidate = define()
    const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(23, 1.0))
    expect(evaluation.n).toBe(23)
    expect(evaluation.verdict).toBe('insufficient_power')
    expect(evaluation.verdict).not.toBe('adopt')
    expect(evaluation.reasons.join(' ')).toContain('下限')
  })

  it('holds across n = 1..44 whatever the effect size', () => {
    const reg = registry()
    const candidate = define()
    for (const n of [1, 5, 12, 23, 30, 44]) {
      const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(n, 1.0))
      expect(evaluation.verdict, `n=${n}`).toBe('insufficient_power')
    }
  })

  it('still refuses at exactly the 45-day floor when the family needs 64', () => {
    // Five registered candidates => requiredPeriods 64, so 45 days is NOT enough even though it
    // clears the bare floor. This is the distinction the audit insisted on.
    const reg = registry()
    for (let index = 0; index < 4; index += 1) {
      reg.define({
        paramsSha: 'a'.repeat(64), engineSha: 'b'.repeat(64),
        structural: { ...BASE, stopLossPct: 0.05 + index * 0.01 }, note: `dud ${index}`,
      })
    }
    const target = define()
    expect(reg.list()).toHaveLength(5)
    const evaluation = evaluateCandidate(reg, target.candidateId, paired(45, 1.0))
    expect(evaluation.familySize).toBe(5)
    expect(evaluation.requiredPeriods).toBe(64)
    expect(evaluation.verdict).toBe('insufficient_power')
    expect(evaluation.reasons.join(' ')).toContain('64')
  })
})

describe('adoption is gated on measured evidence, not on effect size', () => {
  it('refuses a huge effect when the paired series is strongly autocorrelated', () => {
    // Huge mean effect, but the difference series drifts so slowly that it carries far fewer
    // than 45 independent observations. Effective sample, not nominal n, decides.
    const reg = registry()
    const candidate = define()
    const n = 60
    const drift: number[] = []
    let value = 0
    for (let index = 0; index < n; index += 1) {
      value = 0.97 * value + 0.001
      drift.push(value)
    }
    const evaluation = evaluateCandidate(reg, candidate.candidateId, {
      dates: dates(n),
      incumbent: Array.from({ length: n }, () => 1),
      candidate: drift.map((d) => 1 - 0.9 + d),
    })
    expect(evaluation.n).toBe(60)
    expect(evaluation.nEff).toBeLessThan(MIN_PATROL_PERIODS)
    expect(evaluation.verdict).toBe('insufficient_power')
  })

  it('does adopt when the evidence is genuinely strong and independent', () => {
    // The gate must be able to say yes, otherwise it is decoration rather than a gate.
    const reg = registry()
    const candidate = define()
    const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(120, 0.4, 0.02))
    expect(evaluation.n).toBe(120)
    expect(evaluation.favoursCandidate).toBe(true)
    expect(evaluation.verdict).toBe('adopt')
  })

  it('does not adopt when the interval contains zero', () => {
    const reg = registry()
    const candidate = define()
    const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(120, 0.0, 0.5))
    expect(evaluation.favoursCandidate).toBe(false)
    expect(evaluation.verdict).toBe('not_significant')
  })
})

describe('the mutation tripwire', () => {
  it('throws for every non-adopt verdict', () => {
    const reg = registry()
    const candidate = define()
    for (const n of [1, 23, 44]) {
      const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(n, 1.0))
      expect(evaluation.verdict).not.toBe('adopt')
      expect(() => applyStructuralChange(evaluation, candidate)).toThrow(StructuralMutationError)
    }
  })

  it('throws for a not-significant verdict at a healthy sample size', () => {
    const reg = registry()
    const candidate = define()
    const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(120, 0.0, 0.5))
    expect(() => applyStructuralChange(evaluation, candidate)).toThrow(/需要 adopt/)
  })

  it('passes through only on a verified adopt', () => {
    const reg = registry()
    const candidate = define()
    const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(120, 0.4, 0.02))
    expect(evaluation.verdict).toBe('adopt')
    expect(applyStructuralChange(evaluation, candidate)).toEqual(candidate.structural)
  })

  it('refuses an evaluation computed for a different structural snapshot', () => {
    const reg = registry()
    const candidate = define()
    const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(120, 0.4, 0.02))
    const impostor = { ...candidate, structuralSha: 'e'.repeat(64) }
    expect(() => applyStructuralChange(evaluation, impostor)).toThrow(/哈希不符/)
  })
})

describe('patrol is rollback-only', () => {
  it('reverts to the exact prior structural hash when the candidate is worse', () => {
    const reg = registry()
    const incumbent = snapshotOf(BASE)
    const candidate = define({ ...BASE, stopLossPct: 0.2 })
    // Candidate loses by 0.3 every day: clearly worse.
    const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(120, -0.3, 0.02))
    expect(evaluation.favoursIncumbent).toBe(true)
    const result = patrol(reg, { incumbent, candidate: candidate.candidateId, evaluation })
    expect(result.action).toBe('revert')
    expect(result.structuralSha).toBe(incumbent.structuralSha)
    expect(result.structural).toEqual(BASE)
    expect(structuralShaOf(result.structural)).toBe(incumbent.structuralSha)
  })

  it('keeps the incumbent when the sample is too small to act either way', () => {
    const reg = registry()
    const incumbent = snapshotOf(BASE)
    const candidate = define({ ...BASE, stopLossPct: 0.2 })
    const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(23, -5, 0.01))
    const result = patrol(reg, { incumbent, candidate: candidate.candidateId, evaluation })
    expect(result.action).toBe('keep')
    expect(result.structuralSha).toBe(incumbent.structuralSha)
    expect(result.justification.note).toContain('缺乏依据')
  })

  it('never returns a structural snapshot that was not passed in', () => {
    const reg = registry()
    const incumbent = snapshotOf(BASE)
    const candidate = define({ ...BASE, stopLossPct: 0.2 })
    for (const effect of [-0.5, 0, 0.5]) {
      const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(120, effect, 0.02))
      const result = patrol(reg, { incumbent, candidate: candidate.candidateId, evaluation })
      // Even when the candidate is adopted-grade, patrol does not install it.
      expect(result.structuralSha).toBe(incumbent.structuralSha)
      expect(result.structural).toEqual(BASE)
      expect(['keep', 'revert']).toContain(result.action)
    }
  })

  it('refuses an evaluation belonging to another candidate', () => {
    const reg = registry()
    const a = define()
    const b = reg.define({
      paramsSha: 'a'.repeat(64), engineSha: 'b'.repeat(64),
      structural: { ...BASE, impactCoefficient: 2 }, note: 'b',
    })
    const evaluation = evaluateCandidate(reg, a.candidateId, paired(120, 0.4, 0.02))
    expect(() => patrol(reg, { incumbent: snapshotOf(BASE), candidate: b.candidateId, evaluation }))
      .toThrow(/评估结论属于/)
  })

  it('refuses to patrol without an evaluation at all', () => {
    const reg = registry()
    const candidate = define()
    expect(() => patrol(reg, { incumbent: snapshotOf(BASE), candidate: candidate.candidateId }))
      .toThrow(/不自行评分/)
  })
})

describe('kill switch', () => {
  it('appends abort records instead of rewriting the define record', () => {
    const reg = registry()
    const candidate = define()
    const before = reg.records()
    reg.abort([candidate.candidateId], 'withdrawn before scoring')
    const after = reg.records()
    expect(after).toHaveLength(before.length + 1)
    expect(after[0]).toEqual(before[0])
    expect(after[1]!.kind).toBe('abort')
    expect(after[1]!.abortedCandidateId).toBe(candidate.candidateId)
    expect(reg.verifyChain()).toBeNull()
  })

  it('marks the candidate aborted and blocks any evaluation', () => {
    const reg = registry()
    const candidate = define()
    reg.abort([candidate.candidateId], 'kill switch')
    expect(reg.get(candidate.candidateId).aborted).toBe(true)
    expect(() => evaluateCandidate(reg, candidate.candidateId, paired(200, 1)))
      .toThrow(/已被 abort/)
  })

  it('removes aborted candidates from the family, lowering the power requirement', () => {
    const reg = registry()
    for (let index = 0; index < 4; index += 1) {
      reg.define({
        paramsSha: 'a'.repeat(64), engineSha: 'b'.repeat(64),
        structural: { ...BASE, stopLossPct: 0.05 + index * 0.01 }, note: `other ${index}`,
      })
    }
    const target = define()
    expect(evaluateCandidate(reg, target.candidateId, paired(100, 0.4, 0.02)).familySize).toBe(5)
    const others = reg.list().filter((item) => item.candidateId !== target.candidateId).map((item) => item.candidateId)
    reg.abort(others, 'abandoned the sweep')
    const after = evaluateCandidate(reg, target.candidateId, paired(100, 0.4, 0.02))
    expect(after.familySize).toBe(1)
    expect(after.requiredPeriods).toBe(MIN_PATROL_PERIODS)
  })

  it('is idempotent and rejects unknown ids', () => {
    const reg = registry()
    const candidate = define()
    reg.abort([candidate.candidateId], 'once')
    expect(reg.abort([candidate.candidateId], 'again')).toHaveLength(0)
    expect(() => reg.abort(['f'.repeat(64)], 'nope')).toThrow(/未知候选/)
  })
})

describe('the registry chain stays intact through every operation', () => {
  it('verifies after define, evaluate, patrol, abort', () => {
    const reg = registry()
    const incumbent = snapshotOf(BASE)
    const candidate = define()
    expect(reg.verifyChain()).toBeNull()
    const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(120, -0.3, 0.02))
    expect(reg.verifyChain()).toBeNull()
    patrol(reg, { incumbent, candidate: candidate.candidateId, evaluation })
    expect(reg.verifyChain()).toBeNull()
    reg.abort([candidate.candidateId], 'done')
    expect(reg.verifyChain()).toBeNull()
  })

  it('detects tampering and localises it', () => {
    const reg = registry()
    define()
    reg.define({
      paramsSha: 'a'.repeat(64), engineSha: 'b'.repeat(64),
      structural: { ...BASE, impactCoefficient: 1.1 }, note: 'n2',
    })
    const lines = readFileSync(path, 'utf8').trim().split('\n')
    const tampered = JSON.parse(lines[0]!)
    tampered.note = 'rewritten after the fact'
    lines[0] = JSON.stringify(tampered)
    writeFileSync(path, `${lines.join('\n')}\n`, 'utf8')
    expect(new CandidateRegistry(path).verifyChain()).toBe(0)
  })
})

describe('determinism', () => {
  it('returns an identical evaluation for the same inputs', () => {
    const reg = registry()
    const candidate = define()
    const input = paired(90, 0.3, 0.05)
    const first = evaluateCandidate(reg, candidate.candidateId, input)
    const second = evaluateCandidate(reg, candidate.candidateId, input)
    expect(second).toEqual(first)
  })

  it('uses no Math.random', () => {
    const original = Math.random
    Math.random = () => {
      throw new Error('Math.random must not be used')
    }
    try {
      const reg = registry()
      const candidate = define()
      const evaluation = evaluateCandidate(reg, candidate.candidateId, paired(90, 0.3, 0.05))
      patrol(reg, { incumbent: snapshotOf(BASE), candidate: candidate.candidateId, evaluation })
    } finally {
      Math.random = original
    }
  })
})
