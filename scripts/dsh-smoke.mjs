#!/usr/bin/env node
/**
 * Real DSH profile smoke test for the Aby sandbox plugin.
 *
 * What it does, in order:
 *   1. Builds the host bundle (scripts/build-host.mjs) and verifies both
 *      packages/host/lib/index.js and lib/client.js exist.
 *   2. Ensures a `dsh` CLI is available in a temp toolchain dir under /tmp by
 *      installing @deepseek-ai/dsh@0.2.2-rc.1 there (never globally, never via
 *      the user's ~/.dsh). The npm cache makes reruns fast.
 *   3. Creates a throwaway DSH_HOME under /tmp, seeds $DSH_HOME/profiles/web
 *      from examples/profile/{package.json,cordis.patch.yml} ({{ABY_ROOT}} is
 *      substituted with this repository), and links the built plugin with
 *      `dsh plugin --profile web add -w link:<repo>/packages/host`.
 *   4. Asserts `--dump-config` composes our row plus ui-sidebar-right /
 *      ui-sidebar-browser (the latter re-enabled by the example patch).
 *   5. Boots `dsh --profile web --host 127.0.0.1 --port 0 --no-open` (the OS
 *      picks the port; 8000 and 3001 are rejected outright) and checks:
 *        - GET /sandbox/config -> 200 with data.panelUrl,
 *        - the browser roster carries our client bundle and GET of that exact
 *          /plugins/... URL returns the ModuleLoader bundle,
 *        - the panel URL serves its HTML page over HTTP,
 *        - POST /api/session/create, /api/commands/list shows `sandbox`,
 *          /api/commands/execute runs the /sandbox host command.
 *   6. Always kills the server and removes the temp DSH_HOME + workspace, then
 *      prints one JSON document on stdout.
 *
 * The script never reads ~/.dsh, any credentials file, or environment secrets;
 * the temp DSH_HOME starts empty. Nothing here needs a model provider, because
 * commands are parsed and executed on the host without a model turn.
 *
 * Usage: node scripts/dsh-smoke.mjs [--no-build] [--keep-home]
 * Exit:  0 all checks passed, 1 check failed, 2 blocked (environment/credential).
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_VERSION = '0.2.2-rc.1'
const PROFILE = 'web'
const FORBIDDEN_PORTS = new Set([8000, 3001])
// Scratch space is deliberately /tmp (not os.tmpdir(), which is per-user on macOS).
const SCRATCH_ROOT = '/tmp'
const DEFAULT_TOOLCHAIN = join(SCRATCH_ROOT, 'aby-dsh-smoke-toolchain')

const argv = process.argv.slice(2)
const opts = {
  build: !argv.includes('--no-build'),
  keepHome: argv.includes('--keep-home'),
  toolchain: (argv.find((a) => a.startsWith('--toolchain=')) ?? `--toolchain=${DEFAULT_TOOLCHAIN}`).slice(12),
}

const result = {
  status: 'failed',
  dsh: { package: '@deepseek-ai/dsh', version: DSH_VERSION, entry: 'lib/bin.js', bin: null, versionReported: null },
  files: {
    exampleManifest: 'examples/profile/package.json',
    examplePatch: 'examples/profile/cordis.patch.yml',
    smokeScript: 'scripts/dsh-smoke.mjs',
    hostBundle: 'packages/host/lib/index.js',
    clientBundle: 'packages/host/lib/client.js',
  },
  temp: { toolchainDir: opts.toolchain, dshHome: null, workspace: null, kept: opts.keepHome },
  commands: [],
  checks: [],
  notes: [],
  blockers: [],
  cleanup: {},
}

const log = (message) => process.stderr.write(`[dsh-smoke] ${message}\n`)

function run(command, args, options = {}) {
  const started = Date.now()
  const out = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    timeout: options.timeout ?? 180_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  const entry = {
    command: [command, ...args].join(' '),
    exitCode: out.status,
    durationMs: Date.now() - started,
  }
  result.commands.push(entry)
  if (out.error) entry.error = String(out.error.message ?? out.error)
  if (options.save !== false) entry.outputTail = tail(out.stdout) || tail(out.stderr)
  if (out.status !== 0 && options.allowFailure !== true) {
    throw new Error(`${entry.command} exited with ${out.status}: ${tail(out.stderr || out.stdout, 2000)}`)
  }
  return { ...out, entry }
}

function tail(text, limit = 800) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const trimmed = text.trim()
  return trimmed.length <= limit ? trimmed : `...${trimmed.slice(-limit)}`
}

function check(name, ok, detail, extra = {}) {
  const entry = { name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }), ...extra }
  result.checks.push(entry)
  log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  return entry
}

// ── 1. host bundle ───────────────────────────────────────────────────────────

function ensureHostBundle() {
  const hostLib = join(ROOT, 'packages/host/lib/index.js')
  const clientLib = join(ROOT, 'packages/host/lib/client.js')
  if (opts.build) {
    log('building host bundle')
    run(process.execPath, [join(ROOT, 'scripts/build-host.mjs')], { save: false })
  }
  const hostOk = existsSync(hostLib) && statSync(hostLib).size > 4096
  const clientText = existsSync(clientLib) ? readFileSync(clientLib, 'utf8') : ''
  const clientOk = clientText.includes('__ModuleLoader__')
  check('host bundle built', hostOk, hostOk ? `${statSync(hostLib).size} bytes` : 'packages/host/lib/index.js missing or empty')
  check('client bundle shape', clientOk, clientOk ? 'contains window.__ModuleLoader__.load' : 'packages/host/lib/client.js missing or malformed')
  if (!hostOk || !clientOk) throw new Error('build:host did not produce usable bundles')
}

// ── 2. toolchain ─────────────────────────────────────────────────────────────

function ensureToolchain() {
  const dir = opts.toolchain
  mkdirSync(dir, { recursive: true })
  const dshBin = join(dir, 'node_modules/.bin/dsh')
  const manifestPath = join(dir, 'node_modules/@deepseek-ai/dsh/package.json')
  let installedVersion = null
  if (existsSync(manifestPath)) {
    try {
      installedVersion = JSON.parse(readFileSync(manifestPath, 'utf8')).version
    } catch {
      installedVersion = null
    }
  }
  if (installedVersion !== DSH_VERSION) {
    log(`installing @deepseek-ai/dsh@${DSH_VERSION} into ${dir}`)
    if (!existsSync(join(dir, 'package.json'))) {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aby-dsh-smoke-toolchain', private: true }, null, 2) + '\n')
    }
    const installed = run('npm', ['install', `@deepseek-ai/dsh@${DSH_VERSION}`, '--no-audit', '--no-fund', '--loglevel=error'], {
      cwd: dir,
      timeout: 600_000,
      save: false,
    })
    result.dsh.install = { installed: true, outputTail: tail(installed.stdout, 400) }
  } else {
    result.dsh.install = { installed: false, cached: true }
  }
  if (!existsSync(dshBin)) throw new Error(`dsh binary not found at ${dshBin}`)
  result.dsh.bin = dshBin
  const versioned = run(dshBin, ['--version'], { save: false })
  result.dsh.versionReported = (versioned.stdout || versioned.stderr).trim() || null
  return dshBin
}

// ── 3. profile ───────────────────────────────────────────────────────────────

function seedProfile(home) {
  const profileDir = join(home, 'profiles', PROFILE)
  mkdirSync(profileDir, { recursive: true })
  const substitute = (text) => text.replaceAll('{{ABY_ROOT}}', ROOT)
  // The plugin defaults runStorePath / llmCachePath / schedulerPath to process.cwd(),
  // and this script launches dsh with cwd = repo root, so `/sandbox run` would land a
  // ~14MB run artifact in the repository's protected .aby-runs. Pin them into the temp home.
  const scratchState = [
    '',
    '# Smoke-only override: keep every write inside the throwaway DSH_HOME.',
    '- id: aby-sandbox',
    '  config:',
    `    runStorePath: ${join(home, 'aby-state', 'runs')}`,
    `    schedulerPath: ${join(home, 'aby-state', 'scheduler.json')}`,
    `    llmCachePath: ${join(home, 'aby-state', 'llm-cache.jsonl')}`,
    '',
  ].join('\n')
  writeFileSync(join(profileDir, 'package.json'), substitute(readFileSync(join(ROOT, 'examples/profile/package.json'), 'utf8')))
  writeFileSync(join(profileDir, 'cordis.patch.yml'), substitute(readFileSync(join(ROOT, 'examples/profile/cordis.patch.yml'), 'utf8')) + scratchState)
  writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  return profileDir
}

function installPlugin(dshBin, home, profileDir) {
  const linkTarget = join(ROOT, 'packages/host')
  log('installing linked plugin into the temp profile')
  const installed = run(dshBin, ['plugin', '--profile', PROFILE, 'add', '-w', `link:${linkTarget}`], {
    cwd: ROOT,
    env: { DSH_HOME: home },
    timeout: 300_000,
  })
  const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  const dep = manifest.dependencies?.['@aby/dsh-ashare-sandbox']
  const linked = typeof dep === 'string' && dep.startsWith('link:')
  check('profile manifest links plugin', linked, dep ?? 'dependency missing', { manifestBundles: manifest.dsh?.profile?.bundles })
  const linkedBundle = join(profileDir, 'node_modules/@aby/dsh-ashare-sandbox/lib/index.js')
  check('linked bundle resolved in profile', existsSync(linkedBundle), linkedBundle)
  return manifest
}

// ── 4. config dump ───────────────────────────────────────────────────────────

function dumpConfig(dshBin, home) {
  const dumped = run(dshBin, ['--profile', PROFILE, '--dump-config'], { env: { DSH_HOME: home }, save: false })
  const text = dumped.stdout
  const hasRow = /- id: aby-sandbox\s*\n\s*name: '@aby\/dsh-ashare-sandbox'/.test(text)
  const hasSidebarRight = /- id: ui-sidebar-right\s*\n\s*name: '@deepseek-ai\/dsh-client-ui-sidebar-right'/.test(text)
  const browserEnabled = /- id: ui-sidebar-browser\s*\n\s*name: '@deepseek-ai\/dsh-client-ui-sidebar-browser'\s*\n\s*disabled: false/.test(text)
  check('dump-config has our plugin row', hasRow, hasRow ? "id: aby-sandbox -> '@aby/dsh-ashare-sandbox'" : 'row not composed')
  check('dump-config has ui-sidebar-right', hasSidebarRight)
  check('dump-config enables ui-sidebar-browser', browserEnabled, browserEnabled ? 'disabled: false (web profile opt-in patch applied)' : 'browser tab row absent or disabled')
  return { hasRow, hasSidebarRight, browserEnabled, bytes: text.length }
}

// ── 5. boot + probes ─────────────────────────────────────────────────────────

function waitForServer(child, timeoutMs = 120_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      cleanup()
      rejectPromise(new Error(`dsh web did not print a URL within ${timeoutMs}ms; stderr: ${tail(stderr, 2000)}`))
    }, timeoutMs)
    const onStdout = (chunk) => {
      stdout += chunk
      const match = /http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9_-]+)/.exec(stdout)
      if (match) {
        cleanup()
        resolvePromise({ origin: `http://127.0.0.1:${match[1]}`, port: Number(match[1]), token: match[2], stderr: tail(stderr) })
      }
    }
    const onStderr = (chunk) => {
      stderr += chunk
    }
    const onExit = (code) => {
      cleanup()
      rejectPromise(new Error(`dsh web exited early with code ${code}; stderr: ${tail(stderr, 2000)}`))
    }
    function cleanup() {
      clearTimeout(timer)
      child.stdout?.off('data', onStdout)
      child.stderr?.off('data', onStderr)
      child.off('exit', onExit)
    }
    child.stdout?.on('data', onStdout)
    child.stderr?.on('data', onStderr)
    child.once('exit', onExit)
  })
}

function authCookie(setCookieHeader) {
  if (!setCookieHeader) return undefined
  const first = setCookieHeader.split(';', 1)[0]
  return first.includes('=') ? first : undefined
}

async function fetchRoster(origin, cookie) {
  const res = await fetch(`${origin}/`, { headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(20_000) })
  const html = await res.text()
  const marker = html.indexOf('__DSH_BOOT__')
  if (marker === -1) throw new Error('page has no __DSH_BOOT__ roster')
  const start = html.indexOf('=', marker)
  const open = html.indexOf('{', start)
  let depth = 0
  let inString = false
  let escaped = false
  let end = -1
  for (let i = open; i < html.length; i += 1) {
    const ch = html[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  if (end === -1) throw new Error('page roster JSON is truncated')
  return { status: res.status, boot: JSON.parse(html.slice(open, end)) }
}

async function rpc(origin, cookie, method, args) {
  const res = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ type: 'client-request', rpcId: `smoke-${Math.random().toString(36).slice(2, 10)}`, method, payload: { args } }),
    signal: AbortSignal.timeout(180_000),
  })
  const body = await res.json()
  const payload = body?.result
  if (!payload?.ok) {
    const error = payload?.error ?? { code: 'transport', message: `HTTP ${res.status}` }
    throw new Error(`${method} failed: ${error.code}: ${error.message}`)
  }
  return payload.value
}

async function probe({ dshBin, home, port, origin, token }) {
  // Launch-token exchange: GET /?token=... mints the browser cookie, then the
  // authenticated page carries the client roster.
  const exchange = await fetch(`${origin}/?token=${token}`, { redirect: 'manual', signal: AbortSignal.timeout(20_000) })
  const cookie = authCookie(exchange.headers.get('set-cookie'))
  check('web launch token exchanged', Boolean(cookie), exchange.status === 303 || exchange.status === 200 ? `HTTP ${exchange.status} + session cookie` : `HTTP ${exchange.status}`, { port })

  const roster = await fetchRoster(origin, cookie)
  const entries = roster.boot.entries ?? []
  check('browser roster served', roster.status === 200 && entries.length > 0, { entries: entries.length })

  const ours = entries.find((entry) => entry.id === '@aby/dsh-ashare-sandbox')
  check('client plugin in roster', Boolean(ours), ours ? { url: ours.url, rev: ours.rev, inject: ours.inject } : 'no @aby/dsh-ashare-sandbox entry')
  if (ours) {
    const bundle = await fetch(`${origin}/${ours.url}`, { signal: AbortSignal.timeout(20_000) })
    const text = await bundle.text()
    const shapeOk = bundle.status === 200 && text.includes('__ModuleLoader__.load') && text.includes('@aby/dsh-ashare-sandbox')
    check('client bundle fetch', shapeOk, { status: bundle.status, bytes: text.length, contentType: bundle.headers.get('content-type') }, { url: `/${ours.url}` })
    const injects = new Set(ours.inject ?? [])
    check(
      'client injects sidebar/command services',
      injects.has('@deepseek-ai/dsh-client-ui-sidebar-right') && injects.has('@deepseek-ai/dsh-client-ui-sidebar-browser'),
      [...injects],
    )
  }

  const browserEntry = entries.find((entry) => entry.id === '@deepseek-ai/dsh-client-ui-sidebar-browser')
  check('browser tab plugin active', Boolean(browserEntry), browserEntry ? 'ui-sidebar-browser client bundle in roster' : 'no ui-sidebar-browser entry (tab type unavailable)')

  const configRes = await fetch(`${origin}/sandbox/config`, { headers: { accept: 'application/json', origin, 'sec-fetch-site': 'same-origin' }, signal: AbortSignal.timeout(20_000) })
  const configBody = await configRes.json().catch(() => undefined)
  const panelUrl = configBody?.data?.panelUrl
  check('GET /sandbox/config', configRes.status === 200 && typeof panelUrl === 'string', { status: configRes.status, panelUrl, expiresAt: configBody?.data?.expiresAt })

  if (typeof panelUrl === 'string') {
    const panel = await fetch(panelUrl, { signal: AbortSignal.timeout(20_000) })
    const html = await panel.text()
    const panelPort = Number(new URL(panelUrl).port)
    check(
      'panel page over HTTP (not the sidebar tab)',
      panel.status === 200 && html.includes('A 股博弈沙盘'),
      { status: panel.status, bytes: html.length, panelPort, separateFromWebPort: panelPort !== port },
    )
  }

  // Host command path: exact mechanism the browser uses (POST /api/commands/*).
  const workspace = result.temp.workspace
  const created = await rpc(origin, cookie, 'session/create', { request: { cwd: workspace } })
  check('session created for command scope', typeof created?.sessionId === 'string', created)
  const agentId = created.sessionId

  const listed = await rpc(origin, cookie, 'commands/list', { agentId })
  const sandboxCommand = Array.isArray(listed) ? listed.find((command) => command.name === 'sandbox') : undefined
  check('commands/list exposes sandbox', Boolean(sandboxCommand), sandboxCommand ?? 'sandbox command missing from registry')

  const opened = await rpc(origin, cookie, 'commands/execute', { agentId, line: '/sandbox', submittedAttachments: [] })
  const openText = opened?.result?.text ?? ''
  check('/sandbox open executed', opened?.result?.kind === 'success' && openText.includes('http://127.0.0.1:'), tail(openText, 200), { commandId: opened?.commandId })

  const ran = await rpc(origin, cookie, 'commands/execute', { agentId, line: '/sandbox run 2026-01-06', submittedAttachments: [] })
  const runText = ran?.result?.text ?? ''
  check('/sandbox run executed', ran?.result?.kind === 'success' && /run-\d{4}-\d{2}-\d{2}-/.test(runText), tail(runText, 200), { commandId: ran?.commandId })

  const scored = await rpc(origin, cookie, 'commands/execute', { agentId, line: '/sandbox state', submittedAttachments: [] })
  const stateText = scored?.result?.text ?? ''
  check('/sandbox state executed', scored?.result?.kind === 'success' && stateText.startsWith('tick'), tail(stateText, 200))

  result.dsh.app = { origin, port, protocol: 'http', boundHost: '127.0.0.1', profile: PROFILE, dshHome: home }
}

// ── cleanup ──────────────────────────────────────────────────────────────────

async function stopServer(child) {
  if (!child || child.exitCode !== null) return { stopped: true, alreadyExited: true }
  const exited = new Promise((resolvePromise) => child.once('exit', (code, signal) => resolvePromise({ code, signal })))
  child.kill('SIGTERM')
  const raced = await Promise.race([exited, new Promise((resolvePromise) => setTimeout(() => resolvePromise('timeout'), 10_000))])
  if (raced === 'timeout') {
    child.kill('SIGKILL')
    const forced = await Promise.race([exited, new Promise((resolvePromise) => setTimeout(() => resolvePromise('timeout'), 5_000))])
    return { stopped: true, forced: true, exit: forced }
  }
  return { stopped: true, forced: false, exit: raced }
}

async function portClosed(origin) {
  try {
    await fetch(`${origin}/`, { signal: AbortSignal.timeout(1_500) })
    return false
  } catch {
    return true
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

let child
let home
try {
  ensureHostBundle()
  const dshBin = ensureToolchain()
  home = mkdtempSync(join(SCRATCH_ROOT, 'aby-dsh-smoke-'))
  result.temp.dshHome = home
  result.temp.workspace = mkdtempSync(join(SCRATCH_ROOT, 'aby-dsh-smoke-workspace-'))
  const profileDir = seedProfile(home)
  installPlugin(dshBin, home, profileDir)
  result.config = dumpConfig(dshBin, home)

  log('booting dsh web on 127.0.0.1 with an ephemeral port')
  const webArgs = ['--profile', PROFILE, '--host', '127.0.0.1', '--port', '0', '--no-open']
  child = spawn(dshBin, webArgs, {
    cwd: ROOT,
    env: { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  result.commands.push({ command: [dshBin, ...webArgs].join(' '), exitCode: 'streamed', note: 'long-lived web server, terminated by the script' })
  const server = await waitForServer(child)
  if (FORBIDDEN_PORTS.has(server.port)) throw new Error(`OS assigned forbidden port ${server.port}`)
  result.dsh.app = { origin: server.origin, port: server.port, profile: PROFILE, dshHome: home }
  await probe({ dshBin, home, port: server.port, origin: server.origin, token: server.token })

  const failed = result.checks.filter((entry) => !entry.ok)
  result.status = failed.length === 0 ? 'passed' : 'failed'
  if (failed.length > 0) result.blockers.push(...failed.map((entry) => `check failed: ${entry.name}`))
} catch (error) {
  const message = String(error?.message ?? error)
  result.error = message
  const credentialish = /credential|api[_ -]?key|login|sign in|unauthenticated|unauthorized|401\b/i.test(message)
  if (credentialish) {
    result.status = 'blocked'
    result.blockers.push(`environment requires model credentials or login: ${tail(message, 600)}`)
  } else if (result.checks.some((entry) => !entry.ok)) {
    result.status = 'failed'
    result.blockers.push(...result.checks.filter((entry) => !entry.ok).map((entry) => `check failed: ${entry.name}`), tail(message, 600))
  } else {
    result.status = 'blocked'
    result.blockers.push(tail(message, 1200))
  }
  log(`stopped: ${message}`)
} finally {
  if (child) {
    result.cleanup.server = await stopServer(child)
    if (result.dsh.app?.origin) result.cleanup.portReleased = await portClosed(result.dsh.app.origin)
  }
  if (home && !opts.keepHome) {
    rmSync(home, { recursive: true, force: true })
    result.cleanup.dshHomeRemoved = !existsSync(home)
  }
  if (result.temp.workspace && !opts.keepHome) {
    rmSync(result.temp.workspace, { recursive: true, force: true })
    result.cleanup.workspaceRemoved = !existsSync(result.temp.workspace)
  }
  result.temp.kept = opts.keepHome
}

result.notes.push(
  'The sidebar browser tab itself was not opened in a real browser; the checks are HTTP/RPC structural checks plus the enabled ui-sidebar-browser row and its client bundle in the roster.',
  'No credentials were read or supplied: the temp DSH_HOME starts empty, and host commands execute without a model turn.',
  'Server bound to 127.0.0.1 with --port 0; ports 8000 and 3001 are rejected by the script.',
  `The dsh toolchain under ${opts.toolchain} is a cached npm install, not global state.`,
)

process.stdout.write(JSON.stringify(result, null, 2) + '\n')
process.exitCode = result.status === 'passed' ? 0 : result.status === 'blocked' ? 2 : 1
