import type { Context } from '@deepseek-ai/cordis'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { join } from 'node:path'
import { FileLlmCache } from '@aby/data'
import { PanelServer, type PanelConfig } from './panelServer.ts'
import { DshDirectionProbe, DshLlmClient } from './llmClient.ts'
import { SandboxRuntime } from './runtime.ts'
import { SandboxScheduler } from './scheduler.ts'
import { createPythonRefresher } from './refresher.ts'
import { SANDBOX_SKILL_CONTENT, SANDBOX_SKILL_DESCRIPTION, SANDBOX_SKILL_NAME } from './skill.ts'
import { registerSandboxTools } from './tools.ts'
import { registerSandboxCommand } from './command.ts'

export const name = 'aby-sandbox'
export const inject = ['tools', 'commands']

export interface SandboxPluginConfig {
  snapshotRoot?: string
  defaultDate?: string
  agentCount?: number
  tickMinutes?: 1 | 5
  seed?: number
  maxBranches?: number
  panel?: PanelConfig
  llmProvider?: string
  llmModel?: string
  llmMaxTokens?: number
  /** Wall-clock budget per LLM decide call; timeouts degrade the agent to rules. */
  llmDecideTimeoutMs?: number
  llmCachePath?: string
  socialGraph?: boolean
  closingAuction?: boolean
  arbitrage?: boolean
  runStorePath?: string
  schedulerPath?: string
  dataRefresh?: boolean
  pythonPath?: string
  pythonModuleRoot?: string
  pcfHistoryPath?: string
  refreshTimeoutMs?: number
}

interface WebServerLike {
  register(route: { kind: 'exact' | 'prefix'; path: string; resource: (request: Request) => Promise<Response> }): () => void
}

interface SkillRegistryLike {
  register(skill: {
    name: string
    description: string
    source: string
    content: string
    provider?: string
    invocation?: { modelInvocable: boolean; userInvocable: boolean }
  }): () => void
}

export async function apply(ctx: Context, config: SandboxPluginConfig = {}): Promise<void> {
  const snapshotRoot = config.snapshotRoot ?? join(process.cwd(), 'data', 'snapshots')
  const runtime = new SandboxRuntime({
    snapshotRoot,
    defaultDate: config.defaultDate,
    agentCount: config.agentCount,
    tickMinutes: config.tickMinutes,
    seed: config.seed,
    maxBranches: config.maxBranches,
    socialGraph: config.socialGraph ?? true,
    closingAuction: config.closingAuction ?? true,
    arbitrage: config.arbitrage ?? true,
    runStorePath: config.runStorePath ?? join(process.cwd(), '.aby-runs'),
  })
  runtime.setLlmCache(new FileLlmCache({ path: config.llmCachePath ?? join(process.cwd(), '.aby-cache', 'llm-cache.jsonl') }))
  const refresher = config.dataRefresh === false
    ? undefined
    : createPythonRefresher({
        snapshotRoot,
        pythonPath: config.pythonPath,
        moduleRoot: config.pythonModuleRoot,
        pcfHistoryDir: config.pcfHistoryPath,
        timeoutMs: config.refreshTimeoutMs,
      })
  const scheduler = new SandboxScheduler(
    runtime,
    config.schedulerPath ?? join(process.cwd(), '.aby-cache', 'scheduler.json'),
    () => new Date(),
    refresher,
  )
  const panel = new PanelServer(runtime, { basePath: '/aby-panel/', ...config.panel, scheduler })
  await panel.start()
  const stopScheduler = scheduler.start()
  const disposers = registerSandboxTools(ctx, panel)
  disposers.push(registerSandboxCommand(ctx, panel))
  ctx.effect(() => () => {
    stopScheduler()
    for (const dispose of disposers) dispose()
    void panel.close()
  }, 'aby-sandbox.lifecycle')

  const injectable = ctx as unknown as {
    inject?: (deps: string[], callback: (child: Context & { webServer: WebServerLike; llm?: LlmRuntime; skills?: SkillRegistryLike }) => void) => unknown
  }
  if (typeof injectable.inject === 'function') {
    injectable.inject(['llm'], (llmCtx) => {
      if (!llmCtx.llm) return
      runtime.setLlmClient(new DshLlmClient({
        llm: llmCtx.llm,
        provider: config.llmProvider,
        model: config.llmModel,
        maxTokens: config.llmMaxTokens,
        decideTimeoutMs: config.llmDecideTimeoutMs,
      }))
      const probe = new DshDirectionProbe({
        llm: llmCtx.llm,
        provider: config.llmProvider,
        model: config.llmModel,
      })
      runtime.setLeakagePredict((day, bundle) => probe.predict(day, bundle))
    })
    injectable.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'exact',
        path: '/sandbox/config',
        resource: async (request) => {
          if (request.method !== 'GET') {
            return Response.json({ ok: false, error: { code: 'method-not-allowed', message: 'GET only' } }, { status: 405 })
          }
          if (!sameOriginRequest(request)) {
            return Response.json({ ok: false, error: { code: 'origin-denied', message: 'same-origin request required' } }, { status: 403 })
          }
          const ticket = panel.issueTicket()
          return Response.json({
            ok: true,
            data: {
              protocolVersion: 1,
              panelUrl: ticket.url,
              ticket: ticket.ticket,
              expiresAt: ticket.expiresAt,
              themeHint: 'dark',
              engine: '0.1.0',
              snapshotRoot,
            },
          }, { headers: { 'cache-control': 'no-store' } })
        },
      }), 'aby-sandbox.web-config')
    })
    injectable.inject(['skills'], (skillCtx) => {
      if (!skillCtx.skills) return
      const dispose = skillCtx.skills.register({
        name: SANDBOX_SKILL_NAME,
        description: SANDBOX_SKILL_DESCRIPTION,
        source: 'runtime',
        provider: 'aby-sandbox',
        content: SANDBOX_SKILL_CONTENT,
        invocation: { modelInvocable: true, userInvocable: true },
      })
      skillCtx.effect(() => dispose, 'aby-sandbox.skill')
    })
  }
}

export { PanelServer } from './panelServer.ts'
export { SandboxRuntime } from './runtime.ts'

function sameOriginRequest(request: Request): boolean {
  // dsh-host-webserver builds the Fetch Request against a placeholder origin;
  // the real client authority lives only in the Host header.
  let fallbackHost = ''
  try {
    fallbackHost = new URL(request.url).host
  } catch {
    fallbackHost = ''
  }
  const host = request.headers.get('host') ?? fallbackHost
  if (!host) return false
  const expectedOrigin = `http://${host}`
  const site = request.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin' && site !== 'none') return false
  const origin = request.headers.get('origin')
  if (origin) return origin === expectedOrigin
  if (site === 'same-origin') return true
  const referer = request.headers.get('referer')
  if (!referer) return false
  try {
    return new URL(referer).origin === expectedOrigin
  } catch {
    return false
  }
}
