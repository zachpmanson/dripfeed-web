import { useEffect, useRef, useState } from 'react'

export type LoadImages = (
  id: number,
  extracted: boolean,
  signal: AbortSignal,
) => Promise<string | null>

type ImageView = { id: number; extracted: boolean }
type Result = ImageView & { pending: boolean; body?: string; status?: string }

/** The reader is keyed by epoch/ID; each request also belongs to one body variant. */
export function useArticleImages(id: number | null, extracted: boolean, load?: LoadImages) {
  const active = useRef<AbortController | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const current = result?.id === id && result.extracted === extracted ? result : null
  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [id, extracted],
  )

  function clear() {
    active.current?.abort()
    active.current = null
    setResult(null)
  }

  async function show() {
    if (id === null || !load || active.current) return
    const owner = { id, extracted }
    const controller = new AbortController()
    active.current = controller
    setResult({ ...owner, pending: true, status: 'Loading images…' })
    try {
      const body = await load(id, extracted, controller.signal)
      if (!controller.signal.aborted) {
        setResult(
          body === null
            ? null
            : {
                ...owner,
                pending: false,
                body: body || undefined,
                status: body ? '' : 'No supported images were available.',
              },
        )
      }
    } catch {
      if (!controller.signal.aborted) {
        setResult({ ...owner, pending: false, status: 'Images unavailable. Try again shortly.' })
      }
    } finally {
      if (active.current === controller) active.current = null
    }
  }

  return { current, clear, show }
}
