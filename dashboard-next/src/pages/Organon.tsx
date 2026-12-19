import { useCallback, useEffect, useState } from 'react'
import { useOutletContext } from 'react-router-dom'
import {
  ArrowUpRight,
  BookmarkPlus,
  ExternalLink,
  Layers,
  Network,
  RefreshCw,
  Shield,
  Sparkles,
  Trash2
} from 'lucide-react'
import { apiGet, apiPost, asArray, asRecord, numberOf, textOf, type AnyRecord } from '../lib/api'
import type { AppOutletContext } from '../lib/i18n'
import { cn } from '@/lib/utils'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { EmptyState, ErrorState, LoadingState, PageShell } from '../components/shell'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table'
import { Card, MetricCard, MetricGrid } from '@/components/ds'

interface ProjectOption {
  label: string
  root: string
}

export default function Organon() {
  const { language } = useOutletContext<AppOutletContext>()
  const isZh = language === 'zh'
  const [selectedRoot, setSelectedRoot] = useState('')
  const [projects, setProjects] = useState<ProjectOption[]>([])
  const [payload, setPayload] = useState<AnyRecord | null>(null)
  const [loading, setLoading] = useState(true)
  const [busyAction, setBusyAction] = useState('')
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)
  const [error, setError] = useState('')

  const loadProjects = useCallback(async () => {
    try {
      const data = await apiGet<AnyRecord>('/api/projects')
      const rows = asArray(data.projects)
      const opts: ProjectOption[] = []
      const seen = new Set<string>()
      for (const item of rows) {
        const root = textOf(item.root || item.path || item.repoPath).trim()
        if (!root || seen.has(root)) continue
        seen.add(root)
        opts.push({ label: textOf(item.name || item.id || root), root })
      }
      setProjects(opts)
    } catch {
      // Optional project picker; Organon works with its default root.
    }
  }, [])

  const load = useCallback(async (rootOverride?: string) => {
    setError('')
    setLoading(true)
    const targetRoot = rootOverride !== undefined ? rootOverride : selectedRoot
    try {
      const qs = targetRoot ? `?root=${encodeURIComponent(targetRoot)}` : ''
      const next = await apiGet<AnyRecord>(`/api/organon/snapshot${qs}`)
      setPayload(next)
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError))
    } finally {
      setLoading(false)
    }
  }, [selectedRoot])

  useEffect(() => {
    void loadProjects()
  }, [loadProjects])

  useEffect(() => {
    void load()
  }, [load])

  const handlePrune = async () => {
    setBusyAction('prune')
    setNotice(null)
    try {
      await apiPost('/api/organon/prune', { root: selectedRoot || undefined, prune_orphans: true })
      setNotice({ tone: 'ok', text: isZh ? '已完成突触修剪' : 'Synapses pruned' })
      await load()
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusyAction('')
    }
  }

  const handleLaunchUi = async () => {
    setBusyAction('launch')
    setNotice(null)
    try {
      const res = await apiPost<AnyRecord>('/api/organon/ui/launch', { root: selectedRoot || undefined })
      const url = textOf(res.url)
      if (res.ok && url) {
        window.open(url, '_blank', 'noopener,noreferrer')
        await load()
      } else {
        setNotice({ tone: 'err', text: textOf(res.error) || (isZh ? '启动 Organon UI 失败' : 'Failed to launch Organon UI') })
      }
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusyAction('')
    }
  }

  const handlePromote = async (sourceUri: string, targetUri: string) => {
    const key = `promote:${sourceUri}:${targetUri}`
    setBusyAction(key)
    setNotice(null)
    try {
      await apiPost('/api/organon/promote', {
        source_uri: sourceUri,
        target_uri: targetUri,
        root: selectedRoot || undefined
      })
      setNotice({ tone: 'ok', text: isZh ? '已晋升为永久突触' : 'Promoted to explicit synapse' })
      await load()
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusyAction('')
    }
  }

  const handleRecordToAmh = async (text: string, project: string, tags: string[], kind = 'correction') => {
    const key = `record:${text.slice(0, 24)}`
    setBusyAction(key)
    setNotice(null)
    try {
      await apiPost('/api/record', {
        text,
        source: 'organon',
        kind,
        project,
        tags
      })
      setNotice({ tone: 'ok', text: isZh ? '已写入 AMH 持久账本' : 'Recorded to AMH ledger' })
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusyAction('')
    }
  }

  const defaultSubtitle = isZh
    ? '读侧稀疏上下文路由与免疫抗体引擎（可选联动）'
    : 'Read-side sparse context router & immune engine (optional)'

  const refreshAction = (
    <Button variant="secondary" onClick={() => void load()} disabled={loading}>
      <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
      {isZh ? '刷新' : 'Refresh'}
    </Button>
  )

  if (loading && !payload) {
    return (
      <PageShell title="Organon" description={defaultSubtitle} actions={refreshAction}>
        <LoadingState variant="rows" label={isZh ? '加载 Organon 状态…' : 'Loading Organon…'} className="p-4" />
      </PageShell>
    )
  }
  if (error) {
    return (
      <PageShell title="Organon" description={defaultSubtitle} actions={refreshAction}>
        <ErrorState
          variant="block"
          title={isZh ? '加载失败' : 'Failed to load'}
          description={error}
          action={
            <Button variant="secondary" onClick={() => void load()}>
              <RefreshCw className="h-4 w-4" />
              {isZh ? '重试' : 'Retry'}
            </Button>
          }
        />
      </PageShell>
    )
  }

  const status = asRecord(payload?.status)
  const available = Boolean(payload?.available)
  const snapshot = asRecord(payload?.snapshot)

  if (!available) {
    return (
      <PageShell title="Organon" description={defaultSubtitle} actions={refreshAction}>
        <EmptyState
          icon={<Network className="h-6 w-6" />}
          title={isZh ? '未检测到本地 Organon (`orgn`)' : 'Local Organon (`orgn`) not detected'}
          description={
            textOf(payload?.error) ||
            (isZh
              ? 'AMH 可独立运行。安装零依赖 Organon 后，可在此直接管理稀疏上下文树、突触修剪与蒸馏回写：pip install git+https://github.com/monkey-sking/organon.git'
              : 'AMH works standalone. Install zero-dependency Organon to inspect sparse context trees, prune synapses, and sync antibodies here: pip install git+https://github.com/monkey-sking/organon.git')
          }
          action={
            <Button variant="secondary" onClick={() => void load()}>
              <RefreshCw className="h-4 w-4" />
              {isZh ? '重新检测' : 'Re-check'}
            </Button>
          }
          className="p-6"
        />
      </PageShell>
    )
  }

  const meta = asRecord(snapshot.meta)
  const branches = asRecord(meta.branches)
  const distill = asRecord(snapshot.distill)
  const ladder = asRecord(distill.ladder)
  const promotions = asArray(distill.promotions)
  const retros = asRecord(distill.retros)
  const unguarded = asArray(retros.unguarded)
  const amhCorrections = asArray(distill.amh_corrections)
  const amhBridge = asRecord(distill.amh_bridge)
  const repoName = textOf(meta.repo_name)
  const bridgeMode = textOf(amhBridge.mode, 'unavailable')

  return (
    <PageShell
      title="Organon"
      description={textOf(meta.root) || (isZh ? '稀疏上下文引擎' : 'Sparse context engine')}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {projects.length > 0 && (
            <select
              aria-label={isZh ? '切换仓库' : 'Select workspace'}
              value={selectedRoot}
              onChange={(e) => setSelectedRoot(e.target.value)}
              className="h-8 rounded-md border border-[var(--color-line)] bg-[var(--color-surface)] px-2 text-xs text-ink"
            >
              <option value="">{isZh ? '默认仓库' : 'Default root'}</option>
              {projects.map((p) => (
                <option key={p.root} value={p.root}>
                  {p.label}
                </option>
              ))}
            </select>
          )}
          <Button variant="secondary" onClick={() => void handlePrune()} disabled={busyAction !== ''}>
            <Trash2 className="h-4 w-4" />
            {isZh ? '修剪弱突触' : 'Prune'}
          </Button>
          <Button variant="secondary" onClick={() => void handleLaunchUi()} disabled={busyAction !== ''}>
            <ExternalLink className="h-4 w-4" />
            {status.uiRunning ? (isZh ? '打开星图' : 'Open Star-Map') : (isZh ? '启动完整星图' : 'Launch Star-Map')}
          </Button>
          {refreshAction}
        </div>
      }
    >

      {notice && (
        <div
          role="status"
          className={cn(
            'mb-[var(--section-gap)] rounded-md border px-3 py-2 text-xs',
            notice.tone === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
          )}
        >
          {notice.text}
        </div>
      )}

      <MetricGrid className="mb-[var(--section-gap)]">
        <MetricCard
          label={isZh ? '索引叶子' : 'Indexed leaves'}
          value={numberOf(meta.total_leaves)}
          icon={Layers}
          note={`v${textOf(meta.version, '?')}`}
        />
        <MetricCard
          label={isZh ? '持久突触' : 'Persisted synapses'}
          value={numberOf(meta.synapse_edges)}
          icon={Network}
        />
        <MetricCard
          label={isZh ? '免疫抗体' : 'Immune shields'}
          value={numberOf(ladder.shields_count)}
          icon={Shield}
          deltaTone={numberOf(retros.unguarded_count) > 0 ? 'flat' : 'good'}
          note={isZh ? `待加固复盘 ${numberOf(retros.unguarded_count)}` : `${numberOf(retros.unguarded_count)} unguarded`}
        />
        <MetricCard
          label={isZh ? 'AMH 联动通道' : 'AMH bridge'}
          value={bridgeMode}
          icon={Sparkles}
          deltaTone={bridgeMode === 'http' || bridgeMode === 'sqlite-ro' ? 'good' : 'flat'}
          note={status.uiRunning ? 'orgn ui live' : textOf(payload?.source, 'cli')}
        />
      </MetricGrid>

      {Object.keys(branches).length > 0 && (
        <div className="mb-[var(--section-gap)] flex flex-wrap items-center gap-2">
          {Object.entries(branches).map(([branch, count]) => (
            <Badge key={branch} variant="neutral">
              {branch}:// · {numberOf(count)}
            </Badge>
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 gap-[var(--section-gap)] lg:grid-cols-2">
        <Card title={isZh ? '高频共激活突触（待晋升）' : 'Hebbian promotion candidates'} count={promotions.length} flushBody>
          {promotions.length ? (
            <Table bordered={false} containerClassName="rounded-none" maxHeight="360px">
              <TableHeader>
                <TableRow>
                  <TableHead>{isZh ? '关联节点' : 'Synapse pair'}</TableHead>
                  <TableHead className="text-right">{isZh ? '共激活' : 'Co-act'}</TableHead>
                  <TableHead className="text-right">{isZh ? '操作' : 'Action'}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {promotions.map((p, idx) => {
                  const src = textOf(p.source_uri)
                  const dst = textOf(p.target_uri)
                  const summary = `[Organon Synapse] ${src} <-> ${dst} (coactivations=${numberOf(p.coactivations)})`
                  return (
                    <TableRow key={`${src}-${dst}-${idx}`}>
                      <TableCell className="font-mono text-xs text-ink">
                        <div>{textOf(p.source_short, src)}</div>
                        <div className="text-ink-4">↔ {textOf(p.target_short, dst)}</div>
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs text-ink-2">
                        {numberOf(p.coactivations)}×
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busyAction !== ''}
                            onClick={() => void handlePromote(src, dst)}
                          >
                            <ArrowUpRight className="h-3.5 w-3.5" />
                            {isZh ? '晋升' : 'Promote'}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyAction !== ''}
                            title={isZh ? '写入 AMH 账本' : 'Record to AMH'}
                            onClick={() => void handleRecordToAmh(summary, repoName, ['organon', 'synapse'], 'workflow')}
                          >
                            <BookmarkPlus className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          ) : (
            <EmptyState
              icon={<Network className="h-5 w-5" />}
              title={isZh ? '暂无待晋升突触' : 'No promotion candidates'}
              description={isZh ? '随着会话检索与激活积累，高频共现叶子会出现在这里。' : 'Frequent co-activated leaves appear here automatically.'}
              className="p-4"
            />
          )}
        </Card>

        <Card title={isZh ? '未配门禁复盘（待固抗体）' : 'Unguarded retros'} count={unguarded.length} flushBody>
          {unguarded.length ? (
            <Table bordered={false} containerClassName="rounded-none" maxHeight="360px">
              <TableHeader>
                <TableRow>
                  <TableHead>{isZh ? '复盘文档' : 'Retro'}</TableHead>
                  <TableHead className="text-right">{isZh ? '写回 AMH' : 'Sync AMH'}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {unguarded.map((item, idx) => {
                  const uri = textOf(item.uri)
                  const title = textOf(item.title, uri)
                  const hazard = textOf(item.hazard)
                  const recText = `[Organon Retro] ${title} (${uri})${hazard ? `: ${hazard}` : ''}`
                  return (
                    <TableRow key={`${uri}-${idx}`}>
                      <TableCell className="text-xs">
                        <div className="font-medium text-ink">{title}</div>
                        <div className="font-mono text-[11px] text-ink-4">{uri}</div>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busyAction !== ''}
                          onClick={() => void handleRecordToAmh(recText, repoName, ['organon', 'retro'], 'correction')}
                        >
                          <BookmarkPlus className="h-3.5 w-3.5" />
                          {isZh ? '记录' : 'Record'}
                        </Button>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          ) : (
            <EmptyState
              icon={<Shield className="h-5 w-5" />}
              title={isZh ? '所有复盘均已配门禁' : 'All retros guarded'}
              description={isZh ? '当前仓库没有漏配门禁的复盘文档。' : 'No unguarded retrospective docs found in this workspace.'}
              className="p-4"
            />
          )}
        </Card>
      </div>

      <div className="mt-[var(--section-gap)]">
        <Card
          title={isZh ? '跨 AI 纠错输入流（AMH → Organon 蒸馏）' : 'Cross-AI corrections (AMH → Organon distill)'}
          count={amhCorrections.length}
          flushBody
        >
          {amhCorrections.length ? (
            <Table bordered={false} containerClassName="rounded-none" maxHeight="320px">
              <TableHeader>
                <TableRow>
                  <TableHead>{isZh ? '来源 URI' : 'URI'}</TableHead>
                  <TableHead>{isZh ? '纠错摘要' : 'Correction'}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {amhCorrections.map((c, idx) => (
                  <TableRow key={`${textOf(c.uri)}-${idx}`}>
                    <TableCell className="whitespace-nowrap font-mono text-xs text-ink-3">{textOf(c.uri)}</TableCell>
                    <TableCell className="text-xs text-ink">{textOf(c.summary)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <EmptyState
              icon={<Sparkles className="h-5 w-5" />}
              title={isZh ? '暂无跨 AI 纠错记录' : 'No cross-AI corrections yet'}
              description={isZh ? '在 AMH 中使用 kind=correction 记录纠错后，会自动进入 Organon 蒸馏候选。' : 'Records saved with kind=correction in AMH appear here for rule distillation.'}
              className="p-4"
            />
          )}
        </Card>
      </div>
    </PageShell>
  )
}
