// Standalone warm-cache regression. Real Go handler and SQLite, real Vite and Chromium.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer as tcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createServer as viteServer } from 'vite'

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE, 'index.mjs')).href
    : 'playwright'
)
const work = await mkdtemp(join(tmpdir(), 'dripfeed-offline-'))
let go, vite, browser
try {
  // Choose a separate origin and never contact the default backend port.
  const probe = tcpServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const origin = `http://127.0.0.1:${port}`
  const binary = join(work, 'dripfeed')
  const dbPath = join(work, 'smoke.sqlite')
  execFileSync('go', ['build', '-p=2', '-o', binary, '.'], { cwd: 'backend', stdio: 'inherit' })
  go = spawn(binary, ['-listen', '127.0.0.1:0', '-db', dbPath, '-origin', origin])
  const target = await new Promise((resolve, reject) => {
    let stderr = ''
    const deadline = setTimeout(() => reject(new Error(`Go did not start: ${stderr}`)), 10_000)
    go.stderr.on('data', (buf) => {
      stderr += buf.toString()
      const address = stderr.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
      if (address) {
        clearTimeout(deadline)
        resolve(address)
      }
    })
    go.once('exit', () => {
      clearTimeout(deadline)
      reject(new Error(stderr))
    })
  })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`INSERT INTO folders(name) VALUES ('Offline fixture folder');
      INSERT INTO feeds(folder_id,url,source_title,next_poll,full_text_enabled) VALUES
      (1,'https://feed.invalid/rss','Offline fixture feed',4102444800,1);
      INSERT INTO articles(feed_id,item_key,title,url,content) VALUES
      (1,'uncached','Uncached fixture article','https://feed.invalid/1','<p>Freshly fetched paragraph</p>'),
      (1,'cached','Cached fixture article','https://feed.invalid/2','<p>Previously cached paragraph</p>');
      UPDATE articles SET bookmark=0, reader_bookmark=75 WHERE id=2;
      INSERT INTO article_fulltext(article_id,html,base_url) VALUES
      (1,'<p>Extracted synthetic paragraph</p>','https://feed.invalid/1'),
      (2,'<p>Previously cached paragraph</p>','https://feed.invalid/2');`)
  } finally {
    db.close()
  }
  vite = await viteServer({
    server: { host: '127.0.0.1', port, strictPort: true, proxy: { '^/api/v1(?:/|$)': { target } } },
  })
  await vite.listen()
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true })
  const errors = []
  const calls = []
  const ctx = await browser.newContext({ serviceWorkers: 'block' })
  // A single browser profile across reloads and tabs; real Go for allowed API calls.
  let mode = 'real'
  let hold
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const api = url.pathname.slice('/api/v1'.length)
    calls.push(`${req.method()} ${api}`)
    if (mode === 'held-abort' && api === '/changes') {
      hold.started()
      await hold.pending
      return route.abort('internetdisconnected')
    }
    if (mode === 'abort') return route.abort('internetdisconnected')
    if (mode === 'restore') {
      if (api === '/changes')
        return route.fulfill({ status: 409, json: { error: 'fixture conflict' } })
      assert.equal(api, '/bootstrap')
      await hold.pending
      return route.abort('internetdisconnected')
    }
    if (mode === '401' || mode === '403') return route.fulfill({ status: Number(mode) })
    if (mode === '503') return route.fulfill({ status: 503 })
    if (mode === 'redirect')
      return route.fulfill({ status: 302, headers: { Location: '/api/v1/folders' } })
    if (mode === 'bad-json') return route.fulfill({ contentType: 'application/json', body: '{' })
    if (mode === 'unsupported') {
      const cursor = Number(url.searchParams.get('after')) + 1
      return route.fulfill({
        json: {
          changes: [{ id: 1, seq: cursor, kind: 'future_change', op: 'delete' }],
          cursor,
          has_more: false,
          unread_counts: {},
        },
      })
    }
    return route.continue()
  })
  const makePage = async (context = ctx) => {
    const tab = await context.newPage()
    tab.setDefaultTimeout(10_000)
    tab.on('pageerror', (error) => errors.push(error.message))
    return tab
  }
  const page = await makePage()
  const offline = page.getByText('Offline · Read-only', { exact: false })
  const body = (text, tab = page) => tab.frameLocator('iframe').getByText(text, { exact: true })
  const feedRow = page.locator('[data-feed-id="1"]')
  const missing = page.getByText('This article is not cached.', { exact: false })
  const refresh = page.getByRole('button', { name: /^Refresh now/ })
  const signIn = page.getByRole('link', { name: /Sign in/ })
  const denied = page.getByText('Access to Dripfeed was denied.')
  const assertGated = async (tab = page) => {
    assert.equal(await tab.locator('.app, iframe, [data-feed-id]').count(), 0)
  }
  const reload = () => page.reload({ waitUntil: 'domcontentloaded' })
  await page.goto(origin)
  // The excerpt image POST can be superseded by automatic extraction. Wait
  // for the full-article request before switching the fixture offline.
  const images = page.waitForResponse((r) =>
    r.url() === `${origin}/api/v1/articles/2/images` && r.request().postDataJSON().fulltext,
  )
  await page.getByRole('list', { name: 'Items' }).getByText('Cached fixture article', { exact: true }).click()
  await body('Previously cached paragraph').waitFor()
  await page.getByRole('button', { name: 'Feed excerpt', exact: true }).waitFor()
  await images // Best effort: the excerpt may still hold the image slot.
  assert.deepEqual(calls.filter((call) => call !== 'POST /articles/2/images'), [
    'GET /bootstrap', 'GET /articles/2', 'POST /articles/2/fulltext',
  ])

  // Inspect while the first API check is outstanding, not just after failure.
  const beforeAbort = calls.length
  let release
  const pending = new Promise((resolve) => (release = resolve))
  const started = new Promise((resolve) => (hold = { pending, started: resolve }))
  mode = 'held-abort'
  try {
    await reload()
    await page.getByText('Connecting…').waitFor()
    await started
    await assertGated()
  } finally {
    mode = 'abort'
    release()
  }
  await offline.waitFor()
  await body('Previously cached paragraph').waitFor()
  assert.equal(await page.getByRole('button', { name: 'Add feed or folder' }).isDisabled(), true)
  assert.equal(await page.getByRole('button', { name: 'Star', exact: true }).isDisabled(), true)
  assert.equal(await page.getByRole('button', { name: 'Set Bookmark' }).isDisabled(), true)
  await page.getByRole('button', { name: 'Return to Bookmark (0%)' }).click()
  assert.equal(
    await page.getByRole('button', { name: 'Mark read', exact: true }).isDisabled(),
    true,
  )
  assert.equal(await page.getByRole('button', { name: 'Full article', exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: /Load more/ }).count(), 0)
  await feedRow.click({ button: 'right' })
  assert.equal(await page.getByRole('menu').count(), 0)
  await page.locator('[data-folder-id="1"]').click({ button: 'right' })
  assert.equal(await page.getByRole('menu').count(), 0)
  await page.getByRole('list', { name: 'Items' }).getByText('Uncached fixture article').dblclick()
  await missing.waitFor()
  assert.deepEqual(calls.slice(beforeAbort), ['GET /changes'])
  await page.getByText('Newspaper', { exact: true }).click()
  await page.getByRole('button', { name: 'Return to stories' }).click()
  assert.equal(
    await page.getByRole('button', { name: 'Star: Uncached fixture article' }).isDisabled(),
    true,
  )
  await page.getByRole('button', { name: 'Uncached fixture article', exact: true }).click()
  await missing.waitFor()
  assert.deepEqual(calls.slice(beforeAbort), ['GET /changes'])

  mode = 'real'
  await refresh.click()
  await offline.waitFor({ state: 'detached' })
  await body('Extracted synthetic paragraph').waitFor()
  const star = page.getByRole('button', { name: 'Star', exact: true })
  assert.equal(await star.isEnabled(), true)
  const settledStar = page.waitForResponse(async (response) => {
    if (new URL(response.url()).pathname !== '/api/v1/changes' || !response.ok()) return false
    const page = await response.json()
    return page.changes.some((change) =>
      change.kind === 'article' && change.id === 1 && change.record?.starred === true,
    )
  })
  await star.click()
  await page.getByRole('button', { name: 'Unstar', exact: true }).waitFor()
  await settledStar
  assert.deepEqual(calls.slice(beforeAbort).filter((call) => call !== 'POST /articles/1/images'), [
    'GET /changes',
    'GET /changes',
    'GET /articles/1',
    'POST /articles/1/fulltext',
    'GET /changes',
    'PATCH /articles/1',
    'GET /changes',
  ])

  mode = 'abort'
  await reload()
  await offline.waitFor()
  mode = 'real'
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await offline.waitFor({ state: 'detached' })
  await body('Extracted synthetic paragraph').waitFor()

  // Reconnect retries bypass transport backoff, but explicit auth denial hides the view.
  for (const status of ['401', '403']) {
    mode = 'abort'
    await reload()
    await offline.waitFor()
    await body('Freshly fetched paragraph').waitFor()
    mode = status
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    const gate = status === '401' ? signIn : denied
    await gate.waitFor()
    await assertGated()
    await reload()
    await gate.waitFor()
    await assertGated()
  }

  for (const failure of ['503', 'redirect', 'bad-json', 'unsupported']) {
    mode = failure
    const before = calls.length
    await reload()
    await page.getByRole('button', { name: 'Retry', exact: true }).waitFor()
    await assertGated()
    assert.deepEqual(calls.slice(before), ['GET /changes'])
    mode = 'abort'
    await page.getByRole('button', { name: 'Retry', exact: true }).click()
    await page.getByText('Could not reach the server.', { exact: false }).waitFor()
    await assertGated()
  }

  // Both tabs show the same warm epoch before A sees a 409. B must hide it
  // while A's replacement is still pending, without making its own API request.
  mode = 'abort'
  await reload()
  await offline.waitFor()
  await body('Freshly fetched paragraph').waitFor()
  const warmTab = await makePage()
  await warmTab.goto(`${origin}/?view=all&nativeItem=1`)
  await warmTab.getByText('Offline · Read-only', { exact: false }).waitFor()
  await body('Freshly fetched paragraph', warmTab).waitFor()
  const beforeRestore = calls.length
  hold = { pending: new Promise((resolve) => (release = resolve)) }
  mode = 'restore'
  try {
    await Promise.all([
      page.waitForRequest((request) => new URL(request.url()).pathname === '/api/v1/bootstrap'),
      refresh.click(),
    ])
    await page.getByRole('button', { name: 'Retry', exact: true }).waitFor()
    await warmTab.getByRole('button', { name: 'Retry', exact: true }).waitFor()
    await assertGated()
    await assertGated(warmTab)
    assert.deepEqual(calls.slice(beforeRestore), ['GET /changes', 'GET /bootstrap'])
  } finally {
    mode = 'abort'
    release()
  }
  await page.getByText('Could not reach the server.', { exact: false }).waitFor()

  // A failed replacement must stay blocked across reload and a new tab.
  await warmTab.close()
  const second = await makePage()
  await second.goto(`${origin}/?view=all&nativeItem=1`)
  await second.getByRole('button', { name: 'Retry', exact: true }).waitFor()
  await assertGated(second)
  await reload()
  await page.getByRole('button', { name: 'Retry', exact: true }).waitFor()
  await assertGated()
  mode = 'real'
  await second.getByRole('button', { name: 'Retry', exact: true }).click()
  // The URL's old-epoch selection must not resolve to a reused native ID.
  await second.getByRole('button', { name: 'Add feed or folder' }).waitFor()
  assert.equal(new URL(second.url()).searchParams.has('nativeItem'), false)
  const beforeRecovery = calls.length
  await page.getByRole('button', { name: 'Retry', exact: true }).click()
  await page.getByRole('button', { name: 'Add feed or folder' }).waitFor()
  assert.equal(new URL(page.url()).searchParams.has('nativeItem'), false)
  assert.equal(calls[beforeRecovery], 'GET /changes')

  const cold = await browser.newContext({ serviceWorkers: 'block' })
  await cold.route('**/*', (route) => {
    const url = new URL(route.request().url())
    return url.origin === origin && !url.pathname.startsWith('/api/')
      ? route.continue()
      : route.abort()
  })
  const coldTab = await makePage(cold)
  await coldTab.goto(origin)
  await coldTab.getByRole('button', { name: 'Retry', exact: true }).waitFor()
  await assertGated(coldTab)
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify(
      {
        chromium: browser.version(),
        passed: [
          'pending startup gate',
          'warm cached body and offline controls',
          'no uncached detail/history/writes',
          'manual recovery including detail, extraction and PATCH',
          'online retry with 401/403 startup and later gates',
          '503/redirect/malformed/unsupported fail closed',
          '409 hides both warm tabs during pending replacement, with no second-tab API request',
          '409 abort, reload and second-tab epoch recovery',
          'cold gate',
        ],
        pageErrors: errors,
      },
      null,
      2,
    ),
  )
} finally {
  await browser?.close()
  await vite?.close()
  if (go && go.exitCode === null) {
    go.kill()
    await once(go, 'exit')
  }
  await rm(work, { recursive: true, force: true })
}
