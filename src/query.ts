import { calcEventCost, resolveModelPrice, type PriceCatalog } from './pricing.ts'
import {
  ALL_SOURCES,
  type BreakdownItem,
  type BreakdownTab,
  type ContextWaterSummary,
  type HeatmapData,
  type LiveItem,
  type MetricKind,
  type ModelOption,
  type PriceTier,
  type RangePreset,
  type SourceId,
  type SpeedStats,
  type SummaryStats,
  type TrendData,
  type TrendGroupBy,
  type UsageConfig,
  type UsageEvent,
  type UsageQueryInput,
  type UsageQueryOutput,
  type WorkspaceScope
} from './protocol.ts'

export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

export const SOURCE_META: Record<SourceId, { name: string; color: string }> = {
  claude: { name: 'Claude Code', color: '#ff8b6b' },
  codex: { name: 'Codex', color: '#34d399' },
  antigravity: { name: 'Antigravity', color: '#38bdf8' },
  gemini: { name: 'Gemini CLI', color: '#bd93f9' }
}

const PALETTE = [
  '#bd93f9', '#ff79c6', '#38bdf8', '#34d399', '#ffb86c', '#818cf8',
  '#f472b6', '#2dd4bf', '#facc15', '#fb7185', '#a78bfa', '#60a5fa'
]

