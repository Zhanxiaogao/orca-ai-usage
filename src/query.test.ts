import { assert, test } from 'orca/testing'
import { calcEventCost, parseModelsDevCatalog, resolveModelPrice } from './pricing.ts'
import { DEFAULT_CONFIG, type UsageEvent } from './protocol.ts'
import {
  DAY_MS,
  HOUR_MS,
  buildCsv,
  calcEventSpeed,
  computeSpeedStats,
  detectAnomalies,
  executeQuery,
  listModelOptions,
  startOfLocalDay
} from './query.ts'

function mkEv(partial: Partial<UsageEvent> & { id: string; ts: number }): UsageEvent {
  return {
    source: 'claude',
    model: 'claude-opus-5-5',
    project: 'plugin-usage',
    branch: 'main',
    session: 'sess-1',
    input: 2000,
    cached: 18000,
    cacheWrite: 0,
    output: 500,
    reasoning: 0,
    ttftMs: 1000,
    durMs: 6000,
    status: 'ok',
    ...partial
  }
}

test('pricing priority: custom > official models.dev > third-party models.dev > unpriced, plus >200k tier', () => {
  const synced = parseModelsDevCatalog({
    requesty: { models: { 'acme-exp-1': { cost: { input: 1, output: 4, cache_read: 0.1 } } } },
    openai: { models: { 'gpt-test-pro': { cost: { input: 2, output: 10, cache_read: 0.2, context_over_200k: { input: 4, output: 20, cache_read: 0.4 } } } } }
  })

  const pOff = resolveModelPrice('pro20/gpt-test-pro-high', {}, synced)
  assert.equal(pOff?.source, 'official')
  assert.equal(pOff?.provider, 'openai')

  const pTp = resolveModelPrice('acme-exp-1', {}, synced)
  assert.equal(pTp?.source, 'third-party')
  assert.equal(pTp?.provider, 'requesty')

  const pCustom = resolveModelPrice('gpt-test-pro', { 'gpt-test-pro': { input: 9, output: 9, cacheRead: 1, cacheWrite: 0 } }, synced)
  assert.equal(pCustom?.source, 'custom')

  const pNone = resolveModelPrice('totally-unknown-local-model', {}, synced)
  assert.equal(pNone, null)

  const overEv = mkEv({ id: 'over', ts: 1000, model: 'gpt-test-pro', input: 50_000, cached: 180_000, output: 10_000 })
  const res = calcEventCost(overEv, {}, synced)
  assert.ok(res.cost !== null)
  // >200k tier: 50k * $4/M + 10k * $20/M + 180k * $0.4/M = 0.2 + 0.2 + 0.072 = 0.472
  assert.ok(Math.abs((res.cost ?? 0) - 0.472) < 1e-6)
  // Saved: 180k * ($4 - $0.4)/M = 0.648
  assert.ok(Math.abs(res.saved - 0.648) < 1e-6)
})

