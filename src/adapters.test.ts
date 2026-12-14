import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { antigravityAdapter, backfillAntigravityTimings, discoverAntigravityBrainDirs } from './adapters/antigravity.ts'
import { readAntigravityDb } from './adapters/antigravity-db.ts'
import { claudeAdapter } from './adapters/claude.ts'
import { codexAdapter, dedupeCodexSessionFiles } from './adapters/codex.ts'
import { geminiAdapter } from './adapters/gemini.ts'
import { normalizeModelName } from './adapters/types.ts'
import { createWorktreeResolver, defaultOrcaAppDataDir } from './worktree.ts'

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-test-'))
}

test('normalizeModelName strips channel prefix, effort suffix, and date suffix', () => {
  assert.equal(normalizeModelName('workbuddy/deepseek-v4.1-flash[1m]'), 'deepseek-v4.1-flash')
  assert.equal(normalizeModelName('claude-opus-5-5-medium'), 'claude-opus-5-5')
  assert.equal(normalizeModelName('claude-opus-4-5-20251101'), 'claude-opus-4-5')
  assert.equal(normalizeModelName('claude-opus-4-5-thinking'), 'claude-opus-4-5')
  assert.equal(normalizeModelName('pro20/gpt-6-astra'), 'gpt-6-astra')
  assert.equal(normalizeModelName('@cf/zai-org/glm-5.2'), 'glm-5.2')
  assert.equal(normalizeModelName('gemini-2.5-pro-1m'), 'gemini-2.5-pro')
})

