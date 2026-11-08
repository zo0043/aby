import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-commands'
import type { PanelServer } from './panelServer.ts'
import { RuntimeError } from './runtime.ts'

export function registerSandboxCommand(ctx: Context, panel: PanelServer): () => void {
  return ctx.commands.register({
    name: 'sandbox',
    description: '打开 A 股博弈沙盘面板，或按参数运行、注入、查看状态与评分',
    input: { hint: 'run <日期|next> | open | inject <tick> <受众> <标题> | sentiment <tick> <温度> | state | score | probe' },
    async handler({ rawInput, signal }) {
      if (signal.aborted) return { kind: 'error', text: '已取消' }
      const input = rawInput.trim()
      const [sub = 'open', ...rest] = input.split(/\s+/).filter(Boolean)
      try {
        switch (sub) {
          case 'open':
          case 'url': {
            const ticket = panel.issueTicket()
            return { kind: 'success', text: `沙盘面板：${ticket.url}\n一次性 ticket 过期时间：${ticket.expiresAt}` }
          }
          case 'run': {
            const date = rest[0] ?? 'next'
            if (signal.aborted) return { kind: 'error', text: '已取消' }
            const started = await panel.runtime.startRun({ date, mode: date === 'next' ? 'live' : 'replay', background: true })
            const deadline = Date.now() + 120_000
            while (Date.now() < deadline) {
              if (signal.aborted) {
                panel.runtime.cancelRun(started.runId)
                return { kind: 'error', text: '已取消' }
              }
              const status = panel.runtime.getRunStatus(started.runId) ?? started
              if (status.status !== 'running') {
                if (status.status === 'done') {
                  return { kind: 'success', text: `run ${status.runId} · ${status.date} · ${status.status} · tick ${status.tick}` }
                }
                return { kind: 'error', text: `run ${status.runId} ${status.status}${status.error ? `: ${status.error.message}` : ''}` }
              }
              await new Promise((resolve) => setTimeout(resolve, 50))
            }
            return { kind: 'error', text: `run ${started.runId} 仍在运行，请稍后用 /sandbox state 查看` }
          }
          case 'inject': {
            const [atTick, audience, ...titleParts] = rest
            if (!atTick || !audience || titleParts.length === 0) return usage('inject <tick> <all|retail|institution|northbound> <标题>')
            const runId = latestRun(panel)
            if (!runId) return { kind: 'error', text: '还没有运行记录，先执行 /sandbox run <日期>' }
            const result = await panel.runtime.injectNews(runId, {
              runId,
              atTick,
              audience: audience as 'all' | 'retail' | 'institution' | 'northbound',
              title: titleParts.join(' '),
            })
            return { kind: 'success', text: `已创建 ${result.branch.label}；基线保留，分支不计分。` }
          }
          case 'sentiment': {
            const [atTick, temperatureText] = rest
            const temperature = Number(temperatureText)
            if (!atTick || !Number.isFinite(temperature)) return usage('sentiment <tick> <-100..100>')
            const runId = latestRun(panel)
            if (!runId) return { kind: 'error', text: '还没有运行记录，先执行 /sandbox run <日期>' }
            const result = await panel.runtime.setSentiment(runId, { runId, atTick, temperature })
            return { kind: 'success', text: `已创建 ${result.branch.label}；基线保留，分支不计分。` }
          }
          case 'state': {
            const runId = latestRun(panel)
            if (!runId) return { kind: 'error', text: '还没有运行记录，先执行 /sandbox run <日期>' }
            const state = panel.runtime.getState(runId, 'baseline', rest[0] ? panel.runtime.resolveTick(runId, rest[0]) : undefined)
            return {
              kind: 'success',
              text: `tick ${state.tick} ${state.session} · last ${state.market.last.toFixed(3)} · 分支 ${state.branches.length} · 预测 ${state.forecast ? `涨 ${(state.forecast.daily.pUp * 100).toFixed(1)}%` : '无'}`,
            }
          }
          case 'score': {
            const runId = latestRun(panel)
            if (!runId) return { kind: 'error', text: '还没有运行记录，先执行 /sandbox run <日期>' }
            const view = panel.runtime.getScore(runId, rest[0] ?? 'baseline')
            return { kind: 'success', text: `评分：方向命中 ${view.score.direction.hit ? '是' : '否'} · Brier ${view.score.brier.multiclass.toFixed(3)} · ${view.caveats.join('；')}` }
          }
          case 'probe': {
            const result = await panel.runtime.leakageProbeAsync(Number(rest[0] ?? 20))
            return { kind: 'success', text: `泄漏探针：${result.conclusion} · 命中 ${result.hits}/${result.details.length} · p=${result.pValue.toFixed(3)}` }
          }
          case 'review': {
            const runId = rest[0] ?? latestRun(panel)
            if (!runId) return { kind: 'error', text: '还没有运行记录，先执行 /sandbox run <日期>' }
            const review = panel.runtime.getReview(runId)
            return { kind: 'success', text: `${review.paragraphs.join('\n\n')}\n\n${review.disclaimer}` }
          }
          case 'resume': {
            const runId = rest[0] ?? latestRun(panel)
            if (!runId) return { kind: 'error', text: '没有可恢复的 run' }
            const status = await panel.runtime.resumeRun(runId)
            return { kind: 'success', text: `已恢复 ${status.runId} · tick ${status.tick} · ${status.status}${status.recovered ? ' · recovered' : ''}` }
          }
          case 'cancel': {
            const runId = rest[0] ?? latestRun(panel)
            if (!runId) return { kind: 'error', text: '没有可取消的 run' }
            return { kind: 'success', text: panel.runtime.cancelRun(runId) ? `已取消 ${runId}，未产生评分` : `${runId} 不在运行中` }
          }
          case 'ab': {
            const runId = rest[0] ?? latestRun(panel)
            if (!runId) return { kind: 'error', text: '没有可对照的 run' }
            const result = await panel.runtime.compareContagion(runId)
            return { kind: 'success', text: `传染 A/B：收益差 ${(result.delta.returnT * 100).toFixed(2)}pp · 换手差 ${result.delta.volume.toFixed(2)}x · 恐惧差 ${result.delta.avgFear.toFixed(3)} · 级联 ${result.baseline.cascade} vs ${result.counterfactual.cascade}` }
          }
          case 'batch': {
            const result = await panel.runtime.runBatch({ days: Number(rest[0] ?? 20) })
            const hit = result.aggregate.hitRate === null ? 'n/a' : `${(result.aggregate.hitRate * 100).toFixed(1)}%`
            return { kind: 'success', text: `批量回放 ${result.snapshotCount} 日 · 命中 ${hit} · Brier ${result.aggregate.meanBrier?.toFixed(3) ?? 'n/a'} · 5 日 p10/p50/p90 ${result.fiveDay ? `${(result.fiveDay.p10 * 100).toFixed(2)}/${(result.fiveDay.p50 * 100).toFixed(2)}/${(result.fiveDay.p90 * 100).toFixed(2)}%` : 'n/a'}` }
          }
          case 'roll5': {
            const result = await panel.runtime.runRolling5()
            return { kind: 'success', text: `5 日滚动 ${result.dates[0]}..${result.dates.at(-1)} · p10/p50/p90 ${(result.fiveDay.p10 * 100).toFixed(2)}/${(result.fiveDay.p50 * 100).toFixed(2)}/${(result.fiveDay.p90 * 100).toFixed(2)}% · 真实 ${result.truth === null ? 'n/a' : `${(result.truth * 100).toFixed(2)}%`}` }
          }
          case 'schedule': {
            const scheduler = panel.scheduler
            if (!scheduler) return { kind: 'error', text: '定时任务未启用' }
            const [action = 'list', arg1, arg2] = rest
            if (action === 'list') {
              const jobs = scheduler.list()
              return { kind: 'success', text: jobs.length === 0 ? '暂无定时任务' : jobs.map((job) => `${job.id} · ${job.at} · ${job.date} · ${job.enabled ? '启用' : '停用'} · 刷新${job.refresh ? '开' : '关'}${job.lastRunId ? ` · 最近 ${job.lastRunId}` : ''}${job.lastError ? ` · 失败 ${job.lastError}` : ''}`).join('\n') }
            }
            if (action === 'add') {
              if (!arg1) return usage('schedule add <HH:MM> [latest|YYYY-MM-DD]')
              const job = scheduler.create({ at: arg1, date: (arg2 as never) ?? 'latest' })
              return { kind: 'success', text: `已创建 ${job.id} · 每日 ${job.at} (+08) · ${job.date} · 刷新${job.refresh ? '开' : '关'}` }
            }
            if (action === 'remove' && arg1) return { kind: 'success', text: scheduler.remove(arg1) ? `已删除 ${arg1}` : `未找到 ${arg1}` }
            if ((action === 'pause' || action === 'resume') && arg1) {
              const job = scheduler.update(arg1, { enabled: action === 'resume' })
              return { kind: 'success', text: `${job.id} 已${job.enabled ? '恢复' : '暂停'}` }
            }
            if (action === 'refresh' && arg1) {
              const job = scheduler.update(arg1, { refresh: arg2 !== 'off' })
              return { kind: 'success', text: `${job.id} 数据刷新已${job.refresh ? '开启' : '关闭'}` }
            }
            if (action === 'run' && arg1) {
              const status = await scheduler.runNow(arg1)
              return { kind: 'success', text: `已触发 ${status.runId} · ${status.status}` }
            }
            return usage('schedule list | schedule add <HH:MM> [latest|YYYY-MM-DD] | schedule remove <id> | schedule run <id> | schedule pause/resume <id> | schedule refresh <id> on|off')
          }
          case 'help':
            return usage()
          default:
            return { kind: 'error', text: `未知子命令：${sub}\n${usage().text}` }
        }
      } catch (error) {
        if (error instanceof RuntimeError) return { kind: 'error', text: `${error.code}: ${error.message}` }
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}

function latestRun(panel: PanelServer): string | undefined {
  return panel.runtime.listRuns(1)[0]?.runId
}

function usage(detail?: string): { kind: 'success'; text: string } {
  return {
    kind: 'success',
    text: detail ?? [
      '/sandbox open — 打开面板',
      '/sandbox run 2026-01-06 — 运行基线',
      '/sandbox inject 14:05 all 监管传闻 — 注入消息并分叉',
      '/sandbox sentiment 14:05 -30 — 调节情绪温度',
      '/sandbox state — 查看当前状态',
      '/sandbox score — 查看基线评分',
      '/sandbox review — 收盘复盘叙事',
      '/sandbox probe 20 — 泄漏探针',
      '/sandbox resume [runId] — 从最近检查点恢复',
      '/sandbox cancel [runId] — 取消运行且不评分',
      '/sandbox ab [runId] — 社交传染 A/B 对照',
      '/sandbox batch 20 — 多日回放与 5 日分布',
      '/sandbox roll5 — 日级滚动 5 日分布',
      '/sandbox schedule add 15:10 — 收盘后自动预测',
    ].join('\n'),
  }
}
