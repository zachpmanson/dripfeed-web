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
  if (authError) throw authError
  const options: RequestInit = {
    method,
    signal,
    credentials: 'same-origin',
    // 'error' would make a redirect indistinguishable from an unreachable API.
    redirect: 'manual',
    cache: 'no-store',
    headers:
      body === undefined
        ? { Accept: 'application/json' }
        : {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
    body: body === undefined ? undefined : JSON.stringify(body),
  }
  let response
  try {
    response = await fetch(`${API_PREFIX}${path}`, options)
  } catch (error) {
    if (error instanceof TypeError) throw new ApiTransportError(error)
    throw error
  }
  if (authError) throw authError
  if (response.type === 'opaqueredirect' || response.redirected) {
    throw new ApiError('Unexpected redirect from the native API.', response.status)
  }
  if (response.status === 401 || response.status === 403) {
    authError = new ApiError(
      response.status === 401
        ? 'Sign in through your browser to access Dripfeed.'
        : 'Access to Dripfeed was denied.',
      response.status,
    )
    for (const listener of authListeners) listener()
    throw authError
  }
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
    throw new ApiError('Expected JSON from the native API.', response.status)
  }
  return response.json()
}
