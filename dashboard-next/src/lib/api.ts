export type AnyRecord = Record<string, unknown>

export function getSessionToken(): string {
  if (typeof document === 'undefined') return ''
  return document.querySelector('meta[name="amh-session-token"]')?.getAttribute('content')?.trim() || ''
}

export function getAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = getSessionToken()
  return token ? { ...extra, 'X-AMH-Token': token } : { ...extra }
}

export async function apiGet<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers ?? {})
  const token = getSessionToken()
  if (token) headers.set('X-AMH-Token', token)
  const response = await fetch(path, { ...init, headers })
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`)
  }
  return response.json() as Promise<T>
}

export async function apiRequest<T>(path: string, method: string, body?: AnyRecord): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    ...(body ? { body: JSON.stringify(body) } : {})
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || `${response.status} ${response.statusText}`)
  }
  return response.json() as Promise<T>
}

export function apiPost<T>(path: string, body: AnyRecord): Promise<T> {
  return apiRequest<T>(path, 'POST', body)
}

export function apiPatch<T>(path: string, body: AnyRecord): Promise<T> {
  return apiRequest<T>(path, 'PATCH', body)
}

export function apiDelete<T>(path: string, body: AnyRecord): Promise<T> {
  return apiRequest<T>(path, 'DELETE', body)
}

export function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as AnyRecord : {}
}

export function asArray<T = AnyRecord>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : []
}

export function textOf(value: unknown, fallback = ''): string {
  if (value === undefined || value === null) return fallback
  return String(value)
}

/**
 * Shared date formatting presets. `formatDate` keeps the guard behaviour every
 * local copy already had: empty input renders as '-', unparsable input renders
 * the raw value untouched.
 */
export const DATE_FORMAT_PRESETS = {
  /** Locale default, full date + time. */
  full: undefined,
  /** Compact numeric day + time, zh-CN ordering. */
  compact: {
    locale: 'zh-CN',
    options: { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }
  },
  /** Short month name + time, user locale. */
  short: {
    locale: undefined,
    options: { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
  }
} as const satisfies Record<string, { locale?: string, options: Intl.DateTimeFormatOptions } | undefined>

export type DateFormatPreset = keyof typeof DATE_FORMAT_PRESETS

export function formatDate(value: string, preset: DateFormatPreset = 'full'): string {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const format = DATE_FORMAT_PRESETS[preset]
  if (!format) return date.toLocaleString()
  return date.toLocaleString(format.locale, format.options)
}

const RELATIVE_TIME_DIVISIONS: Array<{ amount: number; unit: Intl.RelativeTimeFormatUnit }> = [
  { amount: 60, unit: 'second' },
  { amount: 60, unit: 'minute' },
  { amount: 24, unit: 'hour' },
  { amount: 7, unit: 'day' },
  { amount: 4.34524, unit: 'week' },
  { amount: 12, unit: 'month' },
  { amount: Number.POSITIVE_INFINITY, unit: 'year' }
]

/**
 * Human-friendly relative time ("刚刚", "5 分钟前"). Falls back to the raw
 * value for unparsable input, matching the guard behaviour of `formatDate`.
 *
 * `locale` lets callers follow the dashboard's app language instead of the
 * browser locale (the dashboard ships zh + en; the browser may be neither).
 */
export function formatRelativeTime(value: string, locale?: string): string {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const diffSeconds = (date.getTime() - Date.now()) / 1000
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  let duration = diffSeconds
  for (const division of RELATIVE_TIME_DIVISIONS) {
    if (Math.abs(duration) < division.amount) {
      return rtf.format(Math.round(duration), division.unit)
    }
    duration /= division.amount
  }
  return date.toLocaleString()
}

export function numberOf(value: unknown, fallback = 0): number {
  const next = Number(value)
  return Number.isFinite(next) ? next : fallback
}

export function boolOf(value: unknown): boolean {
  return Boolean(value)
}
