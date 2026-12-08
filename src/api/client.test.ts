import { afterEach, beforeEach, expect, it, vi } from 'vitest'

beforeEach(() => vi.resetModules())
afterEach(() => vi.unstubAllGlobals())

it('uses the fixed same-origin API and never builds an Authorization header', async () => {
  const fake = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'))
  vi.stubGlobal('fetch', fake)
  const { request } = await import('./client')
  await request('/articles/32', 'PATCH', { starred: true })
  const [url, init] = fake.mock.calls[0]
  expect(url).toBe('/api/v1/articles/32')
  expect(init).toMatchObject({
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    method: 'PATCH',
    body: '{"starred":true}',
  })
  expect(new Headers(init?.headers).has('Authorization')).toBe(false)
  expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json')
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
