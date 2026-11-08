import { PanelServer } from '../packages/host/src/panelServer.ts'
import { SandboxRuntime } from '../packages/host/src/runtime.ts'

const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, tickMinutes: 5, seed: 42 })
const panel = new PanelServer(runtime, { staticDir: 'packages/web/dist' })
const { origin } = await panel.start()
console.log('panel origin', origin)
try {
  const unauthorized = await fetch(`${origin}/api/runs`)
  console.log('unauthorized', unauthorized.status)
  const ticket = panel.issueTicket()
  const sessionResponse = await fetch(`${origin}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin, 'x-sandbox-request': '1' }, body: JSON.stringify({ ticket: ticket.ticket }) })
  const session = await sessionResponse.json() as { ok: boolean; data: { token: string } }
  console.log('session', sessionResponse.status, session.ok)
  const headers = { 'x-sandbox-token': session.data.token, 'content-type': 'application/json', origin, 'x-sandbox-request': '1' }
  const runResponse = await fetch(`${origin}/api/runs`, { method: 'POST', headers, body: JSON.stringify({ date: '2026-01-06' }) })
  const run = await runResponse.json() as { ok: boolean; data: { runId: string; status: string; date: string } }
  console.log('run', runResponse.status, run.data)
  const stateResponse = await fetch(`${origin}/api/runs/${run.data.runId}/state?branch=baseline`, { headers })
  const state = await stateResponse.json() as { ok: boolean; data: { tick: number; market: { last: number }; agents: unknown[]; forecast: { daily: { pUp: number } }; branches: unknown[] } }
  console.log('state', stateResponse.status, { tick: state.data.tick, last: state.data.market.last, agents: state.data.agents.length, pUp: state.data.forecast.daily.pUp, branches: state.data.branches.length })
  const seriesResponse = await fetch(`${origin}/api/runs/${run.data.runId}/series`, { headers })
  const series = await seriesResponse.json() as { data: unknown[] }
  console.log('series', seriesResponse.status, series.data.length)
  const injectResponse = await fetch(`${origin}/api/runs/${run.data.runId}/inject`, { method: 'POST', headers, body: JSON.stringify({ runId: run.data.runId, atTick: '14:05', title: '监管传闻扰动', tone: 0.2, audience: 'all' }) })
  const injection = await injectResponse.json() as { ok: boolean; data: { branch: { branchId: string; label: string; scored: boolean } } }
  console.log('inject', injectResponse.status, injection.data.branch)
  const branchStateResponse = await fetch(`${origin}/api/runs/${run.data.runId}/state?branch=${injection.data.branch.branchId}`, { headers })
  const branchState = await branchStateResponse.json() as { data: { forecast: { daily: { pUp: number } }; score: { scored: boolean; blockedReason?: string } } }
  console.log('branch state', branchStateResponse.status, { pUp: branchState.data.forecast.daily.pUp, scored: branchState.data.score.scored, blocked: branchState.data.score.blockedReason })
  const scoreResponse = await fetch(`${origin}/api/runs/${run.data.runId}/score`, { headers })
  const score = await scoreResponse.json() as { data: { score: { scored: boolean; direction: { hit: boolean }; brier: { multiclass: number } } } }
  console.log('score', scoreResponse.status, score.data.score)
  const html = await fetch(`${origin}/`)
  const text = await html.text()
  console.log('panel html', html.status, text.includes('A 股博弈沙盘'), text.length)
} finally {
  await panel.close()
}
