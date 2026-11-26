import fs from 'node:fs'
import path from 'node:path'
import type { UsageEvent } from '../protocol.ts'
import {
  defaultHomeDir,
  normalizeErrorStatus,
  normalizeModelName,
  parseIsoMs,
  walkFiles,
  type AdapterParseContext,
  type UsageAdapter
} from './types.ts'

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i

function codexOrcaRoot(homeDir: string): string {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'orca', 'codex-runtime-home')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'orca', 'codex-runtime-home')
}

export function dedupeCodexSessionFiles(files: string[]): string[] {
  const bestBySession = new Map<string, { file: string; size: number; mtimeMs: number }>()
  const plain: string[] = []
  for (const f of files) {
    let st: fs.Stats
    try {
      st = fs.statSync(f)
    } catch {
      continue
    }
    const m = path.basename(f).match(UUID_RE)
    if (!m) {
      plain.push(f)
      continue
    }
    const key = m[1].toLowerCase()
    const prev = bestBySession.get(key)
    if (!prev || st.size > prev.size || (st.size === prev.size && st.mtimeMs > prev.mtimeMs)) {
      bestBySession.set(key, { file: f, size: st.size, mtimeMs: st.mtimeMs })
    }
  }
  return [...plain, ...[...bestBySession.values()].map((x) => x.file)]
}

export const codexAdapter: UsageAdapter = {
  id: 'codex',
  name: 'Codex',
  displayPath: '~/.codex/sessions/**/*.jsonl (+Orca codex home)',
  supportsIncremental: true,
  discoverFiles(homeDir = defaultHomeDir()): string[] {
    const r1 = walkFiles(path.join(homeDir, '.codex', 'sessions'), (p) => p.endsWith('.jsonl'))
    const r2 = walkFiles(codexOrcaRoot(homeDir), (p) => p.replace(/\\/g, '/').includes('/sessions/') && p.endsWith('.jsonl'))
    return dedupeCodexSessionFiles([...r1, ...r2])
  },
  parseChunk(content: string, offset: number, ctx: AdapterParseContext): UsageEvent[] {
    return parseCodexLines(content, offset, ctx)
  }
}

function parseCodexLines(content: string, offset: number, ctx: AdapterParseContext): UsageEvent[] {
  const out: UsageEvent[] = []
  const seenTotals = new Set<number>()
  const fnMatch = path.basename(ctx.filePath).match(UUID_RE)
  if (!ctx.meta.sessionId && fnMatch) ctx.meta.sessionId = fnMatch[1].toLowerCase()

  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed) continue
    let row: Record<string, unknown>
    try {
      row = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    const ts = parseIsoMs(row.timestamp)
    const payload = (row.payload || {}) as Record<string, unknown>

    if (row.type === 'session_meta') {
      const sid = String(payload.session_id || payload.id || '')
      if (sid) ctx.meta.sessionId = sid
      if (typeof payload.cwd === 'string' && payload.cwd) ctx.meta.cwd = payload.cwd
      const git = payload.git as Record<string, unknown> | undefined
      if (typeof git?.branch === 'string' && git.branch) ctx.meta.branch = git.branch
      continue
    }
    if (row.type === 'turn_context') {
      if (typeof payload.cwd === 'string' && payload.cwd) ctx.meta.cwd = payload.cwd
      if (typeof payload.model === 'string' && payload.model) {
        ctx.meta.reqModel = payload.model
        ctx.meta.model = normalizeModelName(payload.model)
      }
      if (ts) ctx.meta.lastCallStartTs = ts
      ctx.meta.firstRespTs = undefined
      continue
    }
    if (row.type === 'response_item') {
      const pt = String(payload.type || '')
      const role = String(payload.role || '')
      if (role === 'user' || pt.endsWith('_output')) {
        if (ts) ctx.meta.lastCallStartTs = ts
        ctx.meta.firstRespTs = undefined
      } else if (role === 'assistant' || pt === 'reasoning' || pt.endsWith('_call')) {
        if (!ctx.meta.firstRespTs && ts) ctx.meta.firstRespTs = ts
      }
      continue
    }
    emitCodexEvent(row, payload, ts, offset, i, seenTotals, out, ctx)
  }
  return out
}

