import { useEffect, useState } from 'react'

export type LoadImages = (
  id: number,
  extracted: boolean,
  signal: AbortSignal,
) => Promise<string | null>

type ImageResults = { id: number; excerpt?: string; fulltext?: string }

/** Image HTML is render-only, for at most two variants of the open article. */
export function useArticleImages(id: number | null, extracted: boolean, load?: LoadImages) {
  const [results, setResults] = useState<ImageResults | null>(null)
  const variant = extracted ? 'fulltext' : 'excerpt'
  const body = load && results?.id === id ? results[variant] : undefined

  useEffect(() => {
    if (id === null || !load || body !== undefined) return
    const controller = new AbortController()
    const { signal } = controller
    // Let effect replay or a superseding selection cancel before starting a POST.
    queueMicrotask(async () => {
      if (signal.aborted) return
      try {
        const html = await load(id, extracted, signal)
        if (!signal.aborted && html !== null) {
          setResults((current) => ({ ...(current?.id === id ? current : { id }), [variant]: html }))
        }
      } catch {
        // Keep the text-only body if images are unavailable. No automatic retries.
      }
    })
    return () => controller.abort()
  }, [id, extracted, load, variant, body])

  return body || undefined
}
