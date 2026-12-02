import { resolveModelPrice, type PriceCatalog } from './pricing.ts'
import type {
  BreakdownItem,
  BreakdownTab,
  HeatmapCell,
  HeatmapData,
  MetricKind,
  PriceTier,
  SourceId,
  TrendData,
  TrendGroupBy,
  UsageEvent
} from './protocol.ts'
import {
  DAY_MS,
  HOUR_MS,
  SOURCE_META,
  calcEventSpeed,
  median,
  metricValue,
  startOfLocalDay,
  summarize
} from './query.ts'

const PALETTE = [
  '#bd93f9', '#ff79c6', '#38bdf8', '#34d399', '#ffb86c', '#818cf8',
  '#f472b6', '#2dd4bf', '#facc15', '#fb7185', '#a78bfa', '#60a5fa'
]

export function colorForKey(key: string): string {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return PALETTE[h % PALETTE.length]
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function fmtShortDateTime(ts: number): string {
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function fmtSec(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.round(ms / 1000)} 秒`
}

export function buildTrend(
  list: UsageEvent[],
  a: number,
  b: number,
  groupBy: TrendGroupBy,
  metric: MetricKind,
  customPrices: Record<string, PriceTier>,
  synced?: PriceCatalog
): TrendData {
  const stepMs = b - a <= 2 * DAY_MS ? HOUR_MS : DAY_MS
  const buckets: number[] = []
  const first = stepMs === HOUR_MS ? Math.floor(a / HOUR_MS) * HOUR_MS : startOfLocalDay(a)
  for (let t = first; t < b; t += stepMs) buckets.push(t)

  const isSpeed = metric === 'speed'
  const totals = new Map<string, number>()
  for (const e of list) {
    const k = groupBy === 'source' ? e.source : e.model
    if (isSpeed) {
      if (calcEventSpeed(e) !== null) totals.set(k, (totals.get(k) || 0) + 1)
    } else {
      totals.set(k, (totals.get(k) || 0) + metricValue(e, metric, customPrices, synced))
    }
  }
  let keys = [...totals.entries()].sort((x, y) => y[1] - x[1]).map((x) => x[0])
  const hasOther = groupBy === 'model' && keys.length > 5
  if (hasOther) keys = keys.slice(0, 5)

  const keyIdx = new Map(keys.map((k, i) => [k, i]))
  const nCols = keys.length + (hasOther ? 1 : 0)
  const grid = buckets.map(() => Array<number>(nCols).fill(0))
  const spSamples = isSpeed ? buckets.map(() => Array.from({ length: nCols }, () => [] as number[])) : null

  for (const e of list) {
    const bi = stepMs === HOUR_MS
      ? Math.floor((e.ts - (buckets[0] ?? a)) / HOUR_MS)
      : Math.round((startOfLocalDay(e.ts) - (buckets[0] ?? a)) / DAY_MS)
    if (bi < 0 || bi >= buckets.length || nCols === 0) continue
    const k = groupBy === 'source' ? e.source : e.model
    const col = keyIdx.has(k) ? keyIdx.get(k)! : hasOther ? nCols - 1 : -1
    if (col < 0) continue
    if (spSamples) {
      const sp = calcEventSpeed(e)
      if (sp !== null) spSamples[bi][col].push(sp)
    } else {
      grid[bi][col] += metricValue(e, metric, customPrices, synced)
    }
  }

  if (spSamples) {
    for (let r = 0; r < buckets.length; r++) {
      for (let c = 0; c < nCols; c++) {
        const arr = spSamples[r][c]
        grid[r][c] = arr.length ? Math.round(median(arr)) : 0
      }
    }
  }

  const series = keys
    .map((k) => ({
      key: k,
      name: groupBy === 'source' ? SOURCE_META[k as SourceId].name : k,
      color: groupBy === 'source' ? SOURCE_META[k as SourceId].color : colorForKey(k)
    }))
    .concat(hasOther ? [{ key: '__other__', name: '其他', color: '#a1a1aa' }] : [])

  return { stepMs, mode: isSpeed ? 'line' : 'stack', buckets, series, grid }
}

export function buildBreakdown(
  list: UsageEvent[],
  tab: BreakdownTab,
  metric: MetricKind,
  customPrices: Record<string, PriceTier>,
  synced?: PriceCatalog
): BreakdownItem[] {
  const groups = new Map<string, UsageEvent[]>()
  for (const e of list) {
    const k =
      tab === 'model'
        ? e.model
        : tab === 'source'
          ? e.source
          : tab === 'project'
            ? `${e.project}::${e.branch || ''}`
            : `${e.source}:${e.session}`
    const arr = groups.get(k)
    if (arr) arr.push(e)
    else groups.set(k, [e])
  }

  const totSummary = summarize(list, customPrices, synced)
  const totalVal =
    (metric === 'tokens' ? totSummary.tokens : metric === 'cost' ? totSummary.cost : totSummary.requests) || 1

  const items: BreakdownItem[] = []
  for (const [key, gList] of groups) {
    const s = summarize(gList, customPrices, synced)
    const okSp = gList.map((e) => ({ e, sp: calcEventSpeed(e) })).filter((x) => x.sp !== null)
    const p50Speed = okSp.length ? Math.round(median(okSp.map((x) => x.sp!))) : null
    const val =
      metric === 'tokens'
        ? s.tokens
        : metric === 'cost'
          ? s.cost
          : metric === 'speed'
            ? p50Speed || 0
            : s.requests
    const pct = metric === 'speed' ? 0 : (val / totalVal) * 100
    const lastWithCwd = [...gList].reverse().find((e) => Boolean(e.cwd)) || gList[gList.length - 1]
    if (tab === 'model') {
      const srcs = [...new Set(gList.map((e) => SOURCE_META[e.source].name))].join(' / ')
      const ttfts = okSp.map((x) => x.e.ttftMs || 0).filter((v) => v > 0)
      const p50TtftMs = ttfts.length ? median(ttfts) : null
      const unpriced = resolveModelPrice(key, customPrices, synced) === null
      const speedPart = p50Speed ? ` · ${p50Speed} tok/s${p50TtftMs ? ` · 首字 ${fmtSec(p50TtftMs)}` : ''}` : ''
      items.push({
        key, name: key, sub: `${srcs}${speedPart}${unpriced ? ' · ⚠ 未定价' : ''}`,
        value: val, pct, cost: s.cost, requests: s.requests, sessions: s.sessions, p50Speed, p50TtftMs, unpriced
      })
    } else if (tab === 'source') {
      const srcId = key as SourceId
      const modelCount = new Set(gList.map((e) => e.model)).size
      items.push({
        key, name: SOURCE_META[srcId].name, sub: `${modelCount} 个模型 · ${s.requests} 次请求`,
        value: val, pct, cost: s.cost, requests: s.requests, sessions: s.sessions, p50Speed, source: srcId
      })
    } else if (tab === 'project') {
      const [proj, branch] = key.split('::')
      items.push({
        key, name: proj || 'unknown', project: proj || 'unknown', branch: branch || undefined, cwd: lastWithCwd?.cwd,
        sub: `${s.sessions} 个会话 · ${s.requests} 次请求`,
        value: val, pct, cost: s.cost, requests: s.requests, sessions: s.sessions, p50Speed
      })
    } else {
      const first = gList[0]
      const latest = gList[gList.length - 1]
      items.push({
        key,
        name: `${lastWithCwd.project} · ${first.session}`,
        project: lastWithCwd.project,
        branch: lastWithCwd.branch,
        cwd: lastWithCwd.cwd,
        session: first.session,
        sub: `${SOURCE_META[first.source].name} · ${latest.model} · ${fmtShortDateTime(latest.ts)} · ${gList.length} 次`,
        value: val, pct, cost: s.cost, requests: s.requests, sessions: 1, p50Speed, source: first.source
      })
    }
  }

  items.sort((a, b) => b.value - a.value || b.requests - a.requests)
  if (metric === 'speed') {
    const maxSp = Math.max(1, ...items.map((x) => x.value))
    for (const it of items) it.pct = it.value > 0 ? (it.value / maxSp) * 100 : 0
  }
  return items.slice(0, tab === 'session' ? 12 : 20)
}

export function buildHeatmap(
  events: UsageEvent[],
  enabledSources: Set<SourceId>,
  selectedSources: Set<SourceId>,
  selectedModels: Set<string>,
  metric: MetricKind,
  customPrices: Record<string, PriceTier>,
  synced?: PriceCatalog,
  now = Date.now()
): HeatmapData {
  const t0 = startOfLocalDay(now)
  const dow = (new Date(t0).getDay() + 6) % 7
  const startDay = startOfLocalDay(t0 - (25 * 7 + dow) * DAY_MS + 2 * HOUR_MS)
  const byDay = new Map<number, number>()
  const speedByDay = metric === 'speed' ? new Map<number, number[]>() : null
  const allSpeeds: number[] = []

  let curDayStart = -1
  let curDayEnd = -1
  for (const e of events) {
    if (e.ts < startDay) continue
    if (!enabledSources.has(e.source) || !selectedSources.has(e.source)) continue
    if (selectedModels.size > 0 && !selectedModels.has(e.model)) continue
    let k: number
    if (e.ts >= curDayStart && e.ts < curDayEnd) {
      k = curDayStart
    } else {
      curDayStart = startOfLocalDay(e.ts)
      curDayEnd = startOfLocalDay(curDayStart + DAY_MS + 2 * HOUR_MS)
      k = curDayStart
    }
    if (speedByDay) {
      const sp = calcEventSpeed(e)
      if (sp !== null) {
        allSpeeds.push(sp)
        const arr = speedByDay.get(k)
        if (arr) arr.push(sp)
        else speedByDay.set(k, [sp])
      }
    } else {
      byDay.set(k, (byDay.get(k) || 0) + metricValue(e, metric, customPrices, synced))
    }
  }
  if (speedByDay) {
    for (const [k, arr] of speedByDay) byDay.set(k, Math.round(median(arr)))
  }

  const maxVal = Math.max(1, ...byDay.values())
  const days: HeatmapCell[] = []
  let total = 0
  let bestDay: { day: number; value: number } | null = null
  for (let w = 0; w < 26; w++) {
    for (let d = 0; d < 7; d++) {
      const day = startOfLocalDay(startDay + (w * 7 + d) * DAY_MS + 2 * HOUR_MS)
      if (day > t0) {
        days.push({ day, value: 0, level: 0, future: true })
        continue
      }
      const val = byDay.get(day) || 0
      total += val
      if (val > 0 && (!bestDay || val > bestDay.value)) bestDay = { day, value: val }
      const level = (val > 0 ? Math.min(4, Math.ceil((val / maxVal) * 4)) : 0) as 0 | 1 | 2 | 3 | 4
      days.push({ day, value: val, level })
    }
  }
  const activePast = days.filter((c) => !c.future)
  let streak = 0
  let idx = activePast.length - 1
  if (idx >= 0 && activePast[idx].value === 0) idx--
  while (idx >= 0 && activePast[idx].value > 0) {
    streak++
    idx--
  }
  if (speedByDay) total = allSpeeds.length ? Math.round(median(allSpeeds)) : 0
  return { startDay, today: t0, days, total, streak, bestDay }
}
