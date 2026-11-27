import type { OrcaWorkerApi } from 'orca/worker'

export type LiveAgentInfo = {
  sessionId: string
  sessionPrefix: string
  terminalId?: string
  workspaceId?: string
  agent?: string
  running: boolean
}

export type OrcaAgentSnapshot = {
  available: boolean
  runningByPrefix: Map<string, LiveAgentInfo>
  closedPrefixes: Set<string>
  emptyWorkspacePaths: string[]
}

export function sessionPrefix(id?: string | null): string {
  return String(id || '').trim().slice(0, 12).toLowerCase()
}

export function normFsPath(p?: string | null): string {
  return (p || '').replace(/^file:\/\//, '').replace(/\\/g, '/').replace(/\/+$/, '')
}

export function isPathInside(target: string, root: string): boolean {
  if (!target || !root) return false
  return target === root || target.startsWith(`${root}/`)
}

export async function queryOrcaAgentState(
  orca: OrcaWorkerApi,
  seenRunning?: Set<string>
): Promise<OrcaAgentSnapshot> {
  const runningByPrefix = new Map<string, LiveAgentInfo>()
  const closedPrefixes = new Set<string>()
  const emptyWorkspacePaths: string[] = []
  let available = false

  const [wsRes, sessRes] = await Promise.all([
    orca.host.has('workspace.list')
      ? orca.host.call('workspace.list', { includeStatus: true }).catch(() => null)
      : Promise.resolve(null),
    orca.host.has('agent.listSessions')
      ? orca.host.call('agent.listSessions', { limit: 80 }).catch(() => null)
      : Promise.resolve(null)
  ])

  if (sessRes?.sessions) {
    available = true
    for (const s of sessRes.sessions) {
      const pfx = sessionPrefix(s.sessionId)
      if (!pfx) continue
      if (s.running) {
        runningByPrefix.set(pfx, {
          sessionId: s.sessionId,
          sessionPrefix: pfx,
          workspaceId: s.workspaceId || undefined,
          agent: s.agent || undefined,
          running: true
        })
      } else {
        closedPrefixes.add(pfx)
      }
    }
  }

  const workspaces = wsRes?.workspaces || []
  const activeWsIds: string[] = []
  let sawAnyStatus = false
  for (const w of workspaces) {
    if (w.status) {
      sawAnyStatus = true
      if (w.status.terminalCount === 0) {
        const wp = normFsPath(w.path)
        if (wp) emptyWorkspacePaths.push(wp)
      } else if (w.status.terminalCount > 0 && activeWsIds.length < 20) {
        activeWsIds.push(w.id)
      }
    }
  }

  if (orca.host.has('agents.list')) {
    const queries = activeWsIds.length
      ? activeWsIds.map((wsId) =>
          orca.host.call('agents.list', { workspaceId: wsId }).then((r) => ({ wsId, r })).catch(() => null)
        )
      : !sawAnyStatus
        ? [orca.host.call('agents.list').then((r) => ({ wsId: undefined as string | undefined, r })).catch(() => null)]
        : []

    const results = await Promise.all(queries)
    for (const entry of results) {
      if (!entry?.r?.agents) continue
      available = true
      for (const a of entry.r.agents) {
        const pfx = sessionPrefix(a.sessionId)
        if (!pfx) continue
        closedPrefixes.delete(pfx)
        const prev = runningByPrefix.get(pfx)
        runningByPrefix.set(pfx, {
          sessionId: a.sessionId || prev?.sessionId || pfx,
          sessionPrefix: pfx,
          terminalId: a.terminalId || prev?.terminalId,
          workspaceId: entry.wsId || prev?.workspaceId,
          agent: a.agent || prev?.agent,
          running: true
        })
      }
    }
  }

  if (seenRunning && available) {
    for (const pfx of seenRunning) {
      if (!runningByPrefix.has(pfx)) closedPrefixes.add(pfx)
    }
    for (const pfx of runningByPrefix.keys()) seenRunning.add(pfx)
  }

  return { available, runningByPrefix, closedPrefixes, emptyWorkspacePaths }
}
