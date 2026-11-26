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

type ReqInfo = { ts: number; model?: string }
type GroupAcc = {
  ev: UsageEvent
  firstTs: number
  lastTs: number
  startTs?: number
}

export const claudeAdapter: UsageAdapter = {
  id: 'claude',
  name: 'Claude Code',
  displayPath: '~/.claude/projects/**/*.jsonl',
  supportsIncremental: true,
  discoverFiles(homeDir = defaultHomeDir()): string[] {
    return walkFiles(path.join(homeDir, '.claude', 'projects'), (p) => p.endsWith('.jsonl'))
  },
  parseChunk(content: string, _offset: number, ctx: AdapterParseContext): UsageEvent[] {
    const reqById = new Map<string, ReqInfo>()
    if (ctx.meta.lastReqId && ctx.meta.lastReqTs) {
      reqById.set(ctx.meta.lastReqId, { ts: ctx.meta.lastReqTs, model: ctx.meta.lastReqModel })
    }
    const groups = new Map<string, GroupAcc>()
    const fallbackSession = path.basename(ctx.filePath, '.jsonl')

    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let row: Record<string, unknown>
      try {
        row = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        continue
      }
      const ts = parseIsoMs(row.timestamp)
      if (typeof row.cwd === 'string' && row.cwd) ctx.meta.cwd = row.cwd
      if (typeof row.gitBranch === 'string' && row.gitBranch) ctx.meta.branch = row.gitBranch
      const sess = String(row.sessionId || row.session_id || ctx.meta.sessionId || fallbackSession)
      ctx.meta.sessionId = sess

      if (row.type === 'api-request') {
        const rid = typeof row.id === 'string' ? row.id : ''
        const params = row.params as Record<string, unknown> | undefined
        const rm = typeof params?.model === 'string' ? params.model : undefined
        if (rid && ts) reqById.set(rid, { ts, model: rm })
        if (ts) {
          ctx.meta.lastReqId = rid || undefined
          ctx.meta.lastReqTs = ts
          ctx.meta.lastReqModel = rm
        }
        continue
      }
      if (row.type === 'user' && ts) {
        ctx.meta.lastReqTs = ts
        continue
      }
      if (row.type !== 'assistant') continue
      processClaudeAssistant(row, ts, sess, reqById, groups, ctx)
    }
    return [...groups.values()].map((g) => finalizeClaudeGroup(g))
  }
}

function processClaudeAssistant(
  row: Record<string, unknown>,
  ts: number,
  sess: string,
  reqById: Map<string, ReqInfo>,
  groups: Map<string, GroupAcc>,
  ctx: AdapterParseContext
): void {
  const msg = (row.message || {}) as Record<string, unknown>
  const usage = msg.usage as Record<string, unknown> | undefined
  const isErr = Boolean(row.isApiErrorMessage || row.error)
  if (!usage && !isErr) return

  const msgId = String(msg.id || row.uuid || ts)
  const reqRef = String(row.requestRef || row.requestId || '')
  const dedupId = `claude:${sess}:${msgId}${row.requestId ? ':' + String(row.requestId) : ''}`
  const reqInfo =
    (reqRef ? reqById.get(reqRef) : undefined) ||
    (ctx.meta.lastReqTs && ts >= ctx.meta.lastReqTs && ts - ctx.meta.lastReqTs < 600_000
      ? { ts: ctx.meta.lastReqTs, model: ctx.meta.lastReqModel }
      : undefined)

  const rawReq =
    (typeof row.requestedModel === 'string' && row.requestedModel) || reqInfo?.model || undefined
  const cleanReq = rawReq ? rawReq.replace(/\[\d+[km]\]$/i, '') : undefined
  const rawModel =
    typeof msg.model === 'string' && msg.model && msg.model !== '<synthetic>'
      ? msg.model
      : cleanReq || 'unknown'
  const model = normalizeModelName(rawModel)
  const outDetails = usage?.output_tokens_details as Record<string, unknown> | undefined

  const input = Math.max(0, Number(usage?.input_tokens || 0))
  const cached = Math.max(0, Number(usage?.cache_read_input_tokens || 0))
  const cacheWrite = Math.max(0, Number(usage?.cache_creation_input_tokens || 0))
  const output = Math.max(0, Number(usage?.output_tokens || 0))
  const reasoning = Math.max(0, Number(outDetails?.thinking_tokens || 0))
  const status = isErr ? normalizeErrorStatus(row.apiErrorStatus || row.error) : 'ok'
  const wt = ctx.resolveWorktree(ctx.meta.cwd, ctx.meta.branch)

  const prev = groups.get(dedupId)
  if (!prev) {
    groups.set(dedupId, {
      firstTs: ts,
      lastTs: ts,
      startTs: reqInfo?.ts,
      ev: {
        id: dedupId,
        ts: ts || Date.now(),
        source: 'claude',
        reqModel: cleanReq && cleanReq !== model ? cleanReq : undefined,
        model,
        project: wt.project,
        branch: wt.branch,
        cwd: ctx.meta.cwd,
        session: sess.slice(0, 12),
        input,
        cached,
        cacheWrite,
        output,
        reasoning,
        status
      }
    })
  } else {
    prev.lastTs = Math.max(prev.lastTs, ts)
    prev.ev.input = Math.max(prev.ev.input, input)
    prev.ev.cached = Math.max(prev.ev.cached, cached)
    prev.ev.cacheWrite = Math.max(prev.ev.cacheWrite, cacheWrite)
    prev.ev.output = Math.max(prev.ev.output, output)
    prev.ev.reasoning = Math.max(prev.ev.reasoning, reasoning)
    if (status !== 'ok') prev.ev.status = status
  }
  if (ts) ctx.meta.lastReqTs = ts
}

function finalizeClaudeGroup(g: GroupAcc): UsageEvent {
  if (g.startTs && g.firstTs >= g.startTs) {
    g.ev.ttftMs = g.firstTs - g.startTs
    g.ev.durMs = Math.max(g.firstTs, g.lastTs) - g.startTs
  } else if (g.lastTs > g.firstTs) {
    g.ev.durMs = g.lastTs - g.firstTs
  }
  return g.ev
}
