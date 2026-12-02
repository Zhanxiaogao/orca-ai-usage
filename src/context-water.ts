import fs from 'node:fs'
import path from 'node:path'
import { readAntigravityDb } from './adapters/antigravity-db.ts'
import { defaultHomeDir, parseIsoMs } from './adapters/types.ts'
import { isPathInside, normFsPath, sessionPrefix, type OrcaAgentSnapshot } from './orca-agents.ts'
import { SOURCE_META } from './query.ts'
import type { SourceId, UsageEvent } from './protocol.ts'
import type { WorktreeResolver } from './worktree.ts'

export const ACTIVE_CONTEXT_WINDOW_MS = 15 * 60_000
const CONTEXT_BASE_1M = 1_000_000
const HEAD_READ_BYTES = 64 * 1024
const TAIL_READ_BYTES = 256 * 1024

export type ActiveSessionContext = {
  key: string
  source: SourceId
  session: string
  title?: string
  project: string
  branch?: string
  cwd?: string
  terminalId?: string
  running?: boolean
  label: string
  ts: number
  contextTokens: number
}

export type ContextWaterReport = {
  active: ActiveSessionContext[]
  top: ActiveSessionContext | null
  exceeded: ActiveSessionContext[]
  level: 'normal' | 'warning' | 'danger'
}

export function fmtContextK(tokens: number): string {
  const k = tokens / 1000
  if (k >= 10) return `${Math.round(k)}k`
  if (k >= 1) return `${Number(k.toFixed(1))}k`
  return `${Math.max(0, Math.round(tokens))}`
}

function readSliceUtf8(fd: number, pos: number, len: number): string {
  if (len <= 0) return ''
  const buf = Buffer.allocUnsafe(len)
  const n = fs.readSync(fd, buf, 0, len, pos)
  return buf.subarray(0, n).toString('utf8')
}

function unescapeLogText(raw: string): string {
  return raw.replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\\t/g, ' ').replace(/\\"/g, '"')
}

function extractShortTitle(headText: string): string | undefined {
  const unescaped = unescapeLogText(headText)
  const m = unescaped.match(/<USER_REQUEST>\s*([^\r\n<]+)/)
  if (!m?.[1]) return undefined
  const clean = m[1]
    .replace(/\/(?:Users|home)\/[^\s，)）"']+/g, (p) => path.posix.basename(p))
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return undefined
  return clean.length > 14 ? `${clean.slice(0, 14)}…` : clean
}

function extractHeadWorkspace(headText: string): string | undefined {
  const unescaped = unescapeLogText(headText)
  const m1 = unescaped.match(/Active Workspaces:\s*\n-\s*([^\r\n"<]+)/)
  if (m1?.[1]) return m1[1].trim()
  const m2 = unescaped.match(/Command Working Directory:\s*([^\r\n"<]+)/)
  return m2?.[1]?.trim()
}

function formatSessionLabel(project: string, branch?: string, title?: string, session?: string): string {
  const ws = project && project !== 'unknown'
    ? (branch && branch !== 'main' && branch !== 'master' ? `${project}/${branch}` : project)
    : ''
  if (ws) return ws
  if (title) return title
  return session ? session.slice(0, 8) : '未知会话'
}

const agySessionCache = new Map<
  string,
  { mtimeMs: number; size: number; item: ActiveSessionContext | null }
>()

function statFileSafe(p: string): fs.Stats | null {
  try {
    return fs.statSync(p)
  } catch {
    return null
  }
}

function scanAntigravityActiveSessions(
  homeDir: string,
  cutoffTs: number,
  resolveWorktree: WorktreeResolver
): ActiveSessionContext[] {
  const brainDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain')
  const out: ActiveSessionContext[] = []
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true })
  } catch {
    return out
  }

  for (const d of entries) {
    if (!d.isDirectory() || d.name.startsWith('.')) continue
    const logsDir = path.join(brainDir, d.name, '.system_generated', 'logs')
    const compactFile = path.join(logsDir, 'transcript.jsonl')
    let targetFile = compactFile
    let st = statFileSafe(compactFile)
    if (!st) {
      targetFile = path.join(logsDir, 'transcript_full.jsonl')
      st = statFileSafe(targetFile)
    }
    if (!st || st.mtimeMs < cutoffTs || st.size <= 0) continue

    const hit = agySessionCache.get(targetFile)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      if (hit.item && hit.item.ts >= cutoffTs) out.push(hit.item)
      continue
    }

    let found: ActiveSessionContext | null = null
    let fd = -1
    try {
      fd = fs.openSync(targetFile, 'r')
      const head = readSliceUtf8(fd, 0, Math.min(st.size, HEAD_READ_BYTES))
      const tailOffset = Math.max(0, st.size - TAIL_READ_BYTES)
      const tail = readSliceUtf8(fd, tailOffset, st.size - tailOffset)
      const lines = tail.split('\n')
      if (tailOffset > 0 && lines.length > 1) lines.shift()

      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim()
        if (!line) continue
        let row: Record<string, unknown>
        try {
          row = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        const isPlanner = row.type === 'PLANNER_RESPONSE'
        const hasTokens = row.input_tokens != null || row.cache_read_tokens != null
        if (!isPlanner && !hasTokens) continue

        const rowTs = parseIsoMs(row.created_at) || st.mtimeMs
        if (rowTs < cutoffTs) break
        const ctxTokens = Math.max(0, Number(row.input_tokens || 0)) + Math.max(0, Number(row.cache_read_tokens || 0))
        if (ctxTokens <= 0) continue

        const cwd = extractHeadWorkspace(head) || readAntigravityDb(targetFile, d.name).cwd
        const wt = resolveWorktree(cwd)
        const title = extractShortTitle(head)
        const session = d.name.slice(0, 12)
        found = {
          key: `antigravity:${session}`,
          source: 'antigravity',
          session,
          title,
          project: wt.project,
          branch: wt.branch,
          cwd,
          label: formatSessionLabel(wt.project, wt.branch, title, session),
          ts: rowTs,
          contextTokens: ctxTokens
        }
        out.push(found)
        break
      }
      if (agySessionCache.size > 256) agySessionCache.clear()
      agySessionCache.set(targetFile, { mtimeMs: st.mtimeMs, size: st.size, item: found })
    } catch {
      // Ignore transient read errors while a transcript is being written
    } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd) } catch { /* ignore */ }
      }
    }
  }
  return out
}

