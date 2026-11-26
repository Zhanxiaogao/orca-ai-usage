import fs from 'node:fs'
import path from 'node:path'
import type { UsageEvent } from '../protocol.ts'
import { readAntigravityDb } from './antigravity-db.ts'
import {
  defaultHomeDir,
  normalizeErrorStatus,
  normalizeModelName,
  parseIsoMs,
  type AdapterParseContext,
  type UsageAdapter
} from './types.ts'

function extractWorkspaceFromText(text: string): string | undefined {
  const m1 = text.match(/Active Workspaces:\s*\n-\s*([^\r\n"<]+)/)
  if (m1?.[1]) return m1[1].trim()
  const m2 = text.match(/Command Working Directory:\s*([^\r\n"<]+)/)
  return m2?.[1]?.trim()
}

export const antigravityAdapter: UsageAdapter = {
  id: 'antigravity',
  name: 'Antigravity',
  displayPath: '~/.gemini/antigravity-cli/brain/*/…/transcript_full.jsonl',
  supportsIncremental: true,
  discoverFiles(homeDir = defaultHomeDir()): string[] {
    const brainDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain')
    if (!fs.existsSync(brainDir)) return []
    const out: string[] = []
    try {
      for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.startsWith('.')) continue
        const tf = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript_full.jsonl')
        if (fs.existsSync(tf)) out.push(tf)
      }
    } catch {
      return out
    }
    return out
  },
  parseChunk(content: string, _offset: number, ctx: AdapterParseContext): UsageEvent[] {
    const normPath = ctx.filePath.replace(/\\/g, '/')
    const convMatch = normPath.match(/\/brain\/([^/]+)\/\.system_generated\//)
    const convId = convMatch?.[1] || path.basename(path.dirname(ctx.filePath))
    const dbInfo = readAntigravityDb(ctx.filePath, convId)
    if (dbInfo.cwd && !ctx.meta.cwd) ctx.meta.cwd = dbInfo.cwd

    const out: UsageEvent[] = []
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      if (!ctx.meta.cwd && trimmed.includes('Workspaces')) {
        const ws = extractWorkspaceFromText(trimmed.replace(/\\n/g, '\n'))
        if (ws) ctx.meta.cwd = ws
      }
      let row: Record<string, unknown>
      try {
        row = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        continue
      }
      const stepIdx = Number(row.step_index ?? -1)
      const createdMs = parseIsoMs(row.created_at)
      const dbt = stepIdx >= 0 ? dbInfo.timings.get(stepIdx) : undefined
      const ts = dbt?.startMs || createdMs || Date.now()
      const isErr = row.type === 'ERROR_MESSAGE' || row.status === 'ERROR'
      const hasUsage = Boolean(row.model && (row.input_tokens || row.output_tokens || row.cache_read_tokens))
      if (!hasUsage && !isErr) {
        if (ts) ctx.meta.prevStepTs = ts
        continue
      }
      const rawModel = String(row.model || ctx.meta.reqModel || 'gemini-unknown')
      ctx.meta.reqModel = rawModel
      const model = normalizeModelName(rawModel)
      const wt = ctx.resolveWorktree(ctx.meta.cwd)
      const fallbackDur = !dbt?.durMs && ctx.meta.prevStepTs && ts > ctx.meta.prevStepTs && ts - ctx.meta.prevStepTs < 300_000
        ? ts - ctx.meta.prevStepTs
        : undefined
      out.push({
        id: `antigravity:${convId}:${stepIdx >= 0 ? stepIdx : ts}`,
        ts,
        source: 'antigravity',
        reqModel: rawModel !== model ? rawModel : undefined,
        model,
        project: wt.project,
        branch: wt.branch,
        cwd: ctx.meta.cwd,
        session: convId.slice(0, 12),
        input: Math.max(0, Number(row.input_tokens || 0)),
        cached: Math.max(0, Number(row.cache_read_tokens || 0)),
        cacheWrite: 0,
        output: Math.max(0, Number(row.output_tokens || 0)),
        reasoning: 0,
        ttftMs: dbt?.ttftMs,
        durMs: dbt?.durMs ?? fallbackDur,
        status: isErr ? normalizeErrorStatus(row.error || '上游错误') : 'ok'
      })
      ctx.meta.prevStepTs = ts
    }
    return out
  }
}
