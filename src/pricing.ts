import { normalizeModelName } from './adapters/types.ts'
import { BUILTIN_PRICES } from './pricing-snapshot.ts'
import type { PriceTier, ResolvedPrice, UsageEvent } from './protocol.ts'

export type PriceCatalog = Record<string, ResolvedPrice>

const OFFICIAL_VENDORS: Record<string, string> = {
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'google',
  'google-vertex': 'google',
  deepseek: 'deepseek',
  zhipuai: 'zhipuai',
  zai: 'zhipuai',
  xai: 'xai',
  mistral: 'mistral',
  moonshotai: 'moonshotai',
  alibaba: 'alibaba',
  minimax: 'minimax'
}

const PREFERRED_TP = ['requesty', 'openrouter', 'helicone', 'vercel', 'opencode', 'togetherai', 'fireworks-ai']

export function inferExpectedVendor(normModel: string): string | null {
  if (/^claude/.test(normModel)) return 'anthropic'
  if (/^(gpt|o1|o3|o4|codex|chatgpt)/.test(normModel)) return 'openai'
  if (/^gemini/.test(normModel)) return 'google'
  if (/^deepseek/.test(normModel)) return 'deepseek'
  if (/^glm/.test(normModel)) return 'zhipuai'
  if (/^grok/.test(normModel)) return 'xai'
  if (/^qwen/.test(normModel)) return 'alibaba'
  if (/^(kimi|moonshot)/.test(normModel)) return 'moonshotai'
  return null
}

function parseCostTier(c: Record<string, unknown> | undefined): PriceTier | undefined {
  if (!c) return undefined
  const input = Number(c.input || 0)
  const output = Number(c.output || 0)
  if (!(input > 0 || output > 0)) return undefined
  return {
    input,
    output,
    cacheRead: Math.max(0, Number(c.cache_read || 0)),
    cacheWrite: Math.max(0, Number(c.cache_write || 0))
  }
}

export function parseModelsDevCatalog(raw: unknown): PriceCatalog {
  if (!raw || typeof raw !== 'object') return {}
  const out: PriceCatalog = {}
  const tpRank = (p: string): number => {
    const i = PREFERRED_TP.indexOf(p)
    return i >= 0 ? i : 999
  }
  const bestRank = new Map<string, number>()

  for (const [provId, pval] of Object.entries(raw as Record<string, unknown>)) {
    const models = (pval as Record<string, unknown> | null)?.models
    if (!models || typeof models !== 'object') continue
    const offVendor = OFFICIAL_VENDORS[provId]
    for (const [mid, mval] of Object.entries(models as Record<string, unknown>)) {
      const costObj = (mval as Record<string, unknown> | null)?.cost as Record<string, unknown> | undefined
      const base = parseCostTier(costObj)
      if (!base) continue
      const norm = normalizeModelName(mid)
      const expected = inferExpectedVendor(norm)
      const isOff = Boolean(offVendor && (!expected || expected === offVendor))
      const rank = isOff ? 0 : 10 + tpRank(provId)
      if ((bestRank.get(norm) ?? 99999) <= rank) continue
      const overObj = (costObj?.context_over_200k ||
        (Array.isArray(costObj?.tiers) ? costObj?.tiers[0] : undefined)) as Record<string, unknown> | undefined
      bestRank.set(norm, rank)
      out[norm] = {
        ...base,
        over200k: parseCostTier(overObj),
        source: isOff ? 'official' : 'third-party',
        provider: isOff ? offVendor : provId
      }
    }
  }
  return out
}

export function resolveModelPrice(
  rawModel: string,
  customPrices: Record<string, PriceTier>,
  syncedCatalog?: PriceCatalog
): ResolvedPrice | null {
  const norm = normalizeModelName(rawModel)
  const custom = customPrices[rawModel] || customPrices[norm]
  if (custom) {
    return { ...custom, source: 'custom', provider: '自定义' }
  }
  const fromSynced = syncedCatalog?.[norm]
  const fromBuiltin = BUILTIN_PRICES[norm]
  if (fromSynced && fromSynced.source === 'official') return fromSynced
  if (fromBuiltin && fromBuiltin.source === 'official') return fromBuiltin
  return fromSynced || fromBuiltin || null
}

export function calcEventCost(
  ev: UsageEvent,
  customPrices: Record<string, PriceTier>,
  syncedCatalog?: PriceCatalog
): { cost: number | null; saved: number; price: ResolvedPrice | null } {
  const price = resolveModelPrice(ev.model, customPrices, syncedCatalog)
  if (ev.status !== 'ok') return { cost: 0, saved: 0, price }
  if (!price) return { cost: null, saved: 0, price: null }

  const totalPrompt = ev.input + ev.cached + ev.cacheWrite
  const tier: PriceTier = totalPrompt > 200_000 && price.over200k ? price.over200k : price
  const cost =
    (ev.input * tier.input +
      ev.output * tier.output +
      ev.cached * tier.cacheRead +
      ev.cacheWrite * tier.cacheWrite) /
    1_000_000
  const saved = Math.max(0, (ev.cached * (tier.input - tier.cacheRead)) / 1_000_000)
  return { cost, saved, price }
}

export async function fetchModelsDevCatalog(url = 'https://models.dev/api.json'): Promise<PriceCatalog> {
  const res = await fetch(url, { signal: AbortSignal.timeout(12_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = await res.json()
  return parseModelsDevCatalog(json)
}
