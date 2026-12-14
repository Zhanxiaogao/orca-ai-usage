import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

export type StepTiming = { startMs?: number; ttftMs?: number; durMs?: number }
export type AgyDbInfo = {
  cwd?: string
  timings: Map<number, StepTiming>
  exists?: boolean
  hotWal?: boolean
  sig?: string
}
export type AgyDbFileState = {
  exists: boolean
  sig: string
  hotWal: boolean
  sortKey: number
  totalSize: number
}

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let res = 0n
  let shift = 0n
  while (pos < buf.length) {
    const b = buf[pos++]
    res |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return [Number(res), pos]
    shift += 7n
  }
  return [Number(res), pos]
}

function asTimestampMs(buf: Uint8Array): number | undefined {
  let pos = 0
  let sec = 0
  let nanos = 0
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos)
    pos = p1
    const fn = tag >>> 3
    const wt = tag & 7
    if (wt === 0) {
      const [v, p2] = readVarint(buf, pos)
      pos = p2
      if (fn === 1) sec = v
      else if (fn === 2) nanos = v
    } else break
  }
  return sec > 1e9 && sec < 3e9 ? Math.round(sec * 1000 + nanos / 1e6) : undefined
}

function parseStepMetadata(buf: Uint8Array): StepTiming {
  let pos = 0
  const tsMap = new Map<number, number>()
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos)
    pos = p1
    const fn = tag >>> 3
    const wt = tag & 7
    if (wt === 0) [, pos] = readVarint(buf, pos)
    else if (wt === 2) {
      const [len, p2] = readVarint(buf, pos)
      pos = p2
      const sub = buf.subarray(pos, pos + len)
      pos += len
      if (fn === 1 || fn === 6 || fn === 7 || fn === 8) {
        const ms = asTimestampMs(sub)
        if (ms) tsMap.set(fn, ms)
      }
    } else if (wt === 1) pos += 8
    else if (wt === 5) pos += 4
    else break
  }
  const startMs = tsMap.get(1)
  const firstMs = tsMap.get(6)
  const endMs = tsMap.get(7) || tsMap.get(8)
  return {
    startMs,
    ttftMs: startMs && firstMs && firstMs >= startMs ? firstMs - startMs : undefined,
    durMs: startMs && endMs && endMs >= startMs ? endMs - startMs : undefined
  }
}

const WAL_HOT_MS = 1500
const DB_MEMO_MAX = 512
const dbMemo = new Map<string, { sig: string; info: AgyDbInfo }>()

function statBigIntSafe(p: string): fs.BigIntStats | null {
  try {
    const st = fs.statSync(p, { bigint: true })
    return st.isFile() ? st : null
  } catch {
    return null
  }
}

export function statAntigravityDbFile(dbPath: string, now = Date.now()): AgyDbFileState {
  const dbStat = statBigIntSafe(dbPath)
  if (!dbStat) return { exists: false, sig: '', hotWal: false, sortKey: 0, totalSize: 0 }
  const walStat = statBigIntSafe(`${dbPath}-wal`)
  const dbMtimeMs = Number(dbStat.mtimeNs) / 1e6
  const walMtimeMs = walStat ? Number(walStat.mtimeNs) / 1e6 : 0
  const walMtimeNs = walStat ? walStat.mtimeNs : 0n
  const walSize = walStat ? walStat.size : 0n
  const hotWal = walMtimeMs > 0 && now - walMtimeMs < WAL_HOT_MS
  const sig = `${dbStat.mtimeNs}:${dbStat.size}:${walMtimeNs}:${walSize}`
  return {
    exists: true,
    sig,
    hotWal,
    sortKey: Math.max(dbMtimeMs, walMtimeMs),
    totalSize: Number(dbStat.size + walSize)
  }
}

export function findAntigravityDbFile(
  convId: string,
  brainDirs: readonly string[],
  now = Date.now()
): { dbPath: string; state: AgyDbFileState } | null {
  let best: { dbPath: string; state: AgyDbFileState } | null = null
  const seen = new Set<string>()
  for (const brainDir of brainDirs) {
    const dbPath = path.resolve(brainDir, '..', 'conversations', `${convId}.db`)
    if (seen.has(dbPath)) continue
    seen.add(dbPath)
    const state = statAntigravityDbFile(dbPath, now)
    if (!state.exists) continue
    if (
      !best ||
      state.sortKey > best.state.sortKey ||
      (state.sortKey === best.state.sortKey && state.totalSize > best.state.totalSize)
    ) {
      best = { dbPath, state }
    }
  }
  return best
}

export function readAntigravityDbFile(dbPath: string, now = Date.now()): AgyDbInfo {
  const timings = new Map<number, StepTiming>()
  const state = statAntigravityDbFile(dbPath, now)
  if (!state.exists) {
    dbMemo.delete(dbPath)
    return { timings, exists: false }
  }
  if (state.hotWal) {
    const prev = dbMemo.get(dbPath)?.info
    return prev ? { ...prev, exists: true, hotWal: true } : { timings, exists: true, hotWal: true }
  }
  const hit = dbMemo.get(dbPath)
  if (hit && hit.sig === state.sig) return hit.info

  try {
    const req = createRequire(import.meta.url)
    const { DatabaseSync } = req('node:sqlite') as { DatabaseSync: new (p: string, o: object) => any }
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true })
    let cwd: string | undefined
    try {
      const meta = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get() as { data?: Uint8Array } | undefined
      if (meta?.data) {
        const str = Buffer.from(meta.data).toString('utf8')
        const m = str.match(/file:\/\/(\/[A-Za-z0-9_./ -]+)/)
        if (m) cwd = m[1].trim()
      }
      const rows = db.prepare('SELECT idx, metadata FROM steps').all() as { idx: number; metadata?: Uint8Array }[]
      for (const r of rows) {
        if (r.metadata) timings.set(Number(r.idx), parseStepMetadata(r.metadata))
      }
    } finally {
      db.close()
    }
    const info: AgyDbInfo = { cwd, timings, exists: true, hotWal: false, sig: state.sig }
    if (dbMemo.size >= DB_MEMO_MAX && !dbMemo.has(dbPath)) dbMemo.clear()
    dbMemo.set(dbPath, { sig: state.sig, info })
    return info
  } catch {
    return { timings, exists: true, hotWal: false }
  }
}

export function readAntigravityDb(transcriptPath: string, convId: string): AgyDbInfo {
  const dbPath = path.resolve(path.dirname(transcriptPath), '../../../../conversations', `${convId}.db`)
  return readAntigravityDbFile(dbPath)
}
