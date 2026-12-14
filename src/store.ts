import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { StorageApi } from 'orca/host'
import type { JsonValue } from 'orca/worker'
import type { AgyTimingPatch } from './adapters/antigravity.ts'
import type { PriceCatalog } from './pricing.ts'
import { ALL_SOURCES, DEFAULT_CONFIG, type SourceId, type UsageConfig, type UsageEvent } from './protocol.ts'
import type { CursorMap } from './scanner.ts'

const DAY_MS = 86_400_000
export const RETENTION_DAYS = 180
export const ANTIGRAVITY_TIMING_SCHEMA_VERSION = 2
const KEY_CONFIG = 'usage:config:v1'
const PRUNE_INTERVAL_MS = 60_000
let tmpWriteSeq = 0

export function normalizeEnabledSources(raw: unknown, fallback: readonly SourceId[]): SourceId[] {
  if (!Array.isArray(raw)) return [...fallback]
  const seen = new Set<SourceId>()
  const out: SourceId[] = []
  for (const item of raw) {
    if (typeof item === 'string' && (ALL_SOURCES as readonly string[]).includes(item)) {
      const id = item as SourceId
      if (!seen.has(id)) {
        seen.add(id)
        out.push(id)
      }
    }
  }
  return out
}

export function defaultPluginCacheDir(homeDir = os.homedir()): string {
  if (homeDir !== os.homedir()) {
    return path.join(homeDir, '.cache', 'orca-ai-usage')
  }
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Caches', 'orca-ai-usage')
  }
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), 'orca-ai-usage')
  }
  return path.join(process.env.XDG_CACHE_HOME || path.join(homeDir, '.cache'), 'orca-ai-usage')
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.${++tmpWriteSeq}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
    fs.renameSync(tmp, filePath)
  } catch {
    // Ignore disk cache write errors so worker never crashes
  }
}

