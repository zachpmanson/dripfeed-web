import { SIGN_IN_PATH } from '../../api/client'
import { Spinner } from '../ui/Spinner'

export default function SyncGate({
  authFailure,
  error,
  onRetry,
}: {
  authFailure: number | undefined
  error: string | null
  onRetry: () => void
}) {
  return (
    <div className="sync-gate flex min-h-full items-center justify-center">
      <div className="sync-card w-[min(28rem,calc(100%-2rem))] rounded-lg border border-app-border bg-app-panel p-6">
        <h1>Dripfeed</h1>
        {authFailure === 401 ? (
          <>
            <p>Sign in through your browser, then return here and reload.</p>
            <a
              className="text-app-accent underline"
              href={SIGN_IN_PATH}
              target="_blank"
              rel="noopener"
            >
              Sign in (opens a new tab)
            </a>
            <button className="block" onClick={() => location.reload()}>
              Reload Dripfeed
            </button>
          </>
        ) : authFailure === 403 ? (
          <>
            <p role="alert">Access to Dripfeed was denied.</p>
            <button className="block" onClick={() => location.reload()}>
              Reload Dripfeed
            </button>
          </>
        ) : error ? (
          <>
            <div className="error" role="alert">
              {error}
            </div>
            <button onClick={onRetry}>Retry</button>
          </>
        ) : (
          <p className="muted flex items-center gap-2">
            <Spinner /> Connecting…
          </p>
        )}
      </div>
    </div>
  )
}
