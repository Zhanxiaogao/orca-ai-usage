import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import activate, { deactivate } from './worker.ts'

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
    assert.ok(lastSb.text?.includes('¥') && lastSb.text?.endsWith('· 75 tok/s'))
    assert.ok(lastSb.tooltip && !lastSb.tooltip.includes('\n') && lastSb.tooltip.length <= 256)
    assert.ok(lastSb.tooltip?.includes('in 1.5K · out 300'))
    assert.ok(lastSb.tooltip?.includes('cache 77% · read 5.0K'))
    assert.ok(!lastSb.tooltip?.includes('省') && !lastSb.tooltip?.includes('中位') && !lastSb.tooltip?.includes('首字'))
    assert.ok(lastSb.tooltip?.includes('100 tok/s'))
    assert.ok(lastSb.tooltip?.includes('ctx 1.5k'))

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
