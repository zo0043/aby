/**
 * Canonical schemas for the six core sandbox tools.
 *
 * The host registers these exact parameter objects (no copy) and the web panel
 * consumes the same shared envelope. ``SANDBOX_TOOL_JSON_SCHEMAS`` is the
 * exported JSON Schema view used by tests and external integrations.
 */

export interface SandboxParameterProperty {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'json'
  required?: true
  enum?: readonly (string | number | boolean)[]
  items?: { type: 'string'; enum?: readonly string[] }
  oneOf?: readonly SandboxParameterProperty[]
  description?: string
}

export type SandboxParameterMap = Record<string, SandboxParameterProperty>

export const SANDBOX_TOOL_PARAMETERS = {
  sandbox_run: {
    date: { type: 'string', required: true, description: 'YYYY-MM-DD、next 或 live 下一交易日' },
    mode: { type: 'string', enum: ['replay', 'live'] },
    tickMinutes: { type: 'integer', enum: [1, 5] },
    seed: { type: 'integer' },
    agentCount: { type: 'integer' },
    socialGraph: { type: 'boolean' },
    contagion: { type: 'boolean' },
    arbitrage: { type: 'boolean' },
    waitMs: { type: 'integer', description: '等待上限；超时返回 running + progress' },
  },
  sandbox_inject_news: {
    runId: { type: 'string', required: true },
    atTick: { oneOf: [{ type: 'string' }, { type: 'integer' }], required: true, description: 'tick 序号或 HH:MM' },
    title: { type: 'string', required: true },
    body: { type: 'string' },
    tone: { type: 'number', description: '0 利空 ~ 1 利多' },
    audience: { type: 'string', enum: ['all', 'retail', 'institution', 'northbound'] },
  },
  sandbox_set_sentiment: {
    runId: { type: 'string', required: true },
    atTick: { oneOf: [{ type: 'string' }, { type: 'integer' }], required: true, description: 'tick 序号或 HH:MM' },
    temperature: { type: 'number', required: true, description: '-100 悲观 ~ 100 乐观' },
    audience: { type: 'string', enum: ['all', 'retail', 'institution', 'northbound'] },
  },
  sandbox_get_state: {
    runId: { type: 'string', required: true },
    branchId: { type: 'string' },
    tick: { type: 'integer' },
    include: { type: 'array', items: { type: 'string', enum: ['price', 'flows', 'agents', 'news', 'forecast', 'score', 'readiness'] } },
  },
  sandbox_score: {
    runId: { type: 'string', required: true },
    branchId: { type: 'string' },
  },
  sandbox_leakage_probe: {
    days: { type: 'integer' },
    model: { type: 'string' },
    seed: { type: 'integer' },
  },
} as const satisfies Record<string, SandboxParameterMap>

export const SANDBOX_CORE_TOOL_NAMES = Object.keys(SANDBOX_TOOL_PARAMETERS) as Array<keyof typeof SANDBOX_TOOL_PARAMETERS>

/** Versioned error-code table shared by tools, HTTP routes and the panel. */
export const SANDBOX_ERROR_CODES = {
  'sandbox/no-snapshot': '快照不存在、日期不可用或尚未刷新',
  'sandbox/branches-exhausted': '活跃反事实分支已达上限',
  'sandbox/not-scorable': '反事实分支不可评分（仅基线参与评分）',
  'sandbox/cancelled': '运行已取消，未产生评分',
  'sandbox/checkpoint-missing': '没有可恢复的检查点',
  'sandbox/store-unavailable': '未配置运行存档目录',
  'sandbox/invalid-order': '订单未通过 T+1 / 涨跌停 / 整手 / 资金校验',
  'sandbox/llm-degraded': 'LLM 输出不可用，已降级为规则决策',
  'sandbox/date-unavailable': '推演日不可用（非交易日或早于训练截止）',
  'sandbox/probe-busy': '泄漏探针正在运行，不能并发',
  'sandbox/internal': '内部错误',
} as const

export type SandboxErrorCode = keyof typeof SANDBOX_ERROR_CODES

export const API_ERROR_SCHEMA = {
  type: 'object',
  required: ['code', 'message', 'requestId'],
  additionalProperties: true,
  properties: {
    code: { type: 'string' },
    message: { type: 'string' },
    details: { type: 'object', additionalProperties: true },
    requestId: { type: 'string' },
  },
} as const

export const SANDBOX_TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['ok'],
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    data: { type: 'object', additionalProperties: true },
    error: API_ERROR_SCHEMA,
  },
} as const

/** dsh-tools author DSL for the same envelope (per-property `required`). */
export const SANDBOX_TOOL_OUTPUT_DSL = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean', required: true },
    data: { type: 'json' },
    error: {
      type: 'object',
      additionalProperties: true,
      properties: {
        code: { type: 'string', required: true },
        message: { type: 'string', required: true },
        details: { type: 'json' },
        requestId: { type: 'string' },
      },
    },
  },
} as const

/**
 * Source marks are mandatory on every data DTO. ``real`` is fetched, ``proxy``
 * is a documented estimate/fallback and ``simulated`` belongs to the sandbox.
 */
export const SOURCE_MARK_SCHEMA = {
  type: 'string',
  enum: ['real', 'proxy', 'simulated'],
} as const

export const SANDBOX_DTO_SCHEMAS = {
  responseEnvelope: API_ERROR_SCHEMA,
  toolOutput: SANDBOX_TOOL_OUTPUT_SCHEMA,
  sourceMark: SOURCE_MARK_SCHEMA,
} as const

function propertyToJsonSchema(property: SandboxParameterProperty): Record<string, unknown> {
  if (property.oneOf) return { oneOf: property.oneOf.map(propertyToJsonSchema) }
  const node: Record<string, unknown> = {}
  if (property.type) node.type = property.type === 'json' ? undefined : property.type
  if (property.enum) node.enum = property.enum
  if (property.items) node.items = { type: property.items.type, ...(property.items.enum ? { enum: property.items.enum } : {}) }
  if (property.description) node.description = property.description
  return Object.fromEntries(Object.entries(node).filter(([, value]) => value !== undefined))
}

export function sandboxInputSchema(parameters: SandboxParameterMap): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [name, property] of Object.entries(parameters)) {
    properties[name] = propertyToJsonSchema(property)
    if (property.required) required.push(name)
  }
  return { type: 'object', additionalProperties: false, properties, ...(required.length > 0 ? { required } : {}) }
}

export const SANDBOX_TOOL_JSON_SCHEMAS = Object.fromEntries(
  Object.entries(SANDBOX_TOOL_PARAMETERS).map(([name, parameters]) => [
    name,
    { input: sandboxInputSchema(parameters), output: SANDBOX_TOOL_OUTPUT_SCHEMA },
  ]),
) as Record<keyof typeof SANDBOX_TOOL_PARAMETERS, { input: Record<string, unknown>; output: typeof SANDBOX_TOOL_OUTPUT_SCHEMA }>