async function writeJsonAtomicAsync(filePath: string, data: unknown): Promise<void> {
  try {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.${++tmpWriteSeq}.tmp`
    await fs.promises.writeFile(tmp, JSON.stringify(data), 'utf8')
    await fs.promises.rename(tmp, filePath)
  } catch {
    // Ignore disk cache write errors so worker never crashes
  }
}

export class UsageStore {
  private byId = new Map<string, UsageEvent>()
  private sortedCache: UsageEvent[] | null = null
  private loadedSources = new Set<SourceId>()
  private dirtySources = new Set<SourceId>()
  private antigravityTimingVersion = ANTIGRAVITY_TIMING_SCHEMA_VERSION
  private saveChain: Promise<void> = Promise.resolve()
  private lastPruneAt = 0
  public hasPersistedConfig = false
  public cursors: CursorMap = {}
  public fileCounts: Record<SourceId, number> = { claude: 0, codex: 0, antigravity: 0, gemini: 0 }
  public config: UsageConfig = { ...DEFAULT_CONFIG, enabledSources: [...DEFAULT_CONFIG.enabledSources], customPrices: {} }
  public syncedPrices: PriceCatalog = {}
  public pricesSyncedAt = 0
  public updatedAt = Date.now()
  private newIds = new Set<string>()
  private cacheDir: string

  constructor(homeDir = os.homedir()) {
    this.cacheDir = defaultPluginCacheDir(homeDir)
  }

  private cacheFile(name: string): string {
    return path.join(this.cacheDir, name)
  }

  private shardFile(src: SourceId): string {
    return this.cacheFile(`events-${src}-v1.json`)
  }

  private loadShardIntoMemory(src: SourceId): boolean {
    const doc = readJsonSafe<{ updatedAt?: number; timingSchemaVersion?: number; events?: UsageEvent[] }>(this.shardFile(src))
    if (!doc || !Array.isArray(doc.events)) return false
    if (doc.updatedAt && doc.updatedAt > this.updatedAt) this.updatedAt = doc.updatedAt
    if (src === 'antigravity') {
      this.antigravityTimingVersion = Number(doc.timingSchemaVersion || 1)
    }
    for (const ev of doc.events) {
      if (ev?.id && ev.source === src) this.byId.set(ev.id, ev)
    }
    this.loadedSources.add(src)
    this.sortedCache = null
    return true
  }

  private migrateLegacyEventsIfNeeded(enabledSet: Set<SourceId>): boolean {
    const hasAnyShard = ALL_SOURCES.some((src) => fs.existsSync(this.shardFile(src)))
    if (hasAnyShard) return false
    const legacyPath = this.cacheFile('events-v1.json')
    const evDoc = readJsonSafe<{ updatedAt?: number; events?: UsageEvent[] }>(legacyPath)
    if (!evDoc || !Array.isArray(evDoc.events)) return false
    const updatedAt = evDoc.updatedAt || Date.now()
    if (evDoc.updatedAt) this.updatedAt = evDoc.updatedAt
    const grouped: Record<SourceId, UsageEvent[]> = { claude: [], codex: [], antigravity: [], gemini: [] }
    for (const ev of evDoc.events) {
      if (!ev?.id || !grouped[ev.source]) continue
      grouped[ev.source].push(ev)
      if (enabledSet.has(ev.source)) this.byId.set(ev.id, ev)
    }
    const agyVersion = grouped.antigravity.length > 0 ? 1 : ANTIGRAVITY_TIMING_SCHEMA_VERSION
    if (enabledSet.has('antigravity')) this.antigravityTimingVersion = agyVersion
    for (const src of ALL_SOURCES) {
      const payload: { updatedAt: number; timingSchemaVersion?: number; events: UsageEvent[] } = {
        updatedAt,
        events: grouped[src]
      }
      if (src === 'antigravity') payload.timingSchemaVersion = agyVersion
      writeJsonAtomic(this.shardFile(src), payload)
      if (enabledSet.has(src)) this.loadedSources.add(src)
    }
    this.sortedCache = null
    return true
  }

  async load(storage: StorageApi): Promise<void> {
    let rawCfg: Partial<UsageConfig> | null = null
    try {
      const fromStorage = (await storage.get(KEY_CONFIG)) as Partial<UsageConfig> | null
      if (fromStorage && typeof fromStorage === 'object') rawCfg = fromStorage
    } catch {
      // Ignore storage read failure and fall back to local cache config
    }
    if (!rawCfg) {
      rawCfg =
        readJsonSafe<Partial<UsageConfig>>(this.cacheFile('config-v1.json')) ||
        readJsonSafe<Partial<UsageConfig>>(this.cacheFile('config-fallback.json'))
    }
    if (rawCfg && typeof rawCfg === 'object') {
      this.hasPersistedConfig = true
      this.config = {
        ...DEFAULT_CONFIG,
        ...rawCfg,
        enabledSources: normalizeEnabledSources(rawCfg.enabledSources, DEFAULT_CONFIG.enabledSources),
        customPrices: rawCfg.customPrices && typeof rawCfg.customPrices === 'object' ? rawCfg.customPrices : {}
      }
    }
    const pr = readJsonSafe<{ syncedAt?: number; catalog?: PriceCatalog }>(this.cacheFile('prices-v1.json'))
    if (pr?.catalog) {
      this.syncedPrices = pr.catalog
      this.pricesSyncedAt = Number(pr.syncedAt || 0)
    }
    const cur = readJsonSafe<CursorMap>(this.cacheFile('cursors-v1.json'))
    if (cur && typeof cur === 'object') this.cursors = cur

    const enabledSet = new Set<SourceId>(this.config.enabledSources)
    if (!this.migrateLegacyEventsIfNeeded(enabledSet)) {
      for (const src of enabledSet) {
        this.loadShardIntoMemory(src)
      }
    }
    this.pruneOld()
  }

  ensureSourcesLoaded(sources: SourceId[]): { missingShard: SourceId[] } {
    const missingShard: SourceId[] = []
    let loadedAny = false
    for (const src of sources) {
      if (this.loadedSources.has(src)) continue
      if (this.loadShardIntoMemory(src)) {
        loadedAny = true
      } else {
        missingShard.push(src)
      }
    }
    if (loadedAny) this.pruneOld()
    return { missingShard }
  }

  async unloadDisabledSources(enabled: Set<SourceId>): Promise<void> {
    const dirtyDisabled = [...this.dirtySources].filter((src) => !enabled.has(src))
    if (dirtyDisabled.length > 0) {
      await this.saveEventsAndCursors()
    }
    let removed = false
    for (const [id, ev] of this.byId) {
      if (!enabled.has(ev.source)) {
        this.byId.delete(id)
        this.newIds.delete(id)
        removed = true
      }
    }
    for (const src of ALL_SOURCES) {
      if (!enabled.has(src)) {
        this.loadedSources.delete(src)
        this.dirtySources.delete(src)
        this.fileCounts[src] = 0
      }
    }
    if (removed) this.sortedCache = null
  }

  upsert(incoming: UsageEvent[], markNew = false): number {
    let added = 0
    for (const ev of incoming) {
      this.loadedSources.add(ev.source)
      this.dirtySources.add(ev.source)
      const prev = this.byId.get(ev.id)
      if (!prev) {
        this.byId.set(ev.id, ev)
        if (markNew) this.newIds.add(ev.id)
        added++
      } else {
        const earliestTs = Math.min(prev.ts, ev.ts)
        const spanDur = ev.ts > earliestTs ? ev.ts - earliestTs : undefined
        this.byId.set(ev.id, {
          ...prev,
          ...ev,
          ts: earliestTs,
          reqModel: ev.reqModel || prev.reqModel,
          ttftMs: prev.ttftMs ?? ev.ttftMs,
          durMs: Math.max(prev.durMs ?? 0, ev.durMs ?? 0, spanDur ?? 0) || undefined
        })
      }
    }
    if (incoming.length > 0) {
      this.sortedCache = null
      this.updatedAt = Date.now()
      if (this.updatedAt - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.pruneOld(this.updatedAt)
      }
    }
    return added
  }

  pruneOld(now = Date.now()): void {
    this.lastPruneAt = now
    const cutoff = now - RETENTION_DAYS * DAY_MS
    let removed = false
    for (const [id, ev] of this.byId) {
      if (ev.ts < cutoff) {
        this.byId.delete(id)
        this.newIds.delete(id)
        this.dirtySources.add(ev.source)
        removed = true
      }
    }
    if (removed) this.sortedCache = null
  }

  events(): UsageEvent[] {
    if (!this.sortedCache) this.sortedCache = [...this.byId.values()].sort((a, b) => a.ts - b.ts)
    return this.sortedCache
  }

  eventsSince(sinceTs: number): UsageEvent[] {
    const all = this.events()
    let lo = 0
    let hi = all.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (all[mid].ts < sinceTs) lo = mid + 1
      else hi = mid
    }
    return lo === 0 ? all : all.slice(lo)
  }

  hasNew(id: string): boolean { return this.newIds.has(id) }
  clearNewMarks(): void { this.newIds.clear() }
  hasDirtySources(): boolean { return this.dirtySources.size > 0 }

  needsAntigravityTimingMigration(): boolean {
    return this.loadedSources.has('antigravity') && this.antigravityTimingVersion < ANTIGRAVITY_TIMING_SCHEMA_VERSION
  }

  markAntigravityTimingMigrated(): void {
    if (this.antigravityTimingVersion < ANTIGRAVITY_TIMING_SCHEMA_VERSION) {
      this.antigravityTimingVersion = ANTIGRAVITY_TIMING_SCHEMA_VERSION
      this.dirtySources.add('antigravity')
    }
  }

  patchAntigravityTimings(patches: readonly AgyTimingPatch[]): number {
    let updated = 0
    for (const p of patches) {
      const prev = this.byId.get(p.id)
      if (!prev || prev.source !== 'antigravity') continue
      const nextTtft = p.ttftMs !== undefined ? p.ttftMs : prev.ttftMs
      const nextDur = p.clearDur ? undefined : p.durMs !== undefined ? p.durMs : prev.durMs
      if (nextTtft === prev.ttftMs && nextDur === prev.durMs) continue
      const next: UsageEvent = { ...prev }
      if (nextTtft !== undefined) next.ttftMs = nextTtft
      else delete next.ttftMs
      if (nextDur !== undefined) next.durMs = nextDur
      else delete next.durMs
      this.byId.set(p.id, next)
      this.dirtySources.add('antigravity')
      updated++
    }
    if (updated > 0) {
      this.sortedCache = null
      this.updatedAt = Date.now()
    }
    return updated
  }

  async saveConfig(storage: StorageApi): Promise<void> {
    this.hasPersistedConfig = true
    const serialized = JSON.parse(JSON.stringify(this.config)) as JsonValue
    writeJsonAtomic(this.cacheFile('config-v1.json'), serialized)
    try {
      await storage.set(KEY_CONFIG, serialized)
    } catch {
      // Local config-v1.json backup already persisted
    }
  }

  async savePrices(_storage?: StorageApi): Promise<void> {
    const payload = { syncedAt: this.pricesSyncedAt, catalog: this.syncedPrices }
    this.saveChain = this.saveChain.then(() => writeJsonAtomicAsync(this.cacheFile('prices-v1.json'), payload))
    await this.saveChain
  }

  async saveEventsAndCursors(_storage?: StorageApi): Promise<void> {
    const dirty = [...this.dirtySources]
    this.dirtySources.clear()
    const cursorsSnap = JSON.parse(JSON.stringify(this.cursors)) as CursorMap
    const updatedAtSnap = this.updatedAt
    const shards: { file: string; payload: { updatedAt: number; timingSchemaVersion?: number; events: UsageEvent[] } }[] = []
    if (dirty.length > 0) {
      const dirtySet = new Set<SourceId>(dirty)
      const bySrc = new Map<SourceId, UsageEvent[]>()
      for (const src of dirty) bySrc.set(src, [])
      for (const ev of this.events()) {
        if (dirtySet.has(ev.source)) bySrc.get(ev.source)!.push(ev)
      }
      for (const [src, evs] of bySrc) {
        const payload: { updatedAt: number; timingSchemaVersion?: number; events: UsageEvent[] } = {
          updatedAt: updatedAtSnap,
          events: evs
        }
        if (src === 'antigravity') payload.timingSchemaVersion = this.antigravityTimingVersion
        shards.push({ file: this.shardFile(src), payload })
      }
    }
    const cursorFile = this.cacheFile('cursors-v1.json')
    this.saveChain = this.saveChain.then(async () => {
      await writeJsonAtomicAsync(cursorFile, cursorsSnap)
      for (const shard of shards) {
        await writeJsonAtomicAsync(shard.file, shard.payload)
      }
    })
    await this.saveChain
  }
}
