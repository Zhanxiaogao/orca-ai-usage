import fs from 'node:fs'
import type { AdapterParseContext, CursorMeta, UsageAdapter } from './adapters/types.ts'
import type { UsageEvent } from './protocol.ts'
import type { WorktreeResolver } from './worktree.ts'

export type FileCursor = {
  size: number
  mtimeMs: number
  offset: number
  meta: CursorMeta
}

export type CursorMap = Record<string, FileCursor>
export type ScanAdapterResult = { events: UsageEvent[]; fileCount: number; changedFiles: number }

const CHUNK_BYTES = 256 * 1024
const MAX_LINE_CHARS = 96_000
const RETENTION_SCAN_MS = 185 * 86_400_000
const RELEVANT_RE = /"usage"|"token_count"|"token_usage_record"|"turn_context"|"session_meta"|"response_item"|"api-request"|"assistant"|"user"|"model"|"ERROR"|"error"|Workspaces/

function compactHugeLine(head: string): string {
  if (!head.includes('"response_item"')) return ''
  const ts = head.match(/"timestamp"\s*:\s*"([^"]+)"/)?.[1] || ''
  const pt = head.match(/"payload"\s*:\s*\{[^}]*?"type"\s*:\s*"([^"]+)"/)?.[1] || ''
  const role = head.match(/"role"\s*:\s*"([^"]+)"/)?.[1] || ''
  return ts ? JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: pt, role } }) : ''
}

function readJsonlFiltered(fd: number, startOffset: number, maxBytes: number, isHot: boolean): { text: string; consumed: number } {
  const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(4096, maxBytes)))
  const kept: string[] = []
  let pos = 0
  let carry = ''
  let carryBytes = 0
  let hugeHead = ''
  let droppingHuge = false

  while (pos < maxBytes) {
    const toRead = Math.min(buf.length, maxBytes - pos)
    const n = fs.readSync(fd, buf, 0, toRead, startOffset + pos)
    if (n <= 0) break
    pos += n
    let segStart = 0
    for (let i = 0; i < n; i++) {
      if (buf[i] !== 0x0a) continue
      const piece = buf.subarray(segStart, i)
      if (droppingHuge) {
        const line = compactHugeLine(hugeHead)
        if (line) kept.push(line)
        droppingHuge = false
        hugeHead = ''
      } else {
        const line = carry ? carry + piece.toString('utf8') : piece.toString('utf8')
        if (line && RELEVANT_RE.test(line)) kept.push(line.length > MAX_LINE_CHARS && line.includes('"response_item"') && !line.includes('"usage"') ? compactHugeLine(line.slice(0, 2048)) : line)
      }
      carry = ''
      carryBytes = 0
      segStart = i + 1
    }
    if (segStart < n) {
      const rem = buf.subarray(segStart, n)
      carryBytes += rem.length
      if (!droppingHuge) {
        carry += rem.toString('utf8')
        if (carry.length > MAX_LINE_CHARS && !carry.includes('"usage"') && !carry.includes('"input_tokens"')) {
          droppingHuge = true
          hugeHead = carry.slice(0, 2048)
          carry = ''
        }
      }
    }
  }

  if (carryBytes > 0) {
    if (isHot) return { text: kept.join('\n'), consumed: Math.max(0, pos - carryBytes) }
    const tail = droppingHuge ? compactHugeLine(hugeHead) : carry
    if (tail && RELEVANT_RE.test(tail)) kept.push(tail)
  }
  return { text: kept.join('\n'), consumed: pos }
}

