import { chromium } from 'playwright-core'
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

const config = JSON.parse(readFileSync('.scratch/panel-tickets.json', 'utf8'))
const outDir = resolve('.scratch/ui')
mkdirSync(outDir, { recursive: true })

const origin = config.origin
const report = { origin }
const consoleErrors = []
const expectedConsoleErrors = []
const pageErrors = []
const failedRequests = []
const httpErrors = []
const expectedHttpErrors = []

/** Tickets are one-time; restart scripts/serve-panel.ts to mint a fresh batch. */
let session
for (const entry of config.tickets) {
  const response = await fetch(`${origin}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, 'x-sandbox-request': '1' },
    body: JSON.stringify({ ticket: entry.ticket }),
  })
  const payload = await response.json()
  if (payload.ok && payload.data) { session = payload; break }
}
if (!session) throw new Error('no unused ticket left in .scratch/panel-tickets.json — restart scripts/serve-panel.ts')
const token = session.data.token

const favicon = await fetch(`${origin}/favicon.ico`)
report.faviconStatus = favicon.status
const unauthorized = await fetch(`${origin}/api/runs`)
report.unauthorizedStatus = unauthorized.status

// channel 'chrome' needs /opt/google/chrome; the playwright-managed chromium build
// (chromium-1248, verified executable) is the same Chrome-for-Testing engine.
const channel = existsSync('/opt/google/chrome/chrome') ? 'chrome' : undefined
const browser = await (channel ? chromium.launch({ channel, headless: true }) : chromium.launch({ headless: true }))
const context = await browser.newContext({ viewport: { width: 360, height: 800 }, deviceScaleFactor: 1 })
await context.addInitScript(({ value, panelOrigin }) => {
  // Playwright also injects into the popup's initial about:blank document.
  // Only the panel origin may receive the session token or access its storage.
  if (location.origin === panelOrigin) sessionStorage.setItem('aby-sandbox-token', value)
}, { value: token, panelOrigin: origin })
// Cover both the sidebar and the desktop popup, which is opened by the app.
context.on('page', (page) => {
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const url = message.location().url ?? ''
    // GET /api/batch is a cache probe: 404 means "no batch replay yet" and the app deliberately ignores it.
    if (/\/api\/batch$/.test(url) && /Failed to load resource/i.test(message.text())) {
      expectedConsoleErrors.push(`${message.text()} ${url}`)
      return
    }
    consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()} ${request.failure()?.errorText ?? ''}`))
  page.on('response', recordHttpError)
})
const page = await context.newPage()

await page.goto(origin)
await page.getByRole('heading', { name: '今天还没跑' }).waitFor()
report.empty = await measure(page, 'sidebar-360-empty')
await page.screenshot({ path: `${outDir}/sidebar-360-empty.png`, fullPage: true })

await page.getByRole('button', { name: '运行复盘' }).first().click()
await page.getByRole('button', { name: /基线/ }).waitFor({ timeout: 30_000 })
await page.waitForTimeout(800)
report.liveChip = (await page.locator('.live-chip').innerText()).trim()
report.sidebar = await measure(page, 'sidebar-360-run')
report.sidebarUx = await uxProbe(page)
await page.locator('.jump-nav button').last().click()
await page.waitForTimeout(1200)
report.jumpNav = await page.evaluate(() => {
  const buttons = document.querySelectorAll('.jump-nav button')
  const last = buttons[buttons.length - 1]
  const card = document.getElementById('card-news')
  const nearTop = [...document.querySelectorAll('.workspace .card')]
    .map((node) => ({ id: node.id || node.className, top: Math.round(node.getBoundingClientRect().top) }))
    .filter((item) => item.top >= -1 && item.top <= 90)
  return {
    lastNavLabel: last?.textContent?.trim(),
    navSticky: getComputedStyle(document.querySelector('.jump-nav')).position,
    topOffset: card ? Math.round(card.getBoundingClientRect().top) : null,
    cardsNearTop: nearTop,
    scrolled: Math.round(scrollY),
  }
})
await page.evaluate(() => scrollTo(0, 0))
await page.waitForTimeout(200)
report.glossary = await page.evaluate(() => {
  const el = document.querySelector('.glossary')
  return el ? { open: el.open, terms: el.querySelectorAll('dt').length, summary: el.querySelector('summary')?.textContent?.trim() } : null
})
await page.locator('.glossary summary').click()
await page.waitForTimeout(200)
report.glossaryOpened = await page.evaluate(() => {
  const el = document.querySelector('.glossary')
  const dd = el?.querySelector('dd')
  return { open: el?.open, firstTerm: dd ? dd.previousElementSibling?.textContent : null, definitionHeightPx: dd ? Math.round(dd.getBoundingClientRect().height) : 0 }
})
await page.locator('.glossary summary').click()
await page.waitForTimeout(150)
report.decisionCountSidebar = await page.locator('.decision-row').count()
report.decisionChip = (await page.locator('.decision-card .chip').innerText()).trim()
report.sampleReason = await page.locator('.decision-row .reason').first().innerText()
report.sampleReasonTitle = await page.locator('.decision-row .reason').first().getAttribute('title')
report.summaryVisible = await page.locator('.summary-card').isVisible()
report.summaryText = (await page.locator('.summary-card').innerText()).trim()
report.summaryLinks = await page.locator('.summary-card .link-btn').count()
await page.locator('.summary-card .link-btn').first().click()
await page.waitForTimeout(300)
report.summaryFilter = {
  chip: (await page.locator('.decision-card .chip').innerText()).trim(),
  highlighted: await page.locator('.decision-row.highlight').count(),
}
await page.getByRole('button', { name: '清除筛选' }).click()
await page.screenshot({ path: `${outDir}/sidebar-360-run.png`, fullPage: true })

