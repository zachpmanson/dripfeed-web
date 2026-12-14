// Standalone, bounded smoke. Real Go handler and SQLite, real Vite and Chromium.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg=='
const longByline = 'Ada<News>'.repeat(28)
// Synthetic silence: 120 MPEG-1 Layer III mono frames, 128 kbps / 44.1 kHz.
// Each frame contains zero side info and no coded coefficients. No external asset.
const silence = Buffer.alloc(417 * 120)
for (let offset = 0; offset < silence.length; offset += 417) {
  silence.set([0xff, 0xfb, 0x90, 0xc0], offset)
}
// Share the same locally generated, nonfragmented asset as Go's signature test.
const videoFixture = await readFile(new URL('../backend/testdata/playback.mp4', import.meta.url))
const playbackPath = '/api/v1/articles/65/playback'
// Article 78 belongs to the second feed and survives the feed-deletion test.
const authPlaybackPath = '/api/v1/articles/78/playback'
const work = await mkdtemp(join(tmpdir(), 'dripfeed-native-'))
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
  const keyPath = join(work, 'feed.key')
  await writeFile(keyPath, randomBytes(32), { mode: 0o600 })
  execFileSync('go', ['build', '-p=2', '-o', binary, '.'], { cwd: 'backend', stdio: 'inherit' })
  go = spawn(binary, [
    '-listen',
    '127.0.0.1:0',
    '-db',
    dbPath,
    '-origin',
    origin,
    '-feed-key-file',
    keyPath,
  ])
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
  // Seed only older history. Park new subscriptions in the same transaction
  // as their INSERT so the runner never makes outbound feed requests.
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`INSERT INTO folders(name) VALUES ('Synthetic folder');
      INSERT INTO feeds(folder_id,url,source_title,next_poll,icon_url,icon_revision) VALUES
      (1,'https://feed.invalid/rss','Synthetic feed',4102444800,'https://feed.invalid/brand.png',1),
      (1,'https://feed.invalid/bulk','Bulk fixture feed',4102444800,'',0);
      CREATE TRIGGER smoke_park_new_subscriptions AFTER INSERT ON feeds BEGIN
        UPDATE feeds SET next_poll=4102444800 WHERE id=NEW.id;
      END;`)
    const insert = db.prepare(`INSERT INTO articles
      (feed_id,item_key,title,url,published,content,is_read,starred) VALUES (?,?,?,?,?,?,?,?)`)
    db.exec('BEGIN')
    for (let i = 1; i <= 65; i += 1) {
      insert.run(
        1,
        `entry-${i}`,
        `Synthetic article ${i}`,
        `https://feed.invalid/${i}`,
        1_720_000_000 + i,
        `<p>Fixture paragraph ${i}</p><img src="https://feed.invalid/remote" alt="Image caption">`,
        Number(i === 1 || (i !== 2 && i !== 65)),
        Number(i === 1),
      )
    }
    for (let i = 66; i <= 78; i += 1) {
      insert.run(
        2,
        `entry-${i}`,
        `Bulk article ${i}`,
        '',
        1_700_000_000 + i,
        `<p>Bulk paragraph ${i}</p>`,
        0,
        Number(i === 66),
      )
    }
    db.prepare('UPDATE articles SET author=? WHERE id=65').run(longByline)
    db.prepare(`INSERT INTO article_fulltext(article_id,html,base_url) VALUES (65,?,?)`).run(
      `<article><p>Extracted fixture prose.</p>
        <base href="https://ignored.invalid/"><img src="https://feed.invalid/photo" alt="Photo caption in full article">
        <p><a href="../related">Related story</a> <a href="https://user:pass@feed.invalid/hidden">Blocked link</a></p>
        <iframe src="https://feed.invalid/frame"></iframe><style>p { background: url('https://feed.invalid/css'); }</style>
        <script>document.body.dataset.unsafe = 'yes'</script></article>`,
      'https://publisher.invalid/articles/65',
    )
    db.exec(
      `UPDATE articles SET attachment_url='https://feed.invalid/episode.mp3',
        content=content || '<video src="https://feed.invalid/raw" poster="https://feed.invalid/poster"><source src="https://feed.invalid/source"><track src="https://feed.invalid/track"></video>'
        WHERE id=65;
        UPDATE articles SET image_url='https://feed.invalid/thumbnail' WHERE id=65;
        UPDATE articles SET attachment_url='https://feed.invalid/episode.mp3' WHERE id=78;
        COMMIT;`,
    )
  } finally {
    db.close()
  }
  const credentials = { username: 'fixture-reader', password: 'fixture-only' }
  const expectedAuthorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`
  let requireAuth = false
  let challenges = 0
  const authorized = []
  let syntheticPlayback = null
  const playbackEvidence = []
  vite = await viteServer({
    server: { port, strictPort: true, proxy: { '^/api/v1(?:/|$)': { target } } },
    plugins: [
      {
        name: 'native-smoke-basic-auth',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (!requireAuth || !/^\/api(?:\/|\?|$)/.test(req.url)) return next()
            if (req.headers.authorization !== expectedAuthorization) {
              challenges += 1
              res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Native smoke fixture"' })
              return res.end()
            }
            authorized.push(req.url)
            delete req.headers.authorization
            next()
          })
          server.middlewares.use((req, res, next) => {
            if (req.method !== 'POST' || ![playbackPath, authPlaybackPath].includes(req.url)) return next()
            playbackEvidence.push([
              req.headers.origin,
              req.headers['sec-fetch-site'],
              req.headers['sec-fetch-mode'],
              req.headers['sec-fetch-dest'],
              req.headers.authorization,
            ])
            if (!syntheticPlayback || req.url !== playbackPath) return next()
            req.resume()
            res.writeHead(200, {
              'Content-Type': syntheticPlayback.type,
              'Content-Length': syntheticPlayback.body.length,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Cross-Origin-Resource-Policy': 'same-origin',
              'Content-Disposition': 'attachment',
              'Content-Security-Policy': "sandbox; default-src 'none'",
            })
            res.end(syntheticPlayback.body)
          })
        },
      },
    ],
  })
  await vite.listen()
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true })
  const ctx = await browser.newContext({ serviceWorkers: 'block' })
  await ctx.addInitScript(() => {
    if (localStorage.getItem('dripfeed.showFavicons') === null) {
      localStorage.setItem('dripfeed.showFavicons', '0')
    }
  })
  const calls = []
  const blocked = []
  let holdReplay, holdFeedPost
  const localOnly = async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin || url.pathname.startsWith('/apps')) {
      blocked.push(req.url())
      return route.abort()
    }
    if (url.pathname === '/api/v1/changes' && holdReplay) {
      const gate = holdReplay
      holdReplay = undefined
      await gate
    }
    if (url.pathname === '/api/v1/feeds' && req.method() === 'POST' && holdFeedPost) {
      const gate = holdFeedPost
      holdFeedPost = undefined
      await gate
    }
    if (url.pathname.startsWith('/api/')) calls.push(`${req.method()} ${url.pathname}${url.search}`)
    return route.continue()
  }
  await ctx.route('**/*', localOnly)
  ctx.setDefaultNavigationTimeout(30_000) // Cold Vite dependency optimization can take longer than UI actions.
  const page = await ctx.newPage()
  page.setDefaultTimeout(10_000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 45_000 })
  const reader = page.locator('article').last()
  const newest = page.getByRole('list', { name: 'Items' }).getByText('Synthetic article 65', { exact: true })
  await newest.waitFor()
  assert.deepEqual(calls, ['GET /api/v1/bootstrap?recent=10'])
  const initialImages = page.waitForResponse((r) => r.url() === `${origin}/api/v1/articles/65/images`)
  await newest.click()
  assert.equal((await initialImages).status(), 200)
  await reader.frameLocator('iframe').getByText('Fixture paragraph 65').waitFor()
  assert.deepEqual(calls, [
    'GET /api/v1/bootstrap?recent=10',
    'GET /api/v1/articles/65',
    'POST /api/v1/articles/65/images',
  ])
  await reader.frameLocator('iframe').getByText('Image caption').waitFor()
  assert.equal(await reader.frameLocator('iframe').locator('img').count(), 0)

  const checkReaderToolbar = async () => {
    const icons = await reader.getByRole('button', { name: 'Star', exact: true }).evaluate((star) =>
      [...star.parentElement.querySelectorAll('button')].map((button) => ({
        label: button.getAttribute('aria-label'),
        top: button.getBoundingClientRect().top,
        icon: !!button.querySelector('svg'),
      })),
    )
    assert.deepEqual(icons.map(({ label }) => label), [
      'Star', 'Full article', 'Set Bookmark', 'Return to Bookmark', 'Mark read',
    ])
    assert(icons.every(({ top, icon }) => icon && top === icons[0].top))
  }
  await checkReaderToolbar()
  const originalViewport = page.viewportSize()
  await page.setViewportSize({ width: 768, height: 720 })
  const feedButton = reader.getByRole('button', { name: 'Synthetic feed', exact: true })
  const byline = reader.getByText(`by ${longByline}`, { exact: true })
  assert((await reader.boundingBox()).width <= 300, 'expected a narrow reader pane')
  await checkReaderToolbar()
  assert(await byline.evaluate((el) => el.scrollWidth > el.clientWidth))
  assert(await feedButton.evaluate((el) => el.scrollWidth <= el.clientWidth))
  await feedButton.click({ trial: true })
  await page.setViewportSize(originalViewport)

  assert.equal(await page.locator('.feed-icon').count(), 0)
  const attachment = reader.getByRole('link', { name: 'Open audio/video attachment' })
  assert.equal(await attachment.getAttribute('href'), 'https://feed.invalid/episode.mp3')
  assert.equal(await attachment.getAttribute('target'), '_blank')
  assert.equal(await attachment.getAttribute('rel'), 'noopener noreferrer')
  assert.equal(await reader.frameLocator('iframe').locator('audio, video, source').count(), 0)
  assert.equal(playbackEvidence.length, 0)
  const playerButton = (name) => reader.getByRole('button', { name, exact: true })
  // The real Go route admits this browser POST but cannot fetch the reserved host.
  const realPlayback = page.waitForResponse((response) => response.url() === origin + playbackPath)
  await playerButton('Load player').click()
  assert.equal((await realPlayback).status(), 422)
  const notice = async (message) => {
    const toast = page.getByRole('alert').filter({ hasText: message })
    await toast.waitFor()
    assert.equal(await toast.evaluate((el) => getComputedStyle(el).position), 'fixed')
    assert.equal(await reader.getByText(message, { exact: false }).count(), 0)
    return toast
  }
  const playbackNotice = await notice('Playback unavailable')
  assert.deepEqual(playbackEvidence[0], [origin, 'same-origin', 'same-origin', 'empty', undefined])
  assert.equal(await reader.locator('audio, video').count(), 0)
  assert.equal((await ctx.request.post(origin + playbackPath, { data: {} })).status(), 403)
  assert.equal((await ctx.request.post(origin + playbackPath, {
    data: {}, headers: { Origin: origin, 'Sec-Fetch-Site': 'same-site' },
  })).status(), 403)

  // Replace only the API response for decode/seek; no publisher is contacted.
  const iframeBefore = await reader.locator('iframe').getAttribute('srcdoc')
  const playbackPosts = () => calls.filter((call) => call === `POST ${playbackPath}`).length
  const decodedPlayback = []
  for (const [tag, type, body] of [
    ['audio', 'audio/mpeg', silence],
    ['video', 'video/mp4', videoFixture],
  ]) {
    syntheticPlayback = { type, body }
    const beforeLoad = playbackPosts()
    await playerButton('Load player').click()
    await playbackNotice.waitFor({ state: 'detached' })
    const selector = `${tag}[controls]`
    const media = reader.locator(selector)
    await media.waitFor({ state: 'attached' })
    await page.waitForFunction((selector) => document.querySelector(selector)?.readyState >= 2, selector)
    assert.match(await media.getAttribute('src'), /^blob:/)
    assert.equal(playbackPosts(), beforeLoad + 1)
    await media.evaluate(async (el) => {
      if (!el.paused || !(el.duration > 2)) throw new Error('unexpected initial player state')
      el.muted = true
      await el.play()
      if (el.paused) throw new Error('fixture failed to play')
    })
    await page.waitForFunction((selector) => {
      const el = document.querySelector(selector)
      if (!(el?.currentTime > 0.1)) return false
      if (!(el instanceof HTMLVideoElement)) return true
      const { totalVideoFrames, droppedVideoFrames } = el.getVideoPlaybackQuality()
      return totalVideoFrames > droppedVideoFrames
    }, selector)
    decodedPlayback.push(await media.evaluate(async (el) => {
      el.pause()
      const seeks = []
      for (const time of [1.8, 0.5]) {
        const sought = new Promise((resolve) => el.addEventListener('seeked', resolve, { once: true }))
        el.currentTime = time
        await sought
        if (Math.abs(el.currentTime - time) > 0.2) throw new Error('fixture failed to seek')
        seeks.push(el.currentTime)
      }
      return { tag: el.localName, duration: el.duration, seeks, width: el.videoWidth, height: el.videoHeight }
    }))
    assert.equal(playbackPosts(), beforeLoad + 1)
    assert.equal(await reader.locator('iframe').getAttribute('srcdoc'), iframeBefore)
    await playerButton('Hide player').click()
    assert.equal(await media.count(), 0)
  }
  assert.equal(decodedPlayback[1].width, 32)
  assert.equal(decodedPlayback[1].height, 32)
  syntheticPlayback = null

  const iconPath = '/api/v1/feeds/1/icon?revision=1'
  assert.equal((await ctx.request.get(`${origin}${iconPath}`)).status(), 403)
  assert.equal(await page.evaluate(async (path) => (await fetch(path)).status, iconPath), 404)

  // The real route could not fetch the reserved hostname; the excerpt still renders.
  assert.equal(await reader.getByRole('button', { name: /^(Load|Hide) images$/ }).count(), 0)
  assert.doesNotMatch(await reader.locator('iframe').getAttribute('srcdoc'), /img-src data:/)

  // Mock only successful media payloads in Chromium; Go fixture tests exercise
  // the checked transport, real encoder, and ID lookups without public DNS.
  const imageVariants = []
  await page.route('**/api/v1/articles/65/images', (route) => {
    assert.equal(route.request().method(), 'POST')
    const { fulltext } = route.request().postDataJSON()
    imageVariants.push(fulltext)
    return route.fulfill({
      json: {
        html: `<p>${fulltext ? 'Extracted fixture prose.' : 'Fixture paragraph 65'}</p>
        ${fulltext ? '<p>Photo caption in full article</p><a>Blocked link</a><a href="https://publisher.invalid/related">Related story</a>' : ''}
        <img data-dripfeed-image="0" srcset="https://feed.invalid/large" alt="${fulltext ? 'Extracted raster' : 'Excerpt raster'}">
        <img src="https://feed.invalid/never" alt="Blocked raw image">
        <svg><image href="https://feed.invalid/vector"></svg>${'<p>Long article text.</p>'.repeat(100)}`,
        base_url: 'https://publisher.invalid/articles/65',
        images: [{ mime: 'image/png', data: png }],
      },
    })
  })
  const checkRaster = async (alt) => {
    const frame = reader.frameLocator('iframe')
    assert.deepEqual(
      await frame.getByRole('img', { name: alt }).evaluate(async (image) => {
        await image.decode()
        return [image.naturalWidth, image.naturalHeight, image.src.split(',')[0]]
      }),
      [2, 1, 'data:image/png;base64'],
    )
    assert.equal(await frame.getByRole('img', { name: alt }).getAttribute('title'), alt)
    await frame.getByText('Blocked raw image').waitFor()
    assert.equal(await frame.locator('img').count(), 1)
    assert.equal(
      await frame.locator('svg, [srcset], [data-dripfeed-image], audio, video').count(),
      0,
    )
    assert.match(await reader.locator('iframe').getAttribute('srcdoc'), /img-src data:/)
  }
  await page.goto(origin)
  await reader.frameLocator('iframe').getByText('Image caption').waitFor()
  assert.deepEqual(imageVariants, []) // Implicit cached previews do no network work.
  await newest.click()
  await checkRaster('Excerpt raster')
  assert.deepEqual(imageVariants, [false])

  // Tab B takes a snapshot before tab A opens 64; both tabs share IndexedDB.
  const tabB = await ctx.newPage()
  tabB.setDefaultTimeout(10_000)
  tabB.on('pageerror', (e) => errors.push(e.message))
  await tabB.goto(origin)
  await tabB.frameLocator('iframe').getByText('Fixture paragraph 65').waitFor()
  const story64 = (tab) =>
    tab.getByRole('list', { name: 'Items' }).getByText('Synthetic article 64', { exact: true })
  const beforeTwoTab = calls.length
  await story64(page).click()
  await page.frameLocator('iframe').getByText('Fixture paragraph 64').waitFor()
  await story64(tabB).click()
  await tabB.frameLocator('iframe').getByText('Fixture paragraph 64').waitFor()
  assert.deepEqual(
    calls.slice(beforeTwoTab).filter((call) => !call.endsWith('/images')),
    ['GET /api/v1/articles/64'],
  )
  await tabB.close()

  // A separate context has its own IndexedDB and must consume the server cursor.
  const peerContext = await browser.newContext({ serviceWorkers: 'block' })
  await peerContext.route('**/*', localOnly)
  const peer = await peerContext.newPage()
  peer.setDefaultTimeout(10_000)
  peer.on('pageerror', (e) => errors.push(e.message))
  const beforeBulk = calls.length
  await peer.goto(`${origin}/?view=all&nativeItem=78`)
  await peer.frameLocator('iframe').getByText('Bulk paragraph 78').waitFor()
  await peer
    .locator('article')
    .last()
    .getByRole('button', { name: 'Mark read', exact: true })
    .waitFor()
  const bulkRow = (tab, name) => tab.getByRole('button', { name, exact: true })
  for (const tab of [page, peer]) {
    await bulkRow(tab, 'Bulk fixture feed 13').waitFor()
    await bulkRow(tab, 'Synthetic folder 15').waitFor()
    await bulkRow(tab, 'All unread 15').waitFor()
  }
  const bulkAction = page.getByRole('menuitem', { name: 'Mark all as read', exact: true })
  await page.route('**/api/v1/feeds/2/read', (route) => route.fulfill({ status: 503 }), {
    times: 1,
  })
  await bulkRow(page, 'Bulk fixture feed 13').click({ button: 'right' })
  await bulkAction.click()
  await page.getByRole('alert').filter({ hasText: 'Request failed (503).' }).waitFor()
  assert.match(await page.locator('[data-feed-id="2"]').textContent(), /13$/)
  await bulkAction.click()
  await bulkRow(page, 'Bulk fixture feed').waitFor()
  await bulkRow(page, 'Synthetic folder 2').waitFor()
  await bulkRow(page, 'All unread 2').waitFor()
  await bulkRow(page, 'Bulk fixture feed').click({ button: 'right' })
  await page.getByRole('menu', { name: 'Actions for Bulk fixture feed' }).waitFor()
  assert.equal(await bulkAction.count(), 0)
  await page.keyboard.press('Escape')

  await peer.getByRole('button', { name: /^Refresh now/ }).click()
  await bulkRow(peer, 'All unread 2').waitFor()
  await peer
    .locator('article')
    .last()
    .getByRole('button', { name: 'Mark unread', exact: true })
    .waitFor()
  await peer.frameLocator('iframe').getByText('Bulk paragraph 78').waitFor()
  const cached = await peer.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('dripfeed-native-v1')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const tx = db.transaction('items')
          const keys = tx.objectStore('items').index('by-feed').getAllKeys(2)
          tx.onerror = () => reject(tx.error)
          tx.oncomplete = () => {
            db.close()
            resolve(keys.result)
          }
        }
      }),
  )
  assert.deepEqual(cached, [69, 70, 71, 72, 73, 74, 75, 76, 77, 78])
  const offPage = await (await ctx.request.get(`${origin}/api/v1/articles/66`)).json()
  assert.equal(offPage.read, true)
  assert.equal(offPage.starred, true)
  assert.equal(offPage.content, '<p>Bulk paragraph 66</p>')
  const bulkReplay = await (await ctx.request.get(`${origin}/api/v1/changes?after=0`)).json()
  assert.deepEqual(bulkReplay.changes, [
    { seq: 1, kind: 'feed_read', id: 2, op: 'upsert', record: { id: 2, max_article_id: 78 } },
  ])
  assert(calls.slice(beforeBulk).includes('POST /api/v1/feeds/2/read'))
  assert(!calls.slice(beforeBulk).some((call) => call.startsWith('GET /api/v1/articles?')))
  await peerContext.close()

  // A position synced by another client, picked up by the next replay.
  const bookmarkPath = `${origin}/api/v1/articles/65`
  assert.equal((await ctx.request.patch(bookmarkPath, { data: { bookmark: 0 } })).status(), 200)
  const extractionCalls = () => calls.filter((call) => call.endsWith('/fulltext'))
  const frame = reader.frameLocator('iframe')
  assert.deepEqual(extractionCalls(), [])
  const fullArticle = reader.getByRole('button', { name: 'Full article', exact: true })
  // The real Go endpoint rejects this article's reserved publisher hostname.
  await fullArticle.focus()
  await page.keyboard.press('Enter')
  const fallback = await notice('Full article unavailable. Showing the feed excerpt.')
  await fallback.getByRole('button', { name: 'Dismiss error' }).click()
  await fallback.waitFor({ state: 'detached' })
  await frame.getByText('Fixture paragraph 64').waitFor()
  await reader.getByRole('button', { name: 'Retry full article' }).waitFor()
  assert.deepEqual(extractionCalls(), ['POST /api/v1/articles/64/fulltext'])

  // Open by keyboard via the Sidebar's persistent feed button, save the
  // default, and verify both accessible focus handoff and sync/reload behavior.
  const settingsRow = page.locator('nav').getByRole('button', { name: /^Synthetic feed/ })
  await settingsRow.focus()
  await page.keyboard.press('Shift+F10')
  const settingsItem = page.getByRole('menuitem', { name: 'Feed settings…' })
  await settingsItem.focus()
  await page.keyboard.press('Enter')
  const settings = page.getByRole('dialog', { name: 'Feed settings' })
  const fulltextDefault = settings.getByRole('checkbox', { name: 'Try full articles when opened' })
  await fulltextDefault.waitFor()
  await page.waitForFunction(() => document.activeElement?.getAttribute('type') === 'checkbox')
  assert.equal(await fulltextDefault.isChecked(), false)
  await page.keyboard.press('Space')
  await settings.getByRole('button', { name: 'Save', exact: true }).click()
  await settings.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-feed-id') === '1')
  assert.equal(
    (await (await ctx.request.get(`${origin}/api/v1/feeds`)).json())[0].full_text_enabled,
    true,
  )

  await page.goto(origin)
  await frame.getByText('Fixture paragraph 65').waitFor()
  assert.deepEqual(extractionCalls(), ['POST /api/v1/articles/64/fulltext'])
  await page
    .getByRole('list', { name: 'Items' })
    .getByText('Synthetic article 65', { exact: true })
    .click()
  await frame.getByText('Extracted fixture prose.').waitFor()
  await frame.getByText('Photo caption in full article').waitFor()
  assert.equal(await frame.locator('base, iframe, script, [data-unsafe]').count(), 0)
  assert.equal(await frame.getByText('Blocked link').getAttribute('href'), null)
  const related = frame.getByRole('link', { name: 'Related story' })
  assert.equal(await related.getAttribute('href'), 'https://publisher.invalid/related')
  assert.equal(await related.getAttribute('rel'), 'noreferrer noopener')
  await reader.getByRole('button', { name: 'Feed excerpt', exact: true }).click()
  await frame.getByText('Fixture paragraph 65').waitFor()
  await reader.getByRole('button', { name: 'Full article', exact: true }).click()
  await frame.getByText('Extracted fixture prose.').waitFor()
  assert.deepEqual(extractionCalls(), [
    'POST /api/v1/articles/64/fulltext',
    'POST /api/v1/articles/65/fulltext',
  ])
  await checkRaster('Extracted raster')
  const setBookmark = reader.getByRole('button', { name: 'Set Bookmark' })
  const jump = (percent) => reader.getByRole('button', { name: `Return to Bookmark (${percent}%)` })
  const position = (to) => frame.locator('html').evaluate((el, target) => {
    const range = el.scrollHeight - el.clientHeight
    if (target !== undefined) el.scrollTop = Math.ceil(range * target / 100)
    return Math.round(100 * el.scrollTop / range)
  }, to)
  const save = async (field, percent) => {
    assert.equal(await position(percent), percent)
    const written = page.waitForResponse((r) => r.url() === bookmarkPath && r.request().method() === 'PATCH')
    await setBookmark.click()
    const response = await written
    assert.equal(response.status(), 200)
    assert.deepEqual(response.request().postDataJSON(), { [field]: percent })
    await jump(percent).waitFor()
  }
  assert.equal(await reader.getByRole('button', { name: 'Return to Bookmark' }).isDisabled(), true)
  await save('reader_bookmark', 47)
  await jump(47).hover()
  await page.getByRole('tooltip', { name: 'Return to Bookmark (47%)' }).waitFor()
  await position(0)
  await jump(47).click()
  assert.equal(await position(), 47)
  await reader.getByRole('button', { name: 'Feed excerpt', exact: true }).click()
  await checkRaster('Excerpt raster')
  assert.deepEqual(imageVariants.filter(Boolean), [true])
  await position(70)
  await jump(0).click()
  assert.equal(await position(), 0)
  assert.equal(calls.filter((call) => call === 'PATCH /api/v1/articles/65').length, 1)
  await page.route(bookmarkPath, (route) => route.fulfill({ status: 503 }), { times: 1 })
  await position(35)
  await setBookmark.click()
  const bookmarkNotice = await notice('Bookmark not saved')
  const readToggle = reader.getByRole('button', { name: 'Mark read', exact: true })
  const lastIcon = await readToggle.boundingBox()
  const returnIcon = await jump(0).boundingBox()
  assert(lastIcon.y === returnIcon.y && lastIcon.x > returnIcon.x)
  await jump(0).click()
  assert.equal(await position(), 0)
  await save('bookmark', 100)
  await bookmarkNotice.waitFor({ state: 'detached' })
  const saved = await (await ctx.request.get(bookmarkPath)).json()
  assert.equal(saved.bookmark, 100)
  assert.equal(saved.reader_bookmark, 47)
  assert.equal(saved.read, false)
  assert.equal(saved.starred, false)

  const iconCalls = []
  await page.route(
    (url) => url.pathname + url.search === iconPath,
    (route) => {
      iconCalls.push(route.request().url())
      return route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') })
    },
  )
  const setIcons = async (enabled) => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    const setting = dialog.getByRole('checkbox', { name: 'Show feed icons' })
    await setting.click()
    assert.equal(await setting.isChecked(), enabled)
    await dialog.getByRole('button', { name: 'close', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const checkIcon = async (scope) => {
    const icon = page.locator(`${scope} img.feed-icon`).first()
    await icon.waitFor()
    assert.match(await icon.getAttribute('src'), /^blob:/)
    assert.equal(
      await icon.evaluate(async (image) => {
        await image.decode()
        return image.naturalWidth
      }),
      2,
    )
  }
  assert.deepEqual(iconCalls, [])
  await setIcons(true)
  await checkIcon('nav')
  await checkIcon('.item')

  assert.equal(
    (await (await ctx.request.get(`${origin}/api/v1/articles/65`)).json()).content.includes(
      'Fixture paragraph 65',
    ),
    true,
  )

  // A transient failure offers Retry, while a real missing deep link can exit
  // the full-page newspaper reader and remove the unavailable item from the URL.
  await page.route('**/api/v1/articles/63', (route) => route.fulfill({ status: 503 }), { times: 1 })
  await page
    .getByRole('list', { name: 'Items' })
    .getByText('Synthetic article 63', { exact: true })
    .click()
  await page.getByRole('alert').getByRole('button', { name: 'Retry' }).click()
  await page.frameLocator('iframe').getByText('Fixture paragraph 63').waitFor()
  await page.getByRole('radio', { name: 'Newspaper', exact: true }).click()
  await page.goto(`${origin}/?view=all&nativeItem=9999`)
  const missing = page
    .getByRole('alert')
    .filter({ hasText: 'This article is no longer available.' })
  await missing.waitFor()
  assert.equal(await missing.getByRole('button', { name: 'Retry' }).count(), 0)
  await missing.getByRole('button', { name: 'Return to stories' }).click()
  await page.waitForURL((url) => !url.searchParams.has('nativeItem'))
  await page.getByText('Synthetic article 65', { exact: true }).first().waitFor()
  assert.equal(await missing.count(), 0)
  await checkIcon('.newspaper-story')
  await setIcons(false)
  await page.locator('.feed-icon').first().waitFor({ state: 'detached' })
  const requestsWhenHidden = iconCalls.length
  await page.reload()
  await page.locator('.newspaper-story').first().waitFor()
  assert.equal(await page.locator('.feed-icon').count(), 0)
  assert.equal(iconCalls.length, requestsWhenHidden)
  assert(iconCalls.length > 0 && iconCalls.every((url) => url === `${origin}${iconPath}`))
  assert.deepEqual(imageVariants.filter(Boolean), [true])
  const thumbnailPath = '/api/v1/articles/65/thumbnail/large'
  assert(!calls.some((call) => call.includes('/thumbnail')))
  assert.equal((await ctx.request.get(`${origin}${thumbnailPath}`)).status(), 403)
  assert.equal(await page.evaluate(async (path) => (await fetch(path)).status, thumbnailPath), 404)
  const thumbnailCalls = []
  await page.route(
    (url) => url.pathname === thumbnailPath,
    (route) => {
      thumbnailCalls.push(route.request().url())
      return route.fulfill({ contentType: 'image/png', body: Buffer.from(png, 'base64') })
    },
  )
  await page.getByRole('button', { name: 'Settings' }).click()
  const thumbnailSetting = page.getByRole('checkbox', { name: 'Show newspaper thumbnails (online)' })
  assert.equal(await thumbnailSetting.isChecked(), false)
  await thumbnailSetting.check()
  await page.keyboard.press('Escape')
  const thumbnail = page.locator('.newspaper-story img[src^="blob:"]')
  await thumbnail.waitFor()
  await page.waitForFunction(() => document.querySelector('.newspaper-story img[src^="blob:"]')?.naturalWidth === 2)
  assert.deepEqual(thumbnailCalls, [`${origin}${thumbnailPath}`])
  const thumbnailLayout = await thumbnail.evaluate((image) => {
    const crop = image.parentElement
    const story = image.closest('.newspaper-story')
    const article = image.closest('article')
    const excerpt = article?.querySelector('.newspaper-excerpt')
    return {
      fullWidth: Math.abs(image.getBoundingClientRect().width - article.getBoundingClientRect().width) < 1,
      imageRole: story.classList.contains('newspaper-image'),
      lead: story.classList.contains('newspaper-lead'),
      ratio: Number.parseFloat(getComputedStyle(crop).aspectRatio),
      maxHeight: getComputedStyle(crop).maxHeight,
      covers: getComputedStyle(image).objectFit === 'cover',
      beforeExcerpt: excerpt ? !!(image.compareDocumentPosition(excerpt) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
    }
  })
  assert.equal(thumbnailLayout.fullWidth, true)
  assert.equal(thumbnailLayout.ratio, thumbnailLayout.imageRole ? 1.5 : 2.28)
  assert.equal(thumbnailLayout.maxHeight, thumbnailLayout.lead ? '320px' : 'none')
  assert.equal(thumbnailLayout.covers, true)
  if (thumbnailLayout.beforeExcerpt !== null)
    assert.equal(thumbnailLayout.beforeExcerpt, thumbnailLayout.imageRole)
  await page.getByRole('radio', { name: 'List', exact: true }).click()
  await thumbnail.waitFor({ state: 'detached' })
  assert.equal(thumbnailCalls.length, 1)

  await page.getByRole('button', { name: /^Starred/ }).click()
  await page
    .getByRole('list', { name: 'Items' })
    .getByText('Synthetic article 1', { exact: true })
    .click()
  await reader.frameLocator('iframe').getByText('Fixture paragraph 1', { exact: true }).waitFor()
  const articlePatch = (id) => page.waitForResponse((response) =>
    response.request().method() === 'PATCH' && response.url() === `${origin}/api/v1/articles/${id}`,
  )
  const unstarGate = Promise.withResolvers()
  await page.route('**/api/v1/articles/1', async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    await unstarGate.promise
    await route.continue()
  })
  const unstarred = articlePatch(1)
  try {
    await reader.getByRole('button', { name: 'Unstar', exact: true }).click()
    await reader.getByRole('button', { name: 'Unstar', exact: true }).waitFor({ state: 'hidden' })
    assert.equal((await (await ctx.request.get(`${origin}/api/v1/articles/1`)).json()).starred, true)
  } finally {
    unstarGate.resolve()
  }
  assert.equal((await unstarred).status(), 200)
  assert.equal((await (await ctx.request.get(`${origin}/api/v1/articles/1`)).json()).starred, false)

  await page.getByRole('button', { name: /^All unread/ }).click()
  const oldUnread = page
    .getByRole('list', { name: 'Items' })
    .getByText('Synthetic article 2', { exact: true })
  await oldUnread.click()
  await reader.frameLocator('iframe').getByText('Fixture paragraph 2', { exact: true }).waitFor()
  const markedRead = articlePatch(2)
  await reader.getByRole('button', { name: 'Mark read', exact: true }).click()
  await reader.getByRole('button', { name: 'Mark unread', exact: true }).waitFor()
  assert.equal((await markedRead).status(), 200)
  const starred = articlePatch(2)
  await reader.getByRole('button', { name: 'Star', exact: true }).click()
  await reader.getByRole('button', { name: 'Unstar', exact: true }).waitFor()
  assert.equal((await starred).status(), 200)
  await page.reload()
  await reader.getByRole('button', { name: 'Mark unread', exact: true }).waitFor()
  await reader.getByRole('button', { name: 'Unstar', exact: true }).waitFor()

  await page.getByRole('button', { name: 'Add feed or folder' }).click()
  await page.getByRole('tab', { name: 'Folder', exact: true }).click()
  await page.getByLabel('Name', { exact: true }).fill('Browser-created folder')
  await page.getByRole('button', { name: 'Create folder', exact: true }).click()
  await page.locator('nav').getByRole('button', { name: 'Browser-created folder' }).waitFor()

  const feed = page.locator('nav').getByRole('button', { name: /^Synthetic feed/ })
  await feed.click({ button: 'right' })
  page.once('dialog', (dialog) => dialog.accept('Renamed feed'))
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  const renamed = page.locator('nav').getByRole('button', { name: /^Renamed feed/ })
  await renamed.waitFor()
  await page.reload()
  await renamed.waitFor()
  await renamed.click({ button: 'right' })
  const deletion = page.waitForResponse(
    (response) =>
      response.request().method() === 'DELETE' && response.url().endsWith('/api/v1/feeds/1'),
  )
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
  const removed = await deletion
  assert.equal(removed.status(), 204)
  await renamed.waitFor({ state: 'hidden' })
  assert.equal((await ctx.request.get(`${origin}/api/v1/articles/2`)).status(), 404)
  const survivingFeeds = await (await ctx.request.get(`${origin}/api/v1/feeds`)).json()
  assert.deepEqual(
    survivingFeeds.map((feed) => feed.id),
    [2],
  )

  assert(calls.includes('GET /api/v1/articles?starred=true&limit=50'))
  assert(calls.includes('GET /api/v1/articles?read=false&limit=50'))
  // Simulate the completed 401 response after a user dismisses the browser
  // prompt. In headless Chromium a real prompt can leave this fetch pending.
  let gateResponses = 0
  await ctx.route('**/api/v1/changes?*', (route) => {
    gateResponses += 1
    return route.fulfill({ status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Fixture"' } })
  })
  await page.reload()
  const signIn = page.getByRole('link', { name: 'Sign in (opens a new tab)' })
  await signIn.waitFor()
  assert.equal(await signIn.getAttribute('href'), '/api/v1/folders')
  assert.equal(await signIn.getAttribute('target'), '_blank')
  assert.equal(await page.locator('input[type=password]').count(), 0)
  assert.equal(await page.locator('nav').count(), 0)
  assert.equal(gateResponses, 1)

  // Separately verify a real loopback Basic challenge and authenticated
  // navigation/fetches using synthetic browser credentials (not Caddy).
  requireAuth = true
  const authenticated = await browser.newContext({
    serviceWorkers: 'block',
    httpCredentials: { ...credentials, origin },
  })
  authenticated.setDefaultNavigationTimeout(30_000)
  await authenticated.route('**/*', localOnly)
  const authTab = await authenticated.newPage()
  authTab.setDefaultTimeout(10_000)
  authTab.on('pageerror', (e) => errors.push(e.message))
  assert.equal((await authTab.goto(`${origin}${await signIn.getAttribute('href')}`)).status(), 200)
  await authTab.goto(origin)
  await authTab.locator('nav').waitFor()
  await authTab.reload()
  await authTab.locator('nav').waitFor()
  assert(challenges >= 1)
  assert(authorized.includes('/api/v1/folders'))
  assert(authorized.includes('/api/v1/bootstrap?recent=10'))
  assert(authorized.some((url) => url.startsWith('/api/v1/changes?')))
  assert.equal(await authTab.evaluate(async (path) => (await fetch(path, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'manual',
    referrerPolicy: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
  })).status, authPlaybackPath), 422)
  assert(authorized.includes(authPlaybackPath))
  assert.deepEqual(playbackEvidence.at(-1), [origin, 'same-origin', 'same-origin', 'empty', undefined])

  // An authenticated app session sends a separate, write-only RSS pair.
  const pair = { username: 'rss-fixture-user-875a', password: 'rss-fixture-password-63c7' }
  const feedUrl = 'https://news.example.org/synthetic-private-feed.xml'
  const addButton = authTab.getByRole('button', { name: 'Add feed or folder' })
  await addButton.click()
  const add = authTab.getByRole('dialog', { name: 'Add', exact: true })
  const checkbox = add.getByRole('checkbox', { name: 'Feed requires HTTP Basic authentication' })
  const user = add.getByLabel('Feed username')
  const pass = add.getByLabel('Feed password')
  const enterPair = async () => {
    await user.fill(pair.username)
    await pass.fill(pair.password)
  }
  const fieldsAreBlank = async () => {
    assert.equal(await user.inputValue(), '')
    assert.equal(await pass.inputValue(), '')
  }
  await checkbox.focus()
  await authTab.keyboard.press('Space')
  assert.equal(await checkbox.isChecked(), true)
  await authTab.keyboard.press('Tab')
  assert.equal(await user.evaluate((input) => input === document.activeElement), true)
  assert.equal(await pass.getAttribute('type'), 'password')
  await enterPair()
  await checkbox.uncheck()
  await checkbox.check()
  await fieldsAreBlank()
  await enterPair()
  await add.getByRole('tab', { name: 'Folder' }).click()
  await add.getByRole('tab', { name: 'Feed' }).click()
  await checkbox.check()
  await fieldsAreBlank()
  await enterPair()
  await authTab.keyboard.press('Escape')
  await add.waitFor({ state: 'hidden' })
  await addButton.click()
  await checkbox.check()
  await fieldsAreBlank()
  await enterPair()
  const url = add.getByLabel('URL', { exact: true })
  await url.fill(feedUrl.replace('https:', 'http:'))
  const feedPosts = () => calls.filter((call) => call === 'POST /api/v1/feeds').length
  const postsBefore = feedPosts()
  await add.getByRole('button', { name: 'Add feed', exact: true }).click()
  await add.getByText('Feed credentials require an HTTPS URL', { exact: true }).waitFor()
  assert.equal(feedPosts(), postsBefore)
  // Hold the mutation's pre-POST replay, dismiss the original form, and
  // queue a replacement. The next POST must come from the replacement.
  const replayGate = Promise.withResolvers()
  holdReplay = replayGate.promise
  const preflight = authTab.waitForRequest('**/api/v1/changes?*')
  const submitFeed = () => add.getByRole('button', { name: 'Add feed', exact: true }).click()
  await url.fill('https://news.example.org/abandoned.xml')
  await submitFeed()
  await preflight
  await authTab.keyboard.press('Escape')
  await add.waitFor({ state: 'hidden' })
  await addButton.click()
  await checkbox.check()
  await fieldsAreBlank()
  await enterPair()
  await url.fill(feedUrl)

  // Hold that replacement's POST once the browser has sent it. Dismissing
  // now cannot retract the POST, but its success must not close a third form.
  const postGate = Promise.withResolvers()
  holdFeedPost = postGate.promise
  const isFeedPost = (request) =>
    request.method() === 'POST' && request.url().endsWith('/api/v1/feeds')
  const posting = authTab.waitForRequest(isFeedPost)
  await submitFeed()
  replayGate.resolve()
  assert.deepEqual((await posting).postDataJSON(), {
    url: feedUrl,
    folder_id: null,
    credentials: pair,
  })
  await add.getByRole('button', { name: 'close' }).click()
  await add.waitFor({ state: 'hidden' })
  await addButton.click()
  const newerUrl = 'https://news.example.org/newer-draft.xml'
  await url.fill(newerUrl)
  await checkbox.check()
  await fieldsAreBlank()
  await enterPair()

  const creation = authTab.waitForResponse((response) => isFeedPost(response.request()))
  postGate.resolve()
  const created = await creation
  assert.equal(created.status(), 201)
  assert(authorized.includes('/api/v1/feeds')) // Fixture server verified the separate browser Basic header.
  // The newer dialog makes the nav inaccessible, but its rows still render.
  await authTab.locator('nav').getByText(feedUrl, { exact: true }).waitFor()
  assert.equal(await url.inputValue(), newerUrl)
  assert.equal(await pass.inputValue(), pair.password)
  assert.equal(feedPosts(), postsBefore + 1)
  await authTab.keyboard.press('Escape')
  await add.waitFor({ state: 'hidden' })

  const artifacts = [await created.text()]
  await authTab.reload()
  await authTab.locator('nav').waitFor()
  const browserState = await authTab.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('dripfeed-native-v1')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
    try {
      const stores = [...db.objectStoreNames]
      const tx = db.transaction(stores, 'readonly')
      const data = await Promise.all(
        stores.map(
          (store) =>
            new Promise((resolve, reject) => {
              const request = tx.objectStore(store).getAll()
              request.onerror = () => reject(request.error)
              request.onsuccess = () => resolve(request.result)
            }),
        ),
      )
      return JSON.stringify([localStorage, sessionStorage, ...data])
    } finally {
      db.close()
    }
  })
  assert(browserState.includes(feedUrl), 'private feed metadata should be mirrored')
  artifacts.push(browserState, authTab.url())
  await authTab.getByRole('button', { name: 'Settings' }).click()
  const exported = authTab.waitForEvent('download')
  await authTab.getByRole('button', { name: 'Export OPML', exact: true }).click()
  const opml = await readFile(await (await exported).path(), 'utf8')
  assert(opml.includes(`xmlUrl="${feedUrl}"`))
  artifacts.push(opml)
  const tokens = [
    ...Object.values(pair),
    Buffer.from(`${pair.username}:${pair.password}`).toString('base64'),
  ]
  for (const artifact of artifacts) {
    assert(
      tokens.every((token) => !artifact.includes(token)),
      'found feed credentials in an exported or persisted artifact',
    )
  }
  const settingsDialog = authTab.getByRole('dialog', { name: 'Settings' })
  const importedUrl = 'https://news.example.org/imported.xml'
  const importedPrivateUrl = 'https://news.example.org/imported-private.xml'
  const importedSecret = 'opml-fixture-password-2c3e'
  const rawPrivateUrl = `https://opml-fixture-user:${importedSecret}@news.example.org/imported-private.xml`
  const importFixture = {
    name: 'subscriptions.opml',
    mimeType: 'application/xml',
    buffer: Buffer.from(`<opml version="2.0"><body>
      <outline text="Imported folder">
        <outline type="rss" text="Imported feed" xmlUrl="${importedUrl}"/>
        <outline type="rss" text="${rawPrivateUrl}" xmlUrl="${rawPrivateUrl}"/>
      </outline>
      <outline type="rss" text="Do not rename" xmlUrl="${feedUrl}"/>
    </body></opml>`),
  }
  const importFile = async (status) => {
    const chooser = authTab.waitForEvent('filechooser')
    await settingsDialog.getByRole('button', { name: 'Choose OPML file' }).click()
    await (await chooser).setFiles(importFixture)
    await settingsDialog.getByRole('button', { name: 'Import OPML' }).click()
    await settingsDialog.getByRole('status').filter({ hasText: status }).waitFor()
  }
  await importFile('Added 2 feeds and 1 folder. Skipped 1 duplicate feed')
  await importFile('Added 0 feeds and 0 folders. Skipped 3 duplicate feeds')
  const mixedDownload = authTab.waitForEvent('download')
  await settingsDialog.getByRole('button', { name: 'Export OPML', exact: true }).click()
  const mixedOpml = await readFile(await (await mixedDownload).path(), 'utf8')
  assert(mixedOpml.includes(`xmlUrl="${importedPrivateUrl}"`))
  assert(!mixedOpml.includes(importedSecret) && !mixedOpml.includes('opml-fixture-user'))
  assert(authorized.includes('/api/v1/import/opml'))
  await authTab.keyboard.press('Escape')
  await settingsDialog.waitFor({ state: 'hidden' })
  await authTab.reload()
  await authTab.getByRole('button', { name: 'Imported folder' }).waitFor()
  const importedFeed = await authTab.evaluate(async (url) => {
    const feeds = await (await fetch('/api/v1/feeds')).json()
    return feeds.find((feed) => feed.url === url)
  }, importedUrl)
  assert.equal(importedFeed.title, 'Imported feed')
  assert(importedFeed.folder_id > 0)
  await authTab.locator('nav').getByText(feedUrl, { exact: true }).waitFor()

  assert.deepEqual(blocked, [])
  assert.deepEqual(errors, [])
  console.log(
    JSON.stringify(
      {
        result: 'passed',
        browser: browser.version(),
        checks: [
          'long byline truncates without clipping the feed button in a narrow reader',
          'two-tab cached detail',
          'off-page unread totals; bulk failure and retry, one change, independent-cache replay without off-page metadata, and star/body preservation',
          'full article: manual fallback, keyboard feed settings, explicit-open auto-load, native sanitizer, alternate body toggle',
          'manual Bookmarks: remote zero, independent feed/full positions, failure and retry, iframe scroll and real PATCH',
          'media: automatic raster decode, no publisher browser requests, variant isolation, safe attachment links',
          'playback: real same-origin admission and local Basic gate; Blob MP3 and nonfragmented MP4 decode and seek',
          'favicons: same-origin revision route, all three surfaces, persisted hide preference',
          'local newspaper thumbnail: no request before opt-in, same-origin decode, no List thumbnail',
          'instant unstar before the PATCH completes, and persisted read/star state',
          'transient retry',
          'missing detail return',
          'local app Basic Auth separate from write-only feed credentials',
          'feed credential keyboard entry and reset; no credential artifacts in browser storage or OPML',
          'mixed public/protected OPML import; duplicate skip, persisted folders, and scrubbed export',
          'dismissed queued form never POSTs; an in-flight POST cannot close a newer form',
        ],
        calls,
        media: { imageVariants, sameOriginIconRequests: iconCalls.length, decodedPlayback },
        auth: { challenges, authorized },
        blocked,
        errors,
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
