import { Outlet, useLocation } from 'react-router-dom'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  Activity,
  BarChart3,
  Blocks,
  Brain,
  ChevronRight,
  Coins,
  Database,
  FileJson,
  FolderKanban,
  Gauge,
  GitPullRequest,
  Globe,
  LayoutDashboard,
  ListTodo,
  Loader2,
  Menu,
  MessageSquare,
  Moon,
  Network,
  Puzzle,
  Radio,
  Search,
  Server,
  Settings,
  Shield,
  Sun,
  Users,
  Workflow,
  Wrench,
  Zap
} from 'lucide-react'
import type { AppLanguage, AppOutletContext } from '../lib/i18n'
import Sidebar, { type NavGroup } from './Sidebar'
import CommandPalette, { type CommandRouteItem } from './CommandPalette'
import { TopbarSlotOutlet, TopbarSlotProvider } from './DashboardHeader'
import { ErrorBoundary } from './ErrorBoundary'
import { apiGet, asRecord, textOf } from '../lib/api'
import { cn } from '@/lib/utils'
import './Layout.css'

const LANGUAGE_KEY = 'hub-language'
const SIDEBAR_KEY = 'hub-sidebar-collapsed'
const DENSITY_KEY = 'hub-density'
const DESKTOP_QUERY = '(min-width: 768px)'
const ROOMY_RAIL_QUERY = '(min-width: 1280px)'

type SidebarPreference = 'collapsed' | 'expanded' | null
type Density = 'compact' | 'comfortable'

function readStoredLanguage(): AppLanguage | null {
  const stored = localStorage.getItem(LANGUAGE_KEY)
  if (stored === 'en' || stored === 'zh') return stored
  return null
}

function readSidebarPreference(): SidebarPreference {
  const stored = localStorage.getItem(SIDEBAR_KEY)
  if (stored === 'collapsed' || stored === '1') return 'collapsed'
  if (stored === 'expanded') return 'expanded'
  return null
}
function readDensity(): Density {
  return localStorage.getItem(DENSITY_KEY) === 'comfortable' ? 'comfortable' : 'compact'
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('[data-command-palette="true"]')) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const list = window.matchMedia(query)
      list.addEventListener('change', onStoreChange)
      return () => list.removeEventListener('change', onStoreChange)
    },
    [query]
  )
  const getSnapshot = useCallback(() => window.matchMedia(query).matches, [query])
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}

const navGroups: NavGroup[] = [
  {
    id: 'workspace',
    label: { zh: '工作台', en: 'Workspace' },
    items: [
      { to: '/dashboard', icon: LayoutDashboard, label: { zh: '概览', en: 'Overview' } },
      { to: '/projects', icon: FolderKanban, label: { zh: '项目', en: 'Projects' } },
      { to: '/tasks', icon: ListTodo, label: { zh: '任务', en: 'Tasks' } },
      { to: '/workflows', icon: Workflow, label: { zh: '工作流', en: 'Workflows' } },
      { to: '/reviews', icon: GitPullRequest, label: { zh: '评审', en: 'Reviews' } },
      { to: '/chat', icon: MessageSquare, label: { zh: '对话', en: 'Chat' } }
    ]
  },
  {
    id: 'knowledge',
    label: { zh: '知识与数据', en: 'Knowledge & Data' },
    items: [
      { to: '/memory', icon: Brain, label: { zh: '记忆', en: 'Memory' } },
      { to: '/organon', icon: Network, label: { zh: '上下文引擎', en: 'Organon' } },
      { to: '/search', icon: Search, label: { zh: '搜索', en: 'Search' } },
      { to: '/backups', icon: Database, label: { zh: '备份', en: 'Backups' } },
      { to: '/data-migration', icon: FileJson, label: { zh: '数据迁移', en: 'Data Migration' } }
    ]
  },
  {
    id: 'agents',
    label: { zh: '智能体与运行', en: 'Agents & Runtime' },
    items: [
      { to: '/sessions', icon: Users, label: { zh: '会话', en: 'Sessions' } },
      { to: '/dispatch', icon: Zap, label: { zh: '调度', en: 'Dispatch' } },
      { to: '/runners', icon: Server, label: { zh: '调度器', en: 'Runners' } },
      { to: '/tools', icon: Wrench, label: { zh: '工具', en: 'Tools' } },
      { to: '/skills', icon: Puzzle, label: { zh: 'Skills', en: 'Skills' } },
      { to: '/extensions', icon: Blocks, label: { zh: '扩展', en: 'Extensions' } },
      { to: '/radio', icon: Radio, label: { zh: 'Radio', en: 'Radio' } },
      { to: '/roles', icon: Shield, label: { zh: '团队与角色', en: 'Teams & Roles' } }
    ]
  },
  {
    id: 'operations',
    label: { zh: '运维监控', en: 'Operations' },
    items: [
      { to: '/analytics', icon: BarChart3, label: { zh: '分析', en: 'Analytics' } },
      { to: '/health', icon: Activity, label: { zh: '健康', en: 'Health' } },
      { to: '/observability', icon: Gauge, label: { zh: '可观测', en: 'Observability' } },
      { to: '/cost-sessions', icon: Coins, label: { zh: '成本会话', en: 'Cost & Sessions' } },
      { to: '/tasks-center', icon: Loader2, label: { zh: '任务中心', en: 'Task Center' } }
    ]
  }
]