const upBefore = await cssVar(page, '--up')
await page.getByRole('button', { name: /色盲模式/ }).click()
await page.waitForTimeout(200)
const upAfter = await cssVar(page, '--up')
const downAfter = await cssVar(page, '--down')
const cbStored = await page.evaluate(() => localStorage.getItem('aby-colorblind'))
const cbDataset = await page.evaluate(() => document.documentElement.dataset.cb ?? '')
const pageText = await page.locator('.app').innerText()
const upTextVisible = /[涨跌]/.test(pageText) && /恐惧/.test(pageText) && /贪婪/.test(pageText)
await page.screenshot({ path: `${outDir}/sidebar-360-colorblind.png`, fullPage: true })
await page.reload()
await page.getByRole('button', { name: /基线/ }).waitFor({ timeout: 30_000 })
await page.waitForTimeout(500)
const cbAfterReload = await page.evaluate(() => ({ stored: localStorage.getItem('aby-colorblind'), dataset: document.documentElement.dataset.cb ?? '', label: document.querySelector('.top-actions')?.textContent ?? '' }))
report.colorblind = { upBefore, upAfter, downAfter, cbStored, cbDataset, upTextVisible, cbAfterReload }
await page.getByRole('button', { name: /色盲模式/ }).click()
await page.waitForTimeout(150)

await page.locator('.ticks .tick').first().click()
await page.waitForTimeout(500)
report.tickUrl = page.url()
report.tickChipText = (await page.locator('.card').filter({ hasText: '时间轴' }).first().innerText()).replace(/\n/g, ' | ')
await page.reload()
await page.getByRole('button', { name: /基线/ }).waitFor({ timeout: 30_000 })
await page.waitForTimeout(700)
report.tickDeepLink = (await page.locator('.card').filter({ hasText: '时间轴' }).first().innerText()).replace(/\n/g, ' | ')
await page.getByRole('button', { name: '回到实时' }).click()
await page.waitForTimeout(300)
report.tickCleared = !new URL(page.url()).searchParams.has('tick')

await page.getByRole('button', { name: /注入消息并分叉/ }).click()
await page.locator('button.branch-main', { hasText: 'B1' }).waitFor({ timeout: 30_000 })
await page.waitForTimeout(900)
report.branchButtons = await page.locator('.branch').allInnerTexts()
report.compareCard = await page.locator('.compare-card').isVisible()
report.compareText = report.compareCard ? (await page.locator('.compare-card').innerText()).trim() : ''
report.branchUrl = page.url()
report.branchScore = await page.locator('.card').filter({ hasText: '真实结果对照' }).first().innerText()
report.branchChartAnchor = (await page.locator('.chart-anchor').innerText()).replace(/\n/g, ' ')
report.branchChartScope = await page.locator('.card').filter({ hasText: '510300 · 分时' }).first().innerText()
report.sidebarBranch = await measure(page, 'sidebar-360-branch')
await page.screenshot({ path: `${outDir}/sidebar-360-branch.png`, fullPage: true })

