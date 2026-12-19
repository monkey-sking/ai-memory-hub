import type { ComponentType, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { ArrowRight, Brain, CornerDownLeft, ListTodo, Loader2, Radio, Search, Workflow, X } from 'lucide-react'
import { apiGet, asArray, asRecord, textOf } from '../lib/api'
import type { AppLanguage } from '../lib/i18n'
import { cn } from '@/lib/utils'

export interface CommandRouteItem {
  to: string
  icon: ComponentType<{ className?: string }>
  label: { zh: string; en: string }
  groupLabel: { zh: string; en: string }
}

interface CommandPaletteProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  language: AppLanguage
  routes: CommandRouteItem[]
}

type SearchHit = {
  id: string
  kind: string
  title: string
  preview: string
  project: string
}

type SelectableEntry =
  | { kind: 'route'; id: string; to: string }
  | { kind: 'hit'; id: string; hit: SearchHit }
  | { kind: 'full-search'; id: string }

const KIND_ORDER = ['memory', 'task', 'radio', 'workflow'] as const

const KIND_ICONS: Record<string, ComponentType<{ className?: string }>> = {
  memory: Brain,
  task: ListTodo,
  radio: Radio,
  workflow: Workflow
}

const copy = {
  zh: {
    dialogTitle: '全局搜索与命令面板',
    dialogDescription: '搜索页面、记忆、任务、Radio 和工作流',
    placeholder: '搜索页面、记忆、任务、工作流…',
    clear: '清空搜索',
    close: '关闭命令面板',
    routes: '页面导航',
    searching: '正在搜索…',
    searchFailed: '实时搜索暂时不可用，仍可跳转页面或打开搜索页',
    noMatches: '没有找到匹配的结果',
    typeHint: '输入关键词以实时搜索记忆、任务、Radio 和工作流',
    fullSearchEmpty: '打开全局搜索页',
    fullSearchQuery: (q: string) => `在全局搜索中查看「${q}」的全部结果`,
    navigateHint: '选择',
    openHint: '打开',
    closeHint: '关闭',
    kinds: {
      memory: '记忆',
      task: '任务',
      radio: 'Radio',
      workflow: '工作流',
      other: '结果'
    }
  },
  en: {
    dialogTitle: 'Global search and command palette',
    dialogDescription: 'Search dashboard pages, memories, tasks, radio messages, and workflows',
    placeholder: 'Search pages, memories, tasks, workflows…',
    clear: 'Clear search',
    close: 'Close command palette',
    routes: 'Pages',
    searching: 'Searching…',
    searchFailed: 'Live search is temporarily unavailable; you can still jump to pages or open Search.',
    noMatches: 'No matching results found',
    typeHint: 'Type to search memories, tasks, radio messages, and workflows',
    fullSearchEmpty: 'Open full Search page',
    fullSearchQuery: (q: string) => `Search all results for "${q}"`,
    navigateHint: 'Navigate',
    openHint: 'Open',
    closeHint: 'Close',
    kinds: {
      memory: 'Memory',
      task: 'Tasks',
      radio: 'Radio',
      workflow: 'Workflows',
      other: 'Results'
    }
  }
} as const

