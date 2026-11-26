import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

export type StepTiming = { startMs?: number; ttftMs?: number; durMs?: number }
export type AgyDbInfo = { cwd?: string; timings: Map<number, StepTiming> }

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

const dbMemo = new Map<string, { sig: number; info: AgyDbInfo }>()

export function readAntigravityDb(transcriptPath: string, convId: string): AgyDbInfo {
  const timings = new Map<number, StepTiming>()
  const dbPath = path.resolve(path.dirname(transcriptPath), '../../../../conversations', `${convId}.db`)
  if (!fs.existsSync(dbPath)) return { timings }
  try {
    const dbStat = fs.statSync(dbPath)
    const walPath = `${dbPath}-wal`
    const walMtime = fs.existsSync(walPath) ? fs.statSync(walPath).mtimeMs : 0
    if (walMtime > 0 && Date.now() - walMtime < 1500) {
      return dbMemo.get(dbPath)?.info ?? { timings }
    }
    const sig = Math.round(dbStat.mtimeMs + walMtime)
    const hit = dbMemo.get(dbPath)
    if (hit && hit.sig === sig) return hit.info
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
    const info: AgyDbInfo = { cwd, timings }
    dbMemo.set(dbPath, { sig, info })
    return info
  } catch {
    return { timings }
  }
}