const APP_NAME = 'AI Memory Hub'

const SETTINGS_ROUTE: CommandRouteItem = {
  to: '/settings',
  icon: Settings,
  label: { zh: '设置', en: 'Settings' },
  groupLabel: { zh: '系统', en: 'System' }
}

const commandRoutes: CommandRouteItem[] = [
  ...navGroups.flatMap(group =>
    group.items.map(item => ({
      to: item.to,
      icon: item.icon,
      label: item.label,
      groupLabel: group.label
    }))
  ),
  SETTINGS_ROUTE
]

type HealthTone = 'success' | 'warning' | 'error' | 'unknown'

const copy = {
  zh: {
    skip: '跳到主要内容',
    openNav: '打开导航',
    breadcrumb: '面包屑导航',
    search: '搜索记忆、工具、任务…',
    health: '系统状态',
    healthSep: '：',
    healthStatus: {
      success: '运行中',
      warning: '降级',
      error: '异常',
      unknown: '未知'
    } as Record<HealthTone, string>,
    densityToggle: '切换密度',
    densityCompact: '切换到紧凑密度',
    densityComfortable: '切换到宽松密度',
    themeToLight: '切换到浅色',
    themeToDark: '切换到深色',
    languageTargetShort: 'EN',
    switchLanguage: 'Switch to English'
  },
  en: {
    skip: 'Skip to main content',
    openNav: 'Open navigation',
    breadcrumb: 'Breadcrumb',
    search: 'Search memory, tools, tasks…',
    health: 'System status',
    healthSep: ': ',
    healthStatus: {
      success: 'Running',
      warning: 'Degraded',
      error: 'Error',
      unknown: 'Unknown'
    } as Record<HealthTone, string>,
    densityToggle: 'Toggle density',
    densityCompact: 'Switch to compact density',
    densityComfortable: 'Switch to comfortable density',
    themeToLight: 'Switch to light mode',
    themeToDark: 'Switch to dark mode',
    languageTargetShort: '中文',
    switchLanguage: '切换到中文'
  }
} as const

const HEALTH_DOT: Record<HealthTone, string> = {
  success: 'var(--color-success)',
  warning: 'var(--color-warning)',
  error: 'var(--color-danger)',
  unknown: 'var(--color-ink-4)'
}

