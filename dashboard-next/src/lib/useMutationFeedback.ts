import { useCallback, useEffect, useRef, useState } from 'react'

export type ToastTone = 'success' | 'error'

export interface FeedbackToast {
  tone: ToastTone
  message: string
}

export interface RunMutationOptions {
  /** Toast message shown after the mutation succeeds. */
  successMessage?: string
  /** Optional prefix prepended to the error message when the mutation rejects. */
  errorPrefix?: string
  /**
   * When true, rethrows the caught error after showing the error toast so form
   * dialogs can also render inline validation/server errors and remain open.
   */
  rethrow?: boolean
}

/**
 * Shared mutation guard & toast feedback hook.
 *
 * Wraps async mutations in try/catch, prevents duplicate submissions while a
 * request is in flight, and surfaces error-styled toasts on rejection.
 */
export function useMutationFeedback(durationMs = 3500) {
  const [toast, setToast] = useState<FeedbackToast | null>(null)
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)
  const timerRef = useRef<number | null>(null)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => clearTimer, [clearTimer])

  const dismissToast = useCallback(() => {
    clearTimer()
    setToast(null)
  }, [clearTimer])

  const showToast = useCallback(
    (message: string, tone: ToastTone = 'success') => {
      clearTimer()
      setToast({ tone, message })
      timerRef.current = window.setTimeout(() => {
        setToast(null)
        timerRef.current = null
      }, durationMs)
    },
    [clearTimer, durationMs]
  )

  const run = useCallback(
    async <T,>(action: () => Promise<T>, options: RunMutationOptions = {}): Promise<T | undefined> => {
      if (pendingRef.current) return undefined
      pendingRef.current = true
      setPending(true)
      try {
        const result = await action()
        if (options.successMessage) {
          showToast(options.successMessage, 'success')
        }
        return result
      } catch (caught) {
        const detail = caught instanceof Error ? caught.message : String(caught)
        const message = options.errorPrefix ? `${options.errorPrefix}: ${detail}` : detail
        showToast(message, 'error')
        if (options.rethrow) {
          throw caught
        }
        return undefined
      } finally {
        pendingRef.current = false
        setPending(false)
      }
    },
    [showToast]
  )

  return { toast, pending, showToast, dismissToast, run }
}
