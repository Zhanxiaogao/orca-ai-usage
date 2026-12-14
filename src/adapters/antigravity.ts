import fs from 'node:fs'
import path from 'node:path'
import type { UsageEvent } from '../protocol.ts'
import { defaultOrcaAppDataDir } from '../worktree.ts'
import { findAntigravityDbFile, readAntigravityDb, readAntigravityDbFile } from './antigravity-db.ts'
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
        continue
      }
      const rawModel = String(row.model || ctx.meta.reqModel || 'gemini-unknown')
      ctx.meta.reqModel = rawModel
      const model = normalizeModelName(rawModel)
      const wt = ctx.resolveWorktree(ctx.meta.cwd)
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
        durMs: dbt?.durMs,
        status: isErr ? normalizeErrorStatus(row.error || '上游错误') : 'ok'
      })
    }
    return out
  }
}

export const AGY_BACKFILL_WINDOW_MS = 24 * 60 * 60 * 1000

export type AgyTimingPatch = {
  id: string
  ttftMs?: number
  durMs?: number
  clearDur?: boolean
}

export function parseAntigravityEventId(id: string): { convId: string; stepIdx: number } | null {
  const prefix = 'antigravity:'
  if (!id.startsWith(prefix)) return null
  const lastColon = id.lastIndexOf(':')
  if (lastColon <= prefix.length) return null
  const convId = id.slice(prefix.length, lastColon)
  const stepRaw = id.slice(lastColon + 1)
  if (!/^\d+$/.test(stepRaw)) return null
  const stepIdx = Number(stepRaw)
  if (!Number.isSafeInteger(stepIdx) || stepIdx < 0 || stepIdx >= 1e9) return null
  return { convId, stepIdx }
}

export async function backfillAntigravityTimings(opts: {
  events: readonly UsageEvent[]
  homeDir?: string
  migrateLegacyFakeDur?: boolean
  checkedSigByConv: Map<string, string>
  now?: number
}): Promise<{
  patches: AgyTimingPatch[]
  migrationComplete: boolean
  dbReads: number
}> {
  const now = opts.now ?? Date.now()
  const migrateLegacy = Boolean(opts.migrateLegacyFakeDur)
  const cutoff = now - AGY_BACKFILL_WINDOW_MS
  const patches: AgyTimingPatch[] = []
  const byConv = new Map<string, { ev: UsageEvent; stepIdx: number; legacySuspect: boolean }[]>()

  for (const ev of opts.events) {
    if (ev.source !== 'antigravity' || ev.status !== 'ok') continue
    const legacySuspect = migrateLegacy && ev.ttftMs == null && ev.durMs != null
    const missingTiming = ev.durMs == null || ev.ttftMs == null
    const inWindow = ev.ts >= cutoff
    if (!legacySuspect && !(missingTiming && (migrateLegacy || inWindow))) continue

    const parsed = parseAntigravityEventId(ev.id)
    if (!parsed) {
      if (legacySuspect) patches.push({ id: ev.id, clearDur: true })
      continue
    }
    let list = byConv.get(parsed.convId)
    if (!list) {
      list = []
      byConv.set(parsed.convId, list)
    }
    list.push({ ev, stepIdx: parsed.stepIdx, legacySuspect })
  }

  for (const key of opts.checkedSigByConv.keys()) {
    if (!byConv.has(key)) opts.checkedSigByConv.delete(key)
  }

  if (byConv.size === 0) {
    return { patches, migrationComplete: migrateLegacy, dbReads: 0 }
  }

  const brainDirs = discoverAntigravityBrainDirs(opts.homeDir ?? defaultHomeDir())
  let anyLegacyDeferred = false
  let dbReads = 0
  let lastYield = Date.now()

  for (const [convId, items] of byConv) {
    const hasLegacy = items.some((it) => it.legacySuspect)
    const found = findAntigravityDbFile(convId, brainDirs, now)

    if (!found) {
      if (hasLegacy) {
        for (const it of items) {
          if (it.legacySuspect) patches.push({ id: it.ev.id, clearDur: true })
        }
      }
      opts.checkedSigByConv.set(convId, 'missing')
    } else if (found.state.hotWal) {
      if (hasLegacy) anyLegacyDeferred = true
    } else if (opts.checkedSigByConv.get(convId) !== found.state.sig) {
      const dbInfo = readAntigravityDbFile(found.dbPath, now)
      dbReads++
      if (dbInfo.hotWal || !dbInfo.sig) {
        if (hasLegacy) anyLegacyDeferred = true
      } else {
        for (const it of items) {
          const dbt = dbInfo.timings.get(it.stepIdx)
          if (it.legacySuspect) {
            if (dbt?.durMs != null && dbt.durMs > 0) {
              const nextTtft = dbt.ttftMs ?? it.ev.ttftMs
              if (it.ev.durMs !== dbt.durMs || it.ev.ttftMs !== nextTtft) {
                patches.push({ id: it.ev.id, ttftMs: nextTtft, durMs: dbt.durMs })
              }
            } else {
              patches.push({ id: it.ev.id, ttftMs: dbt?.ttftMs, clearDur: true })
            }
          } else {
            const nextTtft = it.ev.ttftMs ?? dbt?.ttftMs
            const nextDur = it.ev.durMs ?? dbt?.durMs
            if (nextTtft !== it.ev.ttftMs || nextDur !== it.ev.durMs) {
              patches.push({ id: it.ev.id, ttftMs: nextTtft, durMs: nextDur })
            }
          }
        }
        opts.checkedSigByConv.set(convId, found.state.sig)
      }
    }

    if (Date.now() - lastYield >= 12) {
      await new Promise<void>((r) => setImmediate(r))
      lastYield = Date.now()
    }
  }

  return {
    patches,
    migrationComplete: migrateLegacy && !anyLegacyDeferred,
    dbReads
  }
}
