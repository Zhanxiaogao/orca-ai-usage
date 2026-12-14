import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { antigravityAdapter } from './adapters/antigravity.ts'
import { codexAdapter } from './adapters/codex.ts'
import { ANTIGRAVITY_TIMING_SCHEMA_VERSION, defaultPluginCacheDir } from './store.ts'
import activate, { deactivate } from './worker.ts'
import { defaultOrcaAppDataDir } from './worktree.ts'

test('worker scans incremental logs, updates statusBar, persists config, and exports CSV without refusals', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-worker-'))
  const claudeDir = path.join(tmpHome, '.claude', 'projects', 'demo')
  fs.mkdirSync(claudeDir, { recursive: true })
  const logFile = path.join(claudeDir, 'sess1.jsonl')
  const dayStart = new Date()
  dayStart.setHours(0, 0, 1, 0)
  const baseTs = Math.max(dayStart.getTime(), Date.now() - 10_000)

  fs.writeFileSync(
    logFile,
    [
      JSON.stringify({ type: 'api-request', id: 'req_1', timestamp: new Date(baseTs).toISOString() }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-alpha',
        requestId: 'req_1',
        cwd: '/Users/demo/orca/projects/plugin-usage',
        timestamp: new Date(baseTs + 1000).toISOString(),
        message: {
          id: 'msg_001',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0, output_tokens: 50 }
        }
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-alpha',
        requestId: 'req_1',
        cwd: '/Users/demo/orca/projects/plugin-usage',
        timestamp: new Date(baseTs + 3000).toISOString(),
        message: {
          id: 'msg_001',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0, output_tokens: 200 }
        }
      })
    ].join('\n') + '\n'
  )

  let agyRunning = true
  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-plugin-usage',
        branch: 'main',
        displayName: 'plugin-usage',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-plugin-usage',
            kind: 'worktree',
            name: 'plugin-usage',
            project: 'plugin-usage',
            path: '/Users/demo/orca/projects/plugin-usage',
            branch: 'main',
            hostId: 'local',
            status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: Date.now() }
          }
        ],
        truncated: false
      },
      'agent.listSessions': () => ({
        sessions: [
          {
            sessionId: 'conv-ctx-test',
            agent: 'antigravity',
            title: '实现上下文水位预警',
            workspaceId: 'ws-plugin-usage',
            hostId: 'local',
            branch: 'main',
            createdAt: Date.now() - 1000,
            updatedAt: Date.now(),
            messageCount: 2,
            totalTokens: 420_000,
            running: agyRunning
          },
          {
            sessionId: 'sess-alpha',
            agent: 'claude',
            title: 'alpha',
            workspaceId: 'ws-plugin-usage',
            hostId: 'local',
            branch: 'main',
            createdAt: Date.now() - 1000,
            updatedAt: Date.now(),
            messageCount: 2,
            totalTokens: 6800,
            running: true
          }
        ],
        truncated: false
      }),
      'agents.list': () => ({
        agents: [
          ...(agyRunning
            ? [{ terminalId: 'term-agy-1', title: 'agy', agent: 'antigravity', state: 'waiting' as const, stateStartedAt: Date.now(), sessionId: 'conv-ctx-test' }]
            : []),
          { terminalId: 'term-claude-1', title: 'claude', agent: 'claude', state: 'working' as const, stateStartedAt: Date.now(), sessionId: 'sess-alpha' }
        ]
      }),
      'terminal.focus': { focused: true },
      'workspace.open': { opened: true }
    }
  })
  const mod = {
    default: (orca: Parameters<typeof activate>[0]) =>
      activate(orca, { homeDir: tmpHome, disableNetworkSync: true, disableAutoBoot: true, disableExternalCli: true }),
    deactivate
  }
  const worker = await mountWorker(mod, { host })
  try {
    const ref1 = await worker.request('usage.refresh')
    assert.equal(ref1.added, 1)

    const q1 = await worker.request('usage.query', {
      range: 'month',
      onlyCurrentWorkspace: true,
      metric: 'tokens',
      groupBy: 'source',
      tab: 'model'
    })
    assert.equal(q1.summary.requests, 1)
    assert.equal(q1.summary.tokens, 5200)
    assert.equal(q1.activeWorkspace?.label, 'plugin-usage')

    fs.appendFileSync(
      logFile,
      [
        JSON.stringify({ type: 'api-request', id: 'req_2', timestamp: new Date(baseTs + 4000).toISOString() }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-alpha',
          requestId: 'req_2',
          cwd: '/Users/demo/orca/projects/plugin-usage',
          timestamp: new Date(baseTs + 6000).toISOString(),
          message: {
            id: 'msg_002',
            model: 'claude-opus-5-5',
            usage: { input_tokens: 500, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 100 }
          }
        })
      ].join('\n') + '\n'
    )

    const ref2 = await worker.request('usage.refresh')
    assert.equal(ref2.added, 1)

    const snap = await worker.request('usage.config.set', {
      currency: 'CNY',
      usdToCny: 7.3,
      statusBar: 'both',
      defaultView: 'live',
      refreshSec: 45,
      dailyBudgetUsd: 20,
      monthlyBudgetUsd: 300,
      monthlySubUsd: 200,
      anomCostUsd: 1.2,
      anomDurSec: 90
    })
    assert.equal(snap.config.currency, 'CNY')
    assert.equal(snap.config.defaultView, 'live')
    assert.equal(snap.config.refreshSec, 45)
    assert.equal(snap.config.dailyBudgetUsd, 20)
    assert.equal(snap.config.monthlySubUsd, 200)
    assert.equal(snap.config.anomDurSec, 90)

    const csvOut = await worker.request('usage.export', { range: 'today' })
    assert.equal(csvOut.count, 2)
    assert.ok(csvOut.csv.includes('claude-opus-5-5'))

    const sbCalls = host.callsOf('statusBar.update') as {
      id: string
      text?: string
      tone?: string
      tooltip?: string
      visible?: boolean
    }[]
    const todayCalls = sbCalls.filter((c) => c.id === 'today')
    const alertCalls = sbCalls.filter((c) => c.id === 'context-alert')
    assert.ok(todayCalls.length >= 1)
    assert.equal(alertCalls[alertCalls.length - 1]?.visible, false)

    const lastSb = todayCalls[todayCalls.length - 1]
    assert.ok(lastSb.text && !lastSb.text.includes('今日') && lastSb.text.length <= 64)
    // msg_002 is a single-chunk response (win=0, out=100 < 1000) so it does not drag recentAvg below msg_001's 100 tok/s
    assert.ok(lastSb.text?.includes('¥') && lastSb.text?.endsWith('· 100 tok/s'))
    assert.ok(lastSb.tooltip && !lastSb.tooltip.includes('\n') && lastSb.tooltip.length <= 256)
    assert.ok(lastSb.tooltip?.includes('in 1.5K · out 300'))
    assert.ok(lastSb.tooltip?.includes('cache 77% · read 5.0K'))
    assert.ok(!lastSb.tooltip?.includes('省') && !lastSb.tooltip?.includes('中位') && !lastSb.tooltip?.includes('首字'))
    assert.ok(lastSb.tooltip?.includes('100 tok/s'))
    assert.ok(lastSb.tooltip?.includes('ctx 1.5k'))

    const qSpeed = await worker.request('usage.query', { range: 'today', metric: 'speed', groupBy: 'source', tab: 'model' })
    assert.equal(qSpeed.speed.p50Speed, 100)
    assert.equal(qSpeed.live.rows.find((r) => r.id.includes('msg_001'))?.speed, 100)
    assert.equal(qSpeed.live.rows.find((r) => r.id.includes('msg_002'))?.speed, null)

    // Active Antigravity transcript.jsonl hits warning (420k), then danger after threshold change
    const agyLogDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'conv-ctx-test', '.system_generated', 'logs')
    fs.mkdirSync(agyLogDir, { recursive: true })
    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: new Date().toISOString(),
          content: 'Active Workspaces:\n- /Users/demo/orca/projects/plugin-usage\n<USER_REQUEST>\n实现上下文水位预警\n</USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-carbon-high',
          input_tokens: 120_000,
          cache_read_tokens: 300_000,
          output_tokens: 1200,
          created_at: new Date().toISOString()
        })
      ].join('\n') + '\n'
    )

    await worker.request('usage.refresh')
    const warnAlert = (host.callsOf('statusBar.update') as typeof sbCalls).filter((c) => c.id === 'context-alert').pop()
    assert.equal(warnAlert?.visible, true)
    assert.equal(warnAlert?.tone, 'warning')
    assert.equal(warnAlert?.text, 'ctx 420k')
    assert.ok(warnAlert?.tooltip?.includes('plugin-usage 420k (42%/1M)'))

    await worker.request('usage.config.set', { contextWarnK: 300, contextDangerK: 400 })
    const dangerAlert = (host.callsOf('statusBar.update') as typeof sbCalls).filter((c) => c.id === 'context-alert').pop()
    assert.equal(dangerAlert?.visible, true)
    assert.equal(dangerAlert?.tone, 'danger')

    const qCtx = await worker.request('usage.query', { range: 'today', metric: 'tokens', groupBy: 'model', tab: 'session' })
    assert.equal(qCtx.contextWater?.level, 'danger')
    assert.ok((qCtx.contextWater?.active.length || 0) >= 1)
    assert.equal(qCtx.contextWater?.active[0]?.terminalId, 'term-agy-1')
    assert.equal(qCtx.breakdown.find((b) => b.session === 'sess-alpha')?.terminalId, 'term-claude-1')

    // Focusing a running session focuses its terminal directly
    const focusRes = await worker.request('usage.workspace.open', {
      session: 'sess-alpha',
      project: 'plugin-usage',
      branch: 'main'
    })
    assert.equal(focusRes.ok, true)
    assert.equal(focusRes.focusedTerminal, true)

    // Closing the high-context session clears the bottom context-alert immediately
    agyRunning = false
    await worker.request('usage.refresh')
    const clearedAlert = (host.callsOf('statusBar.update') as typeof sbCalls).filter((c) => c.id === 'context-alert').pop()
    assert.equal(clearedAlert?.visible, false)

    await worker.request('usage.config.set', { statusBar: 'tokens' })
    const tokSb = (host.callsOf('statusBar.update') as typeof sbCalls).filter((c) => c.id === 'today').pop()
    assert.ok(tokSb?.text?.includes('tok/s'))

    const openRes = await worker.request('usage.workspace.open', {
      cwd: '/Users/demo/orca/projects/plugin-usage/src',
      project: 'plugin-usage',
      branch: 'main'
    })
    assert.equal(openRes.ok, true)
    assert.equal(openRes.workspaceName, 'plugin-usage (main)')
    await worker.command('ai-usage.openPanel')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('disabled sources persist across restart, strictly skip FS scanning, and re-enabling restores old + new data', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-persist-'))
  const dayStart = new Date()
  dayStart.setHours(0, 0, 1, 0)
  const baseTs = Math.max(dayStart.getTime(), Date.now() - 20_000)

  const claudeDir = path.join(tmpHome, '.claude', 'projects', 'demo')
  fs.mkdirSync(claudeDir, { recursive: true })
  fs.writeFileSync(
    path.join(claudeDir, 'c1.jsonl'),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-claude-1',
      requestId: 'req-c1',
      cwd: '/Users/demo/orca/projects/plugin-usage',
      timestamp: new Date(baseTs).toISOString(),
      message: {
        id: 'msg_c1',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0, output_tokens: 100 }
      }
    }) + '\n'
  )

  const codexDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12')
  fs.mkdirSync(codexDir, { recursive: true })
  const codexFile = path.join(codexDir, 'rollout-2026-12-02-01a11a5d-f9fe-7481-ab56-a4e601ad400d.jsonl')
  fs.writeFileSync(
    codexFile,
    [
      JSON.stringify({
        timestamp: new Date(baseTs + 1000).toISOString(),
        type: 'session_meta',
        payload: { session_id: '01a11a5d-f9fe-7481-ab56-a4e601ad400d', cwd: '/Users/demo/orca/projects/plugin-usage' }
      }),
      JSON.stringify({
        timestamp: new Date(baseTs + 1500).toISOString(),
        type: 'turn_context',
        payload: { model: 'gpt-5.1-codex', cwd: '/Users/demo/orca/projects/plugin-usage' }
      }),
      JSON.stringify({
        timestamp: new Date(baseTs + 2500).toISOString(),
        type: 'token_usage_record',
        payload: {
          response_id: 'resp_1',
          usage: { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 200 },
          thread_token_usage: { total_tokens: 5200 }
        }
      })
    ].join('\n') + '\n'
  )

  const agyLogDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'conv-agy-1', '.system_generated', 'logs')
  fs.mkdirSync(agyLogDir, { recursive: true })
  fs.writeFileSync(
    path.join(agyLogDir, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-high',
      input_tokens: 150_000,
      cache_read_tokens: 300_000,
      output_tokens: 500,
      created_at: new Date().toISOString()
    }) + '\n'
  )

  const origCodexDiscover = codexAdapter.discoverFiles
  const origAgyDiscover = antigravityAdapter.discoverFiles
  let codexDiscoverCalls = 0
  let agyDiscoverCalls = 0
  codexAdapter.discoverFiles = (h) => {
    codexDiscoverCalls++
    return origCodexDiscover(h)
  }
  antigravityAdapter.discoverFiles = (h) => {
    agyDiscoverCalls++
    return origAgyDiscover(h)
  }

  const makeMod = () => ({
    default: (orca: Parameters<typeof activate>[0]) =>
      activate(orca, { homeDir: tmpHome, disableNetworkSync: true, disableAutoBoot: true, disableExternalCli: true }),
    deactivate
  })

  try {
    const host1 = mockHost()
    const w1 = await mountWorker(makeMod(), { host: host1 })
    try {
      await w1.request('usage.refresh')
      const qInit = await w1.request('usage.query', { range: 'today', metric: 'tokens', groupBy: 'source', tab: 'source' })
      assert.equal(qInit.summary.requests, 2)
      assert.equal(qInit.contextWater?.level, 'warning')

      // Disable codex & antigravity, keep only claude
      const snapDis = await w1.request('usage.config.set', { enabledSources: ['claude'], refreshSec: 120 })
      assert.deepEqual(snapDis.config.enabledSources, ['claude'])
      assert.equal(snapDis.config.refreshSec, 120)
      assert.equal(snapDis.sources.find((s) => s.id === 'codex')?.files, 0)
      assert.equal(snapDis.sources.find((s) => s.id === 'codex')?.events, 0)
      assert.equal(host1.data().settings.enableCodex, false)
      assert.equal(host1.data().settings.enableClaude, true)

      const qAfterDis = await w1.request('usage.query', { range: 'today', metric: 'tokens', groupBy: 'source', tab: 'source' })
      assert.equal(qAfterDis.summary.requests, 1)
      assert.equal(qAfterDis.contextWater?.level, 'normal')
      assert.ok(qAfterDis.contextWater?.active.every((s) => s.source === 'claude'))
      const lastAlert = (host1.callsOf('statusBar.update') as { id: string; visible?: boolean }[])
        .filter((c) => c.id === 'context-alert')
        .pop()
      assert.equal(lastAlert?.visible, false)
    } finally {
      await w1.deactivate()
    }

    // While codex is disabled, append a new turn to codex log
    fs.appendFileSync(
      codexFile,
      JSON.stringify({
        timestamp: new Date(baseTs + 5000).toISOString(),
        type: 'token_usage_record',
        payload: {
          response_id: 'resp_2',
          usage: { input_tokens: 3000, cached_input_tokens: 500, output_tokens: 150 },
          thread_token_usage: { total_tokens: 8350 }
        }
      }) + '\n'
    )

    // Restart worker with a fresh mockHost (even with default manifest settings enableCodex=true)
    codexDiscoverCalls = 0
    agyDiscoverCalls = 0
    const host2 = mockHost({
      settings: { enableClaude: true, enableCodex: true, enableAntigravity: true, enableGemini: true, refreshSec: 60 }
    })
    const w2 = await mountWorker(makeMod(), { host: host2 })
    try {
      const snapBoot = await w2.request('usage.config.get')
      assert.deepEqual(snapBoot.config.enabledSources, ['claude'])
      assert.equal(snapBoot.config.refreshSec, 120)
      assert.equal(codexDiscoverCalls, 0)
      assert.equal(agyDiscoverCalls, 0)

      await w2.request('usage.refresh')
      assert.equal(codexDiscoverCalls, 0)
      assert.equal(agyDiscoverCalls, 0)

      const qStillDisabled = await w2.request('usage.query', { range: 'today', metric: 'tokens', groupBy: 'source', tab: 'source' })
      assert.equal(qStillDisabled.summary.requests, 1)
      assert.equal(qStillDisabled.contextWater?.level, 'normal')
      assert.ok(qStillDisabled.contextWater?.active.every((s) => s.source === 'claude'))

      // Re-enable codex -> restores cached shard + incrementally scans the newly appended turn immediately
      const snapRe = await w2.request('usage.config.set', { enabledSources: ['claude', 'codex'] })
      assert.deepEqual(snapRe.config.enabledSources, ['claude', 'codex'])
      assert.ok(codexDiscoverCalls >= 1)
      assert.equal(agyDiscoverCalls, 0)
      assert.equal(snapRe.sources.find((s) => s.id === 'codex')?.events, 2)

      const qRestored = await w2.request('usage.query', { range: 'today', metric: 'tokens', groupBy: 'source', tab: 'source' })
      assert.equal(qRestored.summary.requests, 3)

      // Edge case: disable codex, delete its shard while stale cursor remains, then re-enable -> recovers cleanly
      await w2.request('usage.config.set', { enabledSources: ['claude'] })
      fs.rmSync(path.join(defaultPluginCacheDir(tmpHome), 'events-codex-v1.json'), { force: true })
      const snapRecovered = await w2.request('usage.config.set', { enabledSources: ['claude', 'codex'] })
      assert.equal(snapRecovered.sources.find((s) => s.id === 'codex')?.events, 2)

      // Edge case: disabling ALL sources persists safely without resetting to defaults or crashing
      const snapEmpty = await w2.request('usage.config.set', { enabledSources: [] })
      assert.deepEqual(snapEmpty.config.enabledSources, [])
      codexDiscoverCalls = 0
      agyDiscoverCalls = 0
      await w2.request('usage.refresh')
      assert.equal(codexDiscoverCalls, 0)
      assert.equal(agyDiscoverCalls, 0)
      const qEmpty = await w2.request('usage.query', { range: 'today', metric: 'tokens', groupBy: 'source', tab: 'source' })
      assert.equal(qEmpty.summary.requests, 0)
      assert.equal(qEmpty.summary.tokens, 0)
      const csvEmpty = await w2.request('usage.export', { range: 'today' })
      assert.equal(csvEmpty.count, 0)
    } finally {
      await w2.deactivate()
    }

    // Restart with all sources disabled -> remains empty (does NOT reset to all 4)
    const w3 = await mountWorker(makeMod(), { host: mockHost() })
    try {
      const snapEmptyBoot = await w3.request('usage.config.get')
      assert.deepEqual(snapEmptyBoot.config.enabledSources, [])
      assert.equal(codexDiscoverCalls, 0)
      assert.equal(agyDiscoverCalls, 0)
      assert.deepEqual(w3.refusals, [])
    } finally {
      await w3.deactivate()
    }
  } finally {
    codexAdapter.discoverFiles = origCodexDiscover
    antigravityAdapter.discoverFiles = origAgyDiscover
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('agent.status.changed throttles redundant refreshes while still clearing closed context alerts', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-throttle-'))
  const agyLogDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', 'conv-hot-1', '.system_generated', 'logs')
  fs.mkdirSync(agyLogDir, { recursive: true })
  fs.writeFileSync(
    path.join(agyLogDir, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-high',
      input_tokens: 150_000,
      cache_read_tokens: 300_000,
      output_tokens: 500,
      created_at: new Date().toISOString()
    }) + '\n'
  )

  let agyRunning = true
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'demo',
            project: 'demo',
            path: '/Users/demo/project',
            branch: 'main',
            hostId: 'local',
            status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: Date.now() }
          }
        ],
        truncated: false
      },
      'agent.listSessions': () => ({
        sessions: [
          {
            sessionId: 'conv-hot-1',
            agent: 'antigravity',
            title: 'hot session',
            workspaceId: 'ws-1',
            hostId: 'local',
            branch: 'main',
            createdAt: Date.now() - 1000,
            updatedAt: Date.now(),
            messageCount: 2,
            totalTokens: 450_000,
            running: agyRunning
          }
        ],
        truncated: false
      }),
      'agents.list': () => ({
        agents: agyRunning
          ? [{ terminalId: 'term-1', title: 'agy', agent: 'antigravity', state: 'working' as const, stateStartedAt: Date.now(), sessionId: 'conv-hot-1' }]
          : []
      })
    }
  })

  const worker = await mountWorker(
    {
      default: (orca: Parameters<typeof activate>[0]) =>
        activate(orca, {
          homeDir: tmpHome,
          disableNetworkSync: true,
          disableAutoBoot: true,
          disableExternalCli: true,
          eventDebounceMs: 25,
          eventMinIntervalMs: 50
        }),
      deactivate
    },
    { host }
  )

  try {
    await worker.request('usage.config.get')
    const postsBefore = worker.posts.length
    const sbCallsBefore = host.callsOf('statusBar.update').length

    // Burst of agent.status.changed while same session stays running & context unchanged -> no duplicate statusBar IPC or panel push
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      state: 'working',
      receivedAt: Date.now(),
      sessionId: 'conv-hot-1'
    })
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      state: 'waiting',
      receivedAt: Date.now(),
      sessionId: 'conv-hot-1'
    })
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(worker.posts.length, postsBefore)
    assert.equal(host.callsOf('statusBar.update').length, sbCallsBefore)

    // Session closes -> context-alert clears immediately AND panel gets notified
    agyRunning = false
    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-1',
      paneKey: 'pane-1',
      terminalId: 'term-1',
      state: 'done',
      receivedAt: Date.now(),
      sessionId: 'conv-hot-1'
    })
    await new Promise((r) => setTimeout(r, 90))
    const lastAlert = (host.callsOf('statusBar.update') as { id: string; visible?: boolean }[])
      .filter((c) => c.id === 'context-alert')
      .pop()
    assert.equal(lastAlert?.visible, false)
    assert.equal(worker.posts.length, postsBefore + 1)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('legacy events-v1.json migrates to per-source shards and keeps disabled source out of memory until re-enabled', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-migrate-'))
  const cacheDir = defaultPluginCacheDir(tmpHome)
  fs.mkdirSync(cacheDir, { recursive: true })
  const now = Date.now()
  fs.writeFileSync(
    path.join(cacheDir, 'config-v1.json'),
    JSON.stringify({ enabledSources: ['claude'], refreshSec: 90 })
  )
  fs.writeFileSync(
    path.join(cacheDir, 'events-v1.json'),
    JSON.stringify({
      updatedAt: now,
      events: [
        {
          id: 'claude:s1:m1',
          ts: now - 2000,
          source: 'claude',
          model: 'claude-opus-5-5',
          project: 'demo',
          session: 's1',
          input: 100,
          cached: 0,
          cacheWrite: 0,
          output: 50,
          reasoning: 0,
          status: 'ok'
        },
        {
          id: 'codex:s2:m2',
          ts: now - 1000,
          source: 'codex',
          model: 'gpt-5.1-codex',
          project: 'demo',
          session: 's2',
          input: 200,
          cached: 0,
          cacheWrite: 0,
          output: 80,
          reasoning: 0,
          status: 'ok'
        }
      ]
    })
  )

  const worker = await mountWorker(
    {
      default: (orca: Parameters<typeof activate>[0]) =>
        activate(orca, { homeDir: tmpHome, disableNetworkSync: true, disableAutoBoot: true, disableExternalCli: true }),
      deactivate
    },
    { host: mockHost() }
  )

  try {
    const q1 = await worker.request('usage.query', { range: 'today', metric: 'tokens', groupBy: 'source', tab: 'source' })
    assert.equal(q1.summary.requests, 1)
    assert.equal(q1.config.refreshSec, 90)
    assert.ok(fs.existsSync(path.join(cacheDir, 'events-codex-v1.json')))
    assert.ok(fs.existsSync(path.join(cacheDir, 'events-claude-v1.json')))

    // Re-enabling codex loads its migrated shard immediately
    await worker.request('usage.config.set', { enabledSources: ['claude', 'codex'] })
    const q2 = await worker.request('usage.query', { range: 'today', metric: 'tokens', groupBy: 'source', tab: 'source' })
    assert.equal(q2.summary.requests, 2)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('worker scans Orca agy-sessions for usage events and active context water with convId deduplication', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-agysess-'))
  const convId = 'conv-agy-isolated-01'
  const nowIso = new Date().toISOString()

  // Stale smaller copy under legacy ~/.gemini/antigravity-cli/brain
  const legacyLogs = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
  fs.mkdirSync(legacyLogs, { recursive: true })
  fs.writeFileSync(
    path.join(legacyLogs, 'transcript_full.jsonl'),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 9000,
      output_tokens: 100,
      created_at: nowIso
    }) + '\n'
  )
  fs.writeFileSync(
    path.join(legacyLogs, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 50_000,
      cache_read_tokens: 50_000,
      output_tokens: 100,
      created_at: nowIso
    }) + '\n'
  )

  // Newer larger active copy under Orca agy-sessions/<hash>/brain
  const agyLogs = path.join(
    defaultOrcaAppDataDir(tmpHome),
    'agy-sessions',
    'cd4e52abc22c4c2b186c883d3b1d2e69',
    'brain',
    convId,
    '.system_generated',
    'logs'
  )
  fs.mkdirSync(agyLogs, { recursive: true })
  const headerLine = JSON.stringify({
    step_index: 0,
    type: 'USER_INPUT',
    created_at: nowIso,
    content: 'Active Workspaces:\n- /Users/demo/orca/workspaces/plugin-usage/seabiscuit\n<USER_REQUEST>\n排查数据未更新\n</USER_REQUEST>'
  })
  const step1Line = JSON.stringify({
    step_index: 1,
    type: 'PLANNER_RESPONSE',
    model: 'gemini-4-neon-high',
    input_tokens: 1000,
    cache_read_tokens: 9000,
    output_tokens: 100,
    created_at: nowIso
  })
  const step2Line = JSON.stringify({
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    model: 'gemini-4-neon-high',
    input_tokens: 150_000,
    cache_read_tokens: 300_000,
    output_tokens: 800,
    created_at: nowIso
  })
  fs.writeFileSync(path.join(agyLogs, 'transcript_full.jsonl'), [headerLine, step1Line, step2Line].join('\n') + '\n')
  fs.writeFileSync(path.join(agyLogs, 'transcript.jsonl'), [headerLine, step1Line, step2Line].join('\n') + '\n')

  const host = mockHost()
  const worker = await mountWorker(
    {
      default: (orca: Parameters<typeof activate>[0]) =>
        activate(orca, { homeDir: tmpHome, disableNetworkSync: true, disableAutoBoot: true, disableExternalCli: true }),
      deactivate
    },
    { host }
  )

  try {
    const ref = await worker.request('usage.refresh')
    assert.equal(ref.added, 2)

    const q = await worker.request('usage.query', {
      range: 'today',
      metric: 'tokens',
      groupBy: 'source',
      tab: 'project'
    })
    assert.equal(q.summary.requests, 2)
    assert.equal(q.summary.tokens, 1000 + 9000 + 100 + 150_000 + 300_000 + 800)
    assert.equal(q.contextWater?.level, 'warning')
    assert.equal(q.contextWater?.active.length, 1)
    assert.equal(q.contextWater?.active[0]?.contextTokens, 450_000)
    assert.equal(q.contextWater?.active[0]?.project, 'plugin-usage')

    const alert = (host.callsOf('statusBar.update') as { id: string; visible?: boolean; tone?: string; text?: string }[])
      .filter((c) => c.id === 'context-alert')
      .pop()
    assert.equal(alert?.visible, true)
    assert.equal(alert?.tone, 'warning')
    assert.equal(alert?.text, 'ctx 450k')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

function encodeVarint(value: number): number[] {
  const bytes: number[] = []
  let v = BigInt(value)
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  bytes.push(Number(v))
  return bytes
}

function encodeTimestampField(fieldNum: number, ms: number): Buffer {
  const sec = Math.floor(ms / 1000)
  const nanos = (ms % 1000) * 1_000_000
  const inner = Buffer.from([
    ...encodeVarint((1 << 3) | 0),
    ...encodeVarint(sec),
    ...encodeVarint((2 << 3) | 0),
    ...encodeVarint(nanos)
  ])
  return Buffer.concat([Buffer.from([...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(inner.length)]), inner])
}

function writeAgyStepDb(
  dbPath: string,
  steps: { idx: number; startMs: number; firstMs?: number; endMs?: number }[]
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const req = createRequire(import.meta.url)
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)')
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB)')
    const stmt = db.prepare('INSERT OR REPLACE INTO steps (idx, metadata) VALUES (?, ?)')
    for (const s of steps) {
      const parts: Buffer[] = [encodeTimestampField(1, s.startMs)]
      if (s.firstMs != null) parts.push(encodeTimestampField(6, s.firstMs))
      if (s.endMs != null) parts.push(encodeTimestampField(7, s.endMs))
      stmt.run(s.idx, Buffer.concat(parts))
    }
  } finally {
    db.close()
  }
}

