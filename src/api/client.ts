export const API_PREFIX = '/api/v1'
export const SIGN_IN_PATH = `${API_PREFIX}/folders`

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export class ApiTransportError extends Error {
  constructor(cause: Error) {
    super('Could not reach the server. Check your connection and try again.', { cause })
    this.name = 'ApiTransportError'
  }
}

export function apiErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

let authError: ApiError | undefined
const authListeners = new Set<() => void>()

export function subscribeAuth(listener: () => void) {
  authListeners.add(listener)
  return () => authListeners.delete(listener)
}

export function authStatus() {
  return authError?.status
}

export function needsSignIn() {
  return authError !== undefined
}

export async function request<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  return sendJSON<T>(path, method, JSON.stringify(body), 'application/json', signal)
}

export function postXml<T>(path: string, body: Blob): Promise<T> {
  return sendJSON<T>(path, 'POST', body, 'application/xml')
}

async function sendJSON<T>(
  path: string,
  method: string,
  body: BodyInit | undefined,
  contentType: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await apiResponse(path, {
    method,
    signal,
    credentials: 'same-origin',
    // 'error' would make a redirect indistinguishable from an unreachable API.
    redirect: 'manual',
    cache: 'no-store',
    headers:
      body === undefined
        ? { Accept: 'application/json' }
        : { Accept: 'application/json', 'Content-Type': contentType },
    body,
  })
  if (!response.ok) {
    const problem = await response.json().catch(() => null)
    throw new ApiError(
      typeof problem?.error === 'string' ? problem.error : `Request failed (${response.status}).`,
      response.status,
    )
  }
  if (response.status === 204) return undefined as T
  if (
    response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
  ) {
    discardBody(response)
    throw new ApiError('Expected JSON from the native API.', response.status)
  }
  return response.json()
}

function discardBody(response: Response) {
  void response.body?.cancel().catch(() => {})
}

async function apiResponse(path: string, options: RequestInit): Promise<Response> {
  if (authError) throw authError
  let response
  try {
    response = await fetch(`${API_PREFIX}${path}`, options)
  } catch (error) {
    if (error instanceof TypeError) throw new ApiTransportError(error)
    throw error
  }
  if (authError) {
    discardBody(response)
    throw authError
  }
  if (response.type === 'opaqueredirect' || response.type === 'opaque' || response.redirected) {
    discardBody(response)
    throw new ApiError('Unexpected redirect from the native API.', response.status)
  }
  if (response.status === 401 || response.status === 403) {
    discardBody(response)
    authError = new ApiError(
      response.status === 401
        ? 'Sign in through your browser to access Dripfeed.'
        : 'Access to Dripfeed was denied.',
      response.status,
    )
    for (const listener of authListeners) listener()
    throw authError
  }
  return response
}

const MAX_PLAYBACK_BYTES = 16 * 1024 * 1024

export async function requestPlayback(id: number, signal: AbortSignal): Promise<Blob> {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid article ID.')
  const response = await apiResponse(`/articles/${id}/playback`, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'manual',
    cache: 'no-store',
    // Preserve the browser's Origin on this non-CORS POST.
    referrerPolicy: 'same-origin',
    headers: { Accept: 'audio/mpeg, video/mp4', 'Content-Type': 'application/json' },
    body: '{}',
    signal,
  })
  const invalid = () =>
    new ApiError('Expected complete media from the native API.', response.status)
  const mime = response.headers.get('Content-Type')
  const rawLength = response.headers.get('Content-Length') ?? ''
  const length = Number(rawLength)
  // Do not parse arbitrary error bodies as part of this binary protocol.
  if (
    response.status !== 200 ||
    (mime !== 'audio/mpeg' && mime !== 'video/mp4') ||
    !/^[1-9][0-9]*$/.test(rawLength) ||
    length > MAX_PLAYBACK_BYTES ||
    response.headers.has('Content-Range') ||
    response.headers.has('Content-Encoding') ||
    !response.body
  ) {
    discardBody(response)
    throw invalid()
  }
  const bytes = new Uint8Array(length)
  const reader = response.body.getReader()
  const cancel = () => void reader.cancel().catch(() => {})
  signal.addEventListener('abort', cancel, { once: true })
  let received = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const result = await reader.read()
      if (result.done) break
      if (result.value.byteLength > length - received) throw invalid()
      bytes.set(result.value, received)
      received += result.value.byteLength
    }
    signal.throwIfAborted()
    if (received !== length) throw invalid()
    return new Blob([bytes], { type: mime })
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}
