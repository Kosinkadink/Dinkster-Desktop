import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import * as filesystem from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { DesktopAssetLocation, DesktopBridge } from '../src/types.js'
import { assetLocations, fileCapabilities, grantedFile, requireLocalFiles, resolveDroppedPath, revealFile, revealGrantedFile, revealModelLocation } from '../src/local-files.js'

const electron = vi.hoisted(() => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn() },
  webUtils: {},
}))
vi.mock('electron', () => electron)

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof filesystem>() }))

describe('local file authority', () => {
  it('reveals only the chosen currently authorized copy through the public bridge, without fallback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dinkster-reveal-'))
    const vault = join(root, 'vault')
    const mounted = join(root, 'mounted')
    await mkdir(vault)
    await mkdir(mounted)
    const first = join(vault, 'blob')
    const second = join(mounted, 'image.png')
    await writeFile(first, 'same bytes')
    await writeFile(second, 'same bytes')
    const asset = { digest: `blake3:${'ab'.repeat(32)}`, scope: 'local', project: 'work' }
    const choice = { storage: 'mount' as const, virtualPath: 'mounts/imports/image.png' }
    let revoked = false
    let revokeDuringVerification = false
    const opened: string[] = []
    const shell = {
      showItemInFolder: (path: string) => { opened.push(path) },
      openExternal: async (url: string) => { opened.push(url) },
    }
    const server = createServer((request, response) => {
      const query = new URL(request.url!, 'http://localhost').searchParams
      const authorized = query.get('digest') === asset.digest && query.get('scope') === asset.scope && query.get('project') === asset.project
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        vault, activeMounts: [{ id: 'imports', path: mounted }],
        locations: authorized ? [
          { storage: 'vault', path: first },
          ...revoked ? [] : [{ ...choice, mount: 'imports', path: second }],
        ] : [],
      }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server unavailable')
    const url = `http://127.0.0.1:${address.port}`
    try {
      await import('../src/preload.js')
      const bridge = electron.contextBridge.exposeInMainWorld.mock.calls.find(([name]) => name === 'dinksterDesktop')?.[1] as DesktopBridge
      electron.ipcRenderer.invoke.mockImplementation(async (channel, backendUrl, identity, location) => {
        if (channel !== 'desktop:reveal-file') throw new Error('Unexpected IPC channel')
        return revealFile(backendUrl, identity, location, 'work', shell, async () => {
          if (revokeDuringVerification) revoked = true
        })
      })
      const target = (file: string, folder: string) => process.platform === 'linux' ? pathToFileURL(folder).href : file
      await bridge.revealFile(url, asset, choice)
      expect(opened.splice(0)).toEqual([target(await realpath(second), await realpath(mounted))])
      await bridge.revealFile(url, asset)
      expect(opened.splice(0)).toEqual([target(await realpath(first), await realpath(vault))])
      await bridge.revealFile(url, asset, { storage: 'vault' })
      expect(opened.splice(0)).toEqual([target(await realpath(first), await realpath(vault))])

      revokeDuringVerification = true
      await expect(bridge.revealFile(url, asset, choice)).rejects.toThrow('no longer authorized')
      await expect(bridge.revealFile(url, asset, choice)).rejects.toThrow('no longer authorized')
      revoked = false
      revokeDuringVerification = false
      await expect(bridge.revealFile(url, { ...asset, digest: `blake3:${'cd'.repeat(32)}` }, choice)).rejects.toThrow('no longer authorized')
      await expect(bridge.revealFile(url, { ...asset, scope: 'remote' }, choice)).rejects.toThrow('identity')
      await expect(bridge.revealFile(url, { ...asset, project: 'other' }, choice)).rejects.toThrow('project')
      await expect(bridge.revealFile(url, asset, { ...choice, virtualPath: 'mounts/imports/other.png' })).rejects.toThrow('no longer authorized')
      for (const invalid of [second, null, { ...choice, path: second }, { storage: 'vault', path: first }, { ...choice, virtualPath: '../image.png' }]) {
        await expect(bridge.revealFile(url, asset, invalid as DesktopAssetLocation)).rejects.toThrow('location identity')
      }
      expect(opened).toEqual([])
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      await rm(root, { recursive: true, force: true })
      vi.resetAllMocks()
      vi.resetModules()
    }
  })

  it('binds capabilities and requests to the running managed connection only', () => {
    const backend = 'http://127.0.0.1:5011'
    const managed = `${backend}/?dinksterProject=work`
    expect(fileCapabilities(`${backend}/`, managed, true)).toEqual({ nativeFolderChoice: true, reveal: false })
    expect(fileCapabilities(`${backend}/`, managed, true, true).reveal).toBe(true)
    expect(() => requireLocalFiles(backend, managed, true)).not.toThrow()
    for (const document of [backend, `${backend}/?page=projects`, `${backend}/?dinksterProject=`, `${backend}/?dinksterProject=../other`]) {
      expect(fileCapabilities(backend, document, true, true)).toEqual({ nativeFolderChoice: false, reveal: false })
      expect(() => requireLocalFiles(backend, document, true)).toThrow('shell-managed backend')
    }
    expect(fileCapabilities(backend, `${backend}/?dinksterProject=default`, true).nativeFolderChoice).toBe(true)
    for (const url of [undefined, '', 'http://localhost:5011', 'http://127.0.0.1:5012', 'https://server.invalid', `${backend}/remote`, `${backend}?backend=remote`, 'http://user:password@127.0.0.1:5011']) {
      expect(fileCapabilities(url, managed, true)).toEqual({ nativeFolderChoice: false, reveal: false })
      expect(fileCapabilities(url, managed, true, true).reveal).toBe(false)
      expect(() => requireLocalFiles(url, managed, true)).toThrow('shell-managed backend')
    }
    expect(fileCapabilities(backend, managed, false).reveal).toBe(false)
    expect(fileCapabilities(backend, undefined, true).nativeFolderChoice).toBe(false)
  })

  it('uses exact scoped identity and active grants, distinguishing empty success from denied or unsupported lookup', async () => {
    const vault = join(tmpdir(), 'vault')
    const active = join(tmpdir(), 'active')
    const pending = join(tmpdir(), 'pending')
    const file = join(active, 'named upload.png')
    const asset = { digest: `blake3:${'a1'.repeat(32)}`, scope: 'local', project: 'work' }
    let status = 200
    let body: unknown = {
      vault, locations: [{ storage: 'mount', mount: 'imports', virtualPath: 'mounts/imports/named upload.png', path: file }],
      activeMounts: [{ id: 'imports', path: active }], mounts: [{ id: 'imports', path: pending }],
    }
    let request: URL | undefined
    const server = createServer((incoming, response) => {
      request = new URL(incoming.url!, 'http://localhost')
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server unavailable')
    const url = `http://127.0.0.1:${address.port}`
    try {
      expect(await assetLocations(url, asset, 'work')).toEqual([{ path: file, root: active }])
      expect(request!.pathname).toBe('/api/mounts/locations')
      expect(Object.fromEntries(request!.searchParams)).toEqual(asset)
      for (const invalid of [file, { ...asset, path: file }, { ...asset, project: 'other' }, { ...asset, scope: 'remote' }, { ...asset, digest: 'blake3:abc' }]) {
        await expect(assetLocations(url, invalid, 'work')).rejects.toThrow('identity')
      }
      body = { vault, locations: [], activeMounts: [] }
      expect(await assetLocations(url, asset, 'work')).toEqual([])
      for (const denied of [400, 403, 404, 500]) {
        status = denied
        await expect(assetLocations(url, asset, 'work')).rejects.toThrow(`HTTP ${denied}`)
      }
      status = 200
      for (const invalid of [
        { locations: [], activeMounts: [] },
        { vault, activeMounts: [] },
        { vault, locations: [{ storage: 'mount', mount: 'revoked', path: file }], activeMounts: [], mounts: [{ id: 'revoked', path: pending }] },
      ]) {
        body = invalid
        await expect(assetLocations(url, asset, 'work')).rejects.toThrow()
      }
      body = { vault, locations: [{ storage: 'vault', path: join(vault, 'blob') }], activeMounts: [] }
      expect(await assetLocations(url, asset, 'work')).toEqual([{ root: vault, path: join(vault, 'blob') }])
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  it('opens only an operator-registered model location and rechecks revocation before opening', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dinkster-model-location-'))
    const folder = join(root, 'existing models')
    await mkdir(folder)
    let status = 200
    let locations: unknown = [{ id: 'studio', path: folder }]
    let revoke = false
    let requests = 0
    const server = createServer((request, response) => {
      expect(request.url).toBe('/api/models/settings?project=work')
      requests++
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ locations: revoke && requests % 2 === 0 ? [] : locations }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server unavailable')
    const url = `http://127.0.0.1:${address.port}`
    const opened: string[] = []
    let authorized = true
    const shell = { openExternal: async (value: string) => { opened.push(value) } }
    const authorize = async () => { if (!authorized) throw new Error('managed context changed') }
    try {
      await revealModelLocation(url, 'studio', 'work', shell, authorize)
      expect(opened).toEqual([pathToFileURL(await realpath(folder)).href])
      opened.length = 0
      for (const invalid of [folder, '../studio', { id: 'studio', path: folder }, null]) {
        await expect(revealModelLocation(url, invalid, 'work', shell, authorize)).rejects.toThrow('Invalid model location')
      }
      for (const denied of [401, 403, 404, 500]) {
        status = denied
        await expect(revealModelLocation(url, 'studio', 'work', shell, authorize)).rejects.toThrow('copy the server path')
      }
      status = 200
      for (const invalid of [[], [{ id: 'other', path: folder }], [{ id: 'studio', path: 'relative' }], [{ id: 'studio', path: folder }, { id: 'studio', path: folder }]]) {
        locations = invalid
        await expect(revealModelLocation(url, 'studio', 'work', shell, authorize)).rejects.toThrow('copy the server path')
      }
      locations = [{ id: 'studio', path: folder }]
      requests = 0
      revoke = true
      await expect(revealModelLocation(url, 'studio', 'work', shell, authorize)).rejects.toThrow('copy the server path')
      revoke = false
      authorized = false
      await expect(revealModelLocation(url, 'studio', 'work', shell, authorize)).rejects.toThrow('copy the server path')
      expect(opened).toEqual([])
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      await rm(root, { recursive: true, force: true })
    }
  })

  it('resolves mounted drops without exposing paths or confusing errors with upload refusal', async () => {
    const path = join(tmpdir(), 'read only mount', 'dropped file.txt')
    const asset = { digest: `blake3:${'a2'.repeat(32)}`, name: 'dropped file.txt', size: 17, mediaType: 'text/plain', virtualPath: 'mounts/input/dropped file.txt' }
    const execution = JSON.stringify({
      project: { id: 'work', revision: 7 },
      host: { kind: 'native', distribution: null },
      installation: { id: 'studio', root: join(tmpdir(), 'installation-\u65e5\u672c') },
      engine: { name: 'main', generation: 3, instance: 'original-engine', url: 'http://127.0.0.1:5011' },
      filesystem: { binding: `blake3:${'b3'.repeat(32)}` },
    })
    let probeStatus = 200
    const locations = { mounts: [], activeMounts: [], restartRequired: false, pendingRemovals: [] }
    let capability: unknown = { ...locations, resolvePath: true }
    let status = 200
    let body: unknown = { status: 'resolved', asset }
    let authorized = true
    let revoke = false
    let request: unknown
    let requestExecution: unknown
    let receivedPath = false
    const server = createServer(async (incoming, response) => {
      if (incoming.method === 'GET') {
        expect(incoming.url).toBe('/api/mounts/locations')
        response.writeHead(probeStatus, { 'content-type': 'application/json' }).end(JSON.stringify(capability))
        return
      }
      expect(incoming.method).toBe('POST')
      expect(incoming.url).toBe('/api/mounts/resolve-path')
      requestExecution = incoming.headers['x-dinkster-execution']
      let text = ''
      for await (const chunk of incoming) text += chunk
      request = JSON.parse(text)
      receivedPath = true
      if (revoke) authorized = false
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('server unavailable')
    const url = `http://127.0.0.1:${address.port}`
    const authorize = async () => { if (!authorized) throw new Error('project or backend changed') }
    try {
      expect(await resolveDroppedPath(url, path, 'work', authorize, execution)).toEqual({ status: 'resolved', asset })
      expect(request).toEqual({ path, project: 'work', scope: 'local' })
      expect(JSON.parse(requestExecution as string)).toEqual(JSON.parse(execution))
      expect(requestExecution).toMatch(/^[\x20-\x7e]+$/)
      body = { status: 'resolved', asset: { ...asset, size: 0 } }
      expect(await resolveDroppedPath(url, path, 'work', authorize, execution)).toEqual(body)
      body = { status: 'refused', reason: 'not-resolvable' }
      expect(await resolveDroppedPath(url, path, 'work', authorize, execution)).toEqual(body)
      for (const denied of [401, 403, 404, 405, 500]) {
        probeStatus = denied
        receivedPath = false
        await expect(resolveDroppedPath(url, path, 'work', authorize, execution)).rejects.toThrow('no upload fallback')
        expect(receivedPath).toBe(false)
      }
      probeStatus = 200
      for (const unsupported of [locations, { ...locations, resolvePath: false }]) {
        capability = unsupported
        receivedPath = false
        expect(await resolveDroppedPath(url, path, 'work', authorize, execution)).toEqual({ status: 'refused', reason: 'unsupported-backend' })
        expect(receivedPath).toBe(false)
      }
      for (const malformed of [{}, { ...locations, resolvePath: 'true' }, { ...locations, resolvePath: null }, { resolvePath: true }]) {
        capability = malformed
        receivedPath = false
        await expect(resolveDroppedPath(url, path, 'work', authorize, execution)).rejects.toThrow('no upload fallback')
        expect(receivedPath).toBe(false)
      }
      capability = { ...locations, resolvePath: true }
      for (const denied of [400, 401, 403, 404, 405, 409, 500]) {
        status = denied
        body = { error: denied === 409 ? 'execution-binding-mismatch' : denied === 400 ? 'execution-binding-invalid' : path }
        const error = await resolveDroppedPath(url, path, 'work', authorize, execution).catch((error: Error) => error)
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).toContain('no upload fallback')
        expect(String(error)).not.toContain(path)
        expect(JSON.parse(requestExecution as string)).toEqual(JSON.parse(execution))
      }
      status = 200
      for (const malformed of [
        null, { status: 'refused', reason: 'other' },
        { status: 'refused', reason: 'not-resolvable', path },
        { status: 'resolved', asset: { ...asset, path } },
        { status: 'resolved', asset: { ...asset, virtualPath: path } },
        { status: 'resolved', asset: { ...asset, virtualPath: 'mounts/input/../secret' } },
        { status: 'resolved', asset: { ...asset, digest: 'blake3:bad' } },
        ...[-1, true, '17', 1.5].map((size) => ({ status: 'resolved', asset: { ...asset, size } })),
      ]) {
        body = malformed
        const error = await resolveDroppedPath(url, path, 'work', authorize, execution).catch((error: Error) => error)
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).not.toContain(path)
      }
      body = { status: 'resolved', asset }
      revoke = true
      await expect(resolveDroppedPath(url, path, 'work', authorize, execution)).rejects.toThrow('no upload fallback')
      authorized = true
      await expect(resolveDroppedPath(url, '../relative', 'work', authorize, execution)).rejects.toThrow('Invalid')
      await expect(resolveDroppedPath(url, path, '../project', authorize, execution)).rejects.toThrow('Invalid')
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })

  it('does not reveal a file when authority is revoked during final filesystem verification', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desktop reveal '))
    try {
      const file = join(root, 'output.png')
      await writeFile(file, 'image')
      for (const platform of ['win32', 'linux'] as const) {
        let authorized = true
        let verifying = false
        let entered!: () => void
        let release!: () => void
        const pending = new Promise<void>((resolve) => { entered = resolve })
        const resume = new Promise<void>((resolve) => { release = resolve })
        const nativeRealpath = filesystem.realpath
        const lookup = vi.spyOn(filesystem, 'realpath').mockImplementation(async (path, options) => {
          if (verifying) {
            entered()
            await resume
          }
          return nativeRealpath(path, options)
        })
        const selected: string[] = []
        const opened: string[] = []
        const result = revealGrantedFile(file, [root], {
          showItemInFolder: (path) => { selected.push(path) },
          openExternal: async (url) => { opened.push(url) },
        }, async () => {
          if (!authorized) throw new Error('revoked')
          verifying = true
        }, platform)
        const rejected = expect(result).rejects.toThrow('revoked')
        try {
          await pending
          authorized = false
          release()
          await rejected
          expect(selected).toEqual([])
          expect(opened).toEqual([])
        } finally {
          release()
          lookup.mockRestore()
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reveals exact existing granted files and refuses sibling paths and escaping links', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desktop files '))
    try {
      const granted = join(root, 'mounted network folder')
      const sibling = join(root, 'mounted network folder-other')
      await mkdir(granted)
      await mkdir(sibling)
      const file = join(granted, 'output image.png')
      const outside = join(sibling, 'private.txt')
      await writeFile(file, 'image')
      await writeFile(outside, 'private')
      expect(await grantedFile(file, [granted])).toBe(await realpath(file))
      for (const invalid of [outside, granted, join(granted, 'missing'), '../private', null]) {
        await expect(grantedFile(invalid, [granted])).rejects.toThrow()
      }
      // Junctions exercise Windows directory redirection without symlink privileges.
      await symlink(sibling, join(granted, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
      await expect(grantedFile(join(granted, 'escape', 'private.txt'), [granted])).rejects.toThrow('outside')
      const selected: string[] = []
      const opened: string[] = []
      const shell = {
        showItemInFolder: (path: string) => { selected.push(path) },
        openExternal: async (url: string) => { opened.push(url) },
      }
      expect(await revealGrantedFile(file, [granted], shell, async () => {}, 'win32')).toEqual({ mode: 'selected' })
      expect(selected).toEqual([await realpath(file)])
      expect(await revealGrantedFile(file, [granted], shell, async () => {}, 'linux')).toEqual({ mode: 'folder' })
      expect(opened).toEqual([pathToFileURL(await realpath(granted)).href])
      await expect(revealGrantedFile(file, [granted], { ...shell, openExternal: async () => { throw new Error('failed') } }, async () => {}, 'linux')).rejects.toThrow('file manager')
      await expect(revealGrantedFile(file, [granted], shell, async () => { throw new Error('revoked') }, 'win32')).rejects.toThrow('revoked')
      expect(selected).toHaveLength(1)
      await expect(revealGrantedFile(file, [granted], shell, async () => { await rm(file) }, 'win32')).rejects.toThrow('missing')
      expect(selected).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