export default function Layout() {
  const { pathname } = useLocation()
  const [language, setLanguageState] = useState<AppLanguage>(() => readStoredLanguage() ?? 'zh')
  const userChangedLanguageRef = useRef<boolean>(false)
  const [sidebarPreference, setSidebarPreference] = useState<SidebarPreference>(readSidebarPreference)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [commandOpen, setCommandOpen] = useState(false)
  const [theme, setTheme] = useState<'dark' | 'light'>(
    () => (localStorage.getItem('hub-theme') === 'light' ? 'light' : 'dark')
  )
  const [density, setDensity] = useState<Density>(readDensity)
  const [healthTone, setHealthTone] = useState<HealthTone>('unknown')

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('hub-theme', theme)
  }, [theme])

  useEffect(() => {
    document.documentElement.dataset.density = density
    localStorage.setItem(DENSITY_KEY, density)
  }, [density])

  const roomyRail = useMediaQuery(ROOMY_RAIL_QUERY)
  const sidebarCollapsed = sidebarPreference ? sidebarPreference === 'collapsed' : !roomyRail

  useEffect(() => {
    document.documentElement.lang = language
  }, [language])

  // When no local override exists, hydrate initial language from backend `/api/settings` without blocking render.
  useEffect(() => {
    if (readStoredLanguage() !== null || userChangedLanguageRef.current) return
    let active = true
    apiGet<Record<string, unknown>>('/api/settings')
      .then(payload => {
        if (!active || userChangedLanguageRef.current) return
        const serverLang = textOf(asRecord(payload?.dashboard).language)
        if (serverLang === 'en' || serverLang === 'zh') {
          setLanguageState(serverLang)
        }
      })
      .catch(() => {
        // Non-blocking fallback: keep default language if settings endpoint is unavailable.
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!sidebarPreference) return
    localStorage.setItem(SIDEBAR_KEY, sidebarPreference)
  }, [sidebarPreference])

  useEffect(() => {
    const query = window.matchMedia(DESKTOP_QUERY)
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setMobileNavOpen(false)
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  // Global ⌘K / Ctrl+K shortcut for command palette.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        if (isEditableElement(event.target)) return
        event.preventDefault()
        setCommandOpen(open => !open)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Real system health → topbar light (no fabricated status).
  const loadHealth = useCallback(() => {
    apiGet<{ status?: string; ok?: boolean }>('/api/health/ping')
      .then(payload => {
        const s = String(payload.status ?? '').toLowerCase()
        if (s.includes('degraded') || s.includes('warn')) setHealthTone('warning')
        else if (s.includes('down') || s.includes('error') || s.includes('fail')) setHealthTone('error')
        else if (s.includes('ok') || s.includes('healthy') || payload.ok) setHealthTone('success')
        else setHealthTone('unknown')
      })
      .catch(() => setHealthTone('unknown'))
  }, [])
  useEffect(() => {
    loadHealth()
    const t = window.setInterval(loadHealth, 15000)
    return () => window.clearInterval(t)
  }, [loadHealth])

  const setLanguage = useCallback((next: AppLanguage) => {
    userChangedLanguageRef.current = true
    localStorage.setItem(LANGUAGE_KEY, next)
    setLanguageState(next)
  }, [])

  const toggleLanguage = useCallback(() => {
    setLanguageState(current => {
      const next: AppLanguage = current === 'zh' ? 'en' : 'zh'
      userChangedLanguageRef.current = true
      localStorage.setItem(LANGUAGE_KEY, next)
      return next
    })
  }, [])

  const toggleSidebar = useCallback(
    () => setSidebarPreference(sidebarCollapsed ? 'expanded' : 'collapsed'),
    [sidebarCollapsed]
  )
  const toggleDensity = useCallback(
    () => setDensity(value => (value === 'compact' ? 'comfortable' : 'compact')),
    []
  )
  const closeMobileNav = useCallback(() => setMobileNavOpen(false), [])

  const text = copy[language]
  const healthLabel = text.healthStatus[healthTone]

  const pageTitle = useMemo(() => {
    if (pathname === SETTINGS_ROUTE.to) return SETTINGS_ROUTE.label[language]
    const match = navGroups.flatMap(group => group.items).find(item => item.to === pathname)
    return match ? match.label[language] : APP_NAME
  }, [pathname, language])
  const pageGroup = useMemo(() => {
    if (pathname === SETTINGS_ROUTE.to) return SETTINGS_ROUTE.groupLabel[language]
    for (const group of navGroups) {
      if (group.items.some(item => item.to === pathname)) return group.label[language]
    }
    return ''
  }, [pathname, language])

  useEffect(() => {
    document.title = pageTitle === APP_NAME ? APP_NAME : `${pageTitle} · ${APP_NAME}`
  }, [pageTitle, pathname, language])

  const outletContext: AppOutletContext = useMemo(
    () => ({ language, setLanguage, toggleLanguage }),
    [language, setLanguage, toggleLanguage]
  )

  return (
    <TopbarSlotProvider>
      <div className="flex h-svh overflow-hidden bg-canvas text-ink">
        <a className="skip-to-main" href="#main-content">{text.skip}</a>

        <Sidebar
          groups={navGroups}
          language={language}
          collapsed={sidebarCollapsed}
          onToggleCollapse={toggleSidebar}
          mobileOpen={mobileNavOpen}
          onCloseMobile={closeMobileNav}
        />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Topbar: menu(mobile) · breadcrumb · global search(⌘K) · mobile search · health · language · density · theme · slot */}
          <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-1.5 border-b border-line bg-canvas px-2 md:h-[var(--bar-h)] md:gap-3 md:px-3 lg:px-4">
            <button
              type="button"
              className="hub-icon-btn grid md:hidden"
              aria-label={text.openNav}
              aria-expanded={mobileNavOpen}
              onClick={() => setMobileNavOpen(true)}
            >
              <Menu className="size-4" aria-hidden="true" />
            </button>

            <nav aria-label={text.breadcrumb} className="flex min-w-0 items-center gap-1.5 text-[13px]">
              {pageGroup ? <span className="shrink-0 text-ink-3">{pageGroup}</span> : null}
              {pageGroup ? <ChevronRight className="size-3.5 shrink-0 text-ink-4" aria-hidden="true" /> : null}
              <span className="min-w-0 truncate font-medium text-ink-1">{pageTitle}</span>
            </nav>

            <button
              type="button"
              onClick={() => setCommandOpen(true)}
              aria-label={text.search}
              className="relative mx-auto hidden h-[var(--control-h)] w-[min(420px,38vw)] items-center rounded-sm border border-line bg-surface-sunk pl-8 pr-14 text-left text-[13px] text-ink-4 transition-colors hover:border-line-strong hover:text-ink-2 focus-visible:border-accent-base focus-visible:shadow-focus md:flex"
            >
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-4" aria-hidden="true" />
              <span className="truncate">{text.search}</span>
              <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-xs border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-4">⌘K</kbd>
            </button>

            <div className="ml-auto flex shrink-0 items-center gap-1 md:gap-3">
              <button
                type="button"
                className="hub-icon-btn grid md:hidden"
                aria-label={text.search}
                title={text.search}
                onClick={() => setCommandOpen(true)}
              >
                <Search className="size-4" aria-hidden="true" />
              </button>

              <div className="mr-1 flex items-center gap-2 md:mr-0" title={`${text.health}${text.healthSep}${healthLabel}`}>
                <span className="relative flex size-2">
                  <span
                    className="absolute inline-flex h-full w-full rounded-full opacity-60 motion-safe:animate-ping"
                    style={{ background: HEALTH_DOT[healthTone] }}
                  />
                  <span className="relative inline-flex size-2 rounded-full" style={{ background: HEALTH_DOT[healthTone] }} />
                </span>
                <span className="hidden text-[13px] text-ink-2 lg:inline">{healthLabel}</span>
              </div>

              <span className="hidden h-5 w-px bg-line md:inline-block" />

              <button
                type="button"
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-transparent px-2 text-[12px] font-medium text-ink-2 transition-colors hover:bg-surface-sunk hover:text-ink"
                aria-label={text.switchLanguage}
                title={text.switchLanguage}
                onClick={toggleLanguage}
              >
                <Globe className="size-3.5 text-ink-3" aria-hidden="true" />
                <span>{text.languageTargetShort}</span>
              </button>

              <button
                type="button"
                className="hub-icon-btn grid"
                aria-label={text.densityToggle}
                aria-pressed={density === 'comfortable'}
                title={density === 'comfortable' ? text.densityCompact : text.densityComfortable}
                onClick={toggleDensity}
              >
                <Gauge className="size-4" aria-hidden="true" />
              </button>

              <button
                type="button"
                className="hub-icon-btn grid"
                aria-label={theme === 'dark' ? text.themeToLight : text.themeToDark}
                title={theme === 'dark' ? text.themeToLight : text.themeToDark}
                onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              >
                {theme === 'dark' ? <Sun className="size-4" aria-hidden="true" /> : <Moon className="size-4" aria-hidden="true" />}
              </button>

              <TopbarSlotOutlet className={cn('flex shrink-0 items-center gap-2')} />
            </div>
          </header>

          <main id="main-content" className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-[var(--section-gap)] p-[var(--section-gap)] lg:px-6">
              <ErrorBoundary>
                <Outlet context={outletContext} />
              </ErrorBoundary>
            </div>
          </main>
        </div>

        <CommandPalette
          open={commandOpen}
          onOpenChange={setCommandOpen}
          language={language}
          routes={commandRoutes}
        />
      </div>
    </TopbarSlotProvider>
  )
}