test('claudeAdapter deduplicates streaming chunks and computes ttft/duration from api-request', () => {
  const dir = makeTmpDir()
  const histFile = path.join(dir, 'worktrees.json')
  fs.writeFileSync(
    histFile,
    JSON.stringify({
      schemaVersion: 1,
      worktrees: [['p1::/Users/demo/z_project/city_app', '847-feat-imei']]
    })
  )
  const resolveWorktree = createWorktreeResolver(histFile)
  const jsonl = [
    JSON.stringify({
      type: 'api-request',
      id: 'req-001',
      timestamp: '2026-10-22T03:43:32.000Z',
      params: { model: 'workbuddy/deepseek-v4.1-flash' }
    }),
    JSON.stringify({
      type: 'assistant',
      requestRef: 'req-001',
      requestedModel: 'workbuddy/deepseek-v4.1-flash[1m]',
      sessionId: 'a4f9198a-ef1b-44c4-bff3-6facf9687e2a',
      cwd: '/Users/demo/z_project/city_app/src',
      timestamp: '2026-10-22T03:43:33.500Z',
      message: {
        id: 'msg_e08c7d',
        model: 'deepseek-v4.1-flash',
        usage: { input_tokens: 915, cache_read_input_tokens: 15744, cache_creation_input_tokens: 120, output_tokens: 40 }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      requestRef: 'req-001',
      requestedModel: 'workbuddy/deepseek-v4.1-flash[1m]',
      sessionId: 'a4f9198a-ef1b-44c4-bff3-6facf9687e2a',
      cwd: '/Users/demo/z_project/city_app/src',
      timestamp: '2026-10-22T03:43:35.000Z',
      message: {
        id: 'msg_e08c7d',
        model: 'deepseek-v4.1-flash',
        usage: { input_tokens: 915, cache_read_input_tokens: 15744, cache_creation_input_tokens: 120, output_tokens: 194 }
      }
    })
  ].join('\n')

  const evs = claudeAdapter.parseChunk(jsonl, 0, {
    filePath: '/tmp/a4f9198a.jsonl',
    homeDir: dir,
    resolveWorktree,
    meta: {}
  })
  assert.equal(evs.length, 1)
  assert.equal(evs[0].model, 'deepseek-v4.1-flash')
  assert.equal(evs[0].reqModel, 'workbuddy/deepseek-v4.1-flash')
  assert.equal(evs[0].project, 'city_app')
  assert.equal(evs[0].branch, '847-feat-imei')
  assert.equal(evs[0].input, 915)
  assert.equal(evs[0].cached, 15744)
  assert.equal(evs[0].cacheWrite, 120)
  assert.equal(evs[0].output, 194)
  assert.equal(evs[0].ttftMs, 1500)
  assert.equal(evs[0].durMs, 3000)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('codexAdapter deduplicates session files, subtracts cached input, and deduplicates cumulative totals', () => {
  const dir = makeTmpDir()
  const f1 = path.join(dir, 'rollout-2026-10-08-01a11a5d-f9fe-7481-ab56-a4e601ad400d.jsonl')
  const f2 = path.join(dir, 'copy-01a11a5d-f9fe-7481-ab56-a4e601ad400d.jsonl')
  fs.writeFileSync(f1, 'short\n')
  fs.writeFileSync(f2, 'longer-content-wins\n')
  const deduped = dedupeCodexSessionFiles([f1, f2])
  assert.deepEqual(deduped, [f2])

  const lines = [
    JSON.stringify({
      timestamp: '2026-10-08T07:18:10.000Z',
      type: 'session_meta',
      payload: { session_id: '01a11a5d-f9fe-7481-ab56-a4e601ad400d', cwd: '/Users/demo/orca/workspaces/plugin-usage/feat-branch' }
    }),
    JSON.stringify({
      timestamp: '2026-10-08T07:18:11.000Z',
      type: 'turn_context',
      payload: { model: 'pro20/gpt-6-astra', cwd: '/Users/demo/orca/workspaces/plugin-usage/feat-branch' }
    }),
    JSON.stringify({
      timestamp: '2026-10-08T07:18:13.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant' }
    }),
    JSON.stringify({
      timestamp: '2026-10-08T07:18:18.000Z',
      type: 'token_usage_record',
      payload: {
        response_id: 'resp_001',
        usage: { input_tokens: 17202, cached_input_tokens: 3712, cache_write_input_tokens: 0, output_tokens: 96, reasoning_output_tokens: 24, total_tokens: 17298 },
        thread_token_usage: { total_tokens: 17298 }
      }
    }),
    JSON.stringify({
      timestamp: '2026-10-08T07:18:18.500Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 17202, cached_input_tokens: 3712, output_tokens: 96, total_tokens: 17298 },
          total_token_usage: { total_tokens: 17298 }
        }
      }
    })
  ].join('\n')

  const evs = codexAdapter.parseChunk(lines, 0, {
    filePath: f2,
    homeDir: dir,
    resolveWorktree: createWorktreeResolver(path.join(dir, 'none.json')),
    meta: {}
  })
  assert.equal(evs.length, 1)
  assert.equal(evs[0].model, 'gpt-6-astra')
  assert.equal(evs[0].reqModel, 'pro20/gpt-6-astra')
  assert.equal(evs[0].project, 'plugin-usage')
  assert.equal(evs[0].branch, 'feat-branch')
  assert.equal(evs[0].input, 17202 - 3712)
  assert.equal(evs[0].cached, 3712)
  assert.equal(evs[0].output, 96)
  assert.equal(evs[0].reasoning, 24)
  assert.equal(evs[0].ttftMs, 2000)
  assert.equal(evs[0].durMs, 7000)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('antigravityAdapter and geminiAdapter parse tokens, workspace, and error states', () => {
  const dir = makeTmpDir()
  const agyPath = path.join(dir, 'brain', '04c2c29a-2bd9-4ffa-96fd-6d783b363f05', '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(path.dirname(agyPath), { recursive: true })
  const agyLines = [
    JSON.stringify({
      step_index: 0,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-11-25T05:59:28Z',
      note: 'Active Workspaces:\n- /Users/demo/orca/workspaces/finance_sys/233-refund'
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-25T05:59:35Z',
      model: 'claude-opus-5-5-medium',
      input_tokens: 17505,
      cache_read_tokens: 19895,
      output_tokens: 796
    }),
    JSON.stringify({
      step_index: 2,
      type: 'ERROR_MESSAGE',
      status: 'ERROR',
      created_at: '2026-11-25T05:59:40Z',
      error: '429 rate limit exceeded'
    })
  ].join('\n')
  const agyEvs = antigravityAdapter.parseChunk(agyLines, 0, {
    filePath: agyPath,
    homeDir: dir,
    resolveWorktree: createWorktreeResolver(path.join(dir, 'none.json')),
    meta: {}
  })
  assert.equal(agyEvs.length, 2)
  assert.equal(agyEvs[0].model, 'claude-opus-5-5')
  assert.equal(agyEvs[0].reqModel, 'claude-opus-5-5-medium')
  assert.equal(agyEvs[0].project, 'finance_sys')
  assert.equal(agyEvs[0].branch, '233-refund')
  assert.equal(agyEvs[0].input, 17505)
  assert.equal(agyEvs[0].cached, 19895)
  assert.equal(agyEvs[0].durMs, undefined)
  assert.equal(agyEvs[1].status, '429 限流')

  const gemDir = path.join(dir, '.gemini', 'tmp', 'city-proj')
  fs.mkdirSync(path.join(gemDir, 'chats'), { recursive: true })
  fs.writeFileSync(path.join(gemDir, '.project_root'), '/Users/demo/orca/projects/plugin-usage')
  const gemFile = path.join(gemDir, 'chats', 'session-1.json')
  const gemDoc = JSON.stringify({
    sessionId: '1738908d-b421-4e79',
    startTime: '2026-01-22T09:08:05.000Z',
    messages: [
      { id: 'u1', type: 'user', timestamp: '2026-01-22T09:08:05.000Z' },
      {
        id: 'g1',
        type: 'gemini',
        timestamp: '2026-01-22T09:08:15.000Z',
        model: 'gemini-3.1-pro-preview',
        tokens: { input: 15945, output: 24, cached: 12162, thoughts: 104, total: 16073 }
      }
    ]
  })
  const gemEvs = geminiAdapter.parseChunk(gemDoc, 0, {
    filePath: gemFile,
    homeDir: dir,
    resolveWorktree: createWorktreeResolver(path.join(dir, 'none.json')),
    meta: {}
  })
  assert.equal(gemEvs.length, 1)
  assert.equal(gemEvs[0].project, 'plugin-usage')
  assert.equal(gemEvs[0].input, 15945 - 12162)
  assert.equal(gemEvs[0].cached, 12162)
  assert.equal(gemEvs[0].reasoning, 104)
  assert.equal(gemEvs[0].output, 128)
  assert.equal(gemEvs[0].durMs, 10000)
  fs.rmSync(dir, { recursive: true, force: true })
})

import { scanAdapterFiles, type CursorMap } from './scanner.ts'

test('scanAdapterFiles reads sanitized real-format fixtures incrementally and rescans on truncation', () => {
  const fixDir = path.resolve(process.cwd(), 'tests', 'fixtures')
  const tmpDir = makeTmpDir()
  const resolveWorktree = createWorktreeResolver(path.join(tmpDir, 'none.json'))

  const claudeCursors: CursorMap = {}
  const claudeCopy = path.join(tmpDir, 'claude.jsonl')
  fs.copyFileSync(path.join(fixDir, 'claude-sample.jsonl'), claudeCopy)
  const r1 = scanAdapterFiles(claudeAdapter, claudeCursors, { homeDir: tmpDir, resolveWorktree, files: [claudeCopy] })
  assert.equal(r1.events.length, 2)
  assert.equal(r1.events[0].output, 194)
  assert.equal(r1.events[1].status, '认证错误')

  // Unchanged scan reads 0 bytes
  const r2 = scanAdapterFiles(claudeAdapter, claudeCursors, { homeDir: tmpDir, resolveWorktree, files: [claudeCopy] })
  assert.equal(r2.changedFiles, 0)
  assert.equal(r2.events.length, 0)

  // File truncated/rewritten -> full rescan from offset 0
  const firstLineOnly = fs.readFileSync(claudeCopy, 'utf8').split('\n').slice(0, 2).join('\n') + '\n'
  fs.writeFileSync(claudeCopy, firstLineOnly)
  const r3 = scanAdapterFiles(claudeAdapter, claudeCursors, { homeDir: tmpDir, resolveWorktree, files: [claudeCopy] })
  assert.equal(r3.changedFiles, 1)
  assert.equal(r3.events.length, 1)

  const codexRes = scanAdapterFiles(codexAdapter, {}, {
    homeDir: tmpDir,
    resolveWorktree,
    files: [path.join(fixDir, 'rollout-2026-09-21-01a0c29d-6ace-7162-8168-501e19c2bd7c.jsonl')]
  })
  assert.equal(codexRes.events.length, 1)
  assert.equal(codexRes.events[0].input, 20742 - 13696)

  const agyRes = scanAdapterFiles(antigravityAdapter, {}, {
    homeDir: tmpDir,
    resolveWorktree,
    files: [path.join(fixDir, 'antigravity-sample.jsonl')]
  })
  assert.equal(agyRes.events.length, 2)

  const gemRes = scanAdapterFiles(geminiAdapter, {}, {
    homeDir: tmpDir,
    resolveWorktree,
    files: [path.join(fixDir, 'gemini-sample.json')]
  })
  assert.equal(gemRes.events.length, 1)
  fs.rmSync(tmpDir, { recursive: true, force: true })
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

test('antigravityAdapter discovers Orca agy-sessions and orca-sessions, deduplicates convId, and reads session DB timings', () => {
  const tmpHome = makeTmpDir()
  try {
    const writeTranscript = (baseBrain: string, convId: string, content: string): string => {
      const p = path.join(baseBrain, convId, '.system_generated', 'logs', 'transcript_full.jsonl')
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, content)
      return p
    }

    const legacyBrain = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain')
    const agySessionRoot = path.join(defaultOrcaAppDataDir(tmpHome), 'agy-sessions', 'session-hash-01')
    const agyBrain = path.join(agySessionRoot, 'brain')
    const orcaCompatBrain = path.join(tmpHome, '.gemini', 'antigravity-cli', 'orca-sessions', 'compat-01', 'brain')

    const legacyOnly = writeTranscript(legacyBrain, 'conv-legacy-only', '{"step_index":0}\n')
    writeTranscript(legacyBrain, 'conv-shared', '{"step_index":0}\n')
    const agyShared = writeTranscript(
      agyBrain,
      'conv-shared',
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T02:00:00.000Z' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-08T02:00:05.000Z',
          model: 'gemini-4-neon-high',
          input_tokens: 4000,
          cache_read_tokens: 32000,
          output_tokens: 320
        })
      ].join('\n') + '\n'
    )

    // Equal-size conflict: newer mtime must win
    const eqOld = writeTranscript(orcaCompatBrain, 'conv-same-size', '{"step_index":0,"tag":"aaa"}\n')
    const eqNew = writeTranscript(agyBrain, 'conv-same-size', '{"step_index":0,"tag":"bbb"}\n')
    const tOld = new Date('2026-12-08T01:00:00Z')
    const tNew = new Date('2026-12-08T02:00:00Z')
    fs.utimesSync(eqOld, tOld, tOld)
    fs.utimesSync(eqNew, tNew, tNew)

    const compatOnly = writeTranscript(orcaCompatBrain, 'conv-compat-only', '{"step_index":0}\n')

    const brainDirs = discoverAntigravityBrainDirs(tmpHome)
    assert.equal(brainDirs.length, 3)
    assert.ok(brainDirs.includes(legacyBrain))
    assert.ok(brainDirs.includes(agyBrain))
    assert.ok(brainDirs.includes(orcaCompatBrain))

    const discovered = antigravityAdapter.discoverFiles(tmpHome)
    assert.equal(discovered.length, 4)
    assert.ok(discovered.includes(legacyOnly))
    assert.ok(discovered.includes(agyShared))
    assert.ok(discovered.includes(eqNew))
    assert.ok(discovered.includes(compatOnly))

    // Create conversations/conv-shared.db inside agy-sessions/<hash>/ and verify readAntigravityDb resolves it
    const convDir = path.join(agySessionRoot, 'conversations')
    fs.mkdirSync(convDir, { recursive: true })
    const dbPath = path.join(convDir, 'conv-shared.db')
    const req = createRequire(import.meta.url)
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const db = new DatabaseSync(dbPath)
    const startMs = Date.parse('2026-12-08T02:00:01.000Z')
    const metaBuf = Buffer.concat([
      encodeTimestampField(1, startMs),
      encodeTimestampField(6, startMs + 1500),
      encodeTimestampField(7, startMs + 4200)
    ])
    try {
      db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)')
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)')
      db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
        'main',
        Buffer.from('workspace=file:///Users/demo/orca/workspaces/my-app/feat-agy\n', 'utf8')
      )
      db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, metaBuf)
    } finally {
      db.close()
    }

    const evs = antigravityAdapter.parseChunk(fs.readFileSync(agyShared, 'utf8'), 0, {
      filePath: agyShared,
      homeDir: tmpHome,
      resolveWorktree: createWorktreeResolver(path.join(tmpHome, 'none.json')),
      meta: {}
    })
    assert.equal(evs.length, 1)
    assert.equal(evs[0].cwd, '/Users/demo/orca/workspaces/my-app/feat-agy')
    assert.equal(evs[0].project, 'my-app')
    assert.equal(evs[0].branch, 'feat-agy')
    assert.equal(evs[0].ts, startMs)
    assert.equal(evs[0].ttftMs, 1500)
    assert.equal(evs[0].durMs, 4200)
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test('antigravityAdapter leaves durMs undefined after 295s user idle gap when DB timing is absent', () => {
  const dir = makeTmpDir()
  try {
    const agyPath = path.join(dir, 'brain', 'conv-idle-295s', '.system_generated', 'logs', 'transcript_full.jsonl')
    fs.mkdirSync(path.dirname(agyPath), { recursive: true })
    const lines = [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T05:10:32.000Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 120
      }),
      JSON.stringify({
        step_index: 2,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-14T05:10:33.000Z'
      }),
      // User waits 295s before the next planner response; DB has not flushed timing yet
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-14T05:15:27.000Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1200,
        cache_read_tokens: 4000,
        output_tokens: 260
      })
    ].join('\n')

    const evs = antigravityAdapter.parseChunk(lines, 0, {
      filePath: agyPath,
      homeDir: dir,
      resolveWorktree: createWorktreeResolver(path.join(dir, 'none.json')),
      meta: {}
    })
    assert.equal(evs.length, 2)
    assert.equal(evs[0].durMs, undefined)
    assert.equal(evs[1].durMs, undefined)
    assert.equal(evs[1].ttftMs, undefined)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('readAntigravityDb invalidates cache on WAL append and backfillAntigravityTimings avoids redundant DB opens', async () => {
  const tmpHome = makeTmpDir()
  const req = createRequire(import.meta.url)
  const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
  const convId = 'conv-wal-append-01'
  const root = path.join(defaultOrcaAppDataDir(tmpHome), 'agy-sessions', 'wal-hash-01')
  const transcriptPath = path.join(root, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl')
  const dbPath = path.join(root, 'conversations', `${convId}.db`)
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true })
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })

  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA wal_autocheckpoint = 0')
    db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)')
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)')
    const startMs = Date.now() - 60_000
    // Step 1 initially has only startMs (no firstMs / endMs yet)
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, encodeTimestampField(1, startMs))
    // Keep connection open so WAL stays uncheckpointed; cool WAL mtime by 3s for deterministic read
    const cool1 = new Date(Date.now() - 3000)
    if (fs.existsSync(`${dbPath}-wal`)) fs.utimesSync(`${dbPath}-wal`, cool1, cool1)

    const info1 = readAntigravityDb(transcriptPath, convId)
    assert.equal(info1.exists, true)
    assert.equal(info1.timings.get(1)?.durMs, undefined)

    const checked = new Map<string, string>()
    const ev = {
      id: `antigravity:${convId}:1`,
      ts: startMs,
      source: 'antigravity' as const,
      model: 'gemini-4-neon',
      project: 'demo',
      session: convId.slice(0, 12),
      input: 1000,
      cached: 5000,
      cacheWrite: 0,
      output: 300,
      reasoning: 0,
      status: 'ok' as const
    }

    // First backfill checks DB, finds no timing yet, records sig
    const bf1 = await backfillAntigravityTimings({ events: [ev], homeDir: tmpHome, checkedSigByConv: checked })
    assert.equal(bf1.dbReads, 1)
    assert.equal(bf1.patches.length, 0)

    // Unchanged DB -> skipped without opening SQLite
    const bf2 = await backfillAntigravityTimings({ events: [ev], homeDir: tmpHome, checkedSigByConv: checked })
    assert.equal(bf2.dbReads, 0)
    assert.equal(bf2.patches.length, 0)

    // Append final timing into WAL without checkpointing main .db
    const fullMeta = Buffer.concat([
      encodeTimestampField(1, startMs),
      encodeTimestampField(6, startMs + 1800),
      encodeTimestampField(7, startMs + 10_000)
    ])
    db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(fullMeta)

    // While WAL is still hot (<1500ms), backfill defers without marking checked
    const bfHot = await backfillAntigravityTimings({ events: [ev], homeDir: tmpHome, checkedSigByConv: checked })
    assert.equal(bfHot.dbReads, 0)
    assert.equal(bfHot.patches.length, 0)

    // Once WAL cools down, cache invalidates via WAL mtime/size and backfill returns exact timing
    const cool2 = new Date(Date.now() - 2500)
    if (fs.existsSync(`${dbPath}-wal`)) fs.utimesSync(`${dbPath}-wal`, cool2, cool2)

    const info2 = readAntigravityDb(transcriptPath, convId)
    assert.equal(info2.timings.get(1)?.ttftMs, 1800)
    assert.equal(info2.timings.get(1)?.durMs, 10_000)

    const bf3 = await backfillAntigravityTimings({ events: [ev], homeDir: tmpHome, checkedSigByConv: checked })
    assert.equal(bf3.dbReads, 1)
    assert.deepEqual(bf3.patches, [{ id: ev.id, ttftMs: 1800, durMs: 10_000 }])
  } finally {
    db.close()
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})
