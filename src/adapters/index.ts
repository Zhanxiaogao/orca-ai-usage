import type { SourceId } from '../protocol.ts'
import { antigravityAdapter } from './antigravity.ts'
import { claudeAdapter } from './claude.ts'
import { codexAdapter } from './codex.ts'
import { geminiAdapter } from './gemini.ts'
import type { UsageAdapter } from './types.ts'

export const ADAPTERS: readonly UsageAdapter[] = [
  claudeAdapter,
  codexAdapter,
  antigravityAdapter,
  geminiAdapter
]

export const ADAPTER_MAP: Record<SourceId, UsageAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
  gemini: geminiAdapter
}
