import { expect, it, vi } from 'vitest'
import { checkConnectedOriginal, connectedOriginal, remoteProjectsRequest } from '../src/remote-projects.js'
import type { DesktopBridge } from '../src/types.js'

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  webUtils: {},
}))
vi.mock('electron', () => electron)

it('constructs only an origin-bound original and refuses a replaced Home or project', async () => {
  const local = 'http://127.0.0.1:3638'
  const selection = { origin: 'https://studio.test:8443', projectId: 'film', homeId: 'a'.repeat(32), uid: '3be99434-5b3c-49a6-8a0d-806f91c92e0e' }
  const link = connectedOriginal(selection, local)
  expect(link.href).toBe(`https://studio.test:8443/?dinksterProject=film&dinksterHome=${selection.homeId}&dinksterUid=${selection.uid}`)
  for (const origin of [local, 'file:///tmp', 'https://user@studio.test', 'https://studio.test/path', 'https://studio.test?token=test', 'https://studio.test#fragment']) {
    expect(() => connectedOriginal({ ...selection, origin }, local)).toThrow()
  }
  for (const change of [{ projectId: '../film' }, { homeId: 'wrong' }, { uid: '' }, { token: 'extra' }]) {
    expect(() => connectedOriginal({ ...selection, ...change }, local)).toThrow()
  }
  const home = { role: 'home', homeId: selection.homeId }
  const project = { id: 'film', uid: selection.uid, deleted: false }
  vi.stubGlobal('fetch', async (url: URL) => Response.json(url.pathname === '/supervisor/status' ? home : { project }))
  try {
    await checkConnectedOriginal(link)
    home.homeId = 'b'.repeat(32)
    await expect(checkConnectedOriginal(link)).rejects.toThrow()
    home.homeId = selection.homeId
    project.uid = '4be99434-5b3c-49a6-8a0d-806f91c92e0e'
    await expect(checkConnectedOriginal(link)).rejects.toThrow()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('recovers a failed editor read even when consecutive discovery polls agree', async () => {
  await import('../src/preload.js')
  const { remoteRuns } = electron.contextBridge.exposeInMainWorld.mock.calls[0]![1] as DesktopBridge
  vi.useFakeTimers()
  let visible = false
  const refresh = async () => {
    visible = await remoteRuns.listDestinations().then(result => !!result.items.length, () => false)
  }
  electron.ipcRenderer.invoke.mockResolvedValue({ items: [{ id: 'film' }] })
  const stop = remoteRuns.onChanged(refresh)
  try {
    await vi.advanceTimersByTimeAsync(0)
    electron.ipcRenderer.invoke.mockRejectedValueOnce(new Error('503'))
    await refresh()
    expect(visible).toBe(false)
    await vi.advanceTimersByTimeAsync(15000)
    expect(visible).toBe(true)
    electron.ipcRenderer.invoke.mockResolvedValue({ items: [] })
    await vi.advanceTimersByTimeAsync(15000)
    expect(visible).toBe(false)
  } finally {
    stop()
    vi.useRealTimers()
  }
})

it('keeps project IPC narrow and discards pending replies when the requesting context changes', async () => {
  const handle = 'a'.repeat(64)
  const cursor = 'b'.repeat(64)
  const item = { id: 'film', uid: 'original', name: 'Film' }
  let context = 'signed-in'
  const current = async () => context
  const read = () => remoteProjectsRequest('listProjects', { handle, cursor, operation: 'submit', url: '/other' }, current, async body => {
    expect(JSON.parse(body)).toEqual({ operation: 'listProjects', handle, cursor })
    return Response.json({ items: [{ ...item, root: '/private', extensions: ['script'] }], cursor: null, token: 'private' })
  })
  expect(await read()).toEqual({ items: [item], cursor: null })
  const node = { label: 'Preview', x: 10, y: 20 }
  const overview = await remoteProjectsRequest('inspectWorkflow', { handle, record: 'other' }, current, async body => {
    expect(JSON.parse(body)).toEqual({ operation: 'inspectWorkflow', handle })
    return Response.json({ nodes: [{ ...node, values: { image: '/private' } }], links: [], document: 'private' })
  })
  expect(overview).toEqual({ nodes: [node], links: [] })
  const pending = read()
  context = 'changed'
  await expect(pending).rejects.toThrow('Remote project access changed')
  const unavailable = async () => Response.json({ status: 'unavailable', url: '/local' })
  await expect(remoteProjectsRequest('openOriginal', { handle, id: item.id }, current, unavailable)).rejects.toThrow()
  expect(await remoteProjectsRequest('openOriginal', { handle, ...item }, current, unavailable)).toEqual({ status: 'unavailable' })
})

it('pins run receipts to the selected job without forwarding renderer authority or private outputs', async () => {
  const current = async () => 'home'
  const key = { clientId: crypto.randomUUID(), jobId: crypto.randomUUID() }
  const choice = { handle: 'a'.repeat(64), id: 'film', uid: 'original', ...key }
  const graph = { nodes: { model: { nodeType: 'OfflineModel', inputs: {} } } }
  const receipt = { ...key, state: 'queued' }
  const submit = { ...choice, graph, targets: ['model'] }
  expect(await remoteProjectsRequest('submit', { ...submit, destination: 'other', scope: 'local' }, current, async body => {
    expect(JSON.parse(body)).toEqual({ operation: 'submit', ...submit })
    return Response.json({ ...receipt, outputs: ['private'] })
  })).toEqual(receipt)
  await expect(remoteProjectsRequest('lookup', submit, current, async body => {
    expect(JSON.parse(body)).toEqual({ operation: 'lookup', ...choice })
    return Response.json({ ...receipt, jobId: crypto.randomUUID() })
  })).rejects.toThrow()
})

it('submits a saved choice by handle and releases only bounded scalar lookup results', async () => {
  const current = async () => 'signed-in'
  const row = { id: 'film', uid: 'original', name: 'Film', handle: 'a'.repeat(64), homeLabel: 'Home', installationLabel: 'Studio' }
  const saved = { record: 'b'.repeat(32), name: 'Sunset', owner: '@alice', revision: 3 }
  const items = [{ ...row, saved }]
  expect(await remoteProjectsRequest('listDestinations', {}, current, async () => Response.json({ items }))).toEqual({ items })
  await expect(remoteProjectsRequest('listDestinations', {}, current, async () => Response.json({ items: [{ ...row, saved: { ...saved, owner: '' } }] }))).rejects.toThrow()
  const key = { clientId: crypto.randomUUID(), jobId: crypto.randomUUID() }
  const choice = { handle: row.handle, id: row.id, uid: row.uid, ...key }
  const receipt = { ...key, state: 'completed' }
  const outputs = { result: { score: 0.8, label: 'sunset', ready: true, missing: null } }
  expect(await remoteProjectsRequest('submit', { ...choice, saved }, current, async body => {
    expect(JSON.parse(body)).toEqual({ operation: 'submit', ...choice })
    return Response.json({ ...receipt, outputs })
  })).toEqual(receipt)
  const lookup = (value: unknown) => remoteProjectsRequest('lookup', choice, current, async () => Response.json({ ...receipt, outputs: value }))
  expect(await lookup(outputs)).toEqual({ ...receipt, outputs })
  await expect(lookup({ result: { nested: { path: '/private' } } })).rejects.toThrow()
  await expect(lookup({ result: { message: 'x'.repeat(7168) } })).rejects.toThrow()
})
