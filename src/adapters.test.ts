import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { antigravityAdapter } from './adapters/antigravity.ts'
import { claudeAdapter } from './adapters/claude.ts'
import { codexAdapter, dedupeCodexSessionFiles } from './adapters/codex.ts'
import { geminiAdapter } from './adapters/gemini.ts'
import { normalizeModelName } from './adapters/types.ts'
import { createWorktreeResolver } from './worktree.ts'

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
  assert.equal(agyEvs[0].durMs, 7000)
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
