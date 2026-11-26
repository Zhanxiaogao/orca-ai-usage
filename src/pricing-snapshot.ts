import type { ResolvedPrice } from './protocol.ts'

export const BUILTIN_PRICES: Record<string, ResolvedPrice> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, source: 'official', provider: 'anthropic' },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, source: 'official', provider: 'anthropic' },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, source: 'official', provider: 'anthropic' },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, source: 'official', provider: 'anthropic' },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, source: 'official', provider: 'anthropic' },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, source: 'official', provider: 'anthropic' },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, source: 'official', provider: 'anthropic' },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, source: 'official', provider: 'anthropic' },
  'gpt-6.1-sol': {
    input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5,
    over200k: { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 },
    source: 'official', provider: 'openai'
  },
  'gpt-6-astra': {
    input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5,
    over200k: { input: 20, output: 75, cacheRead: 2, cacheWrite: 25 },
    source: 'official', provider: 'openai'
  },
  'gpt-6-luna': {
    input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125,
    over200k: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 },
    source: 'official', provider: 'openai'
  },
  'gpt-5.6-sol': {
    input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5,
    over200k: { input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10 },
    source: 'official', provider: 'openai'
  },
  'gpt-5.6-luna': {
    input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25,
    over200k: { input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 },
    source: 'official', provider: 'openai'
  },
  'gpt-5.5': {
    input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0,
    over200k: { input: 10, output: 45, cacheRead: 1, cacheWrite: 0 },
    source: 'official', provider: 'openai'
  },
  'gpt-5.1-codex': { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0, source: 'official', provider: 'openai' },
  'gpt-5.1-codex-mini': { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0, source: 'official', provider: 'openai' },
  'gpt-5.1': { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0, source: 'official', provider: 'openai' },
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0, source: 'official', provider: 'google' },
  'gemini-4-carbon': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0, source: 'official', provider: 'google' },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0, source: 'official', provider: 'google' },
  'gemini-3.1-pro-preview': {
    input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0,
    over200k: { input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 },
    source: 'official', provider: 'google'
  },
  'gemini-3-pro-preview': { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0, source: 'third-party', provider: 'helicone' },
  'gemini-3-pro': {
    input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0,
    over200k: { input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 },
    source: 'official', provider: 'google'
  },
  'gemini-3-flash': { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0, source: 'official', provider: 'google' },
  'gemini-2.5-pro': {
    input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0,
    over200k: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
    source: 'official', provider: 'google'
  },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0, source: 'official', provider: 'google' },
  'deepseek-v4.1-flash': { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0, source: 'third-party', provider: 'requesty' },
  'deepseek-flash': { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0, source: 'official', provider: 'deepseek' },
  'glm-5.2': { input: 1.195, output: 4.183, cacheRead: 0.299, cacheWrite: 0, source: 'official', provider: 'zhipuai' },
  'glm-4.6': { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0, source: 'official', provider: 'zhipuai' },
  'grok-4.6': {
    input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0,
    over200k: { input: 4, output: 12, cacheRead: 1, cacheWrite: 0 },
    source: 'official', provider: 'xai'
  }
}
