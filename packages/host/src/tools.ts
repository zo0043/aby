import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { SANDBOX_TOOL_OUTPUT_DSL, SANDBOX_TOOL_PARAMETERS } from '@aby/contracts'
import type { PanelServer } from './panelServer.ts'
import { RuntimeError } from './runtime.ts'

type ToolResult = { ok: boolean; data?: any; error?: { code: string; message: string } }

const output = {
  schema: SANDBOX_TOOL_OUTPUT_DSL,
  render: (_args: any, value: any) => [{
    type: 'text' as const,
    text: value.ok ? JSON.stringify(value.data, null, 2) : `沙盘错误 ${value.error?.code}: ${value.error?.message}`,
  }],
}

function fail(error: unknown): ToolResult {
  if (error instanceof RuntimeError) return { ok: false, error: { code: error.code, message: error.message } }
  return { ok: false, error: { code: 'sandbox/internal', message: error instanceof Error ? error.message : String(error) } }
}

export function registerSandboxTools(ctx: Context, panel: PanelServer): Array<() => void> {
  const runtime = panel.runtime
  const disposers: Array<() => void> = []

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_run',
    description: '启动 A 股可视化博弈沙盘：给定 2026 年推演日，运行基线并返回 runId、进度与预测。',
    parameters: SANDBOX_TOOL_PARAMETERS.sandbox_run,
    output,
    timeoutMs: 120_000,
    async execute(args, exec) {
      try {
        if (exec?.signal?.aborted) return { ok: false, error: { code: 'sandbox/cancelled', message: '已取消' } }
        const request = { date: args.date, mode: args.mode, tickMinutes: args.tickMinutes as 1 | 5 | undefined, seed: args.seed, agentCount: args.agentCount, socialGraph: args.socialGraph, contagion: args.contagion, arbitrage: args.arbitrage }
        const waitMs = Math.max(0, Math.min(30_000, typeof args.waitMs === 'number' ? args.waitMs : 2_000))
        if (waitMs === 0) {
          return { ok: true, data: await runtime.startRun({ ...request, background: true }) }
        }
        const status = await runtime.startRun({ ...request, background: true })
        const deadline = Date.now() + waitMs
        while (Date.now() < deadline) {
          if (exec?.signal?.aborted) {
            runtime.cancelRun(status.runId)
            return { ok: false, error: { code: 'sandbox/cancelled', message: '已取消' } }
          }
          const current = runtime.getRunStatus(status.runId)
          if (current && current.status !== 'running') return { ok: true, data: current }
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        return { ok: true, data: { ...(runtime.getRunStatus(status.runId) ?? status), waiting: true } }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_inject_news',
    description: '在指定 tick 注入利多/利空消息，自动从检查点建立反事实分支；基线保留且分支不计分。',
    parameters: SANDBOX_TOOL_PARAMETERS.sandbox_inject_news,
    output,
    async execute(args) {
      try {
        return {
          ok: true,
          data: await runtime.injectNews(args.runId, {
            runId: args.runId,
            atTick: args.atTick,
            title: args.title,
            body: args.body,
            tone: args.tone,
            audience: args.audience as 'all' | 'retail' | 'institution' | 'northbound' | undefined,
          }),
        }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_set_sentiment',
    description: '调节全局情绪温度，自动停在当前 tick 并建立反事实分支；基线保留且分支不计分。',
    parameters: SANDBOX_TOOL_PARAMETERS.sandbox_set_sentiment,
    output,
    async execute(args) {
      try {
        return {
          ok: true,
          data: await runtime.setSentiment(args.runId, {
            runId: args.runId,
            atTick: args.atTick,
            temperature: args.temperature,
            audience: args.audience as 'all' | 'retail' | 'institution' | 'northbound' | undefined,
          }),
        }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_get_state',
    description: '读取沙盘运行状态：价格、资金流、Agent、消息、预测、评分、分支与数据就绪。',
    parameters: SANDBOX_TOOL_PARAMETERS.sandbox_get_state,
    output,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        return { ok: true, data: runtime.getState(args.runId, args.branchId, args.tick) }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_score',
    description: '读取基线分支的次日方向命中、Brier、校准分桶与随机游走基线；反事实分支不可评分。',
    parameters: SANDBOX_TOOL_PARAMETERS.sandbox_score,
    output,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        return { ok: true, data: runtime.getScore(args.runId, args.branchId) }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_leakage_probe',
    description: '在无行情输入下探测模型是否记得 2026 年真实走势；未配置模型时明确返回证据不足。',
    parameters: SANDBOX_TOOL_PARAMETERS.sandbox_leakage_probe,
    output,
    timeoutMs: 600_000,
    async execute(args) {
      try {
        return { ok: true, data: await runtime.leakageProbeAsync(args.days ?? 20) }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_resume_run',
    description: '进程崩溃后从最近检查点恢复推演；恢复事件日志与不中断运行一致，且不产生半成品评分。',
    parameters: { runId: { type: 'string', required: true } },
    output,
    timeoutMs: 120_000,
    async execute(args) {
      try {
        return { ok: true, data: await runtime.resumeRun(args.runId) }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_cancel_run',
    description: '取消正在运行的长任务；取消后不写入结果与评分。',
    parameters: { runId: { type: 'string', required: true } },
    output,
    async execute(args) {
      try {
        return { ok: true, data: { cancelled: runtime.cancelRun(args.runId) } }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_contagion_ab',
    description: '对同一日期与种子重跑无社交传染对照，返回价格、成交与情绪差异。',
    parameters: { runId: { type: 'string', required: true } },
    output,
    timeoutMs: 120_000,
    async execute(args) {
      try {
        return { ok: true, data: await runtime.compareContagion(args.runId) }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_review',
    description: '生成收盘复盘叙事：消息、情绪、资金、关键 Agent 与次日情景，只引用本次模拟事件。',
    parameters: {
      runId: { type: 'string', required: true },
      branchId: { type: 'string' },
    },
    output,
    async execute(args) {
      try {
        return { ok: true, data: runtime.getReview(args.runId, args.branchId ?? 'baseline') }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_batch_replay',
    description: '运行多日回放批次，输出训练/验证/测试切分、Brier 与 5 日累计收益分布。',
    parameters: {
      days: { type: 'integer' },
      seed: { type: 'integer' },
      agentCount: { type: 'integer' },
      socialGraph: { type: 'boolean' },
    },
    output,
    timeoutMs: 600_000,
    async execute(args) {
      try {
        return { ok: true, data: await runtime.runBatch(args) }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_rolling5',
    description: '日级滚动 5 个交易日，输出 5 日累计收益分布、真实 T..T+4 对照与每日预测。',
    parameters: { seed: { type: 'integer' } },
    output,
    timeoutMs: 600_000,
    async execute(args) {
      try {
        return { ok: true, data: await runtime.runRolling5(args.seed) }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'sandbox_schedule_job',
    description: '管理收盘后定时预测任务：list / create / remove / run。任务持久化，失败后 5 分钟重试。',
    parameters: {
      action: { type: 'string', enum: ['list', 'create', 'remove', 'run', 'pause', 'resume'], required: true },
      id: { type: 'string' },
      at: { type: 'string', description: 'HH:MM (+08)' },
      date: { type: 'string', description: 'YYYY-MM-DD 或 latest' },
      seed: { type: 'integer' },
      agentCount: { type: 'integer' },
      label: { type: 'string' },
      refresh: { type: 'boolean', description: 'run data refresh before the prediction (default true)' },
    },
    output,
    timeoutMs: 120_000,
    async execute(args) {
      const scheduler = panel.scheduler
      if (!scheduler) return { ok: false, error: { code: 'scheduler-unavailable', message: '定时任务未启用' } }
      try {
        switch (args.action) {
          case 'list':
            return { ok: true, data: scheduler.list() }
          case 'create':
            if (!args.at) return { ok: false, error: { code: 'invalid-schedule', message: 'at (HH:MM) required' } }
            return { ok: true, data: scheduler.create({ at: args.at, date: args.date, seed: args.seed, agentCount: args.agentCount, label: args.label, refresh: args.refresh }) }
          case 'remove':
            if (!args.id) return { ok: false, error: { code: 'invalid-schedule', message: 'id required' } }
            return { ok: true, data: { removed: scheduler.remove(args.id) } }
          case 'run':
            if (!args.id) return { ok: false, error: { code: 'invalid-schedule', message: 'id required' } }
            return { ok: true, data: await scheduler.runNow(args.id) }
          case 'pause':
          case 'resume':
            if (!args.id) return { ok: false, error: { code: 'invalid-schedule', message: 'id required' } }
            return { ok: true, data: scheduler.update(args.id, { enabled: args.action === 'resume' }) }
          default:
            return { ok: false, error: { code: 'invalid-schedule', message: 'unknown action' } }
        }
      } catch (error) {
        return fail(error)
      }
    },
  })))

  return disposers
}
