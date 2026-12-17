import { describe, expect, it } from 'vitest'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { InformationPacket } from '@aby/contracts'
import { DshLlmClient, DshDirectionProbe, parseAnalysisJson, parseDecisionJson } from './llmClient.ts'

function packet(): InformationPacket {
  return {
    packetId: 'p',
    hash: 'h',
    asOf: '2026-01-06T10:00:00+08:00',
    tickIndex: 6,
    agentId: 'RL001',
    role: 'retail_momentum',
    cohort: 'retail',
    market: { last: 4, ret1: 0, ret5: 0, vol20: 0.001, volume: 0, limitState: 'none' },
    news: [],
    signals: { moneyflow: null, fundamentals: null, orderflow: null },
    channelWeights: { news: 3, social: 3, moneyflow: 1, fundamentals: 1, premium_basis: 0, orderflow: 1, private: 3 },
    private: {
      cash: 100,
      positions: [],
      pnlDay: 0,
      costBasis: 4,
      memoryDigest: { recentPnl: [], recentDecisions: [], summary: '', updatedAt: '2026-01-06T09:30:00+08:00' },
      traits: { riskAversion: 0.2, lossAversion: 2, overconfidence: 0.5, herding: 0.5, attention: 0.5, disposition: 0.5, patience: 0.5, trust: 0.5 },
      states: { fear: 0.2, greed: 0.2, confidence: 0.5, stress: 0.1, regret: 0 },
      beliefs: { expectedReturn: 0, uncertainty: 0.01, perceivedTone: 0.5, perceivedCrowd: 0.5, perceivedInstitution: 0.5, anchorPrice: 4 },
    },
    flags: { missingChannels: [], truncated: false, packetInjected: true, newsUnscored: 0 },
  }
}

function mockRuntime(chunks: unknown[]): LlmRuntime {
  return {
    stream: () => (async function* () {
      for (const chunk of chunks) yield chunk
    })(),
  } as unknown as LlmRuntime
}

describe('DSH LLM client', () => {
  it('parses fenced JSON decisions', () => {
    const decision = parseDecisionJson('```json\n{"action":"buy","qty":100,"reason":"看多","confidence":0.7}\n```')
    expect(decision.action).toBe('buy')
    expect(decision.qty).toBe(100)
    expect(decision.confidence).toBe(0.7)
  })

  it('rejects malformed decisions', () => {
    expect(() => parseDecisionJson('not json')).toThrow(/llm_invalid_json/)
    expect(() => parseDecisionJson('{"action":"hold","qty":1.5,"reason":"x","confidence":0.5}')).toThrow(/qty/)
  })

  it('parses explanatory analysis and rejects trade fields', () => {
    const analysis = parseAnalysisJson('{"narrative":"叙事","anomalies":["放量"],"scenarioTags":["轮动"],"confidence":0.6}')
    expect(analysis.narrative).toBe('叙事')
    expect(analysis.anomalies).toEqual(['放量'])
    expect(() => parseAnalysisJson('{"narrative":"x","anomalies":[],"scenarioTags":[],"confidence":0.5,"action":"buy"}')).toThrow(/未知字段/)
  })

  it('streams through the DSH service and returns text deltas', async () => {
    const client = new DshLlmClient({ llm: mockRuntime([
      { type: 'text-delta', index: 0, text: '{"action":"hold",' },
      { type: 'text-delta', index: 0, text: '"qty":0,"reason":"观望","confidence":0.4}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), model: 'deepseek-v4-flash' })
    const response = await client.decide({ agentId: 'RL001', role: 'retail_momentum', packet: packet(), promptHash: 'h' })
    expect(response.action).toBe('hold')
    expect(client.model).toBe('deepseek-v4-flash')
  })

  it('surfaces terminal provider failures', async () => {
    const client = new DshLlmClient({ llm: mockRuntime([
      { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad key' } } },
    ]) })
    await expect(client.decide({ agentId: 'RL001', role: 'retail_momentum', packet: packet(), promptHash: 'h' })).rejects.toThrow(/AUTH/)
  })

  it('leakage probe sends only the date, with no prices or headlines', async () => {
    let prompt = ''
    const llm = {
      stream: (options: { messages: Array<{ content: Array<{ text: string }> }> }) => (async function* () {
        prompt = options.messages[0]!.content[0]!.text
        yield { type: 'text-delta', index: 0, text: '{"direction":"up"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })(),
    } as unknown as LlmRuntime
    const probe = new DshDirectionProbe({ llm })
    await expect(probe.predict('2026-01-06', {} as never)).resolves.toBe('up')
    expect(prompt).toContain('2026-01-06')
    expect(prompt).not.toContain('收盘价')
    expect(prompt).not.toContain('新闻')
    expect(prompt).not.toMatch(/\d+\.\d+/)
  })
})
