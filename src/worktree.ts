import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type WorktreeMatch = {
  project: string
  branch?: string
}

export type WorktreeResolver = (cwd?: string, fallbackBranch?: string) => WorktreeMatch

export function defaultOrcaAppDataDir(homeDir = os.homedir()): string {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'orca')
  }
  if (process.platform === 'win32') {
    const base =
      homeDir !== os.homedir()
        ? path.join(homeDir, 'AppData', 'Roaming')
        : process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
    return path.join(base, 'orca')
  }
  const base =
    homeDir !== os.homedir()
      ? path.join(homeDir, '.config')
      : process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config')
  return path.join(base, 'orca')
}

export function defaultOrcaHistoryPath(homeDir = os.homedir()): string {
  return path.join(defaultOrcaAppDataDir(homeDir), 'orca-usage-worktree-history.json')
}

function parseWorkspacePath(cleanPath: string): { project: string; slug?: string } {
  const norm = cleanPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const wsMatch = norm.match(/\/orca\/workspaces\/([^/]+)\/([^/]+)(?:\/|$)/)
  if (wsMatch) return { project: wsMatch[1], slug: wsMatch[2] }
  const base = path.posix.basename(norm)
  return { project: base || 'unknown' }
}

const MISSING_TTL_MS = 5000
const resolverCache = new Map<
  string,
  { exists: boolean; mtimeMs: number; size: number; checkedAt: number; resolver: WorktreeResolver }
>()

function buildFallbackResolver(): WorktreeResolver {
  return (cwd?: string, fallbackBranch?: string): WorktreeMatch => {
    if (!cwd) return { project: 'unknown', branch: fallbackBranch || undefined }
    const norm = cwd.replace(/^file:\/\//, '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (!norm) return { project: 'unknown', branch: fallbackBranch || undefined }
    const ws = parseWorkspacePath(norm)
    return { project: ws.project, branch: fallbackBranch || ws.slug || undefined }
  }
}

export function createWorktreeResolver(historyFile = defaultOrcaHistoryPath()): WorktreeResolver {
  const now = Date.now()
  const cached = resolverCache.get(historyFile)
  let st: fs.Stats | null = null
  if (cached && !cached.exists && now - cached.checkedAt < MISSING_TTL_MS) {
    return cached.resolver
  }
  try {
    st = fs.statSync(historyFile)
  } catch {
    st = null
  }
  if (!st || !st.isFile()) {
    const resolver = cached && !cached.exists ? cached.resolver : buildFallbackResolver()
    resolverCache.set(historyFile, { exists: false, mtimeMs: 0, size: 0, checkedAt: now, resolver })
    return resolver
  }
  if (cached && cached.exists && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.resolver
  }

  const entries: { dir: string; project: string; branch?: string }[] = []
  try {
    const raw = JSON.parse(fs.readFileSync(historyFile, 'utf8')) as { worktrees?: [string, string][] }
    const byProjId = new Map<string, string>()
    const parsed: { projId: string; dir: string; branch: string }[] = []
    for (const item of raw.worktrees ?? []) {
      if (!Array.isArray(item) || typeof item[0] !== 'string') continue
      const sep = item[0].indexOf('::')
      const projId = sep >= 0 ? item[0].slice(0, sep) : ''
      const dir = (sep >= 0 ? item[0].slice(sep + 2) : item[0]).replace(/\\/g, '/').replace(/\/+$/, '')
      if (!dir) continue
      const ws = parseWorkspacePath(dir)
      if (projId && !ws.slug && !byProjId.has(projId)) byProjId.set(projId, ws.project)
      parsed.push({ projId, dir, branch: typeof item[1] === 'string' ? item[1].trim() : '' })
    }
    for (const p of parsed) {
      const ws = parseWorkspacePath(p.dir)
      const project = byProjId.get(p.projId) || ws.project
      entries.push({ dir: p.dir, project, branch: p.branch || ws.slug })
    }
    entries.sort((a, b) => b.dir.length - a.dir.length)
  } catch {
    // Ignore malformed or unreadable history file
  }

  const resolver: WorktreeResolver = (cwd?: string, fallbackBranch?: string): WorktreeMatch => {
    if (!cwd) return { project: 'unknown', branch: fallbackBranch || undefined }
    const norm = cwd.replace(/^file:\/\//, '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (!norm) return { project: 'unknown', branch: fallbackBranch || undefined }
    for (const e of entries) {
      if (norm === e.dir || norm.startsWith(e.dir + '/')) {
        return { project: e.project, branch: e.branch || fallbackBranch || undefined }
      }
    }
    const ws = parseWorkspacePath(norm)
    return { project: ws.project, branch: fallbackBranch || ws.slug || undefined }
  }
  if (resolverCache.size > 32) resolverCache.clear()
  resolverCache.set(historyFile, { exists: true, mtimeMs: st.mtimeMs, size: st.size, checkedAt: now, resolver })
  return resolver
}
