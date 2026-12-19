import { useCallback, useMemo } from 'react'
import { useSearchParams } from 'react-router-dom'

export type UrlFilterValue = string | readonly string[]
export type UrlFilterDefaults = Record<string, UrlFilterValue>

type ResolvedFilters<T extends UrlFilterDefaults> = {
  [K in keyof T]: T[K] extends readonly string[] ? string[] : string
}

/**
 * Shared URL query-parameter state hook backed by `useSearchParams`.
 *
 * Callers should pass a stable (module-level) `defaults` object. Values equal
 * to their default or empty are omitted from the URL to keep links clean.
 */
export function useUrlFilters<T extends UrlFilterDefaults>(defaults: T) {
  const [searchParams, setSearchParams] = useSearchParams()

  const values = useMemo(() => {
    const result = {} as ResolvedFilters<T>
    for (const key of Object.keys(defaults) as Array<keyof T>) {
      const def = defaults[key]
      const paramKey = String(key)
      const raw = searchParams.get(paramKey)
      if (Array.isArray(def)) {
        if (raw === null) {
          result[key] = [...def] as ResolvedFilters<T>[typeof key]
        } else {
          const parsed = raw.split(',').map(item => item.trim()).filter(Boolean)
          result[key] = parsed as ResolvedFilters<T>[typeof key]
        }
      } else {
        result[key] = (raw ?? def) as ResolvedFilters<T>[typeof key]
      }
    }
    return result
  }, [searchParams, defaults])

  const setFilters = useCallback(
    (patch: Partial<ResolvedFilters<T>>, options?: { replace?: boolean }) => {
      setSearchParams(
        prev => {
          const next = new URLSearchParams(prev)
          for (const key of Object.keys(patch) as Array<keyof T>) {
            const val = patch[key]
            if (val === undefined) continue
            const def = defaults[key]
            const paramKey = String(key)
            if (Array.isArray(def)) {
              const arr = Array.isArray(val) ? val.filter(Boolean) : []
              const defStr = def.join(',')
              const valStr = arr.join(',')
              if (!valStr || valStr === defStr) next.delete(paramKey)
              else next.set(paramKey, valStr)
            } else {
              const str = String(val)
              if (!str || str === def) next.delete(paramKey)
              else next.set(paramKey, str)
            }
          }
          return next
        },
        { replace: options?.replace ?? true }
      )
    },
    [setSearchParams, defaults]
  )

  const setFilter = useCallback(
    <K extends keyof T>(key: K, value: ResolvedFilters<T>[K], options?: { replace?: boolean }) => {
      const patch: Partial<ResolvedFilters<T>> = {}
      patch[key] = value
      setFilters(patch, options)
    },
    [setFilters]
  )

  const clearFilters = useCallback(() => {
    setSearchParams(
      prev => {
        const next = new URLSearchParams(prev)
        for (const key of Object.keys(defaults)) {
          next.delete(key)
        }
        return next
      },
      { replace: true }
    )
  }, [setSearchParams, defaults])

  return { values, setFilter, setFilters, clearFilters, searchParams }
}