function scanOneFile(
  filePath: string,
  adapter: UsageAdapter,
  cursors: CursorMap,
  homeDir: string,
  resolveWorktree: WorktreeResolver,
  skipAncient: boolean,
  preStat?: fs.Stats
): UsageEvent[] | null {
  let st: fs.Stats
  if (preStat) {
    st = preStat
  } else {
    try {
      st = fs.statSync(filePath)
    } catch {
      return null
    }
  }
  if (!st.isFile() || st.size === 0) return null

  const prev = cursors[filePath]
  if (prev && prev.size === st.size && prev.offset === st.size && Math.abs(prev.mtimeMs - st.mtimeMs) < 1) {
    return null
  }
  if (!prev && skipAncient && Date.now() - st.mtimeMs > RETENTION_SCAN_MS) {
    cursors[filePath] = { size: st.size, mtimeMs: st.mtimeMs, offset: st.size, meta: {} }
    return []
  }

  const reset = !prev || !adapter.supportsIncremental || st.size < prev.offset || st.mtimeMs < prev.mtimeMs - 1000
  const startOffset = reset ? 0 : prev.offset
  const maxBytes = st.size - startOffset
  if (maxBytes <= 0) return null

  let text = ''
  let consumed = maxBytes
  if (adapter.supportsIncremental) {
    let fd = -1
    try {
      fd = fs.openSync(filePath, 'r')
      const res = readJsonlFiltered(fd, startOffset, maxBytes, Date.now() - st.mtimeMs < 5000)
      text = res.text
      consumed = res.consumed
    } catch {
      return null
    } finally {
      if (fd >= 0) try { fs.closeSync(fd) } catch {}
    }
    if (consumed <= 0) return null
  } else {
    try {
      text = fs.readFileSync(filePath, 'utf8')
    } catch {
      return null
    }
  }

  const meta: CursorMeta = reset ? {} : { ...prev.meta }
  const parsed = text
    ? adapter.parseChunk(text, startOffset, { filePath, homeDir, resolveWorktree, meta })
    : []
  cursors[filePath] = { size: st.size, mtimeMs: st.mtimeMs, offset: startOffset + consumed, meta }
  return parsed
}

export function scanAdapterFiles(
  adapter: UsageAdapter,
  cursors: CursorMap,
  opts: { homeDir: string; resolveWorktree: WorktreeResolver; files?: string[] }
): ScanAdapterResult {
  const files = opts.files ?? adapter.discoverFiles(opts.homeDir)
  const events: UsageEvent[] = []
  let changedFiles = 0
  for (const filePath of files) {
    const parsed = scanOneFile(filePath, adapter, cursors, opts.homeDir, opts.resolveWorktree, !opts.files)
    if (parsed !== null) {
      changedFiles++
      if (parsed.length) events.push(...parsed)
    }
  }
  return { events, fileCount: files.length, changedFiles }
}

export async function scanAdapterFilesAsync(
  adapter: UsageAdapter,
  cursors: CursorMap,
  opts: {
    homeDir: string
    resolveWorktree: WorktreeResolver
    onBatch?: (batch: UsageEvent[]) => void
    resetCursors?: boolean
  }
): Promise<ScanAdapterResult> {
  const rawFiles = adapter.discoverFiles(opts.homeDir)
  const withStat: { f: string; m: number; st?: fs.Stats }[] = []
  let lastYield = Date.now()

  for (let i = 0; i < rawFiles.length; i++) {
    const f = rawFiles[i]
    if (opts.resetCursors) delete cursors[f]
    try {
      const st = fs.statSync(f)
      withStat.push({ f, m: st.mtimeMs, st })
    } catch {
      // File disappeared between discover and stat
    }
    if (Date.now() - lastYield >= 12) {
      await new Promise<void>((r) => setImmediate(r))
      lastYield = Date.now()
    }
  }
  withStat.sort((a, b) => b.m - a.m)

  const events: UsageEvent[] = []
  let pendingBatch: UsageEvent[] = []
  let changedFiles = 0
  lastYield = Date.now()

  for (let i = 0; i < withStat.length; i++) {
    const parsed = scanOneFile(
      withStat[i].f,
      adapter,
      cursors,
      opts.homeDir,
      opts.resolveWorktree,
      true,
      withStat[i].st
    )
    if (parsed !== null) {
      changedFiles++
      if (parsed.length) {
        events.push(...parsed)
        pendingBatch.push(...parsed)
      }
    }
    if (Date.now() - lastYield >= 12) {
      if (opts.onBatch && pendingBatch.length >= 25) {
        opts.onBatch(pendingBatch)
        pendingBatch = []
      }
      await new Promise<void>((r) => setImmediate(r))
      lastYield = Date.now()
    }
  }
  if (opts.onBatch && pendingBatch.length) opts.onBatch(pendingBatch)
  return { events, fileCount: rawFiles.length, changedFiles }
}
