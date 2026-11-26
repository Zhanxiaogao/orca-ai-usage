import fs from 'node:fs'
import path from 'node:path'
import type { UsageEvent } from '../protocol.ts'
import {
  defaultHomeDir,
  normalizeErrorStatus,
  normalizeModelName,
  parseIsoMs,
  walkFiles,
  type AdapterParseContext,
  type UsageAdapter
} from './types.ts'

export const geminiAdapter: UsageAdapter = {
  id: 'gemini',
  name: 'Gemini CLI',
  displayPath: '~/.gemini/tmp/*/chats/*.json',
  supportsIncremental: false,
  discoverFiles(homeDir = defaultHomeDir()): string[] {
    return walkFiles(
      path.join(homeDir, '.gemini', 'tmp'),
      (p) => p.replace(/\\/g, '/').includes('/chats/') && p.endsWith('.json')
    )
  },
  parseChunk(content: string, _offset: number, ctx: AdapterParseContext): UsageEvent[] {
    let doc: Record<string, unknown>
    try {
      doc = JSON.parse(content) as Record<string, unknown>
    } catch {
      return []
    }
    const messages = Array.isArray(doc.messages) ? (doc.messages as Record<string, unknown>[]) : []
    if (!messages.length) return []

    const chatsDir = path.dirname(ctx.filePath)
    const projDir = path.dirname(chatsDir)
    const rootFile = path.join(projDir, '.project_root')
    let cwd = ctx.meta.cwd
    if (!cwd && fs.existsSync(rootFile)) {
      try {
        cwd = fs.readFileSync(rootFile, 'utf8').trim()
      } catch {
        cwd = undefined
      }
    }
    const dirName = path.basename(projDir)
    const wt = cwd
      ? ctx.resolveWorktree(cwd)
      : { project: /^[0-9a-f]{32,}$/i.test(dirName) ? `gemini-${dirName.slice(0, 6)}` : dirName }
    const session = String(doc.sessionId || path.basename(ctx.filePath, '.json')).slice(0, 12)

    const out: UsageEvent[] = []
    let prevTs = parseIsoMs(doc.startTime)
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      const ts = parseIsoMs(m.timestamp) || prevTs || Date.now()
      const tokens = m.tokens as Record<string, unknown> | undefined
      if (!tokens) {
        if (ts) prevTs = ts
        continue
      }
      const rawModel = String(m.model || 'gemini-unknown')
      const model = normalizeModelName(rawModel)
      const rawInput = Math.max(0, Number(tokens.input || 0))
      const cached = Math.max(0, Number(tokens.cached || 0))
      const input = Math.max(0, rawInput - cached)
      const reasoning = Math.max(0, Number(tokens.thoughts || 0))
      const output = Math.max(0, Number(tokens.output || 0)) + reasoning
      const durMs = prevTs && ts > prevTs && ts - prevTs < 600_000 ? ts - prevTs : undefined
      out.push({
        id: `gemini:${session}:${String(m.id || i)}`,
        ts,
        source: 'gemini',
        reqModel: rawModel !== model ? rawModel : undefined,
        model,
        project: wt.project,
        branch: wt.branch,
        cwd,
        session,
        input,
        cached,
        cacheWrite: 0,
        output,
        reasoning,
        durMs,
        status: m.type === 'error' ? normalizeErrorStatus(m.content) : 'ok'
      })
      prevTs = ts
    }
    return out
  }
}
