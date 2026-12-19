import { useRef, type KeyboardEvent, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

export interface SectionTab {
  id: string
  label: ReactNode
  badge?: ReactNode
}

export interface SectionTabsProps {
  tabs: SectionTab[]
  active: string
  onChange: (id: string) => void
  label?: string
  ariaLabel?: string
  className?: string
}

/**
 * Proto `.tabs` — underlined text tabs, active one gets the accent 2px rule.
 * Used for in-page sections (e.g. overview / memory detail) beneath PageHead.
 */
export function SectionTabs({ tabs, active, onChange, label, ariaLabel, className }: SectionTabsProps) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const hasActive = tabs.some(tab => tab.id === active)

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End']
    if (!keys.includes(event.key)) return
    const tabButtons = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])
      .filter(tab => !tab.hasAttribute('disabled'))
    if (tabButtons.length === 0) return
    event.preventDefault()
    const current = tabButtons.indexOf(document.activeElement as HTMLElement)
    let next = 0
    if (event.key === 'ArrowRight') next = current < 0 ? 0 : (current + 1) % tabButtons.length
    else if (event.key === 'ArrowLeft') next = current <= 0 ? tabButtons.length - 1 : current - 1
    else if (event.key === 'End') next = tabButtons.length - 1
    tabButtons[next]?.focus()
    tabButtons[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel ?? label ?? 'Section tabs'}
      onKeyDown={onKeyDown}
      className={cn('flex gap-0.5 border-b border-line px-1', className)}
    >
      {tabs.map((tab, index) => {
        const isActive = tab.id === active
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive || (!hasActive && index === 0) ? 0 : -1}
            onClick={() => onChange(tab.id)}
            className={cn(
              'inline-flex h-[38px] items-center gap-1.5 border-b-2 px-3.5 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-base text-ink-1' : 'border-transparent text-ink-3 hover:text-ink-1'
            )}
          >
            {tab.label}
            {tab.badge !== undefined ? (
              <span
                className={cn(
                  'grid h-[18px] min-w-[18px] place-items-center rounded-full border px-1.5 font-mono text-[11px] font-semibold',
                  isActive ? 'border-transparent bg-accent-tint text-accent-text' : 'border-line bg-surface text-ink-3'
                )}
              >
                {tab.badge}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}
