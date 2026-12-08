import fs from 'node:fs'
import path from 'node:path'
import type { UsageEvent } from '../protocol.ts'
import { defaultOrcaAppDataDir } from '../worktree.ts'
import { readAntigravityDb } from './antigravity-db.ts'
import {
  defaultHomeDir,
  normalizeErrorStatus,
  normalizeModelName,
  parseIsoMs,
  type AdapterParseContext,
  type UsageAdapter
} from './types.ts'

export type AntigravityTranscriptCandidate = {
  convId: string
  filePath: string
  size: number
  mtimeMs: number
}

function statFileSafe(p: string): fs.Stats | null {
  try {
    const st = fs.statSync(p)
    return st.isFile() ? st : null
  } catch {
    return null
  }
}

export function discoverAntigravityBrainDirs(homeDir = defaultHomeDir()): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  const pushIfDir = (p: string): void => {
    if (seen.has(p)) return
    try {
      if (fs.statSync(p).isDirectory()) {
        seen.add(p)
        dirs.push(p)
      }
    } catch {
      // Directory does not exist or is unreadable
    }
  }

  pushIfDir(path.join(homeDir, '.gemini', 'antigravity-cli', 'brain'))

  const sessionContainers = [
    path.join(defaultOrcaAppDataDir(homeDir), 'agy-sessions'),
    path.join(homeDir, '.gemini', 'antigravity-cli', 'orca-sessions')
  ]
  for (const container of sessionContainers) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(container, { withFileTypes: true })
    } catch {
      continue
    }
    for (const d of entries) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue
      pushIfDir(path.join(container, d.name, 'brain'))
    }
  }
  return dirs
}

function isBetterTranscript(
  next: AntigravityTranscriptCandidate,
  prev: AntigravityTranscriptCandidate,
  preferCompact: boolean
): boolean {
  if (preferCompact && path.basename(next.filePath) !== path.basename(prev.filePath)) {
    return next.mtimeMs > prev.mtimeMs || (next.mtimeMs === prev.mtimeMs && next.size > prev.size)
  }
  return next.size > prev.size || (next.size === prev.size && next.mtimeMs > prev.mtimeMs)
}

export function discoverAntigravityTranscripts(
  homeDir = defaultHomeDir(),
  opts?: { preferCompact?: boolean; minMtimeMs?: number }
): AntigravityTranscriptCandidate[] {
  const preferCompact = Boolean(opts?.preferCompact)
  const minMtimeMs = opts?.minMtimeMs ?? 0
  const bestByConv = new Map<string, AntigravityTranscriptCandidate>()

  for (const brainDir of discoverAntigravityBrainDirs(homeDir)) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const d of entries) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue
      const logsDir = path.join(brainDir, d.name, '.system_generated', 'logs')
      let targetFile = path.join(logsDir, preferCompact ? 'transcript.jsonl' : 'transcript_full.jsonl')
      let st = statFileSafe(targetFile)
      if (!st && preferCompact) {
        targetFile = path.join(logsDir, 'transcript_full.jsonl')
        st = statFileSafe(targetFile)
      }
      if (!st) continue
      if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) continue

      const candidate: AntigravityTranscriptCandidate = {
        convId: d.name,
        filePath: targetFile,
        size: st.size,
        mtimeMs: st.mtimeMs
      }
      const key = d.name.toLowerCase()
      const prev = bestByConv.get(key)
      if (!prev || isBetterTranscript(candidate, prev, preferCompact)) {
        bestByConv.set(key, candidate)
      }
    }
  }
  return [...bestByConv.values()]
}

function extractWorkspaceFromText(text: string): string | undefined {
  const m1 = text.match(/Active Workspaces:\s*\n-\s*([^\r\n"<]+)/)
  if (m1?.[1]) return m1[1].trim()
  const m2 = text.match(/Command Working Directory:\s*([^\r\n"<]+)/)
  return m2?.[1]?.trim()
}

export const antigravityAdapter: UsageAdapter = {
  id: 'antigravity',
  name: 'Antigravity',
  displayPath: '~/.gemini/antigravity-cli/brain/*/…/transcript_full.jsonl (+Orca agy-sessions)',
  supportsIncremental: true,
  discoverFiles(homeDir = defaultHomeDir()): string[] {
    return discoverAntigravityTranscripts(homeDir).map((item) => item.filePath)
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