const pagesBefore = context.pages().length
await page.getByRole('button', { name: /全屏/ }).click()
await page.waitForTimeout(1_000)
const fullPage = context.pages().find((candidate) => candidate !== page) ?? page
report.fullIsPopup = fullPage !== page && context.pages().length > pagesBefore
await fullPage.waitForSelector('.view-full', { timeout: 15_000 })
report.fullUrl = fullPage.url()
report.fullHashStripped = !new URL(fullPage.url()).hash.includes('token')
report.fullOpenerNull = await fullPage.evaluate(() => window.opener === null)
await fullPage.setViewportSize({ width: 1440, height: 900 })
await fullPage.waitForTimeout(700)
report.full = await measure(fullPage, 'full-1440')
report.fullUx = await uxProbe(fullPage)
report.fullColumns = await fullPage.locator('.workspace > .column').evaluateAll((nodes) => nodes.map((node) => ({
  className: node.className,
  width: Math.round(node.getBoundingClientRect().width),
  height: Math.round(node.getBoundingClientRect().height),
})))
report.decisionCountFull = await fullPage.locator('.decision-row').count()
report.fullSummaryVisible = await fullPage.locator('.summary-card').isVisible()
report.fullColorblindStored = await fullPage.evaluate(() => localStorage.getItem('aby-colorblind'))
await fullPage.screenshot({ path: `${outDir}/full-1440.png`, fullPage: true })

await fullPage.setViewportSize({ width: 360, height: 800 })
await fullPage.waitForTimeout(500)
report.fullNarrow = await measure(fullPage, 'full-360')
await fullPage.screenshot({ path: `${outDir}/full-360.png`, fullPage: true })
if (fullPage !== page) await fullPage.close()

await page.getByRole('button', { name: /基线/ }).first().click()
await page.waitForTimeout(600)
report.baselineScore = await page.locator('.card').filter({ hasText: '真实结果对照' }).first().innerText()
report.baselineForecast = await page.locator('.card').filter({ hasText: '次日方向' }).first().innerText()

// Two-step delete: the first click only arms confirmation, the second removes the fork.
const deleteButton = page.locator('.branch', { hasText: 'B1' }).locator('.branch-delete')
await deleteButton.click()
await page.waitForTimeout(250)
report.branchDelete = {
  armedLabel: (await deleteButton.innerText()).trim(),
  armedAria: await deleteButton.getAttribute('aria-label'),
  stillListed: await page.locator('.branch', { hasText: 'B1' }).count(),
}
await deleteButton.click()
await page.waitForTimeout(1_200)
report.branchDelete.afterClicks = await page.locator('.branch', { hasText: 'B1' }).count()
report.branchDelete.notice = (await page.locator('.banner.notice').first().innerText()).trim()

await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
await page.getByRole('button', { name: '复制链接' }).click()
await page.waitForTimeout(250)
report.copyNotice = (await page.locator('.banner.notice').innerText()).trim()
report.copiedLink = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''))
report.copiedLinkHasRun = String(report.copiedLink).includes('run=')

// 401 / expired-session state: a fresh context without a token must show the reopen card.
const expiredContext = await browser.newContext({ viewport: { width: 360, height: 800 } })
const expiredPage = await expiredContext.newPage()
expiredPage.on('response', (response) => {
  recordHttpError(response)
})
await expiredPage.goto(origin)
await expiredPage.getByText('会话已过期，请从 /sandbox 重新打开').waitFor({ timeout: 10_000 })
report.expired = {
  heading: await expiredPage.getByRole('heading', { name: '会话已过期，请从 /sandbox 重新打开' }).innerText(),
  retryVisible: await expiredPage.getByRole('button', { name: '重试连接' }).isVisible(),
  overflow: await expiredPage.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
}
await expiredPage.screenshot({ path: `${outDir}/expired-401-360.png`, fullPage: true })
await expiredContext.close()

