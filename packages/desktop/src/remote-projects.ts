import type { RemoteProjects, RemoteRuns } from './types.js'
import { credentialOrigin } from './credential-store.js'
import { validProjectId } from './window-layout.js'

export function connectedOriginal(input: unknown, localOrigin: string): URL {
  const { origin, homeId, projectId, uid } = (input ?? {}) as Record<string, unknown>
  if (typeof origin !== 'string' || origin.length > 275 || origin === localOrigin || credentialOrigin(origin) !== origin
    || !/^https?:\/\/[a-z0-9.\-\[\]:]+$/.test(origin) || !validProjectId(projectId)
    || typeof homeId !== 'string' || !/^[a-f0-9]{32}$/.test(homeId)
    || typeof uid !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(uid)
    || Object.keys(input as object).length !== 4) throw new Error('Invalid connected project')
  const url = new URL(origin)
  url.search = new URLSearchParams({ dinksterProject: projectId, dinksterHome: homeId, dinksterUid: uid }).toString()
  return url
}

// Only after native confirmation. Node fetch never uses Desktop's credential-injecting session.
export async function checkConnectedOriginal(url: URL): Promise<void> {
  const signal = AbortSignal.timeout(5000)
  const read = async (path: string) => {
    const response = await fetch(new URL(path, url.origin), { redirect: 'error', credentials: 'omit', signal })
    if (!response.ok || !response.body) throw new Error('Unavailable Home')
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 256 * 1024) throw new Error('Invalid Home response')
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString())
  }
  const id = url.searchParams.get('dinksterProject')
  const status = await read('/supervisor/status')
  if (status?.role !== 'home' || status.homeId !== url.searchParams.get('dinksterHome')) throw new Error('Home changed')
  const { project } = await read(`/api/projects/${id}`)
  if (project?.id !== id || project.uid !== url.searchParams.get('dinksterUid') || project.deleted !== false) throw new Error('Project changed')
}

type Operation = Exclude<keyof (RemoteProjects & RemoteRuns), 'onHomesChanged' | 'onInspectionInterrupted' | 'onChanged'>

function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new Error('Invalid job key')
  return value
}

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
): Promise<Awaited<ReturnType<(RemoteProjects & RemoteRuns)[Operation]>>> {
  try {
    const args = input as Partial<Parameters<RemoteRuns['submit']>[0]> & { cursor?: unknown } | null
    const run = operation === 'submit' || operation === 'lookup'
    const body = {
      operation,
      ...(operation === 'listHomes' || operation === 'listDestinations' ? {} : { handle: opaque(args?.handle) }),
      ...(operation === 'openOriginal' || run ? project(input) : {}),
      ...(run ? { clientId: uuid(args?.clientId), jobId: uuid(args?.jobId) } : {}),
      ...(operation === 'submit' ? { graph: args?.graph, targets: args?.targets } : {}),
      ...(operation === 'listProjects' && args?.cursor !== undefined ? { cursor: opaque(args.cursor) } : {}),
    }
    const home = await current()
    const response = await send(JSON.stringify(body))
    if (response.status !== 200) throw new Error()
    const result = await response.json() as Record<string, unknown>
    if (home !== await current()) throw new Error()
    if (operation === 'listDestinations' && Array.isArray(result.items)) {
      return { items: result.items.map(row => {
        const item = { ...project(row), name: text(row.name), handle: opaque(row.handle),
          homeLabel: text(row.homeLabel), installationLabel: text(row.installationLabel) }
        if (row.saved === undefined) return item
        const { name, owner, record, revision } = row.saved
        if (!/^@[^@\s]+$/.test(text(owner))) throw new Error()
        if (typeof record !== 'string' || !/^[0-9a-f]{32}$/.test(record) || !Number.isSafeInteger(revision) || revision < 1) throw new Error()
        return { ...item, saved: { name: text(name), owner, record, revision } }
      }) }
    }
    if (run) {
      const { clientId, jobId, state } = result
      if (clientId !== body.clientId || jobId !== body.jobId) throw new Error()
      if (state !== 'queued' && state !== 'running' && state !== 'completed' && state !== 'failed'
        && state !== 'cancelled' && state !== 'refused' && state !== 'unknown') throw new Error()
      const { outputs } = result
      if (operation === 'lookup' && state === 'completed' && outputs !== undefined) {
        if (!outputs || typeof outputs !== 'object' || Array.isArray(outputs) || Buffer.byteLength(JSON.stringify(outputs)) > 7168) throw new Error()
        for (const ports of Object.values(outputs)) {
          if (!ports || typeof ports !== 'object' || Array.isArray(ports)) throw new Error()
          for (const value of Object.values(ports)) {
            if (value !== null && typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) throw new Error()
          }
        }
        return { clientId: uuid(clientId), jobId: uuid(jobId), state, outputs: outputs as NonNullable<Awaited<ReturnType<RemoteRuns['lookup']>>['outputs']> }
      }
      return { clientId: uuid(clientId), jobId: uuid(jobId), state }
    }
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
