import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HomeProcess } from '../src/home-process.js'

// Exercise real child exit, retained HTTP sockets and secret headers without
// acquiring released tools or relying on a live Home installation.
const fixture = vi.hoisted(() => ({ source: `
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
const args = process.argv
const argument = (key) => args[args.indexOf(key) + 1]
const instance = argument('--instance')
const owner = process.env.DINKSTER_DESKTOP_UPDATE_OWNER
if (process.env.DINKSTER_DESKTOP_VERSION !== '0.2.10') process.exit(3)
if (!/^[a-f0-9-]{36}$/.test(owner) || owner === instance) process.exit(2)
let prepared
let commits = 0
let wrongOwnerReported = false
let selected
const requests = []
const server = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}
  const reply = (value, code = 200) => response.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
  if (request.url === '/fixture/requests') return reply(requests)
  requests.push({ method: request.method, path: request.url, port: request.socket.remotePort })
  const status = { protocol: 1, role: 'home', instance, supervisor: { pid: process.pid }, state: 'ready' }
  if (process.env.DINKSTER_HOME_RUN_ROOT) {
    if (request.headers.origin || Object.keys(request.headers).some(key => key.startsWith('sec-fetch-'))) return reply({}, 403)
    const root = process.env.DINKSTER_HOME_RUN_ROOT
    if (request.url === '/supervisor/installations/facts?root=' + encodeURIComponent(root)) {
      const state = process.env.DINKSTER_FIXTURE_ENGINE ?? 'stopped'
      return reply({ root, engines: [{ name: 'main', state }] })
    }
    if (request.url === '/supervisor/engine' && request.method === 'POST') {
      if (selected || body.root !== process.env.DINKSTER_HOME_RUN_ROOT || body.engine !== 'main') return reply({}, 409)
      selected = body
      return reply({})
    }
    if (request.url === '/supervisor/status') return reply({ ...status, homeId: 'dedicated', open: selected,
      state: selected ? 'ready' : 'stopped', selectionEpoch: selected ? 1 : null })
  }
  if (request.url.startsWith('/api/projects/')) return reply({ project: { id: 'film', revision: 2, deleted: false } })
  if (request.url === '/supervisor/status') {
    if (process.env.DINKSTER_FIXTURE_COMMIT === 'slow-discovery') {
      if (request.socket.verified && !server.stalled) {
        server.stalled = true
        return
      }
      request.socket.verified = true
    }
    if (process.env.DINKSTER_FIXTURE_COMMIT === 'no-engine') return reply({ ...status, homeId: 'local', state: 'stopped', execution: null })
    if (commits && !wrongOwnerReported && process.env.DINKSTER_FIXTURE_COMMIT === 'dropped-replacement') {
      wrongOwnerReported = true
      status.supervisor.pid++
    }
    return reply(status)
  }
  if (request.url === '/supervisor/shutdown') {
    if (process.env.DINKSTER_FIXTURE_COMMIT === 'slow-discovery' && !request.socket.verified) return reply({}, 403)
    if (request.headers['x-dinkster-desktop-owner'] !== undefined && (!prepared || prepared.state !== 'stopped' || request.headers['x-dinkster-desktop-owner'] !== owner)) return reply({}, 403)
    reply({ status: 'stopped' })
    server.close(() => process.exit(0))
    server.closeIdleConnections()
    return
  }
  if (request.headers['x-dinkster-desktop-owner'] !== owner) return reply({}, 403)
  if (request.url === '/supervisor/desktop-update/tools' && request.method === 'POST') return reply({ envelope: 'signed selection' })
  if (request.url.startsWith('/supervisor/desktop-update/status?')) {
    if (!prepared || new URL(request.url, 'http://127.0.0.1').searchParams.get('attempt') !== prepared.attempt) return reply({}, 403)
    const { token, ...value } = prepared
    return reply(value)
  }
  const common = { protocol: 1, attempt: body.attempt, homeInstance: instance, supervisorPid: process.pid, blockers: [], epoch: 7, stopped: [] }
  if (request.url.endsWith('/prepare')) {
    if (prepared && prepared.state !== 'aborted') return reply({}, 409)
    prepared = { ...common, state: 'prepared', token: randomUUID(), expiresAt: new Date(Date.now() + 120000).toISOString() }
    return reply(prepared)
  }
  if (!prepared || body.attempt !== prepared.attempt || body.token !== prepared.token || body.epoch !== prepared.epoch) return reply({}, 403)
  if (request.url.endsWith('/abort')) prepared.state = 'aborted'
  else if (request.url.endsWith('/commit')) {
    commits++
    if (prepared.state !== 'prepared') return reply({}, 409)
    if (process.env.DINKSTER_FIXTURE_COMMIT === 'lost-response') {
      prepared.state = 'committing'
      setTimeout(() => { prepared.state = 'stopped' }, 50)
      return reply({}, 503)
    }
    prepared.state = process.env.DINKSTER_FIXTURE_COMMIT === 'failed' ? 'failed' : 'stopped'
    if (process.env.DINKSTER_FIXTURE_COMMIT?.startsWith('dropped-')) return request.socket.destroy()
    if (process.env.DINKSTER_FIXTURE_COMMIT === 'malformed-stopped') prepared.stopped = [{ root: '/project', engine: 'cpu', instance: 'engine-instance', pid: 0 }]
  }
  else return reply({}, 404)
  reply({ ...common, state: prepared.state, stopped: prepared.stopped,
    protocol: request.url.endsWith('/abort') && process.env.DINKSTER_FIXTURE_ABORT === 'unknown-protocol' ? 2 : 1 })
})
server.listen(Number(argument('--port')), '127.0.0.1')
` }))
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>()
  return { ...actual, spawn: (_python: string, args: string[], options: import('node:child_process').SpawnOptions) =>
    actual.spawn(process.execPath, ['--input-type=module', '-e', fixture.source, '--', ...args], options) }
})