report.consoleErrors = consoleErrors
report.expectedConsoleErrors = [...new Set(expectedConsoleErrors)]
report.pageErrors = pageErrors
report.httpErrors = httpErrors
report.expectedHttpErrors = [...new Set(expectedHttpErrors)]
report.failedRequests = failedRequests.filter((item) => !item.includes('/events') || !item.includes('ERR_ABORTED'))
report.expectedSseAborts = failedRequests.filter((item) => item.includes('/events') && item.includes('ERR_ABORTED')).length
writeFileSync(`${outDir}/report.json`, JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
await browser.close()

/** Readability + layout invariants the UI/UX pass claims to hold: type floor, touch targets,
    tables that fit their card, and the sidebar reading order (结论 → 图 → 明细 → 控制). */
async function uxProbe(page) {
  return page.evaluate(() => {
    const sizes = []
    const controls = []
    for (const element of document.querySelectorAll('.app *')) {
      const style = getComputedStyle(element)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const text = Array.from(element.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && String(node.textContent).trim() !== '')
      if (text) sizes.push(Math.round(Number.parseFloat(style.fontSize) || 0))
      if (/^(BUTTON|SELECT)$/.test(element.tagName)) {
        const height = Math.round(element.getBoundingClientRect().height)
        if (height > 0) {
          controls.push({
            label: (element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 14),
            height,
          })
        }
      }
    }
    const tables = Array.from(document.querySelectorAll('.data-table')).map((table) => ({
      className: String(table.className),
      stacked: getComputedStyle(table.querySelector('td') ?? table).display === 'flex',
      scrollsInsideCard: table.parentElement ? table.scrollWidth > table.parentElement.clientWidth + 1 : false,
    }))
    const visualOrder = Array.from(document.querySelectorAll('.workspace .card'))
      .map((card) => ({ title: card.querySelector('h3')?.textContent?.trim() ?? '', top: Math.round(card.getBoundingClientRect().top + scrollY) }))
      .filter((card) => card.title !== '')
      .sort((a, b) => a.top - b.top)
      .map((card) => card.title)
    return {
      minFontPx: sizes.length ? Math.min(...sizes) : null,
      fontsBelowFloor: sizes.filter((size) => size < 10).length,
      minControlHeight: controls.length ? Math.min(...controls.map((item) => item.height)) : null,
      controlsUnder28: controls.filter((item) => item.height < 28).slice(0, 6),
      controlCount: controls.length,
      tables,
      visualOrder: visualOrder.slice(0, 8),
      jumpNavButtons: document.querySelectorAll('.jump-nav button').length,
    }
  })
}

/** GET /api/batch is a cache probe: 404 means "no batch replay yet" and the app handles it silently. */
function recordHttpError(response) {
  const status = response.status()
  if (status < 400) return
  const key = `${status} ${response.request().method()} ${new URL(response.url()).pathname}`
  const bucket = key === '404 GET /api/batch' ? expectedHttpErrors : httpErrors
  if (!bucket.includes(key)) bucket.push(key)
}

async function cssVar(page, name) {
  return page.evaluate((key) => getComputedStyle(document.documentElement).getPropertyValue(key).trim(), name)
}

async function measure(page, label) {
  return page.evaluate((name) => {
    const app = document.querySelector('.app')
    const rect = app?.getBoundingClientRect()
    const overflow = Array.from(document.querySelectorAll('.app *'))
      .filter((element) => element.getBoundingClientRect().right > innerWidth + 1)
      .slice(0, 5)
      .map((element) => `${element.tagName.toLowerCase()}.${String(element.className).split(' ').join('.')}`)
    const heights = Array.from(document.querySelectorAll('.top-actions button, .primary, .ghost, .branch, .tick, .link-btn'))
      .map((element) => Math.round(element.getBoundingClientRect().height))
      .filter((height) => height > 0)
    return {
      label: name,
      viewport: { width: innerWidth, height: innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      appWidth: rect ? Math.round(rect.width) : null,
      cards: document.querySelectorAll('.card').length,
      buttons: document.querySelectorAll('button').length,
      maxRight: Math.max(0, ...Array.from(document.querySelectorAll('.app *')).map((element) => Math.round(element.getBoundingClientRect().right))),
      minLeft: Math.min(0, ...Array.from(document.querySelectorAll('.app *')).map((element) => Math.round(element.getBoundingClientRect().left))),
      minTouchTarget: heights.length > 0 ? Math.min(...heights) : null,
      overflow,
    }
  }, label)
}