export function startOfLocalDay(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function resolveRange(
  range: RangePreset,
  from?: number,
  to?: number,
  now = Date.now()
): [number, number] {
  const t0 = startOfLocalDay(now)
  switch (range) {
    case 'today': return [t0, now]
    case 'yesterday': return [t0 - DAY_MS, t0]
    case '24h': return [now - DAY_MS, now]
    case '7d': return [t0 - 6 * DAY_MS, now]
    case 'month': {
      const d = new Date(t0)
      return [new Date(d.getFullYear(), d.getMonth(), 1).getTime(), now]
    }
    case '30d': return [t0 - 29 * DAY_MS, now]
    default: {
      const a = from ?? t0
      const b = (to ?? a) + DAY_MS
      return [Math.min(a, b), Math.max(a + 1, b)]
    }
  }
}

export function periodSpan(range: RangePreset, a: number, b: number): number {
  if (range === 'today' || range === 'yesterday' || range === '24h') return DAY_MS
  if (range === '7d') return 7 * DAY_MS
  if (range === '30d') return 30 * DAY_MS
  return Math.max(DAY_MS, b - a)
}

export function eventTokens(e: UsageEvent): number {
  return e.input + e.cached + e.cacheWrite + e.output
}

const MIN_DECODE_WINDOW_MS = 100
const MAX_PLAUSIBLE_TPS = 10_000
const HELD_WINDOW_MS = 1000
const HELD_TTFT_SHARE = 4
const SHORT_WINDOW_MS = 1000
const SHORT_WINDOW_MIN_OUTPUT = 100
const FLOOR_MIN_OUTPUT = 1000
const FLOOR_MIN_DUR_MS = 1000

export function calcEventSpeed(e: UsageEvent): number | null {
  if (e.status !== 'ok' || !(e.output > 0) || !(e.durMs && e.durMs > 0)) return null

  // Pure decode speed (subtracting TTFT), aligned with Magpie DecodeWindow / DecodeOf
  if (e.ttftMs != null && e.ttftMs > 0) {
    const win = e.durMs - e.ttftMs
    if (win >= MIN_DECODE_WINDOW_MS) {
      const heldBurst = win < HELD_WINDOW_MS && e.ttftMs > HELD_TTFT_SHARE * win
      const tinySample = win < SHORT_WINDOW_MS && e.output < SHORT_WINDOW_MIN_OUTPUT
      if (!heldBurst && !tinySample) {
        const tps = e.output / (win / 1000)
        if (tps <= MAX_PLAUSIBLE_TPS) return tps
      }
    }
  }

  // Conservative total-duration lower bound, aligned with Magpie Floor
  if (e.output >= FLOOR_MIN_OUTPUT && e.durMs >= FLOOR_MIN_DUR_MS) {
    const floorTps = e.output / (e.durMs / 1000)
    if (floorTps <= MAX_PLAUSIBLE_TPS) return floorTps
  }

  return null
}

export function median(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

export function summarize(
  list: UsageEvent[],
  customPrices: Record<string, PriceTier>,
  syncedCatalog?: PriceCatalog
): SummaryStats {
  const s: SummaryStats = {
    tokens: 0, cost: 0, requests: list.length, sessions: 0,
    input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0,
    inputCost: 0, cachedCost: 0, cacheWriteCost: 0, outputCost: 0,
    unpriced: 0, over200k: 0, saved: 0, hitRate: 0
  }
  const sessSet = new Set<string>()
  for (const e of list) {
    s.tokens += eventTokens(e)
    s.input += e.input
    s.cached += e.cached
    s.cacheWrite += e.cacheWrite
    s.output += e.output
    s.reasoning += e.reasoning || 0
    sessSet.add(`${e.source}:${e.session}`)
    const { cost, saved, price, parts } = calcEventCost(e, customPrices, syncedCatalog)
    if (cost === null) s.unpriced++
    else {
      s.cost += cost
      s.inputCost += parts.input
      s.cachedCost += parts.cached
      s.cacheWriteCost += parts.cacheWrite
      s.outputCost += parts.output
    }
    if (e.status === 'ok' && price?.over200k && e.input + e.cached + e.cacheWrite > 200_000) {
      s.over200k++
    }
    s.saved += saved
  }
  s.sessions = sessSet.size
  s.hitRate = s.input + s.cached > 0 ? s.cached / (s.input + s.cached) : 0
  return s
}

export function computeSpeedStats(list: UsageEvent[]): SpeedStats {
  const speeds: number[] = []
  const ttfts: number[] = []
  const durs: number[] = []
  let fails = 0
  for (const e of list) {
    if (e.status !== 'ok') {
      fails++
      continue
    }
    if (e.ttftMs != null && e.ttftMs > 0) ttfts.push(e.ttftMs)
    if (e.durMs != null && e.durMs > 0) durs.push(e.durMs)
    const sp = calcEventSpeed(e)
    if (sp !== null) {
      speeds.push(sp)
    }
  }
  return {
    p50Speed: speeds.length ? median(speeds) : null,
    p50TtftMs: ttfts.length ? median(ttfts) : null,
    p50DurMs: durs.length ? median(durs) : null,
    failRate: list.length ? fails / list.length : null
  }
}

export function detectAnomalies(
  e: UsageEvent,
  cost: number | null,
  hasOver200kTier = false,
  anomCostUsd = 0.5,
  anomDurSec = 120
): string[] {
  const out: string[] = []
  if (e.status !== 'ok') out.push(e.status)
  if (anomCostUsd > 0 && cost !== null && cost > anomCostUsd) out.push('高费用')
  if (anomDurSec > 0 && (e.durMs ?? 0) >= anomDurSec * 1000) out.push('超慢')
  if (hasOver200kTier && e.input + e.cached + e.cacheWrite > 200_000) out.push('>200k 高价档')
  return out
}

export function metricValue(
  e: UsageEvent,
  metric: MetricKind,
  customPrices: Record<string, PriceTier>,
  syncedCatalog?: PriceCatalog
): number {
  if (metric === 'tokens') return eventTokens(e)
  if (metric === 'cost') return calcEventCost(e, customPrices, syncedCatalog).cost ?? 0
  if (metric === 'speed') return calcEventSpeed(e) ?? 0
  return 1
}

import { buildBreakdown, buildHeatmap, buildTrend } from './query-views.ts'

export function filterEvents(
  events: UsageEvent[],
  a: number,
  b: number,
  enabledSources: Set<SourceId>,
  selectedSources: Set<SourceId>,
  selectedModels: Set<string>,
  ignoreModel = false
): UsageEvent[] {
  return events.filter(
    (e) =>
      e.ts >= a &&
      e.ts < b &&
      enabledSources.has(e.source) &&
      selectedSources.has(e.source) &&
      (ignoreModel || selectedModels.size === 0 || selectedModels.has(e.model))
  )
}

function normWsPath(p?: string): string {
  return (p || '').replace(/^file:\/\//, '').replace(/\\/g, '/').replace(/\/+$/, '')
}

export function matchesWorkspace(ev: UsageEvent, ws: WorkspaceScope): boolean {
  const wp = normWsPath(ws.path)
  const ec = normWsPath(ev.cwd)
  if (wp && ec) return ec === wp || ec.startsWith(`${wp}/`)
  if (ws.project && ev.project === ws.project) {
    return !ws.branch || !ev.branch || ev.branch === ws.branch
  }
  return false
}

export function executeQuery(
  events: UsageEvent[],
  rawInput: Partial<UsageQueryInput>,
  config: UsageConfig,
  syncedCatalog?: PriceCatalog,
  pricesSyncedAt = 0,
  updatedAt = Date.now(),
  hasNewFn?: (id: string) => boolean,
  now = Date.now(),
  wsScope: WorkspaceScope | null = null,
  contextWater?: ContextWaterSummary
): UsageQueryOutput {
  const range = rawInput.range || 'today'
  const metric = rawInput.metric || 'tokens'
  const groupBy = rawInput.groupBy || 'model'
  const tab = rawInput.tab || 'model'
  const [a, b] = resolveRange(range, rawInput.from, rawInput.to, now)
  const span = periodSpan(range, a, b)
  let prevA = a - span
  let prevB = b - span
  if (range === 'month') {
    const d = new Date(a)
    prevA = new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime()
    prevB = Math.min(a, prevA + (b - a))
  }

  let scoped = rawInput.onlyCurrentWorkspace && wsScope
    ? events.filter((e) => matchesWorkspace(e, wsScope))
    : events
  if (rawInput.projectFilter?.project) {
    const pf = rawInput.projectFilter
    scoped = scoped.filter((e) => e.project === pf.project && (!pf.branch || (e.branch || '') === pf.branch))
  }
  if (rawInput.sessionFilter?.session) {
    const sf = rawInput.sessionFilter
    scoped = scoped.filter((e) => e.source === sf.source && e.session === sf.session)
  }

  const enabled = new Set<SourceId>(config.enabledSources)
  const selSrc = new Set<SourceId>(
    rawInput.sources && rawInput.sources.length ? rawInput.sources.filter((s) => enabled.has(s)) : config.enabledSources
  )
  const selMod = new Set<string>(rawInput.models || [])

  const curList = filterEvents(scoped, a, b, enabled, selSrc, selMod)
  const prevList = filterEvents(scoped, prevA, prevB, enabled, selSrc, selMod)
  const summary = summarize(curList, config.customPrices, syncedCatalog)
  const prevSummary = summarize(prevList, config.customPrices, syncedCatalog)
  const speed = computeSpeedStats(curList)
  const trend = buildTrend(curList, a, b, groupBy, metric, config.customPrices, syncedCatalog)
  const breakdown = buildBreakdown(curList, tab, metric, config.customPrices, syncedCatalog)
  const heatmap = buildHeatmap(scoped, enabled, selSrc, selMod, metric, config.customPrices, syncedCatalog, now)

  const anomCost = config.anomCostUsd ?? 0.5
  const anomDur = config.anomDurSec ?? 120
  const liveAll: LiveItem[] = curList
    .slice()
    .reverse()
    .map((e) => {
      const { cost, price } = calcEventCost(e, config.customPrices, syncedCatalog)
      const hitRate = e.input + e.cached > 0 ? e.cached / (e.input + e.cached) : null
      return {
        ...e,
        isNew: hasNewFn ? hasNewFn(e.id) : Boolean(e.isNew),
        cost,
        priceInfo: price,
        speed: calcEventSpeed(e),
        hitRate,
        anomalies: detectAnomalies(e, cost, Boolean(price?.over200k), anomCost, anomDur)
      }
    })
  const anomCount = liveAll.filter((r) => r.anomalies.length > 0).length
  let filteredLive = rawInput.liveOnlyAnom ? liveAll.filter((r) => r.anomalies.length > 0) : liveAll
  const kw = String(rawInput.liveSearch || '').trim().toLowerCase()
  if (kw) {
    filteredLive = filteredLive.filter((r) =>
      r.model.toLowerCase().includes(kw) ||
      (r.reqModel || '').toLowerCase().includes(kw) ||
      r.project.toLowerCase().includes(kw) ||
      (r.branch || '').toLowerCase().includes(kw) ||
      r.session.toLowerCase().includes(kw) ||
      r.status.toLowerCase().includes(kw)
    )
  }
  const sortBy = rawInput.liveSort || 'time'
  if (sortBy !== 'time') {
    filteredLive = filteredLive.slice().sort((x, y) => {
      if (sortBy === 'cost') return (y.cost ?? -1) - (x.cost ?? -1) || y.ts - x.ts
      if (sortBy === 'dur') return (y.durMs ?? -1) - (x.durMs ?? -1) || y.ts - x.ts
      return (y.input + y.cached + y.cacheWrite) - (x.input + x.cached + x.cacheWrite) || y.ts - x.ts
    })
  }
  const limit = Math.max(10, Number(rawInput.liveLimit || 60))

  return {
    rangeStart: a,
    rangeEnd: b,
    updatedAt,
    summary,
    prevSummary,
    speed,
    trend,
    breakdown,
    heatmap,
    live: {
      total: filteredLive.length,
      anomCount,
      rows: filteredLive.slice(0, limit),
      hasMore: filteredLive.length > limit
    },
    activeWorkspace: wsScope,
    contextWater,
    config,
    pricesSyncedAt
  }
}

export function listModelOptions(
  events: UsageEvent[],
  input: {
    range?: RangePreset
    from?: number
    to?: number
    sources?: SourceId[]
    metric?: MetricKind
    onlyCurrentWorkspace?: boolean
  },
  config: UsageConfig,
  syncedCatalog?: PriceCatalog,
  now = Date.now(),
  wsScope: WorkspaceScope | null = null
): ModelOption[] {
  const scoped = input.onlyCurrentWorkspace && wsScope
    ? events.filter((e) => matchesWorkspace(e, wsScope))
    : events
  const range = input.range || 'today'
  const metric = input.metric || 'tokens'
  const [a, b] = resolveRange(range, input.from, input.to, now)
  const enabled = new Set<SourceId>(config.enabledSources)
  const selSrc = new Set<SourceId>(
    input.sources && input.sources.length ? input.sources.filter((s) => enabled.has(s)) : config.enabledSources
  )

  const inRangeVal = new Map<string, number>()
  const inRangeSpeeds = new Map<string, number[]>()
  const modelSources = new Map<string, Set<SourceId>>()
  for (const e of scoped) {
    if (!enabled.has(e.source) || !selSrc.has(e.source)) continue
    let s = modelSources.get(e.model)
    if (!s) {
      s = new Set()
      modelSources.set(e.model, s)
    }
    s.add(e.source)
    if (e.ts >= a && e.ts < b) {
      if (metric === 'speed') {
        const sp = calcEventSpeed(e)
        if (sp !== null) {
          const arr = inRangeSpeeds.get(e.model)
          if (arr) arr.push(sp)
          else inRangeSpeeds.set(e.model, [sp])
        }
      } else {
        inRangeVal.set(e.model, (inRangeVal.get(e.model) || 0) + metricValue(e, metric, config.customPrices, syncedCatalog))
      }
    }
  }
  if (metric === 'speed') {
    for (const [m, arr] of inRangeSpeeds) inRangeVal.set(m, Math.round(median(arr)))
  }

  return [...modelSources.entries()]
    .map(([model, srcs]) => ({
      model,
      sources: ALL_SOURCES.filter((id) => srcs.has(id)),
      value: inRangeVal.get(model) || 0,
      priced: resolveModelPrice(model, config.customPrices, syncedCatalog) !== null
    }))
    .sort((x, y) => y.value - x.value || x.model.localeCompare(y.model))
}

function csvCell(v: string | number): string {
  const s = String(v ?? '')
  return /[,"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function buildCsv(
  events: UsageEvent[],
  input: {
    range?: RangePreset
    from?: number
    to?: number
    sources?: SourceId[]
    models?: string[]
    onlyCurrentWorkspace?: boolean
  },
  config: UsageConfig,
  syncedCatalog?: PriceCatalog,
  now = Date.now(),
  wsScope: WorkspaceScope | null = null
): { csv: string; filename: string; count: number } {
  const scoped = input.onlyCurrentWorkspace && wsScope
    ? events.filter((e) => matchesWorkspace(e, wsScope))
    : events
  const [a, b] = resolveRange(input.range || 'today', input.from, input.to, now)
  const enabled = new Set<SourceId>(config.enabledSources)
  const selSrc = new Set<SourceId>(
    input.sources && input.sources.length ? input.sources.filter((s) => enabled.has(s)) : config.enabledSources
  )
  const selMod = new Set<string>(input.models || [])
  const rows = filterEvents(scoped, a, b, enabled, selSrc, selMod)
  const header = 'time,source,model,project,branch,session,input,cached_input,cache_write,output,reasoning,cost_usd,status'
  const lines = rows.map((e) => {
    const { cost } = calcEventCost(e, config.customPrices, syncedCatalog)
    return [
      new Date(e.ts).toISOString(), e.source, e.model, e.project, e.branch || '',
      e.session, e.input, e.cached, e.cacheWrite, e.output, e.reasoning,
      cost !== null ? cost.toFixed(6) : '', e.status
    ].map(csvCell).join(',')
  })
  const d = new Date(a)
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return { csv: [header, ...lines].join('\n'), filename: `ai-usage-${iso}.csv`, count: rows.length }
}