export default function CommandPalette({ open, onOpenChange, language, routes }: CommandPaletteProps) {
  const navigate = useNavigate()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [loading, setLoading] = useState(false)
  const [searchError, setSearchError] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  const text = copy[language]
  const trimmedQuery = query.trim()

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setQuery('')
        setHits([])
        setLoading(false)
        setSearchError(false)
        setActiveIndex(0)
      }
      onOpenChange(nextOpen)
    },
    [onOpenChange]
  )

  const handleQueryChange = useCallback((nextQuery: string) => {
    setQuery(nextQuery)
    setActiveIndex(0)
    if (!nextQuery.trim()) {
      setHits([])
      setLoading(false)
      setSearchError(false)
    }
  }, [])

  // Focus input when opening.
  useEffect(() => {
    if (!open) return
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [open])

  // Debounced live `/api/search` lookup with AbortController cancellation.
  useEffect(() => {
    if (!open || !trimmedQuery) return

    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      setLoading(true)
      setSearchError(false)
      const params = new URLSearchParams({ q: trimmedQuery, limit: '20' })
      apiGet<{ results?: unknown }>(`/api/search?${params.toString()}`, { signal: controller.signal })
        .then(payload => {
          if (controller.signal.aborted) return
          const rows = asArray<Record<string, unknown>>(payload?.results).map((item, idx) => {
            const meta = asRecord(item.meta)
            const kind = textOf(item.kind, 'other').toLowerCase()
            return {
              id: `${kind}-${textOf(meta.id || item.id, String(idx))}-${idx}`,
              kind,
              title: textOf(item.title, textOf(item.text || item.preview, '-')),
              preview: textOf(item.preview || item.text),
              project: textOf(meta.project)
            }
          })
          setHits(rows)
          setLoading(false)
        })
        .catch(err => {
          if (controller.signal.aborted) return
          if (err instanceof DOMException && err.name === 'AbortError') return
          setHits([])
          setSearchError(true)
          setLoading(false)
        })
    }, 200)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, trimmedQuery])

  const filteredRoutes = useMemo(() => {
    if (!trimmedQuery) return routes.slice(0, 8)
    const needle = trimmedQuery.toLowerCase()
    return routes.filter(route =>
      route.label.zh.toLowerCase().includes(needle) ||
      route.label.en.toLowerCase().includes(needle) ||
      route.groupLabel.zh.toLowerCase().includes(needle) ||
      route.groupLabel.en.toLowerCase().includes(needle) ||
      route.to.toLowerCase().includes(needle)
    )
  }, [routes, trimmedQuery])

  const groupedHits = useMemo(() => {
    if (!trimmedQuery) return [] as Array<[string, SearchHit[]]>
    const map = new Map<string, SearchHit[]>()
    for (const hit of hits) {
      const list = map.get(hit.kind) ?? []
      list.push(hit)
      map.set(hit.kind, list)
    }
    const ordered: Array<[string, SearchHit[]]> = []
    for (const kind of KIND_ORDER) {
      const bucket = map.get(kind)
      if (bucket && bucket.length > 0) {
        ordered.push([kind, bucket.slice(0, 5)])
        map.delete(kind)
      }
    }
    for (const [kind, bucket] of map.entries()) {
      if (bucket.length > 0) ordered.push([kind, bucket.slice(0, 5)])
    }
    return ordered
  }, [hits, trimmedQuery])

  const entries = useMemo<SelectableEntry[]>(() => {
    const items: SelectableEntry[] = []
    for (const route of filteredRoutes) {
      items.push({ kind: 'route', id: `route:${route.to}`, to: route.to })
    }
    for (const [, bucket] of groupedHits) {
      for (const hit of bucket) {
        items.push({ kind: 'hit', id: `hit:${hit.id}`, hit })
      }
    }
    items.push({ kind: 'full-search', id: 'action:full-search' })
    return items
  }, [filteredRoutes, groupedHits])

  const safeActiveIndex = entries.length > 0 ? Math.min(activeIndex, entries.length - 1) : 0

  useEffect(() => {
    if (!open || !listRef.current) return
    const activeEl = listRef.current.querySelector<HTMLElement>('[data-active="true"]')
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [safeActiveIndex, open])

  const goFullSearch = useCallback(() => {
    handleOpenChange(false)
    if (trimmedQuery) {
      navigate(`/search?q=${encodeURIComponent(trimmedQuery)}`)
    } else {
      navigate('/search')
    }
  }, [navigate, handleOpenChange, trimmedQuery])

  const activateEntry = useCallback(
    (entry: SelectableEntry | undefined) => {
      if (!entry || entry.kind === 'full-search') {
        goFullSearch()
        return
      }
      if (entry.kind === 'route') {
        handleOpenChange(false)
        navigate(entry.to)
        return
      }
      handleOpenChange(false)
      const params = new URLSearchParams()
      params.set('q', trimmedQuery || entry.hit.title)
      if ((KIND_ORDER as readonly string[]).includes(entry.hit.kind)) {
        params.set('type', entry.hit.kind)
      }
      navigate(`/search?${params.toString()}`)
    },
    [goFullSearch, navigate, handleOpenChange, trimmedQuery]
  )

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex(prev => (entries.length ? (Math.min(prev, entries.length - 1) + 1) % entries.length : 0))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(prev => (entries.length ? (Math.min(prev, entries.length - 1) - 1 + entries.length) % entries.length : 0))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      activateEntry(entries[safeActiveIndex])
    }
  }

  const indexMap = useMemo(() => {
    const map = new Map<string, number>()
    entries.forEach((entry, idx) => map.set(entry.id, idx))
    return map
  }, [entries])

  const fullSearchIdx = indexMap.get('action:full-search') ?? entries.length - 1

  return (
    <DialogPrimitive.Root open={open} onOpenChange={handleOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-ink/45 backdrop-blur-[2px]" />
        <DialogPrimitive.Content
          aria-modal="true"
          data-command-palette="true"
          className={cn(
            'fixed left-1/2 top-[12vh] z-50 flex w-[calc(100vw-24px)] max-w-[600px] -translate-x-1/2 flex-col overflow-hidden',
            'max-h-[min(72vh,560px)] rounded-xl border border-line bg-surface shadow-lg outline-none'
          )}
        >
          <DialogPrimitive.Title className="sr-only">{text.dialogTitle}</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">{text.dialogDescription}</DialogPrimitive.Description>

          {/* Search input header */}
          <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-line px-3.5">
            {loading ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-accent-base" aria-hidden="true" />
            ) : (
              <Search className="size-4 shrink-0 text-ink-4" aria-hidden="true" />
            )}
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls="command-palette-list"
              aria-autocomplete="list"
              aria-label={text.placeholder}
              value={query}
              onChange={event => handleQueryChange(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={text.placeholder}
              className="h-full min-w-0 flex-1 bg-transparent text-[14px] text-ink placeholder:text-ink-4 focus:outline-none focus-visible:outline-none focus-visible:shadow-none"
            />
            {query ? (
              <button
                type="button"
                onClick={() => {
                  handleQueryChange('')
                  inputRef.current?.focus()
                }}
                aria-label={text.clear}
                className="inline-flex size-6 items-center justify-center rounded-sm text-ink-4 transition-colors hover:bg-surface-sunk hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
            <kbd className="hidden rounded-xs border border-line bg-surface-sunk px-1.5 py-0.5 font-mono text-[10px] text-ink-4 sm:inline-block">
              ESC
            </kbd>
          </div>

          {/* Results list */}
          <div
            ref={listRef}
            id="command-palette-list"
            role="listbox"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
          >
            {filteredRoutes.length > 0 ? (
              <div className="mb-2">
                <div className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-4">
                  {text.routes}
                </div>
                {filteredRoutes.map(route => {
                  const Icon = route.icon
                  const entryId = `route:${route.to}`
                  const idx = indexMap.get(entryId) ?? -1
                  const active = idx === safeActiveIndex
                  return (
                    <button
                      key={route.to}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-active={active ? 'true' : undefined}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => activateEntry({ kind: 'route', id: entryId, to: route.to })}
                      className={cn(
                        'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] transition-colors',
                        active ? 'bg-accent-tint text-ink' : 'text-ink-2 hover:bg-surface-sunk hover:text-ink'
                      )}
                    >
                      <Icon className={cn('size-4 shrink-0', active ? 'text-accent-base' : 'text-ink-4')} />
                      <span className="min-w-0 flex-1 truncate font-medium">{route.label[language]}</span>
                      <span className="shrink-0 text-[11px] text-ink-4">{route.groupLabel[language]}</span>
                    </button>
                  )
                })}
              </div>
            ) : null}

            {trimmedQuery && loading && groupedHits.length === 0 ? (
              <div className="flex items-center gap-2 px-3 py-4 text-xs text-ink-3">
                <Loader2 className="size-3.5 animate-spin text-accent-base" aria-hidden="true" />
                <span>{text.searching}</span>
              </div>
            ) : null}

            {groupedHits.map(([kind, bucket]) => {
              const KindIcon = KIND_ICONS[kind] ?? Search
              const kindLabel = text.kinds[kind as keyof typeof text.kinds] ?? kind
              return (
                <div key={kind} className="mb-2">
                  <div className="px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-4">
                    {kindLabel}
                  </div>
                  {bucket.map(hit => {
                    const entryId = `hit:${hit.id}`
                    const idx = indexMap.get(entryId) ?? -1
                    const active = idx === safeActiveIndex
                    return (
                      <button
                        key={hit.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-active={active ? 'true' : undefined}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => activateEntry({ kind: 'hit', id: entryId, hit })}
                        className={cn(
                          'flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors',
                          active ? 'bg-accent-tint text-ink' : 'text-ink-2 hover:bg-surface-sunk hover:text-ink'
                        )}
                      >
                        <KindIcon className={cn('mt-0.5 size-4 shrink-0', active ? 'text-accent-base' : 'text-ink-4')} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium">{hit.title}</div>
                          {hit.preview && hit.preview !== hit.title ? (
                            <div className="truncate text-[11px] text-ink-4">{hit.preview}</div>
                          ) : null}
                        </div>
                        {hit.project ? (
                          <span className="shrink-0 font-mono text-[11px] text-ink-4">{hit.project}</span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>
              )
            })}

            {trimmedQuery && searchError ? (
              <p className="px-2.5 py-2 text-xs text-ink-4">{text.searchFailed}</p>
            ) : null}

            {trimmedQuery && !loading && filteredRoutes.length === 0 && groupedHits.length === 0 && !searchError ? (
              <p className="px-2.5 py-4 text-center text-xs text-ink-4">{text.noMatches}</p>
            ) : null}

            {!trimmedQuery ? (
              <p className="px-2.5 py-1.5 text-[11px] text-ink-4">{text.typeHint}</p>
            ) : null}
          </div>

          {/* Footer full-search action + keyboard hints */}
          <div className="flex shrink-0 flex-col border-t border-line bg-surface-sunk">
            <button
              type="button"
              role="option"
              aria-selected={safeActiveIndex === fullSearchIdx}
              data-active={safeActiveIndex === fullSearchIdx ? 'true' : undefined}
              onMouseEnter={() => setActiveIndex(fullSearchIdx)}
              onClick={goFullSearch}
              className={cn(
                'flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-[13px] font-medium transition-colors',
                safeActiveIndex === fullSearchIdx ? 'bg-accent-tint text-ink' : 'text-ink-2 hover:bg-surface hover:text-ink'
              )}
            >
              <Search className="size-3.5 shrink-0 text-accent-base" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                {trimmedQuery ? text.fullSearchQuery(trimmedQuery) : text.fullSearchEmpty}
              </span>
              <ArrowRight className="size-3.5 shrink-0 text-ink-4" aria-hidden="true" />
            </button>

            <div className="hidden items-center justify-between border-t border-line px-3.5 py-1.5 text-[11px] text-ink-4 sm:flex">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded-xs border border-line bg-surface px-1 font-mono text-[10px]">↑↓</kbd>
                  {text.navigateHint}
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded-xs border border-line bg-surface px-1 font-mono text-[10px]">
                    <CornerDownLeft className="inline size-2.5" aria-hidden="true" />
                  </kbd>
                  {text.openHint}
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded-xs border border-line bg-surface px-1 font-mono text-[10px]">Esc</kbd>
                  {text.closeHint}
                </span>
              </div>
              <kbd className="rounded-xs border border-line bg-surface px-1.5 font-mono text-[10px]">⌘K</kbd>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