export function singleTurnContextTokens(ev: UsageEvent): number {
  if (ev.source === 'claude') return ev.input + ev.cached + ev.cacheWrite
  return ev.input + ev.cached
}

export function evaluateContextWater(opts: {
  events: UsageEvent[]
  enabledSources: Set<SourceId>
  homeDir?: string
  resolveWorktree: WorktreeResolver
  warnK: number
  dangerK: number
  now?: number
  agentSnapshot?: OrcaAgentSnapshot | null
}): ContextWaterReport {
  const now = opts.now ?? Date.now()
  const cutoff = now - ACTIVE_CONTEXT_WINDOW_MS
  const bySession = new Map<string, ActiveSessionContext>()

  if (opts.enabledSources.has('antigravity')) {
    const agyList = scanAntigravityActiveSessions(opts.homeDir || defaultHomeDir(), cutoff, opts.resolveWorktree)
    for (const item of agyList) bySession.set(item.key, item)
  }

  for (let i = opts.events.length - 1; i >= 0; i--) {
    const ev = opts.events[i]
    if (ev.ts < cutoff) break
    if (!opts.enabledSources.has(ev.source) || ev.status !== 'ok') continue
    const key = `${ev.source}:${ev.session}`
    if (bySession.has(key)) continue
    const ctxTokens = singleTurnContextTokens(ev)
    if (ctxTokens <= 0) continue
    bySession.set(key, {
      key,
      source: ev.source,
      session: ev.session,
      project: ev.project,
      branch: ev.branch,
      cwd: ev.cwd,
      label: `${SOURCE_META[ev.source].name} · ${formatSessionLabel(ev.project, ev.branch, undefined, ev.session)}`,
      ts: ev.ts,
      contextTokens: ctxTokens
    })
  }

  const snap = opts.agentSnapshot
  const filtered: ActiveSessionContext[] = []
  for (const item of bySession.values()) {
    const pfx = sessionPrefix(item.session)
    const live = snap?.runningByPrefix.get(pfx)
    if (live) {
      filtered.push({ ...item, terminalId: live.terminalId, running: true })
      continue
    }
    if (snap?.closedPrefixes.has(pfx)) continue
    if (snap?.emptyWorkspacePaths.length && item.cwd) {
      const nc = normFsPath(item.cwd)
      if (snap.emptyWorkspacePaths.some((wp) => isPathInside(nc, wp))) continue
    }
    filtered.push(item)
  }

  const active = filtered.sort((a, b) => b.contextTokens - a.contextTokens || b.ts - a.ts)
  const top = active[0] || null
  const warnTokens = Math.max(1, opts.warnK) * 1000
  const dangerTokens = Math.max(opts.warnK, opts.dangerK) * 1000
  const exceeded = active.filter((s) => s.contextTokens >= warnTokens)
  const level: 'normal' | 'warning' | 'danger' = !top || top.contextTokens < warnTokens
    ? 'normal'
    : top.contextTokens >= dangerTokens
      ? 'danger'
      : 'warning'

  return { active, top, exceeded, level }
}

export function buildContextAlertTooltip(exceeded: ActiveSessionContext[], dangerK: number): string {
  const items = exceeded.slice(0, 3).map((s) => {
    const pct = ((s.contextTokens / CONTEXT_BASE_1M) * 100).toFixed(0)
    return `${s.label} ${fmtContextK(s.contextTokens)} (${pct}%/1M)`
  })
  if (exceeded.length > 3) items.push(`+${exceeded.length - 3}个`)
  return `ctx 预警 (高危≥${dangerK}k) ｜ ${items.join(' · ')}`.slice(0, 256)
}
