import { mkdirSync, writeFileSync } from 'node:fs'
import { PanelServer } from '../packages/host/src/panelServer.ts'
import { SandboxRuntime } from '../packages/host/src/runtime.ts'

const runtime = new SandboxRuntime({ snapshotRoot: 'data/snapshots', defaultDate: '2026-01-06', agentCount: 30, tickMinutes: 5, seed: 42 })
const panel = new PanelServer(runtime, { staticDir: 'packages/web/dist', basePath: '/aby-panel/', ticketTtlMs: 24 * 60 * 60 * 1000 })
const { origin } = await panel.start()
const tickets = [panel.issueTicket(), panel.issueTicket(), panel.issueTicket()]
mkdirSync('.scratch', { recursive: true })
writeFileSync('.scratch/panel-tickets.json', JSON.stringify({ origin, tickets }, null, 2))
console.log(`panel ${origin}`)
console.log(`open ${tickets[0]!.url}`)

process.on('SIGINT', () => { void panel.close().then(() => process.exit(0)) })
process.on('SIGTERM', () => { void panel.close().then(() => process.exit(0)) })
await new Promise(() => {})
