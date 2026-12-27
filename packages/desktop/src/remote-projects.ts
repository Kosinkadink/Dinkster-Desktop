import type { RemoteProjects } from './types.js'
import { validProjectId } from './window-layout.js'

type Operation = Exclude<keyof RemoteProjects, 'onHomesChanged' | 'onInspectionInterrupted'>

function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 2048) throw new Error('Invalid remote project field')
  return value
}

function opaque(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid remote choice')
  return value
}

function project(value: unknown): { id: string; uid: string } {
  const row = value as { id?: unknown; uid?: unknown } | null
  if (!validProjectId(row?.id)) throw new Error('Invalid remote project')
  return { id: row.id, uid: text(row.uid) }
}

// Only pass the bridge's fields in either direction, including on older or mismatched hosts.
export async function remoteProjectsRequest(
  operation: Operation, input: unknown, current: () => Promise<string>, send: (body: string) => Promise<Response>,
): Promise<Awaited<ReturnType<RemoteProjects[Operation]>>> {
  try {
    const args = input as { handle?: unknown; cursor?: unknown } | null
    const body = {
      operation,
      ...(operation === 'listHomes' ? {} : { handle: opaque(args?.handle) }),
      ...(operation === 'openOriginal' ? project(input) : {}),
      ...(operation === 'listProjects' && args?.cursor !== undefined ? { cursor: opaque(args.cursor) } : {}),
    }
    const home = await current()
    const response = await send(JSON.stringify(body))
    if (response.status !== 200) throw new Error()
    const result = await response.json() as Record<string, unknown>
    if (home !== await current()) throw new Error()
    if (operation === 'checkInspection') return result.current === true
    if (operation === 'listHomes' && Array.isArray(result.homes)) {
      return { homes: result.homes.map(row => {
        const state: unknown = row.state
        if (state !== 'ready' && state !== 'offline' && state !== 'revoked') throw new Error()
        return { handle: opaque(row.handle), label: text(row.label), state,
          ...(state === 'ready' && validProjectId(row.inspectionProject) ? { inspectionProject: row.inspectionProject } : {}),
          ...(row.installationLabel === undefined ? {} : { installationLabel: text(row.installationLabel) }) }
      }) }
    }
    if (operation === 'inspectWorkflow' && Array.isArray(result.nodes) && Array.isArray(result.links)) {
      if (!result.nodes.length || result.nodes.length > 256 || result.links.length > 256) throw new Error()
      const nodes = result.nodes.map(({ label, x, y }) => {
        if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e7 || Math.abs(y) > 1e7) throw new Error()
        return { label: text(label), x, y }
      })
      const links = result.links.map(({ from, to }) => {
        if (![from, to].every(i => Number.isInteger(i) && i >= 0 && i < nodes.length)) throw new Error()
        return { from, to }
      })
      return { nodes, links }
    }
    if (operation === 'listProjects' && Array.isArray(result.items)) {
      return { items: result.items.map(row => ({ ...project(row), name: text(row.name) })),
        cursor: result.cursor === null ? null : opaque(result.cursor) }
    }
    if (operation === 'openOriginal' && result.status === 'unavailable') return { status: 'unavailable' }
    throw new Error()
  } catch {
    throw new Error('Remote project access changed or is unavailable')
  }
}