test('calcEventSpeed follows Magpie DecodeWindow/DecodeOf/Floor rules and detectAnomalies covers 4 rules', () => {
  // Normal long decode window: (6000 - 1000) = 5000ms => 500 / 5s = 100 tok/s
  assert.equal(calcEventSpeed(mkEv({ id: 's1', ts: 1000, output: 500, ttftMs: 1000, durMs: 6000 })), 100)

  // Valid short decode window passing held & tiny-sample guardrails: win=500ms, ttft=1500 <= 4*500, out=120 >= 100
  assert.equal(calcEventSpeed(mkEv({ id: 's1b', ts: 1000, output: 120, ttftMs: 1500, durMs: 2000 })), 240)
  // Exact guardrail boundary: win=100ms, ttft=400 (== 4*100), out=100 => 1000 tok/s
  assert.equal(calcEventSpeed(mkEv({ id: 's1c', ts: 1000, output: 100, ttftMs: 400, durMs: 500 })), 1000)

  // Held-burst tool calls (thinking 8-16s, burst 10-458ms): excluded instead of falling back to durMs
  assert.equal(calcEventSpeed(mkEv({ id: 'held-1', ts: 1000, output: 200, ttftMs: 1900, durMs: 2000 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'held-2', ts: 1000, output: 320, ttftMs: 12_000, durMs: 12_458 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'held-3', ts: 1000, output: 180, ttftMs: 10_000, durMs: 10_010 })), null)

  // Window < 100ms or implausible > 10000 tok/s spikes => null
  assert.equal(calcEventSpeed(mkEv({ id: 'win-short', ts: 1000, output: 150, ttftMs: 200, durMs: 299 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'win-zero', ts: 1000, output: 200, ttftMs: 2000, durMs: 2000 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'win-neg', ts: 1000, output: 200, ttftMs: 2500, durMs: 2000 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'spike-dec', ts: 1000, output: 3000, ttftMs: 200, durMs: 400 })), null)

  // Tiny log-timed sample: win < 1000ms && output < 100 => null
  assert.equal(calcEventSpeed(mkEv({ id: 'tiny', ts: 1000, output: 80, ttftMs: 500, durMs: 1100 })), null)

  // Missing / zero ttftMs: Magpie Floor only applies when output >= 1000 && durMs >= 1000 && tps <= 10000
  assert.equal(calcEventSpeed(mkEv({ id: 'no-ttft-small', ts: 1000, output: 999, ttftMs: undefined, durMs: 5000 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'no-ttft-fast', ts: 1000, output: 1200, ttftMs: undefined, durMs: 999 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'no-ttft-spike', ts: 1000, output: 20_000, ttftMs: undefined, durMs: 1500 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'no-ttft-floor', ts: 1000, output: 2000, ttftMs: undefined, durMs: 10_000 })), 200)
  assert.equal(calcEventSpeed(mkEv({ id: 'zero-ttft-floor', ts: 1000, output: 1000, ttftMs: 0, durMs: 5000 })), 200)

  // Held burst with >= 1000 output & >= 1000 durMs falls back to conservative Floor lower bound
  assert.equal(calcEventSpeed(mkEv({ id: 'held-floor', ts: 1000, output: 1500, ttftMs: 9600, durMs: 10_000 })), 150)

  // Non-ok status, zero output, or invalid durMs => null
  assert.equal(calcEventSpeed(mkEv({ id: 'err', ts: 1000, status: '429 限流', output: 1000, ttftMs: 1000, durMs: 5000 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'zero-out', ts: 1000, output: 0, ttftMs: 1000, durMs: 5000 })), null)
  assert.equal(calcEventSpeed(mkEv({ id: 'zero-dur', ts: 1000, output: 500, ttftMs: 0, durMs: 0 })), null)

  const errEv = mkEv({ id: 'a1', ts: 1000, status: '429 限流', durMs: 125_000, input: 150_000, cached: 60_000 })
  assert.deepEqual(detectAnomalies(errEv, 0.8, true), ['429 限流', '高费用', '超慢', '>200k 高价档'])
  assert.deepEqual(detectAnomalies(errEv, 0.8, false), ['429 限流', '高费用', '超慢'])
})

