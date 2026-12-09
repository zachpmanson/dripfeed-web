import { afterEach, beforeEach, expect, it, vi } from 'vitest'

beforeEach(() => vi.resetModules())
afterEach(() => vi.unstubAllGlobals())

it('uses the fixed same-origin API and never builds an Authorization header', async () => {
  const fake = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}))
  vi.stubGlobal('fetch', fake)
  const { request } = await import('./client')
  await request('/articles/32', 'PATCH', { starred: true })
  const [url, init] = fake.mock.calls[0]
  expect(url).toBe('/api/v1/articles/32')
  expect(init).toMatchObject({
    credentials: 'same-origin',
    redirect: 'manual',
    cache: 'no-store',
    method: 'PATCH',
    body: '{"starred":true}',
  })
  expect(new Headers(init?.headers).has('Authorization')).toBe(false)
  expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json')
})

it('serializes feed credentials only in the create body without changing browser auth', async () => {
  const fake = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}))
  vi.stubGlobal('fetch', fake)
  const { createFeed } = await import('./native')
  const url = 'https://feed.example.org/rss'
  await createFeed(url, null)
  await createFeed(url, 3, { username: ' feed-fixture ', password: '' })
  expect(fake.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { url, folder_id: null },
    { url, folder_id: 3, credentials: { username: ' feed-fixture ', password: '' } },
  ])
  for (const [path, init] of fake.mock.calls) {
    expect(path).toBe('/api/v1/feeds')
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', cache: 'no-store' })
    expect(new Headers(init?.headers).has('Authorization')).toBe(false)
  }
})

it('posts an OPML file as raw XML on the same-origin API and validates summary counts', async () => {
  const counts = {
    feeds_added: 1,
    folders_added: 0,
    duplicate_feeds: 2,
    invalid_feeds: 0,
    unsupported_outlines: 0,
  }
  const fake = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(counts))
    .mockResolvedValueOnce(Response.json({ ...counts, invalid_feeds: -1 }))
  vi.stubGlobal('fetch', fake)
  const { importOpml } = await import('./native')
  const file = new File(['<opml><body/></opml>'], 'fixture.opml')
  await expect(importOpml(file)).resolves.toEqual(counts)
  const [path, init] = fake.mock.calls[0]
  expect(path).toBe('/api/v1/import/opml')
  expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', redirect: 'manual' })
  expect(init?.body).toBe(file)
  expect(new Headers(init?.headers).get('Content-Type')).toBe('application/xml')
  expect(new Headers(init?.headers).has('Authorization')).toBe(false)
  await expect(importOpml(file)).rejects.toThrow('Invalid OPML import response.')
})

it('treats Caddy 401 differently from API conflict and stops API retries until reload', async () => {
  const fake = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'not empty' }), { status: 409 }))
    .mockResolvedValueOnce(
      new Response('Unauthorized', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="Dripfeed"' },
      }),
    )
  vi.stubGlobal('fetch', fake)
  const { SIGN_IN_PATH, needsSignIn, subscribeAuth, request } = await import('./client')
  const listener = vi.fn()
  const unsubscribe = subscribeAuth(listener)
  await expect(request('/folders/1', 'DELETE')).rejects.toMatchObject({
    status: 409,
    message: 'not empty',
  })
  expect(needsSignIn()).toBe(false)
  await expect(request('/folders')).rejects.toMatchObject({ status: 401 })
  expect(needsSignIn()).toBe(true)
  expect(SIGN_IN_PATH).toBe('/api/v1/folders')
  await expect(request('/folders')).rejects.toMatchObject({ status: 401 })
  expect(listener).toHaveBeenCalledOnce()
  expect(fake).toHaveBeenCalledTimes(2)
  unsubscribe()
})