test('worker backfills Antigravity ttftMs and durMs after DB flushes without producing fake slow anomalies', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-backfill-'))
  const convId = 'conv-late-wal-01'
  const agyRoot = path.join(defaultOrcaAppDataDir(tmpHome), 'agy-sessions', 'sess-backfill-01')
  const logsDir = path.join(agyRoot, 'brain', convId, '.system_generated', 'logs')
  fs.mkdirSync(logsDir, { recursive: true })

  const now = Date.now()
  const t1 = now - 320_000
  const t2 = t1 + 295_000 // 295s idle gap before next reply
  fs.writeFileSync(
    path.join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t1).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 1500,
        cache_read_tokens: 8000,
        output_tokens: 300
      }),
      JSON.stringify({
        step_index: 2,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(t1 + 1000).toISOString()
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t2).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 2000,
        cache_read_tokens: 12_000,
        output_tokens: 600
      })
    ].join('\n') + '\n'
  )

  const worker = await mountWorker(
    {
      default: (orca: Parameters<typeof activate>[0]) =>
        activate(orca, { homeDir: tmpHome, disableNetworkSync: true, disableAutoBoot: true, disableExternalCli: true }),
      deactivate
    },
    { host: mockHost() }
  )

  try {
    // 1. Initial scan before DB flushes: no fake 295s duration, no "超慢" anomaly
    const ref1 = await worker.request('usage.refresh')
    assert.equal(ref1.added, 2)

    const q1 = await worker.request('usage.query', { range: '24h', metric: 'tokens', groupBy: 'source', tab: 'source' })
    const row3Before = q1.live.rows.find((r) => r.id === `antigravity:${convId}:3`)
    assert.ok(row3Before)
    assert.equal(row3Before.durMs, undefined)
    assert.equal(row3Before.ttftMs, undefined)
    assert.ok(!row3Before.anomalies.includes('超慢'))

    // 2. DB later flushes true timings while transcript_full.jsonl stays untouched
    const dbPath = path.join(agyRoot, 'conversations', `${convId}.db`)
    writeAgyStepDb(dbPath, [
      { idx: 1, startMs: t1, firstMs: t1 + 1200, endMs: t1 + 8500 },
      { idx: 3, startMs: t2, firstMs: t2 + 1400, endMs: t2 + 10_000 }
    ])

    const ref2 = await worker.request('usage.refresh')
    assert.equal(ref2.added, 0)

    const q2 = await worker.request('usage.query', { range: '24h', metric: 'tokens', groupBy: 'source', tab: 'source' })
    const row1After = q2.live.rows.find((r) => r.id === `antigravity:${convId}:1`)
    const row3After = q2.live.rows.find((r) => r.id === `antigravity:${convId}:3`)
    assert.equal(row1After?.ttftMs, 1200)
    assert.equal(row1After?.durMs, 8500)
    assert.equal(row3After?.ttftMs, 1400)
    assert.equal(row3After?.durMs, 10_000)
    assert.ok(!row3After?.anomalies.includes('超慢'))

    // Persisted shard contains the backfilled timings and schema version
    const shard = JSON.parse(fs.readFileSync(path.join(defaultPluginCacheDir(tmpHome), 'events-antigravity-v1.json'), 'utf8'))
    assert.equal(shard.timingSchemaVersion, ANTIGRAVITY_TIMING_SCHEMA_VERSION)
    assert.equal(shard.events.find((e: { id: string }) => e.id === `antigravity:${convId}:3`)?.durMs, 10_000)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('worker migrates legacy cached fake fallbackDur once without repeating full historical DB scans', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-legacy-dur-'))
  const cacheDir = defaultPluginCacheDir(tmpHome)
  fs.mkdirSync(cacheDir, { recursive: true })

  const now = Date.now()
  const oldTs = now - 48 * 3_600_000 // 48h ago (outside 24h incremental backfill window)
  const agyRoot = path.join(tmpHome, '.gemini', 'antigravity-cli')
  fs.mkdirSync(path.join(agyRoot, 'brain'), { recursive: true })

  // DB 1: has real timing (27.2s) to replace fake 123.7s
  writeAgyStepDb(path.join(agyRoot, 'conversations', 'conv-mig-truth.db'), [
    { idx: 1, startMs: oldTs, firstMs: oldTs + 1500, endMs: oldTs + 27_200 }
  ])
  // DB 2: exists, but step 1 has no endMs -> fake 295s must be cleared
  const noDurDbPath = path.join(agyRoot, 'conversations', 'conv-mig-nodur.db')
  writeAgyStepDb(noDurDbPath, [{ idx: 1, startMs: oldTs + 1000 }])
  // DB 3 (conv-mig-nodb): missing entirely -> fake 210s must be cleared

  // Write legacy v0.1.8 shard (no timingSchemaVersion)
  fs.writeFileSync(
    path.join(cacheDir, 'events-antigravity-v1.json'),
    JSON.stringify({
      updatedAt: oldTs + 5000,
      events: [
        {
          id: 'antigravity:conv-mig-truth:1',
          ts: oldTs,
          source: 'antigravity',
          model: 'gemini-4-neon',
          project: 'demo',
          session: 'conv-mig-tru',
          input: 1000,
          cached: 5000,
          cacheWrite: 0,
          output: 400,
          reasoning: 0,
          durMs: 123_700,
          status: 'ok'
        },
        {
          id: 'antigravity:conv-mig-nodur:1',
          ts: oldTs + 1000,
          source: 'antigravity',
          model: 'gemini-4-neon',
          project: 'demo',
          session: 'conv-mig-nod',
          input: 1000,
          cached: 5000,
          cacheWrite: 0,
          output: 400,
          reasoning: 0,
          durMs: 295_000,
          status: 'ok'
        },
        {
          id: 'antigravity:conv-mig-nodb:1',
          ts: oldTs + 2000,
          source: 'antigravity',
          model: 'gemini-4-neon',
          project: 'demo',
          session: 'conv-mig-nob',
          input: 1000,
          cached: 5000,
          cacheWrite: 0,
          output: 400,
          reasoning: 0,
          durMs: 210_000,
          status: 'ok'
        },
        {
          id: 'antigravity:conv-mig-good:1',
          ts: oldTs + 3000,
          source: 'antigravity',
          model: 'gemini-4-neon',
          project: 'demo',
          session: 'conv-mig-goo',
          input: 1000,
          cached: 5000,
          cacheWrite: 0,
          output: 400,
          reasoning: 0,
          ttftMs: 1100,
          durMs: 15_000,
          status: 'ok'
        }
      ]
    })
  )

  const makeMod = () => ({
    default: (orca: Parameters<typeof activate>[0]) =>
      activate(orca, { homeDir: tmpHome, disableNetworkSync: true, disableAutoBoot: true, disableExternalCli: true }),
    deactivate
  })

  try {
    const w1 = await mountWorker(makeMod(), { host: mockHost() })
    try {
      await w1.request('usage.refresh')
      const q1 = await w1.request('usage.query', { range: '7d', metric: 'tokens', groupBy: 'source', tab: 'source' })
      const byId = new Map(q1.live.rows.map((r) => [r.id, r]))

      assert.equal(byId.get('antigravity:conv-mig-truth:1')?.ttftMs, 1500)
      assert.equal(byId.get('antigravity:conv-mig-truth:1')?.durMs, 27_200)
      assert.ok(!byId.get('antigravity:conv-mig-truth:1')?.anomalies.includes('超慢'))

      assert.equal(byId.get('antigravity:conv-mig-nodur:1')?.durMs, undefined)
      assert.ok(!byId.get('antigravity:conv-mig-nodur:1')?.anomalies.includes('超慢'))

      assert.equal(byId.get('antigravity:conv-mig-nodb:1')?.durMs, undefined)
      assert.ok(!byId.get('antigravity:conv-mig-nodb:1')?.anomalies.includes('超慢'))

      assert.equal(byId.get('antigravity:conv-mig-good:1')?.ttftMs, 1100)
      assert.equal(byId.get('antigravity:conv-mig-good:1')?.durMs, 15_000)

      const shard = JSON.parse(fs.readFileSync(path.join(cacheDir, 'events-antigravity-v1.json'), 'utf8'))
      assert.equal(shard.timingSchemaVersion, ANTIGRAVITY_TIMING_SCHEMA_VERSION)

      // Modify the 48h-old DB after migration; subsequent refreshes must NOT rescan historical DBs outside 24h
      writeAgyStepDb(noDurDbPath, [
        { idx: 1, startMs: oldTs + 1000, firstMs: oldTs + 2000, endMs: oldTs + 99_999 }
      ])
      await w1.request('usage.refresh')
      const q2 = await w1.request('usage.query', { range: '7d', metric: 'tokens', groupBy: 'source', tab: 'source' })
      assert.equal(q2.live.rows.find((r) => r.id === 'antigravity:conv-mig-nodur:1')?.durMs, undefined)
    } finally {
      await w1.deactivate()
    }

    // Restart worker -> timingSchemaVersion=2 prevents repeating the full historical migration
    const w2 = await mountWorker(makeMod(), { host: mockHost() })
    try {
      await w2.request('usage.refresh')
      const q3 = await w2.request('usage.query', { range: '7d', metric: 'tokens', groupBy: 'source', tab: 'source' })
      assert.equal(q3.live.rows.find((r) => r.id === 'antigravity:conv-mig-nodur:1')?.durMs, undefined)
      assert.equal(q3.live.rows.find((r) => r.id === 'antigravity:conv-mig-truth:1')?.durMs, 27_200)
      assert.deepEqual(w2.refusals, [])
    } finally {
      await w2.deactivate()
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})