test('short tool-call bursts after long thinking do not drag down p50Speed in stats or query views', () => {
  const now = new Date('2026-12-14T16:00:00+08:00').getTime()
  const t0 = startOfLocalDay(now)
  const mixed: UsageEvent[] = [
    // 5 short Antigravity tool calls: thinking 8-16s, burst 10-458ms (previously 15-54 tok/s)
    mkEv({ id: 'tool-1', ts: t0 + HOUR_MS, source: 'antigravity', model: 'gemini-4-neon', output: 150, ttftMs: 9990, durMs: 10_000 }),
    mkEv({ id: 'tool-2', ts: t0 + HOUR_MS + 1000, source: 'antigravity', model: 'gemini-4-neon', output: 240, ttftMs: 11_800, durMs: 12_000 }),
    mkEv({ id: 'tool-3', ts: t0 + HOUR_MS + 2000, source: 'antigravity', model: 'gemini-4-neon', output: 380, ttftMs: 15_542, durMs: 16_000 }),
    mkEv({ id: 'tool-4', ts: t0 + HOUR_MS + 3000, source: 'antigravity', model: 'gemini-4-neon', output: 280, ttftMs: 8100, durMs: 8400 }),
    mkEv({ id: 'tool-5', ts: t0 + HOUR_MS + 4000, source: 'antigravity', model: 'gemini-4-neon', output: 420, ttftMs: 13_600, durMs: 14_000 }),
    // 4 real long generations: 170, 210, 280, 333 tok/s
    mkEv({ id: 'gen-1', ts: t0 + HOUR_MS + 5000, source: 'antigravity', model: 'gemini-4-neon', output: 1700, ttftMs: 3000, durMs: 13_000 }),
    mkEv({ id: 'gen-2', ts: t0 + HOUR_MS + 6000, source: 'antigravity', model: 'gemini-4-neon', output: 2100, ttftMs: 2500, durMs: 12_500 }),
    mkEv({ id: 'gen-3', ts: t0 + HOUR_MS + 7000, source: 'antigravity', model: 'gemini-4-neon', output: 2800, ttftMs: 2000, durMs: 12_000 }),
    mkEv({ id: 'gen-4', ts: t0 + HOUR_MS + 8000, source: 'antigravity', model: 'gemini-4-neon', output: 3330, ttftMs: 2000, durMs: 12_000 })
  ]

  const stats = computeSpeedStats(mixed)
  // Sorted valid speeds: [170, 210, 280, 333] => median index 2 => 280 tok/s
  assert.equal(stats.p50Speed, 280)
  assert.ok(stats.p50TtftMs !== null && stats.p50DurMs !== null)

  const out = executeQuery(
    mixed,
    { range: 'today', metric: 'speed', groupBy: 'model', tab: 'model' },
    DEFAULT_CONFIG,
    undefined,
    0,
    now,
    undefined,
    now
  )
  assert.equal(out.speed.p50Speed, 280)
  assert.equal(out.breakdown[0].p50Speed, 280)
  for (let i = 1; i <= 5; i++) {
    assert.equal(out.live.rows.find((r) => r.id === `tool-${i}`)?.speed, null)
  }
  assert.equal(out.live.rows.find((r) => r.id === 'gen-1')?.speed, 170)
  assert.equal(out.live.rows.find((r) => r.id === 'gen-4')?.speed, 333)
})

