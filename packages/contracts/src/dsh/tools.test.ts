import { describe, expect, it } from 'vitest'
import {
  API_ERROR_SCHEMA,
  SANDBOX_CORE_TOOL_NAMES,
  SANDBOX_ERROR_CODES,
  SANDBOX_TOOL_JSON_SCHEMAS,
  SANDBOX_TOOL_OUTPUT_SCHEMA,
  SANDBOX_TOOL_PARAMETERS,
  SOURCE_MARK_SCHEMA,
  sandboxInputSchema,
} from './tools.ts'

describe('sandbox DSH schemas', () => {
  it('exposes exactly the six core tools with required input fields', () => {
    expect(SANDBOX_CORE_TOOL_NAMES).toEqual([
      'sandbox_run',
      'sandbox_inject_news',
      'sandbox_set_sentiment',
      'sandbox_get_state',
      'sandbox_score',
      'sandbox_leakage_probe',
    ])
    expect(SANDBOX_TOOL_JSON_SCHEMAS.sandbox_run.input).toMatchObject({
      type: 'object',
      required: ['date'],
      additionalProperties: false,
    })
    expect(SANDBOX_TOOL_PARAMETERS.sandbox_run.tickMinutes.enum).toEqual([1, 5])
    expect(SANDBOX_TOOL_PARAMETERS.sandbox_set_sentiment.temperature.required).toBe(true)
    expect(Object.keys(SANDBOX_TOOL_PARAMETERS.sandbox_get_state)).not.toContain('tickMinutes')
  })

  it('keeps the error envelope and requestId in one shared source', () => {
    expect(SANDBOX_TOOL_OUTPUT_SCHEMA.required).toEqual(['ok'])
    expect(API_ERROR_SCHEMA.required).toEqual(['code', 'message', 'requestId'])
    expect(SANDBOX_ERROR_CODES['sandbox/not-scorable']).toBeTruthy()
    expect(SANDBOX_ERROR_CODES['sandbox/branches-exhausted']).toBeTruthy()
  })

  it('requires a real/proxy/simulated source mark on data DTOs', () => {
    expect(SOURCE_MARK_SCHEMA.enum).toEqual(['real', 'proxy', 'simulated'])
  })

  it('converts the author DSL to stable JSON Schema snapshots', () => {
    expect(Object.fromEntries(Object.entries(SANDBOX_TOOL_JSON_SCHEMAS).map(([name, schema]) => [name, schema.input]))).toMatchSnapshot()
    expect(sandboxInputSchema({
      runId: { type: 'string', required: true },
      include: { type: 'array', items: { type: 'string', enum: ['price', 'flows'] } },
    })).toMatchSnapshot()
  })
})
