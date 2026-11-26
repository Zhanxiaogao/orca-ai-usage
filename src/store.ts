import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { StorageApi } from 'orca/host'
import type { JsonValue } from 'orca/worker'
import type { PriceCatalog } from './pricing.ts'
import { DEFAULT_CONFIG, type SourceId, type UsageConfig, type UsageEvent } from './protocol.ts'
import type { CursorMap } from './scanner.ts'

const DAY_MS = 86_400_000
export const RETENTION_DAYS = 180
const KEY_CONFIG = 'usage:config:v1'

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
    const tmp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
    fs.renameSync(tmp, filePath)
  } catch {
    // Ignore disk cache write errors so worker never crashes
  }
}

export class UsageStore {
  private byId = new Map<string, UsageEvent>()
  private sortedCache: UsageEvent[] | null = null
  public cursors: CursorMap = {}
  public fileCounts: Record<SourceId, number> = { claude: 0, codex: 0, antigravity: 0, gemini: 0 }
  public config: UsageConfig = { ...DEFAULT_CONFIG, customPrices: {} }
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

  async load(storage: StorageApi): Promise<void> {
    try {
      const cfg = (await storage.get(KEY_CONFIG)) as Partial<UsageConfig> | null
      if (cfg && typeof cfg === 'object') {
        this.config = {
          ...DEFAULT_CONFIG,
          ...cfg,
          enabledSources: Array.isArray(cfg.enabledSources) && cfg.enabledSources.length
            ? cfg.enabledSources
            : [...DEFAULT_CONFIG.enabledSources],
          customPrices: cfg.customPrices && typeof cfg.customPrices === 'object' ? cfg.customPrices : {}
        }
      }
    } catch {
      // Ignore storage read failure
    }
    const pr = readJsonSafe<{ syncedAt?: number; catalog?: PriceCatalog }>(this.cacheFile('prices-v1.json'))
    if (pr?.catalog) {
      this.syncedPrices = pr.catalog
      this.pricesSyncedAt = Number(pr.syncedAt || 0)
    }
    const cur = readJsonSafe<CursorMap>(this.cacheFile('cursors-v1.json'))
    if (cur && typeof cur === 'object') this.cursors = cur

    const evDoc = readJsonSafe<{ updatedAt?: number; events?: UsageEvent[] }>(this.cacheFile('events-v1.json'))
    if (evDoc?.updatedAt) this.updatedAt = evDoc.updatedAt
    if (Array.isArray(evDoc?.events)) {
      for (const ev of evDoc.events) if (ev?.id) this.byId.set(ev.id, ev)
    }
    this.pruneOld()
  }

  upsert(incoming: UsageEvent[], markNew = false): number {
    let added = 0
    for (const ev of incoming) {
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
      this.pruneOld()
    }
    return added
  }

  pruneOld(now = Date.now()): void {
    const cutoff = now - RETENTION_DAYS * DAY_MS
    let removed = false
    for (const [id, ev] of this.byId) {
      if (ev.ts < cutoff) {
        this.byId.delete(id)
        this.newIds.delete(id)
        removed = true
      }
    }
    if (removed) this.sortedCache = null
  }

  events(): UsageEvent[] {
    if (!this.sortedCache) this.sortedCache = [...this.byId.values()].sort((a, b) => a.ts - b.ts)
    return this.sortedCache
  }

  hasNew(id: string): boolean { return this.newIds.has(id) }
  clearNewMarks(): void { this.newIds.clear() }

  async saveConfig(storage: StorageApi): Promise<void> {
    try {
      await storage.set(KEY_CONFIG, JSON.parse(JSON.stringify(this.config)) as JsonValue)
    } catch {
      writeJsonAtomic(this.cacheFile('config-fallback.json'), this.config)
    }
  }

  async savePrices(_storage?: StorageApi): Promise<void> {
    writeJsonAtomic(this.cacheFile('prices-v1.json'), { syncedAt: this.pricesSyncedAt, catalog: this.syncedPrices })
  }

  async saveEventsAndCursors(_storage?: StorageApi): Promise<void> {
    writeJsonAtomic(this.cacheFile('cursors-v1.json'), this.cursors)
    writeJsonAtomic(this.cacheFile('events-v1.json'), { updatedAt: this.updatedAt, events: this.events() })
  }
}
