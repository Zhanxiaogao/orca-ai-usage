import { execFile } from 'node:child_process'
import path from 'node:path'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { ADAPTERS, ADAPTER_MAP } from './adapters/index.ts'
import { defaultHomeDir } from './adapters/types.ts'
import { buildContextAlertTooltip, evaluateContextWater, fmtContextK } from './context-water.ts'
import { queryOrcaAgentState, sessionPrefix } from './orca-agents.ts'
import { fetchModelsDevCatalog, resolveModelPrice } from './pricing.ts'
import {
  ALL_SOURCES,
  type ConfigSnapshot,
  type SourceId,
  type UsageConfig,
  type WorkspaceScope
} from './protocol.ts'
import {
  buildCsv,
  calcEventSpeed,
  computeSpeedStats,
  executeQuery,
  listModelOptions,
  startOfLocalDay,
  summarize
} from './query.ts'
import { scanAdapterFilesAsync } from './scanner.ts'
import { UsageStore } from './store.ts'
import { createWorktreeResolver, defaultOrcaHistoryPath } from './worktree.ts'

const DAY_MS = 86_400_000
const STATUS_INTERVAL_MS = 60_000

export type WorkerInitOptions = {
  homeDir?: string
  historyPath?: string
  disableNetworkSync?: boolean
  disableAutoBoot?: boolean
  disableExternalCli?: boolean
}

let activeDispose: (() => void) | null = null

function fmtTok(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(Math.round(n))
}

function fmtCost(usd: number, cfg: UsageConfig): string {
  const v = cfg.currency === 'CNY' ? usd * cfg.usdToCny : usd
  const sym = cfg.currency === 'CNY' ? '¥' : '$'
  const num = v >= 1000 ? v.toFixed(0) : v >= 1 || v === 0 ? v.toFixed(2) : v.toFixed(3)
  return `${sym}${num}`
}

function cleanJson<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T
}

