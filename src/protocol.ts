export type SourceId = 'claude' | 'codex' | 'antigravity' | 'gemini'
export type RangePreset = 'today' | 'yesterday' | '24h' | '7d' | 'month' | '30d' | 'custom'
export type MetricKind = 'tokens' | 'cost' | 'requests' | 'speed'
export type TrendGroupBy = 'source' | 'model'
export type BreakdownTab = 'model' | 'source' | 'project' | 'session'
export type CurrencyCode = 'USD' | 'CNY'
export type StatusBarMode = 'both' | 'tokens' | 'cost' | 'hide'
export type DefaultViewMode = 'overview' | 'live'
export type LiveSortKind = 'time' | 'cost' | 'dur' | 'ctx'

export const ALL_SOURCES: readonly SourceId[] = ['claude', 'codex', 'antigravity', 'gemini']

export type UsageEvent = {
  id: string
  ts: number
  source: SourceId
  reqModel?: string
  model: string
  project: string
  branch?: string
  cwd?: string
  session: string
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  ttftMs?: number
  durMs?: number
  status: 'ok' | string
  isNew?: boolean
}

export type PriceTier = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type ResolvedPrice = PriceTier & {
  over200k?: PriceTier
  source: 'custom' | 'official' | 'third-party'
  provider: string
}

export type UsageConfig = {
  enabledSources: SourceId[]
  currency: CurrencyCode
  usdToCny: number
  statusBar: StatusBarMode
  defaultView: DefaultViewMode
  refreshSec: number
  contextWarnK: number
  contextDangerK: number
  dailyBudgetUsd: number
  monthlyBudgetUsd: number
  monthlySubUsd: number
  anomCostUsd: number
  anomDurSec: number
  customPrices: Record<string, PriceTier>
}

export const DEFAULT_CONFIG: UsageConfig = {
  enabledSources: ['claude', 'codex', 'antigravity', 'gemini'],
  currency: 'USD',
  usdToCny: 7.2,
  statusBar: 'both',
  defaultView: 'overview',
  refreshSec: 60,
  contextWarnK: 400,
  contextDangerK: 500,
  dailyBudgetUsd: 0,
  monthlyBudgetUsd: 0,
  monthlySubUsd: 0,
  anomCostUsd: 0.5,
  anomDurSec: 120,
  customPrices: {}
}

export type ActiveContextItem = {
  key: string
  source: SourceId
  session: string
  title?: string
  project: string
  branch?: string
  cwd?: string
  terminalId?: string
  running?: boolean
  label: string
  ts: number
  contextTokens: number
}

export type ContextWaterSummary = {
  active: ActiveContextItem[]
  level: 'normal' | 'warning' | 'danger'
  warnK: number
  dangerK: number
}

export type WorkspaceScope = {
  path?: string
  project?: string
  branch?: string
  label: string
}

export type UsageQueryInput = {
  range: RangePreset
  from?: number
  to?: number
  sources?: SourceId[]
  models?: string[]
  onlyCurrentWorkspace?: boolean
  projectFilter?: { project: string; branch?: string } | null
  sessionFilter?: { source: SourceId; session: string } | null
  metric: MetricKind
  groupBy: TrendGroupBy
  tab: BreakdownTab
  liveLimit?: number
  liveOnlyAnom?: boolean
  liveSort?: LiveSortKind
  liveSearch?: string
}

export type SummaryStats = {
  tokens: number
  cost: number
  requests: number
  sessions: number
  input: number
  cached: number
  cacheWrite: number
  output: number
  reasoning: number
  inputCost: number
  cachedCost: number
  cacheWriteCost: number
  outputCost: number
  unpriced: number
  over200k: number
  saved: number
  hitRate: number
}

export type SpeedStats = {
  p50Speed: number | null
  p50TtftMs: number | null
  p50DurMs: number | null
  failRate: number | null
}

export type TrendData = {
  stepMs: number
  mode?: 'stack' | 'line'
  buckets: number[]
  series: { key: string; name: string; color: string }[]
  grid: number[][]
}

export type BreakdownItem = {
  key: string
  name: string
  project?: string
  branch?: string
  cwd?: string
  session?: string
  terminalId?: string
  running?: boolean
  sub: string
  value: number
  pct: number
  cost: number
  requests: number
  sessions: number
  p50Speed?: number | null
  p50TtftMs?: number | null
  unpriced?: boolean
  source?: SourceId
}

export type HeatmapCell = {
  day: number
  value: number
  level: 0 | 1 | 2 | 3 | 4
  future?: boolean
}

export type HeatmapData = {
  startDay: number
  today: number
  days: HeatmapCell[]
  total: number
  streak: number
  bestDay: { day: number; value: number } | null
}

export type LiveItem = UsageEvent & {
  cost: number | null
  priceInfo: ResolvedPrice | null
  speed: number | null
  hitRate: number | null
  anomalies: string[]
}

export type UsageQueryOutput = {
  rangeStart: number
  rangeEnd: number
  updatedAt: number
  summary: SummaryStats
  prevSummary: SummaryStats
  speed: SpeedStats
  trend: TrendData
  breakdown: BreakdownItem[]
  heatmap: HeatmapData
  live: { total: number; anomCount: number; rows: LiveItem[]; hasMore: boolean }
  activeWorkspace: WorkspaceScope | null
  contextWater?: ContextWaterSummary
  config: UsageConfig
  pricesSyncedAt: number
}

export type ModelOption = {
  model: string
  sources: SourceId[]
  value: number
  priced: boolean
}

export type SourceStat = {
  id: SourceId
  name: string
  path: string
  files: number
  events: number
}

export type ConfigSnapshot = {
  config: UsageConfig
  sources: SourceStat[]
  pricesSyncedAt: number
  models: { model: string; price: ResolvedPrice | null }[]
}

declare module 'orca' {
  interface PluginRequests {
    'usage.query': { input: Partial<UsageQueryInput>; output: UsageQueryOutput }
    'usage.models': {
      input: {
        range?: RangePreset
        from?: number
        to?: number
        sources?: SourceId[]
        metric?: MetricKind
        onlyCurrentWorkspace?: boolean
      }
      output: { models: ModelOption[] }
    }
    'usage.refresh': { input?: Record<string, never>; output: { added: number; updatedAt: number } }
    'usage.export': {
      input: {
        range?: RangePreset
        from?: number
        to?: number
        sources?: SourceId[]
        models?: string[]
        onlyCurrentWorkspace?: boolean
      }
      output: { csv: string; filename: string; count: number }
    }
    'usage.config.get': { input?: Record<string, never>; output: ConfigSnapshot }
    'usage.config.set': { input: Partial<UsageConfig>; output: ConfigSnapshot }
    'usage.prices.sync': { input?: Record<string, never>; output: { syncedCount: number; syncedAt: number; snapshot: ConfigSnapshot } }
    'usage.workspace.open': {
      input: { cwd?: string; project?: string; branch?: string; terminalId?: string; session?: string }
      output: { ok: boolean; workspaceName?: string; focusedTerminal?: boolean; reason?: string }
    }
  }
  interface PluginPanelEvents {
    'usage.updated': { added: number; updatedAt: number }
  }
}