function emitCodexEvent(
  row: Record<string, unknown>,
  payload: Record<string, unknown>,
  ts: number,
  offset: number,
  lineIdx: number,
  seenTotals: Set<number>,
  out: UsageEvent[],
  ctx: AdapterParseContext
): void {
  const sess = (ctx.meta.sessionId || path.basename(ctx.filePath, '.jsonl')).slice(0, 12)
  const model = ctx.meta.model || 'gpt-unknown'
  const reqModel = ctx.meta.reqModel && ctx.meta.reqModel !== model ? ctx.meta.reqModel : undefined
  const wt = ctx.resolveWorktree(ctx.meta.cwd, ctx.meta.branch)

  if (row.type === 'event_msg' && payload.type === 'error') {
    out.push({
      id: `codex:${sess}:err:${offset}:${lineIdx}`,
      ts: ts || Date.now(),
      source: 'codex',
      reqModel,
      model,
      project: wt.project,
      branch: wt.branch,
      cwd: ctx.meta.cwd,
      session: sess,
      input: 0,
      cached: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      status: normalizeErrorStatus(payload.message || '上游错误')
    })
    return
  }

  let usage: Record<string, unknown> | undefined
  let cumTotal = 0
  let callKey = ''
  if (row.type === 'token_usage_record') {
    usage = payload.usage as Record<string, unknown> | undefined
    const threadUsage = payload.thread_token_usage as Record<string, unknown> | undefined
    cumTotal = Number(threadUsage?.total_tokens || 0)
    callKey = String(payload.response_id || cumTotal || `${offset}:${lineIdx}`)
  } else if (row.type === 'event_msg' && payload.type === 'token_count') {
    const info = payload.info as Record<string, unknown> | undefined
    usage = info?.last_token_usage as Record<string, unknown> | undefined
    const totUsage = info?.total_token_usage as Record<string, unknown> | undefined
    cumTotal = Number(totUsage?.total_tokens || 0)
    callKey = String(cumTotal || `${offset}:${lineIdx}`)
  }
  if (!usage) return
  if (cumTotal > 0 && (seenTotals.has(cumTotal) || ctx.meta.lastTotalTokens === cumTotal)) return
  if (cumTotal > 0) {
    seenTotals.add(cumTotal)
    ctx.meta.lastTotalTokens = cumTotal
  }

  const rawIn = Math.max(0, Number(usage.input_tokens || 0))
  const cached = Math.max(0, Number(usage.cached_input_tokens || 0))
  const startTs = ctx.meta.lastCallStartTs
  const firstTs = ctx.meta.firstRespTs
  const durMs = startTs && ts >= startTs && ts - startTs < 1_800_000 ? ts - startTs : undefined
  const ttftMs = startTs && firstTs && firstTs >= startTs && firstTs <= ts ? firstTs - startTs : undefined
  if (ts) ctx.meta.lastCallStartTs = ts
  ctx.meta.firstRespTs = undefined

  out.push({
    id: `codex:${sess}:${callKey}`,
    ts: ts || Date.now(),
    source: 'codex',
    reqModel,
    model,
    project: wt.project,
    branch: wt.branch,
    cwd: ctx.meta.cwd,
    session: sess,
    input: Math.max(0, rawIn - cached),
    cached,
    cacheWrite: Math.max(0, Number(usage.cache_write_input_tokens || 0)),
    output: Math.max(0, Number(usage.output_tokens || 0)),
    reasoning: Math.max(0, Number(usage.reasoning_output_tokens || 0)),
    ttftMs,
    durMs,
    status: 'ok'
  })
}
