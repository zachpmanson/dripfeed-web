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
