import { expect, it } from 'vitest'
import { remoteProjectsRequest } from '../src/remote-projects.js'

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