export default function activate(orca: OrcaWorkerApi, opts: WorkerInitOptions = {}): void {
  if (activeDispose) activeDispose()
  const homeDir = opts.homeDir || defaultHomeDir()
  const historyPath = opts.historyPath || defaultOrcaHistoryPath(homeDir)
  const store = new UsageStore(homeDir)
  let scanning: Promise<{ added: number; updatedAt: number }> | null = null
  let statusTimer: ReturnType<typeof setInterval> | null = null
  let refreshTimer: ReturnType<typeof setInterval> | null = null
  let bootTimeout: ReturnType<typeof setTimeout> | null = null
  let eventTimer: ReturnType<typeof setTimeout> | null = null
  let settingsSub: Disposable | null = null
  let cmdSub: Disposable | null = null
  let agentEvSub: Disposable | null = null
  let wsEvSub: Disposable | null = null
  const seenRunning = new Set<string>()
  let statusSeq = 0
  let syncingSettings = false
  let stopped = false

  const normalizeRefreshSec = (v: unknown, fallback: number): number => {
    const n = Number(v)
    if (!Number.isFinite(n)) return fallback
    if (n <= 0) return 0
    return Math.min(86_400, Math.max(5, Math.round(n)))
  }

  const syncFromHostSettings = async (includeRefresh: boolean): Promise<boolean> => {
    try {
      const raw = await orca.settings.get()
      const prevW = store.config.contextWarnK
      const prevD = store.config.contextDangerK
      const prevV = store.config.defaultView
      const prevR = store.config.refreshSec
      const w = Number(raw?.contextWarnK)
      const d = Number(raw?.contextDangerK)
      if (Number.isFinite(w) && w > 0) store.config.contextWarnK = w
      if (Number.isFinite(d) && d > 0) store.config.contextDangerK = Math.max(store.config.contextWarnK, d)
      if (raw?.defaultView === 'live' || raw?.defaultView === 'overview') {
        store.config.defaultView = raw.defaultView
      }
      if (includeRefresh && raw?.refreshSec != null) {
        store.config.refreshSec = normalizeRefreshSec(raw.refreshSec, store.config.refreshSec)
      }
      return (
        store.config.contextWarnK !== prevW ||
        store.config.contextDangerK !== prevD ||
        store.config.defaultView !== prevV ||
        store.config.refreshSec !== prevR
      )
    } catch {
      return false
    }
  }

  const updateStatusBar = async (): Promise<void> => {
    if (stopped || !orca.host.has('statusBar.update')) return
    const seq = ++statusSeq
    const agentSnapshot = await queryOrcaAgentState(orca, seenRunning)
    if (stopped || seq !== statusSeq) return
    const cfg = store.config
    const enabled = new Set<SourceId>(cfg.enabledSources)
    const allEvs = store.events()
    const resolveWorktree = createWorktreeResolver(historyPath)
    const ctxWater = evaluateContextWater({
      events: allEvs,
      enabledSources: enabled,
      homeDir,
      resolveWorktree,
      warnK: cfg.contextWarnK || 400,
      dangerK: cfg.contextDangerK || 500,
      agentSnapshot
    })

    if (ctxWater.level === 'normal' || !ctxWater.top) {
      void orca.host.call('statusBar.update', { id: 'context-alert', visible: false }).catch(() => undefined)
    } else {
      const alertText = `ctx ${fmtContextK(ctxWater.top.contextTokens)}`.slice(0, 64)
      const alertTip = buildContextAlertTooltip(ctxWater.exceeded, cfg.contextDangerK || 500)
      void orca.host
        .call('statusBar.update', {
          id: 'context-alert',
          visible: true,
          icon: 'warning',
          tone: ctxWater.level,
          text: alertText,
          tooltip: alertTip
        })
        .catch(() => undefined)
    }

    if (cfg.statusBar === 'hide') {
      void orca.host.call('statusBar.update', { id: 'today', visible: false }).catch(() => undefined)
      return
    }
    const t0 = startOfLocalDay(Date.now())
    const todayEvs = allEvs.filter((e) => e.ts >= t0 && enabled.has(e.source))
    const s = summarize(todayEvs, cfg.customPrices, store.syncedPrices)
    const sp = computeSpeedStats(todayEvs)

    const recentSpeeds: number[] = []
    for (let i = allEvs.length - 1; i >= 0 && recentSpeeds.length < 10; i--) {
      const ev = allEvs[i]
      if (!enabled.has(ev.source)) continue
      const evSp = calcEventSpeed(ev)
      if (evSp !== null) recentSpeeds.push(evSp)
    }
    const recentAvg = recentSpeeds.length
      ? recentSpeeds.reduce((acc, v) => acc + v, 0) / recentSpeeds.length
      : null
    const speedSuffix = recentAvg !== null ? ` · ${Math.round(recentAvg)} tok/s` : ''

    const rawText =
      cfg.statusBar === 'tokens'
        ? `${fmtTok(s.tokens)}${speedSuffix}`
        : cfg.statusBar === 'cost'
          ? `${fmtCost(s.cost, cfg)}${speedSuffix}`
          : `${fmtTok(s.tokens)} · ${fmtCost(s.cost, cfg)}${speedSuffix}`
    const text = rawText.slice(0, 64)

    const tpsVal = sp.p50Speed ?? recentAvg
    const tpsStr = tpsVal !== null ? `${Math.round(tpsVal)} tok/s` : '— tok/s'
    const tipParts = [
      `in ${fmtTok(s.input)} · out ${fmtTok(s.output)}`,
      `cache ${(s.hitRate * 100).toFixed(0)}% · read ${fmtTok(s.cached)}`,
      tpsStr
    ]
    if (ctxWater.level === 'normal' && ctxWater.top) {
      tipParts.push(`ctx ${fmtContextK(ctxWater.top.contextTokens)} (${ctxWater.top.label})`)
    }
    const tooltip = tipParts.join(' ｜ ').replace(/[\r\n]+/g, ' ').slice(0, 256)
    void orca.host.call('statusBar.update', { id: 'today', visible: true, icon: 'zap', text, tooltip }).catch(() => undefined)
  }

  const ready = store
    .load(orca.storage)
    .then(() => syncFromHostSettings(false))
    .then(
      () => updateStatusBar(),
      (err) => orca.log(`load failed: ${err instanceof Error ? err.message : String(err)}`)
    )

  const scheduleEventRefresh = (): void => {
    if (stopped) return
    if (eventTimer) clearTimeout(eventTimer)
    eventTimer = setTimeout(() => {
      eventTimer = null
      if (stopped) return
      void updateStatusBar().then(() => safePost(0))
    }, 400)
    eventTimer.unref?.()
  }

  try {
    agentEvSub = orca.events.on('agent.status.changed', scheduleEventRefresh)
    wsEvSub = orca.events.on('workspace.changed', scheduleEventRefresh)
  } catch {
    // Ignore when mock or older host lacks event subscriptions
  }

  try {
    settingsSub = orca.settings.onDidChange((change) => {
      if (stopped || syncingSettings) return
      void syncFromHostSettings(change?.key === 'refreshSec').then(async (changed) => {
        if (!changed || stopped) return
        await store.saveConfig(orca.storage)
        scheduleRefreshTimer()
        await updateStatusBar()
        safePost(0)
      })
    })
  } catch {
    // Ignore when mock or older host lacks settings subscription
  }

  const safePost = (added: number): void => {
    if (stopped) return
    try {
      orca.panels.post('usage.updated', { added, updatedAt: store.updatedAt })
    } catch {
      // Ignore panel post rate/closed errors
    }
  }

  const runScan = (markNew: boolean, notifyPanel: boolean): Promise<{ added: number; updatedAt: number }> => {
    if (scanning) return scanning
    scanning = (async () => {
      try {
        await ready
        if (stopped) return { added: 0, updatedAt: store.updatedAt }
        const resolveWorktree = createWorktreeResolver(historyPath)
        const hasCachedBefore = store.events().length > 0
        let totalChanged = 0
        let added = 0
        let lastFlush = Date.now()

        for (const srcId of store.config.enabledSources) {
          if (stopped) break
          const res = await scanAdapterFilesAsync(ADAPTER_MAP[srcId], store.cursors, {
            homeDir,
            resolveWorktree,
            onBatch: (batch) => {
              added += store.upsert(batch, markNew && hasCachedBefore)
              if (notifyPanel && Date.now() - lastFlush >= 700) {
                lastFlush = Date.now()
                updateStatusBar()
                safePost(added)
              }
            }
          })
          store.fileCounts[srcId] = res.fileCount
          totalChanged += res.changedFiles
        }
        store.updatedAt = Date.now()
        if (totalChanged > 0) await store.saveEventsAndCursors()
        await updateStatusBar()
        if (notifyPanel) safePost(added)
        return { added, updatedAt: store.updatedAt }
      } catch (err) {
        orca.log(`scan error: ${err instanceof Error ? err.message : String(err)}`)
        return { added: 0, updatedAt: store.updatedAt }
      }
    })().finally(() => {
      scanning = null
    })
    return scanning
  }

  const syncPrices = async (force: boolean): Promise<number> => {
    await ready
    if (stopped || (!force && opts.disableNetworkSync)) return 0
    if (!force && store.pricesSyncedAt > 0 && Date.now() - store.pricesSyncedAt < DAY_MS) return 0
    try {
      const catalog = await fetchModelsDevCatalog()
      const count = Object.keys(catalog).length
      if (count > 0) {
        store.syncedPrices = catalog
        store.pricesSyncedAt = Date.now()
        await store.savePrices(orca.storage)
        updateStatusBar()
      }
      return count
    } catch (err) {
      orca.log(`models.dev sync skipped: ${err instanceof Error ? err.message : String(err)}`)
      return 0
    }
  }

  const buildSnapshot = (): ConfigSnapshot => {
    const counts: Record<SourceId, number> = { claude: 0, codex: 0, antigravity: 0, gemini: 0 }
    const modelSet = new Set<string>()
    for (const e of store.events()) {
      counts[e.source]++
      modelSet.add(e.model)
    }
    const sources = ADAPTERS.map((a) => ({
      id: a.id,
      name: a.name,
      path: a.displayPath,
      files: store.fileCounts[a.id] || a.discoverFiles(homeDir).length,
      events: counts[a.id]
    }))
    const models = [...modelSet]
      .map((m) => ({ model: m, price: resolveModelPrice(m, store.config.customPrices, store.syncedPrices) }))
      .sort((x, y) => Number(Boolean(x.price)) - Number(Boolean(y.price)) || x.model.localeCompare(y.model))
    return { config: store.config, sources, pricesSyncedAt: store.pricesSyncedAt, models }
  }

  const scheduleRefreshTimer = (): void => {
    if (refreshTimer) {
      clearInterval(refreshTimer)
      refreshTimer = null
    }
    if (!stopped && store.config.refreshSec > 0) {
      refreshTimer = setInterval(() => {
        void runScan(true, true)
      }, store.config.refreshSec * 1000)
      refreshTimer.unref?.()
    }
  }

  const resolveFocusedWorkspace = async (): Promise<WorkspaceScope | null> => {
    if (!orca.host.has('workspace.readContext')) return null
    try {
      const ctx = await orca.host.call('workspace.readContext')
      if (!ctx) return null
      let matchedPath: string | undefined
      let matchedProj: string | undefined
      let matchedBranch: string | undefined = ctx.branch || undefined
      if (orca.host.has('workspace.list')) {
        const { workspaces } = await orca.host.call('workspace.list')
        const found =
          (ctx.workspaceId ? workspaces.find((w) => w.id === ctx.workspaceId) : undefined) ||
          workspaces.find((w) => w.name === ctx.displayName && (w.branch || '') === (ctx.branch || ''))
        if (found) {
          matchedPath = found.path
          const clean = found.path.replace(/\\/g, '/').replace(/\/+$/, '')
          matchedProj = found.project || path.posix.basename(clean) || found.name
          matchedBranch = found.branch || matchedBranch
        }
      }
      const proj = matchedProj || ctx.displayName
      const label =
        proj && matchedBranch && matchedBranch !== 'main' && matchedBranch !== 'master' && matchedBranch !== proj
          ? `${proj}/${matchedBranch}`
          : proj || ctx.displayName
      return { path: matchedPath, project: proj, branch: matchedBranch, label }
    } catch {
      return null
    }
  }

  orca.panels.handle('usage.query', async (input) => {
    await ready
    const [wsScope, agentSnap] = await Promise.all([
      resolveFocusedWorkspace(),
      queryOrcaAgentState(orca, seenRunning)
    ])
    const allEvs = store.events()
    const enabledSet = new Set<SourceId>(store.config.enabledSources)
    const resolveWorktree = createWorktreeResolver(historyPath)
    const warnK = store.config.contextWarnK || 400
    const dangerK = store.config.contextDangerK || 500
    const cw = evaluateContextWater({
      events: allEvs,
      enabledSources: enabledSet,
      homeDir,
      resolveWorktree,
      warnK,
      dangerK,
      agentSnapshot: agentSnap
    })
    const out = executeQuery(
      allEvs,
      input || {},
      store.config,
      store.syncedPrices,
      store.pricesSyncedAt,
      store.updatedAt,
      (id) => store.hasNew(id),
      Date.now(),
      wsScope,
      { active: cw.active.slice(0, 6), level: cw.level, warnK, dangerK }
    )
    if (out.breakdown.length && agentSnap.runningByPrefix.size) {
      for (const item of out.breakdown) {
        if (!item.session) continue
        const live = agentSnap.runningByPrefix.get(sessionPrefix(item.session))
        if (live) {
          item.running = true
          if (live.terminalId) item.terminalId = live.terminalId
        }
      }
    }
    store.clearNewMarks()
    return cleanJson(out)
  })

  orca.panels.handle('usage.models', async (input) => {
    await ready
    const wsScope = input?.onlyCurrentWorkspace ? await resolveFocusedWorkspace() : null
    return cleanJson({
      models: listModelOptions(store.events(), input || {}, store.config, store.syncedPrices, Date.now(), wsScope)
    })
  })

  orca.panels.handle('usage.refresh', async () => runScan(true, false))

  orca.panels.handle('usage.export', async (input) => {
    await ready
    const wsScope = input?.onlyCurrentWorkspace ? await resolveFocusedWorkspace() : null
    return cleanJson(buildCsv(store.events(), input || {}, store.config, store.syncedPrices, Date.now(), wsScope))
  })

  orca.panels.handle('usage.config.get', async () => {
    await ready
    return cleanJson(buildSnapshot())
  })

  orca.panels.handle('usage.config.set', async (patch) => {
    await ready
    const prevEnabled = new Set(store.config.enabledSources)
    const nextEnabled = Array.isArray(patch?.enabledSources)
      ? patch.enabledSources.filter((s): s is SourceId => ALL_SOURCES.includes(s))
      : store.config.enabledSources
    const nextWarnK = Math.max(10, Number(patch?.contextWarnK ?? store.config.contextWarnK) || 400)
    const nextDangerK = Math.max(nextWarnK, Number(patch?.contextDangerK ?? store.config.contextDangerK) || 500)
    const nextView =
      patch?.defaultView === 'live' || patch?.defaultView === 'overview'
        ? patch.defaultView
        : store.config.defaultView || 'overview'
    const nextRefresh =
      patch?.refreshSec != null ? normalizeRefreshSec(patch.refreshSec, store.config.refreshSec) : store.config.refreshSec
    const nonNeg = (v: unknown, fb: number): number => {
      const n = Number(v)
      return Number.isFinite(n) && n >= 0 ? n : fb
    }
    store.config = {
      ...store.config,
      ...patch,
      enabledSources: nextEnabled.length ? nextEnabled : store.config.enabledSources,
      usdToCny: Number(patch?.usdToCny || store.config.usdToCny) || 7.2,
      defaultView: nextView,
      refreshSec: nextRefresh,
      contextWarnK: nextWarnK,
      contextDangerK: nextDangerK,
      dailyBudgetUsd: patch?.dailyBudgetUsd != null ? nonNeg(patch.dailyBudgetUsd, store.config.dailyBudgetUsd) : store.config.dailyBudgetUsd,
      monthlyBudgetUsd: patch?.monthlyBudgetUsd != null ? nonNeg(patch.monthlyBudgetUsd, store.config.monthlyBudgetUsd) : store.config.monthlyBudgetUsd,
      monthlySubUsd: patch?.monthlySubUsd != null ? nonNeg(patch.monthlySubUsd, store.config.monthlySubUsd) : store.config.monthlySubUsd,
      anomCostUsd: patch?.anomCostUsd != null ? nonNeg(patch.anomCostUsd, store.config.anomCostUsd) : store.config.anomCostUsd,
      anomDurSec: patch?.anomDurSec != null ? nonNeg(patch.anomDurSec, store.config.anomDurSec) : store.config.anomDurSec,
      customPrices: patch?.customPrices ? { ...patch.customPrices } : store.config.customPrices
    }
    if (
      patch?.contextWarnK != null ||
      patch?.contextDangerK != null ||
      patch?.defaultView != null ||
      patch?.refreshSec != null
    ) {
      syncingSettings = true
      try {
        if (patch?.defaultView != null) await orca.settings.set('defaultView', nextView)
        if (patch?.refreshSec != null) await orca.settings.set('refreshSec', nextRefresh)
        if (patch?.contextWarnK != null || patch?.contextDangerK != null) {
          await orca.settings.set('contextWarnK', nextWarnK)
          await orca.settings.set('contextDangerK', nextDangerK)
        }
      } catch {
        // Ignore when settings:own is not granted yet
      } finally {
        syncingSettings = false
      }
    }
    await store.saveConfig(orca.storage)
    scheduleRefreshTimer()
    await updateStatusBar()
    if (store.config.enabledSources.some((s) => !prevEnabled.has(s))) {
      await runScan(false, true)
    }
    return cleanJson(buildSnapshot())
  })

  orca.panels.handle('usage.prices.sync', async () => {
    const syncedCount = await syncPrices(true)
    return cleanJson({ syncedCount, syncedAt: store.pricesSyncedAt, snapshot: buildSnapshot() })
  })

  orca.panels.handle('usage.workspace.open', async (input) => {
    let targetTid = (input?.terminalId || '').trim()
    if (!targetTid && input?.session) {
      const snap = await queryOrcaAgentState(orca, seenRunning)
      targetTid = snap.runningByPrefix.get(sessionPrefix(input.session))?.terminalId || ''
    }
    if (targetTid && orca.host.has('terminal.focus')) {
      try {
        const focused = await orca.host.call('terminal.focus', { terminalId: targetTid })
        if (focused?.focused) {
          const p = (input?.project || '').trim()
          const b = (input?.branch || '').trim()
          const lbl = p ? (b ? `${p} (${b})` : p) : '会话终端'
          return { ok: true, workspaceName: lbl, focusedTerminal: true }
        }
      } catch {
        // Fallback to opening workspace when terminal is gone
      }
    }
    if (!orca.host.has('workspace.list') || !orca.host.has('workspace.open')) {
      return { ok: false, reason: '当前宿主不支持打开工作树' }
    }
    try {
      const { workspaces } = await orca.host.call('workspace.list')
      const norm = (p?: string | null) => (p || '').replace(/^file:\/\//, '').replace(/\\/g, '/').replace(/\/+$/, '')
      const targetCwd = norm(input?.cwd)
      const proj = (input?.project || '').trim()
      const branch = (input?.branch || '').trim()

      let matched = targetCwd
        ? workspaces
            .filter((w) => {
              const wp = norm(w.path)
              return Boolean(wp) && (targetCwd === wp || targetCwd.startsWith(`${wp}/`))
            })
            .sort((a, b) => norm(b.path).length - norm(a.path).length)[0]
        : undefined

      if (!matched && proj && branch) {
        matched = workspaces.find(
          (w) =>
            (w.project === proj || w.name === proj || path.posix.basename(norm(w.path)) === proj) &&
            w.branch === branch
        )
      }
      if (!matched && proj) {
        matched = workspaces.find(
          (w) => w.project === proj || w.name === proj || path.posix.basename(norm(w.path)) === proj
        )
      }
      if (!matched) return { ok: false, reason: '未找到对应工作树（可能已移除）' }

      await orca.host.call('workspace.open', { workspaceId: matched.id })
      const label = matched.branch ? `${matched.project || matched.name} (${matched.branch})` : matched.name
      return { ok: true, workspaceName: label }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) }
    }
  })

  cmdSub = orca.commands.register('ai-usage.openPanel', async () => {
    if (opts.disableExternalCli) return
    const extraPath = ['/Applications/Orca.app/Contents/Resources/bin', '/opt/homebrew/bin', '/usr/local/bin'].join(
      path.delimiter
    )
    const execOpts = {
      env: { ...process.env, PATH: process.env.PATH ? `${extraPath}${path.delimiter}${process.env.PATH}` : extraPath },
      timeout: 5000
    }
    const runOrca = (args: string[]) =>
      new Promise<{ ok: boolean; stdout: string }>((resolve) => {
        execFile('orca', args, execOpts, (err, stdout) => resolve({ ok: !err, stdout: String(stdout || '') }))
      })

    const direct = await runOrca(['plugin', 'open', 'local.ai-usage', '--panel', 'ai-usage'])
    if (direct.ok) return
    const listed = await runOrca(['plugin', 'list'])
    const m = listed.stdout.match(/^([a-z0-9_-]+\.ai-usage)\s+/m)
    if (m?.[1]) {
      const retry = await runOrca(['plugin', 'open', m[1], '--panel', 'ai-usage'])
      if (retry.ok) return
    }
    if (orca.host.has('commands.run')) {
      void orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => undefined)
    }
  })

  statusTimer = setInterval(() => {
    void updateStatusBar()
  }, STATUS_INTERVAL_MS)
  statusTimer.unref?.()
  if (!opts.disableAutoBoot) {
    bootTimeout = setTimeout(() => {
      scheduleRefreshTimer()
      void runScan(false, true)
      void syncPrices(false)
    }, 30)
    bootTimeout.unref?.()
  }

  activeDispose = () => {
    stopped = true
    settingsSub?.dispose()
    cmdSub?.dispose()
    agentEvSub?.dispose()
    wsEvSub?.dispose()
    if (statusTimer) clearInterval(statusTimer)
    if (refreshTimer) clearInterval(refreshTimer)
    if (bootTimeout) clearTimeout(bootTimeout)
    if (eventTimer) clearTimeout(eventTimer)
    settingsSub = cmdSub = agentEvSub = wsEvSub = null
    statusTimer = refreshTimer = bootTimeout = eventTimer = null
  }
}

export function deactivate(): void {
  if (activeDispose) {
    activeDispose()
    activeDispose = null
  }
}
