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

export function apiErrorMessage(error: unknown): string {
  if (error instanceof TypeError)
    return 'Could not reach the server. Check your connection and try again.'
  return error instanceof Error ? error.message : String(error)
}

let authError: ApiError | undefined
const authListeners = new Set<() => void>()

export function subscribeAuth(listener: () => void) {
  authListeners.add(listener)
  return () => authListeners.delete(listener)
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
  const response = await fetch(`${API_PREFIX}${path}`, {
    method,
    signal,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers:
      body === undefined
        ? { Accept: 'application/json' }
        : {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (response.status === 401) {
    authError = new ApiError('Sign in through your browser to access Dripfeed.', 401)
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
  return response.status === 204 ? (undefined as T) : response.json()
}
