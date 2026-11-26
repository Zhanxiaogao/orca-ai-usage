import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SourceId, UsageEvent } from '../protocol.ts'
import type { WorktreeResolver } from '../worktree.ts'

export type CursorMeta = {
  sessionId?: string
  cwd?: string
  branch?: string
  model?: string
  reqModel?: string
  lastTotalTokens?: number
  lastCallStartTs?: number
  firstRespTs?: number
  lastReqId?: string
  lastReqTs?: number
  lastReqModel?: string
  prevStepTs?: number
}

export type AdapterParseContext = {
  filePath: string
  homeDir: string
  resolveWorktree: WorktreeResolver
  meta: CursorMeta
}

export type UsageAdapter = {
  id: SourceId
  name: string
  displayPath: string
  supportsIncremental: boolean
  discoverFiles(homeDir?: string): string[]
  parseChunk(content: string, offset: number, ctx: AdapterParseContext): UsageEvent[]
}

export function walkFiles(dir: string, pred: (fullPath: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(full, pred, out)
    else if (ent.isFile() && pred(full)) out.push(full)
  }
  return out
}

const modelNormCache = new Map<string, string>()

export function normalizeModelName(raw: string): string {
  const cached = modelNormCache.get(raw)
  if (cached !== undefined) return cached
  let m = (raw || '').trim()
  if (!m || m === '<synthetic>') return m || 'unknown'
  m = m.replace(/\[\d+[km]\]$/i, '').replace(/:(free|beta|latest)$/i, '').replace(/@[a-z0-9-]+$/i, '')
  if (m.includes('/')) {
    const parts = m.split('/').filter(Boolean)
    m = parts[parts.length - 1] || m
  }
  m = m.replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-20\d{6}$/, '')
  m = m.replace(/-(minimal|low|medium|high|xhigh|max|thinking)$/i, '')
  m = m.replace(/-(1m|200k)$/i, '')
  const res = m.toLowerCase()
  if (modelNormCache.size < 2000) modelNormCache.set(raw, res)
  return res
}

export function parseIsoMs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.round(v) : Math.round(v * 1000)
  if (typeof v === 'string' && v) {
    const t = Date.parse(v)
    if (Number.isFinite(t)) return t
  }
  return 0
}

export function normalizeErrorStatus(raw: unknown): string {
  const s = String(raw || '').trim()
  if (!s) return '上游错误'
  if (/429|rate.?limit|quota|too many/i.test(s)) return '429 限流'
  if (/401|403|auth/i.test(s)) return '认证错误'
  if (/5\d\d|overloaded|internal|upstream|bad gateway|timeout/i.test(s)) return '500 上游错误'
  return s.length > 24 ? s.slice(0, 24) : s
}

export function defaultHomeDir(): string {
  return os.homedir()
}
