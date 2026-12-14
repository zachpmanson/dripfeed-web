import { createContext, useContext, useEffect, type Dispatch, type SetStateAction } from 'react'

export type ReaderNotice = { message: string }
export const ReaderNoticeContext = createContext<Dispatch<
  SetStateAction<ReaderNotice | null>
> | null>(null)

// The latest reader failure owns the snackbar until dismissal, retry or navigation.
// Cleaning up an older failure must not dismiss a newer one.
export function useReaderNotice(message: string) {
  const publish = useContext(ReaderNoticeContext)
  useEffect(() => {
    if (!message || !publish) return
    const notice = { message }
    publish(notice)
    return () => publish((current) => (current === notice ? null : current))
  }, [message, publish])
}