it('only types fetch transport rejection, not malformed or interrupted response bodies', async () => {
  const bodyFailure = new TypeError('Response body interrupted')
  const interrupted = new Response(
    new ReadableStream({ start: (stream) => stream.error(bodyFailure) }),
    {
      headers: { 'Content-Type': 'application/json' },
    },
  )
  const fetchFailure = new TypeError('Failed to fetch')
  const fake = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(fetchFailure)
    .mockResolvedValueOnce(
      new Response('not JSON', { headers: { 'Content-Type': 'application/json' } }),
    )
    .mockResolvedValueOnce(interrupted)
  vi.stubGlobal('fetch', fake)
  const { ApiTransportError, request } = await import('./client')
  await expect(request('/changes')).rejects.toBeInstanceOf(ApiTransportError)
  await expect(request('/changes')).rejects.toBeInstanceOf(SyntaxError)
  await expect(request('/changes')).rejects.toBe(bodyFailure)
})

it('posts a fixed playback request and returns only bounded canonical media', async () => {
  const fake = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(new Uint8Array([1, 2, 3]), {
      headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '3' },
    }),
  )
  vi.stubGlobal('fetch', fake)
  const { fetchArticlePlayback } = await import('./native')
  const signal = new AbortController().signal
  const blob = await fetchArticlePlayback(32, signal)
  expect(blob.type).toBe('audio/mpeg')
  expect(blob.size).toBe(3)
  expect(fake).toHaveBeenCalledWith(
    '/api/v1/articles/32/playback',
    expect.objectContaining({
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
      referrerPolicy: 'same-origin',
      body: '{}',
      signal,
      headers: { Accept: 'audio/mpeg, video/mp4', 'Content-Type': 'application/json' },
    }),
  )
})

it('rejects incomplete, oversized, redirected, ranged and mislabeled playback', async () => {
  const response = (length: string, type = 'video/mp4', status = 200) =>
    new Response(new Uint8Array([1, 2, 3]), {
      status,
      headers: { 'Content-Length': length, 'Content-Type': type },
    })
  const fake = vi.fn<typeof fetch>()
  for (const fixture of [
    response('2'),
    response('4'),
    response(''),
    response('16777217'),
    response('3', 'application/octet-stream'),
    response('3', 'video/mp4', 206),
    Response.redirect('https://cdn.example.org/redirect'),
  ]) {
    fake.mockResolvedValueOnce(fixture)
  }
  vi.stubGlobal('fetch', fake)
  const { requestPlayback } = await import('./client')
  for (let i = 0; i < 7; i++) {
    await expect(requestPlayback(32, new AbortController().signal)).rejects.toThrow()
  }
  for (const [path] of fake.mock.calls) expect(path).toBe('/api/v1/articles/32/playback')
})

it('shares the real API sign-in gate for playback', async () => {
  const fake = vi.fn<typeof fetch>().mockResolvedValue(new Response('Denied', { status: 401 }))
  vi.stubGlobal('fetch', fake)
  const { requestPlayback, request, needsSignIn } = await import('./client')
  await expect(requestPlayback(32, new AbortController().signal)).rejects.toMatchObject({
    status: 401,
  })
  expect(needsSignIn()).toBe(true)
  await expect(request('/folders')).rejects.toMatchObject({ status: 401 })
  expect(fake).toHaveBeenCalledOnce()
})

it('aborts a stalled playback body without publishing a partial Blob', async () => {
  const cancel = vi.fn()
  let started!: () => void
  const reading = new Promise<void>((resolve) => {
    started = resolve
  })
  const stream = new ReadableStream<Uint8Array>({ pull: started, cancel }, { highWaterMark: 0 })
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>().mockResolvedValue(
      new Response(stream, {
        headers: { 'Content-Length': '9', 'Content-Type': 'audio/mpeg' },
      }),
    ),
  )
  const { requestPlayback } = await import('./client')
  const controller = new AbortController()
  const request = requestPlayback(32, controller.signal)
  await reading
  controller.abort()
  await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancel).toHaveBeenCalledOnce()
})