const roots: string[] = []
const homes: HomeProcess[] = []
afterEach(async () => {
  for (const home of homes.splice(0)) await home.stop()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  vi.unstubAllEnvs()
})

async function home(): Promise<HomeProcess> {
  const root = await mkdtemp(join(tmpdir(), 'dinkster-home-update-'))
  roots.push(root)
  await mkdir(join(root, 'frontend'))
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  if (!address || typeof address === 'string') throw new Error('Missing test port')
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const owner = new HomeProcess({ port: address.port, frontend: join(root, 'frontend'), dataDirectory: root,
    desktopVersion: '0.2.10', python: process.execPath, tools: { manifest: '', sha256: '', release: '' } })
  homes.push(owner)
  await owner.start()
  return owner
}

describe('owned Home Desktop restart session', () => {
  it('quits on the verified connection even if the next installation scan stalls', async () => {
    vi.stubEnv('DINKSTER_FIXTURE_COMMIT', 'slow-discovery')
    const owner = await home()
    await owner.stop()
    expect(owner.owned).toBe(false)
    await expect(owner.status()).resolves.toBeUndefined()
  })

  it('opens only the configured installation once and refuses to switch an occupied Home', async () => {
    const root = join(tmpdir(), 'dedicated')
    vi.stubEnv('DINKSTER_HOME_RUN_ROOT', root)
    const owner = await home()
    await expect(owner.openHomeSetup(join(root, 'other'))).rejects.toThrow(/Invalid dedicated/)
    await owner.openHomeSetup(root)
    expect((await owner.ownedStatus()).open).toEqual({ root, engine: 'main' })
    await expect(owner.openHomeSetup(root)).rejects.toThrow(/without another installation/)
  })

  it.each(['starting', 'ready', 'failed'])('does not adopt a %s engine even when Home is empty', async (state) => {
    const root = join(tmpdir(), 'owner & guest')
    vi.stubEnv('DINKSTER_HOME_RUN_ROOT', root)
    vi.stubEnv('DINKSTER_FIXTURE_ENGINE', state)
    const owner = await home()
    await expect(owner.openHomeSetup(root)).rejects.toThrow(/stopped/)
    expect((await owner.ownedStatus()).open).toBeUndefined()
  })

  it('confirms a stopped project without inventing an execution binding or trusting a different project', async () => {
    vi.stubEnv('DINKSTER_FIXTURE_COMMIT', 'no-engine')
    const owner = await home()
    expect(await owner.ownedProjectHealth('film')).toMatchObject({ state: 'stopped', execution: null })
    expect(await owner.stableTools()).toBe('signed selection')
    await expect(owner.ownedProjectHealth('other')).rejects.toThrow(/opened project/)
  })

  it('rejects public identity alone, authorizes on the owned socket and proves actual child exit', async () => {
    vi.stubEnv('DINKSTER_DESKTOP_UPDATE_OWNER', 'inherited-value-must-not-authorize')
    vi.stubEnv('DINKSTER_DESKTOP_VERSION', '99.0.0')
    const owner = await home()
    const status = await owner.status()
    const response = await fetch(`${owner.url}/supervisor/desktop-update/prepare`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ protocol: 1, attempt: randomUUID(),
        offerSha256: 'a'.repeat(64), desktopPid: process.pid, homeInstance: status!.instance }) })
    expect(response.status).toBe(403)
    await owner.update(randomUUID(), 'a'.repeat(64), async (commit) => {
      await new Promise((resolve) => setTimeout(resolve, 1200))
      await commit()
    })
    expect(await owner.status()).toBeUndefined()
  })

  it('aborts a refused renderer barrier without stopping Home and allows another explicit attempt', async () => {
    const owner = await home()
    const before = await owner.status()
    await expect(owner.update(randomUUID(), 'a'.repeat(64), async () => { throw new Error('Unsaved detached document') })).rejects.toThrow('Unsaved detached')
    expect((await owner.status())?.instance).toBe(before!.instance)
    await owner.update(randomUUID(), 'a'.repeat(64), async (commit) => { await commit() })
    expect(await owner.status()).toBeUndefined()
  })

  it.each(['failed', 'malformed-stopped'])('refuses unsafe engine-stop results (%s) and leaves the live Home available for recovery', async (result) => {
    vi.stubEnv('DINKSTER_FIXTURE_COMMIT', result)
    const owner = await home()
    await expect(owner.update(randomUUID(), 'a'.repeat(64), async (commit) => { await commit() })).rejects.toThrow('did not prove')
    expect(await owner.status()).toMatchObject({ state: 'ready' })
  })

  it('refuses an abort acknowledgement with an unknown protocol', async () => {
    vi.stubEnv('DINKSTER_FIXTURE_ABORT', 'unknown-protocol')
    const owner = await home()
    await expect(owner.update(randomUUID(), 'a'.repeat(64), async () => { throw new Error('Later') })).rejects.toThrow('protocol differs')
    expect(await owner.status()).toMatchObject({ state: 'ready' })
  })

  it('resolves a lost commit response through authenticated status without repeating commit', async () => {
    vi.stubEnv('DINKSTER_FIXTURE_COMMIT', 'lost-response')
    const owner = await home()
    await owner.update(randomUUID(), 'a'.repeat(64), async (commit) => { await commit() })
    expect(await owner.status()).toBeUndefined()
  })

  it.each(['dropped-owned', 'dropped-replacement'])('uses only fresh read-only status after a dropped commit connection: %s', async (mode) => {
    vi.stubEnv('DINKSTER_FIXTURE_COMMIT', mode)
    const owner = await home()
    await expect(owner.update(randomUUID(), 'a'.repeat(64), async (commit) => { await commit() })).rejects.toThrow(
      mode === 'dropped-owned' ? 'connection was lost' : 'identity changed')
    const requests = await (await fetch(`${owner.url}/fixture/requests`)).json() as { method: string; path: string; port: number }[]
    const commits = requests.filter((request) => request.path.endsWith('/commit'))
    expect(commits).toHaveLength(1)
    const recovery = requests.slice(requests.indexOf(commits[0]!) + 1)
    expect(recovery.map((request) => [request.method, request.path.split('?')[0]])).toEqual([
      ['GET', '/supervisor/status'], ...(mode === 'dropped-owned' ? [['GET', '/supervisor/desktop-update/status']] : []),
    ])
    expect(recovery.every((request) => request.port !== commits[0]!.port)).toBe(true)
    expect(await owner.status()).toMatchObject({ state: 'ready' })
  })
})
