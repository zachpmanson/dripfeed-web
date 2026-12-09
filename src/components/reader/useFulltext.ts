import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../../api/client'

export type LoadFulltext = (id: number, automatic: boolean) => Promise<string | null>

type Attempt = { id: number; automatic: boolean; task: Promise<string | null> }

/** The reader is keyed by the cache epoch and article ID, not by sync flags. */
export function useFulltext(id: number | null, automatic: boolean, load?: LoadFulltext) {
  const [request, setRequest] = useState<Attempt | null>(null)
  const [result, setResult] = useState<{ id: number; body: string | null; error: string } | null>(
    null,
  )
  const [showExcerpt, setShowExcerpt] = useState(false)
  const pending = useRef<Attempt | null>(null)
  const attempted = useRef<number | null>(null)
  const start = useCallback(
    (auto: boolean) => {
      if (!load || id === null || pending.current?.id === id) return
      attempted.current = id
      const attempt = { id, automatic: auto, task: load(id, auto) }
      void attempt.task.catch(() => {})
      pending.current = attempt
      setResult(null)
      setShowExcerpt(false)
      setRequest(attempt)
    },
    [id, load],
  )

  useEffect(() => {
    // React may replay effects or publish multiple sync renders for one open.
    if (automatic && id !== attempted.current) start(true)
  }, [automatic, id, start])

  useEffect(() => {
    if (!request) return
    const finish = () => {
      if (pending.current === request) pending.current = null
      setRequest((current) => (current === request ? null : current))
    }
    if (request.id !== id || (request.automatic && !automatic)) {
      // This open has already had its automatic attempt. Ignore its result
      // but leave manual retry available, even if the preference is re-enabled.
      finish()
      return
    }
    let current = true
    void request.task.then(
      (body) => {
        if (!current) return
        if (body !== null) setResult({ id, body, error: '' })
        finish()
      },
      (error) => {
        if (!current) return
        setResult({
          id,
          body: null,
          error:
            error instanceof ApiError && error.status === 503
              ? 'Full article extraction is busy. Try again shortly.'
              : 'Full article unavailable. Showing the feed excerpt.',
        })
        finish()
      },
    )
    return () => {
      current = false
    }
  }, [automatic, id, request])

  const active = result?.id === id ? result : null
  return {
    body: showExcerpt ? null : (active?.body ?? null),
    error: active?.error ?? '',
    pending: request !== null && request.id === id,
    toggle: () => {
      if (active?.body != null) setShowExcerpt((show) => !show)
      else start(false)
    },
  }
}