test('executeQuery computes delta, hourly buckets, project branch breakdown, heatmap, models, and CSV', () => {
  const now = new Date('2026-11-26T14:00:00+08:00').getTime()
  const t0 = startOfLocalDay(now)
  const evs: UsageEvent[] = [
    mkEv({ id: 'y1', ts: t0 - HOUR_MS * 20, source: 'claude', model: 'claude-opus-5-5', input: 1000, cached: 9000, output: 200 }),
    mkEv({ id: 't1', ts: t0 + HOUR_MS * 2, source: 'claude', model: 'claude-opus-5-5', project: 'city', branch: '847-imei', input: 2000, cached: 18000, output: 400 }),
    mkEv({ id: 't2', ts: t0 + HOUR_MS * 3, source: 'codex', model: 'gpt-5.1-codex', project: 'plugin-usage', branch: 'main', input: 3000, cached: 7000, output: 600, reasoning: 150 })
  ]

  const out = executeQuery(evs, { range: 'today', metric: 'tokens', groupBy: 'source', tab: 'project' }, DEFAULT_CONFIG, undefined, 0, now, (id) => id === 't2', now)
  assert.equal(out.summary.requests, 2)
  assert.equal(out.summary.tokens, 20400 + 10600)
  assert.equal(out.prevSummary.requests, 1)
  assert.equal(out.trend.stepMs, HOUR_MS)
  assert.equal(out.breakdown.length, 2)
  assert.equal(out.breakdown[0].name, 'city')
  assert.equal(out.breakdown[0].branch, '847-imei')
  assert.equal(out.heatmap.days.length, 26 * 7)
  assert.equal(out.live.rows[0].id, 't2')
  assert.equal(out.live.rows[0].isNew, true)

  const models = listModelOptions(evs, { range: 'today', metric: 'tokens' }, DEFAULT_CONFIG, undefined, now)
  assert.equal(models.length, 2)
  assert.equal(models[0].model, 'claude-opus-5-5')

  const exp = buildCsv(evs, { range: 'today' }, DEFAULT_CONFIG, undefined, now)
  assert.equal(exp.count, 2)
  assert.ok(exp.csv.includes('time,source,model,project,branch,session,input,cached_input,cache_write,output,reasoning,cost_usd'))

  const spOut = executeQuery(
    evs.map((e) => ({ ...e, cwd: `/Users/demo/orca/workspaces/${e.project}/${e.branch || 'main'}` })),
    { range: 'today', metric: 'speed', groupBy: 'source', tab: 'session' },
    DEFAULT_CONFIG,
    undefined,
    0,
    now,
    undefined,
    now
  )
  assert.equal(spOut.trend.mode, 'line')
  assert.ok(spOut.breakdown[0].value > 0)
  assert.ok(spOut.breakdown[0].cwd?.includes('/orca/workspaces/'))

  // Month preset + previous month same-span delta + current workspace isolation
  const lastMonthEv = mkEv({
    id: 'm-prev',
    ts: new Date('2026-10-10T10:00:00+08:00').getTime(),
    cwd: '/Users/demo/orca/workspaces/city/847-imei',
    project: 'city',
    branch: '847-imei',
    input: 5000,
    cached: 0,
    output: 500
  })
  const curMonthEvs = [
    lastMonthEv,
    ...evs.map((e) => ({ ...e, cwd: `/Users/demo/orca/workspaces/${e.project}/${e.branch || 'main'}` }))
  ]
  const monthScoped = executeQuery(
    curMonthEvs,
    { range: 'month', onlyCurrentWorkspace: true, metric: 'tokens', groupBy: 'model', tab: 'session' },
    DEFAULT_CONFIG,
    undefined,
    0,
    now,
    undefined,
    now,
    { path: '/Users/demo/orca/workspaces/city/847-imei', project: 'city', branch: '847-imei', label: 'city/847-imei' }
  )
  assert.equal(monthScoped.summary.requests, 1)
  assert.equal(monthScoped.prevSummary.requests, 1)
  assert.equal(monthScoped.activeWorkspace?.label, 'city/847-imei')
  assert.ok(out.summary.inputCost >= 0 && out.summary.outputCost >= 0 && out.summary.reasoning === 150)
  assert.ok(out.heatmap.streak >= 1 && out.heatmap.bestDay !== null)

  // Project & session drill-down + live search/sort + configurable anomaly thresholds
  const drilled = executeQuery(
    evs,
    { range: 'today', projectFilter: { project: 'city', branch: '847-imei' }, metric: 'tokens', groupBy: 'model', tab: 'session' },
    DEFAULT_CONFIG,
    undefined,
    0,
    now,
    undefined,
    now
  )
  assert.equal(drilled.summary.requests, 1)
  assert.equal(drilled.breakdown[0].session, 'sess-1')

  const liveFiltered = executeQuery(
    evs,
    { range: 'today', liveSearch: 'codex', liveSort: 'ctx', metric: 'tokens', groupBy: 'model', tab: 'model' },
    { ...DEFAULT_CONFIG, anomCostUsd: 0.001, anomDurSec: 5 },
    undefined,
    0,
    now,
    undefined,
    now
  )
  assert.equal(liveFiltered.live.total, 1)
  assert.equal(liveFiltered.live.rows[0].id, 't2')
  assert.ok(liveFiltered.live.rows[0].anomalies.includes('超慢'))
})
