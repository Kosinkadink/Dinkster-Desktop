import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { revealModelLocation } from '../src/local-files.js'
import { WslHost, wslLinuxPath, wslLocation, wslWindowsPath } from '../src/wsl.js'

vi.mock('node:path', async (original) => {
  const module = await original<typeof import('node:path')>()
  return { ...module, isAbsolute: (path: string) => module.win32.isAbsolute(path) || module.posix.isAbsolute(path),
    join: (...parts: string[]) => parts[0]?.startsWith('\\\\') ? module.win32.join(...parts) : module.join(...parts) }
})

const filesystemPaths = vi.hoisted(() => new Map<string, string>())
const guestDisk = vi.hoisted(() => ({ prefix: '', root: '', map(path: unknown): unknown {
  if (typeof path === 'string' && filesystemPaths.has(path)) return filesystemPaths.get(path)
  // The guest probe sees distinct names even when the fixture disk is on NTFS.
  return typeof path === 'string' && this.prefix && path.startsWith(this.prefix)
    ? this.root + path.slice(this.prefix.length).replaceAll('\\', '/').replace(/\/case-check\/UPPER$/, '/case-check/upper-distinct') : path
} }))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  const mapped = Object.fromEntries(['copyFile', 'lstat', 'mkdir', 'mkdtemp', 'readFile', 'readdir', 'rename', 'rm', 'stat', 'writeFile']
    .map((name) => [name, (...args: unknown[]) => Reflect.apply(actual[name as keyof typeof actual] as Function, actual, args.map((arg) => guestDisk.map(arg)))]))
  return { ...actual, ...mapped,
    rename: vi.fn(mapped.rename!),
    mkdtemp: async (path: string) => {
      const local = await actual.mkdtemp(guestDisk.map(path) as string)
      return path.startsWith('\\\\') ? guestDisk.prefix + local.slice(guestDisk.root.length).replaceAll('/', '\\') : local
    },
    realpath: (path: string) => actual.realpath(filesystemPaths.get(path) ?? path) }
})
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, createReadStream: (path: string) => actual.createReadStream(guestDisk.map(path) as string),
    createWriteStream: (path: string, options: Parameters<typeof actual.createWriteStream>[1]) => actual.createWriteStream(guestDisk.map(path) as string, options) }
})
vi.mock('extract-zip', async (original) => {
  const actual = await original<{ default: typeof import('extract-zip') }>()
  return { default: (path: string, options: Parameters<typeof actual.default>[1]) => actual.default(guestDisk.map(path) as string,
    { ...options, dir: guestDisk.map(options.dir) as string }) }
})

const execute = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (original) => {
  const module = await original<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...module, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) }
})

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const architecture = Object.getOwnPropertyDescriptor(process, 'arch')!
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  Object.defineProperty(process, 'arch', architecture)
  execute.mockReset()
  filesystemPaths.clear()
  guestDisk.prefix = ''
  guestDisk.root = ''
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const distribution = 'Dinkster-Desktop-012345abcdef'

describe('private WSL readiness', () => {
  const tools = { manifest: 'https://example.invalid/tools.json', sha256: 'a'.repeat(64), release: 'https://example.invalid/release' }

  function host(): WslHost {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    Object.defineProperty(process, 'arch', { value: 'x64' })
    return new WslHost('C:\\Desktop data', tools)
  }

  it.each(['request', 'window-close'])('cancels only the requesting window download and removes its partial preparation: %s', async (reason) => {
    host()
    const root = await mkdtemp(join(tmpdir(), 'dinkster-wsl-cancel-'))
    const local = new WslHost(root, tools)
    let entered!: () => void
    const downloading = new Promise<void>((resolve) => { entered = resolve })
    vi.stubGlobal('fetch', async (_url: URL, options: { signal: AbortSignal }) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
        options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true })
        entered()
      },
    })))
    execute.mockImplementation(async (_file: string, args: string[]) => {
      const output = (text: string) => ({ stdout: Buffer.from(text) })
      if (args[0] === '--version') return output('WSL version')
      if (args[0] === '--help') return output('--name --location')
      if (args[0] === '--list') return output('User-Ubuntu')
      throw new Error('Download cancellation must not mutate a distribution')
    })
    expect(local.activeJob('first-window')).toBeUndefined()
    local.startPrepare('first-window')
    try {
      await downloading
      const job = local.activeJob('first-window')!
      expect(job.operation).toBe('prepare')
      expect(job.state).toBe('running')
      expect(local.activeJob('other-window')).toBeUndefined()
      expect(() => local.cancelJob('other-window', job.id)).toThrow('Unknown WSL job')
      expect(local.job('first-window', job.id).progress.stage).toBe('downloading-distribution')
      if (reason === 'window-close') {
        local.cancelOwner('other-window')
        expect(local.job('first-window', job.id).state).toBe('running')
        local.cancelOwner('first-window')
        expect(local.job('first-window', job.id).state).toBe('cancelling')
      } else expect(local.cancelJob('first-window', job.id).state).toBe('cancelling')
      expect(local.activeJob('first-window')?.state).toBe('cancelling')
      expect(() => local.startPrepare('other-window')).toThrow('still running')
      await vi.waitFor(() => expect(local.job('first-window', job.id).state).toBe('cancelled'))
      expect(local.activeJob('first-window')).toBeUndefined()
      expect(await readdir(join(root, 'wsl'))).toEqual([])
      expect((await local.status()).ready).toBe(false)
    } finally { await local.close(); await rm(root, { recursive: true, force: true }) }
  })

  it('copies real model bytes and removes a cancelled partial copy without changing the source', async () => {
    const service = host()
    const root = await mkdtemp(join(tmpdir(), 'dinkster-wsl-copy-'))
    const source = 'C:\\source-models'
    const bytes = Buffer.alloc(256 * 1024, 93)
    const sourceDisk = join(root, 'source')
    await mkdir(sourceDisk)
    await writeFile(join(sourceDisk, 'weights.bin'), bytes)
    filesystemPaths.set(source, sourceDisk)
    filesystemPaths.set(`${source}\\weights.bin`, join(sourceDisk, 'weights.bin'))
    guestDisk.prefix = `\\\\wsl.localhost\\${service.distribution}`
    guestDisk.root = join(root, 'guest')
    const models = join(guestDisk.root, 'home/dinkster/models')
    await mkdir(models, { recursive: true })
    execute.mockImplementation(async (_file: string, args: string[]) => {
      const output = (text: string) => ({ stdout: Buffer.from(text) })
      if (args[0] === '--version') return output('WSL version')
      if (args[0] === '--help') return output('--name --location')
      if (args[0] === '--list' || args.includes('/etc/dinkster-desktop-owner')) return output(service.distribution)
      if (args.includes('/etc/wsl.conf')) return output('[automount]\nenabled=false\n[interop]\nenabled=false\nappendWindowsPath=false\n[user]\ndefault=dinkster')
      if (args.includes('uname')) return output('wsl2')
      return output('')
    })
    try {
      const controller = new AbortController()
      await expect(service.copyModels(source, controller.signal, (progress) => {
        if (progress.stage === 'copying-models' && progress.completed > 0) controller.abort()
      })).rejects.toMatchObject({ name: 'AbortError' })
      expect(await readdir(models)).toEqual([])
      expect(await readFile(join(sourceDisk, 'weights.bin'))).toEqual(bytes)
      expect(service.activeJob('first-window')).toBeUndefined()
      service.startCopy('first-window', source)
      const job = service.activeJob('first-window')!
      expect(job.operation).toBe('copy-models')
      expect(service.activeJob('other-window')).toBeUndefined()
      await vi.waitFor(() => expect(service.job('first-window', job.id).state).toBe('completed'))
      expect(service.job('first-window', job.id).result).toBe('/home/dinkster/models/source-models')
      expect(service.activeJob('first-window')).toBeUndefined()
      expect(await readFile(join(models, 'source-models/weights.bin'))).toEqual(bytes)
      expect(await readdir(models)).toEqual(['source-models'])
      const retry = service.startCopy('first-window', source)
      await vi.waitFor(() => expect(service.job('first-window', retry.id).state).toBe('failed'))
      expect(service.job('first-window', retry.id).error).toContain('already exists')
      expect(service.activeJob('first-window')).toBeUndefined()
      const link = join(root, 'source-link')
      await symlink(sourceDisk, link, 'junction')
      const linkedSource = 'C:\\linked-models'
      filesystemPaths.set(linkedSource, link)
      filesystemPaths.set(`${linkedSource}\\weights.bin`, join(sourceDisk, 'weights.bin'))
      await expect(service.copyModels(linkedSource)).rejects.toThrow('must not contain links')
      expect(await readdir(models)).toEqual(['source-models'])
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('fetches only pinned Linux tools on demand, retries failures and reuses a verified private cache offline', async () => {
    host()
    const root = await mkdtemp(join(tmpdir(), 'dinkster-wsl-tools-'))
    const archive = Buffer.from('UEsDBBQAAAAAAAAAIQDuQOUFBwAAAAcAAAASAAAAcHl0aG9uL2Jpbi9weXRob24zZml4dHVyZVBLAwQUAAAAAAAAACEA7kDlBQcAAAAHAAAAEQAAAHB5dGhvbi9weXRob24uZXhlZml4dHVyZVBLAQIUAxQAAAAAAAAAIQDuQOUFBwAAAAcAAAASAAAAAAAAAAAAAADtgQAAAABweXRob24vYmluL3B5dGhvbjNQSwECFAMUAAAAAAAAACEA7kDlBQcAAAAHAAAAEQAAAAAAAAAAAAAA7YE3AAAAcHl0aG9uL3B5dGhvbi5leGVQSwUGAAAAAAIAAgB/AAAAbQAAAAAA', 'base64')
    const release = join(root, 'release')
    await mkdir(release)
    const artifacts = ['linux-x86_64', 'windows-x86_64', 'macos-arm64'].map((platform) => ({
      name: `dinkster-tools-${platform}.zip`, size: archive.length, sha256: createHash('sha256').update(archive).digest('hex'),
    }))
    const manifest = JSON.stringify({ format: 'dinkster.tools/1', repository: 'Kosinkadink/Dinkster', commit: 'a'.repeat(40),
      version: '1.2.3', builtAt: '2026-11-05T18:36:00Z', label: '2026-11-05-1.2.3', artifacts })
    await writeFile(join(release, 'tools-manifest.json'), manifest)
    const input = { manifest: join(release, 'tools-manifest.json'), release: 'https://tools.example.test/bundled', sha256: createHash('sha256').update(manifest).digest('hex') }
    const requests: string[] = []
    let respond = () => new Response(null, { status: 503 })
    vi.stubGlobal('fetch', async (url: URL) => { requests.push(url.href); return respond() })
    const service = new WslHost(root, input)
    guestDisk.prefix = `\\\\wsl.localhost\\${service.distribution}`
    guestDisk.root = join(root, 'disk')
    vi.stubEnv('DINKSTER_TOOLS_MANIFEST', 'https://host.invalid/tools.json')
    vi.stubEnv('DINKSTER_TOOLS_MANIFEST_SHA256', 'c'.repeat(64))
    vi.stubEnv('DINKSTER_TOOLS_RELEASE', 'https://host.invalid/release')
    execute.mockImplementation(async (file: string, args: string[]) => {
      expect(file).toBe('wsl.exe')
      const output = (text: string) => ({ stdout: Buffer.from(text) })
      if (args[0] === '--version') return output('WSL version')
      if (args[0] === '--help') return output('--name --location')
      if (args[0] === '--list') return output(service.distribution)
      if (args.includes('/etc/dinkster-desktop-owner')) return output(service.distribution)
      if (args.includes('/etc/wsl.conf')) return output('[automount]\nenabled=false\n[interop]\nenabled=false\nappendWindowsPath=false\n[user]\ndefault=dinkster')
      if (args.includes('uname')) return output('wsl2')
      if (args.includes('/usr/bin/bwrap') || args.includes('! mountpoint -q /mnt/c') || args.includes('dinkster-tools')) return output('')
      throw new Error('unexpected guest command')
    })
    try {
      const path = join(root, 'wsl-context.json')
      await writeFile(path, 'previous context')
      expect((await service.prepare()).ready).toBe(true)
      expect(requests).toEqual([])
      await expect(service.configureHome()).rejects.toThrow('503')
      respond = () => new Response(archive.subarray(1))
      await expect(service.configureHome()).rejects.toThrow('size mismatch')
      respond = () => new Response(Buffer.alloc(archive.length))
      await expect(service.configureHome()).rejects.toThrow('checksum mismatch')
      respond = () => new Response(new ReadableStream({ start(controller) {
        controller.enqueue(archive.subarray(0, 16))
        controller.error(new Error('interrupted', { cause: { code: 'ECONNRESET' } }))
      } }))
      await expect(service.configureHome()).rejects.toThrow('download interrupted')
      expect(await readFile(path, 'utf8')).toBe('previous context')
      expect(await readdir(join(guestDisk.root, 'home/dinkster/tools', input.sha256))).toEqual([])
      respond = () => new Response(archive)
      const before = requests.length
      await Promise.all([service.configureHome(), service.configureHome()])
      expect(requests).toHaveLength(before + 1)
      expect(new Set(requests)).toEqual(new Set([`${input.release}/${artifacts[0]!.name}`]))
      const context = JSON.parse(await readFile(path, 'utf8')) as { distribution: string; python: string }
      expect(context.distribution).toBe(service.distribution)
      expect(context.python).toMatch(new RegExp(`^/home/dinkster/tools/${input.sha256}/.+/payload/python/bin/python3$`))
      expect(await readFile(join(guestDisk.root, context.python), 'utf8')).toBe('fixture')
      const chmod = execute.mock.calls.filter(([, args]) => args.includes('dinkster-tools'))
      expect(chmod).toHaveLength(1)
      expect(chmod[0]![1]).toEqual(expect.arrayContaining(['-i', '--user', 'dinkster',
        'chmod -R u+rwX "$1"; chmod u+x "$1"/bin/*', context.python.slice(0, -'/bin/python3'.length)]))
      respond = () => new Response(null, { status: 503 })
      await new WslHost(root, input).configureHome()
      const python = join(guestDisk.root, context.python)
      await writeFile(python, 'damaged')
      await service.configureHome()
      expect(await readFile(python, 'utf8')).toBe('fixture')
      expect(requests).toHaveLength(before + 1)
      const cached = join(python, '../../../..', artifacts[0]!.name)
      await writeFile(cached, Buffer.alloc(archive.length))
      await expect(service.configureHome()).rejects.toThrow('503')
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(context)
      respond = () => new Response(archive)
      await service.configureHome()
      expect(await readFile(cached)).toEqual(archive)
      await writeFile(path, 'previous context')
      const denied = Object.assign(new Error('Access denied'), { code: 'EPERM' })
      vi.mocked(rename).mockRejectedValueOnce(denied)
      expect(await Promise.allSettled([service.configureHome(), service.configureHome()])).toEqual([
        { status: 'rejected', reason: denied }, { status: 'rejected', reason: denied },
      ])
      expect(await readFile(path, 'utf8')).toBe('previous context')
      expect((await readdir(root)).some((name) => name.endsWith('.pending'))).toBe(false)
      await service.configureHome()
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(context)
      expect((await readdir(root)).some((name) => name.endsWith('.pending'))).toBe(false)
      const updated = manifest.replaceAll('1.2.3', '1.2.4')
      const manager = { manifest: join(root, 'manager.json'), release: 'https://tools.example.test/updated', sha256: createHash('sha256').update(updated).digest('hex') }
      await writeFile(manager.manifest, updated)
      await service.configureHome(manager)
      expect(requests.at(-1)).toBe(`${manager.release}/${artifacts[0]!.name}`)
      expect(JSON.parse(await readFile(path, 'utf8')).python).toContain(`/${manager.sha256}/`)
      expect(await readFile(python, 'utf8')).toBe('fixture')
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('opens the registered WSL model folder through its private disk and rechecks revocation', async () => {
    const service = host()
    const root = await mkdtemp(join(tmpdir(), 'dinkster-wsl-model-location-'))
    const folder = join(root, 'copied models')
    await mkdir(folder)
    // Map only the expected Windows UNC lookup onto a real test directory.
    filesystemPaths.set(`\\\\wsl.localhost\\${service.distribution}\\home\\dinkster\\models\\copied`, folder)
    let revoke = false
    let requests = 0
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      locations: revoke && ++requests === 2 ? [] : [{ id: 'copied', path: '/home/dinkster/models/copied' }],
    })))
    const opened: string[] = []
    const shell = { openExternal: async (url: string) => { opened.push(url) } }
    try {
      await revealModelLocation('http://127.0.0.1:5011', 'copied', 'studio', shell, async () => {}, service.distribution)
      expect(opened).toEqual([pathToFileURL(await realpath(folder)).href])
      opened.length = 0
      revoke = true
      await expect(revealModelLocation('http://127.0.0.1:5011', 'copied', 'studio', shell, async () => {}, service.distribution)).rejects.toThrow('copy the server path')
      expect(opened).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports missing WSL without installing it or selecting a user distribution', async () => {
    const service = host()
    execute.mockRejectedValue(new Error('not installed'))
    expect(await service.status()).toMatchObject({ available: false, ready: false, detail: expect.stringContaining('wsl --install --no-distribution') })
    await expect(service.prepare()).rejects.toThrow('wsl --install --no-distribution')
    execute.mockResolvedValue({ stdout: Buffer.from('Ubuntu-24.04\r\n', 'utf16le') })
    expect(await service.status()).toMatchObject({ available: false, ready: false, detail: expect.stringContaining('wsl --update') })
  })

  it('requires supported help switches and keeps operational failures strict', async () => {
    const service = host()
    let help = '--name'
    execute.mockImplementation(async (_file: string, args: string[]) => {
      if (args[0] === '--version') return { stdout: Buffer.from('WSL version') }
      if (args[0] === '--help') throw Object.assign(new Error('help exit'), { code: 4294967295, stdout: Buffer.from(help, 'utf16le') })
      throw Object.assign(new Error('list failed'), { code: 4294967295, stdout: Buffer.from('Ubuntu-24.04', 'utf16le') })
    })
    expect(await service.status()).toMatchObject({ available: false, ready: false, detail: expect.stringContaining('wsl --update') })
    help = '--name --location'
    await expect(service.status()).rejects.toThrow('list failed')
  })

  it('decodes UTF-16LE distro lists and refuses to adopt an unowned private name', async () => {
    const service = host()
    let owned = false
    execute.mockImplementation(async (file: string, args: string[]) => {
      if (file !== 'wsl.exe') throw new Error('not a WSL command')
      const output = (text: string) => ({ stdout: Buffer.from(text, 'utf16le') })
      if (args[0] === '--version') return output('WSL version: 2.6.3.0')
      if (args[0] === '--help') throw Object.assign(new Error('help exit'), { code: 4294967295, ...output('--name --location --no-launch --version') })
      if (args[0] === '--list') return output(`Ubuntu-24.04\r\n${service.distribution}\r\n`)
      if (args.includes('/etc/dinkster-desktop-owner')) return output(owned ? service.distribution : 'another-owner')
      if (args.includes('/etc/wsl.conf')) return output('[automount]\nenabled=false\n[interop]\nenabled=false\nappendWindowsPath=false\n[user]\ndefault=dinkster')
      if (args.includes('uname')) return output('6.6.87.2-microsoft-standard-WSL2')
      if (args.includes('/usr/bin/bwrap') || args.includes('! mountpoint -q /mnt/c')) return output('')
      throw new Error('attempted an unexpected mutation')
    })
    expect(await service.status()).toMatchObject({ available: true, ready: false, detail: expect.stringContaining('not owned') })
    await expect(service.prepare()).rejects.toThrow('not owned')
    owned = true
    expect(await service.status()).toMatchObject({ available: true, ready: true })
  })
})

describe('private WSL disk paths', () => {
  it('round trips Linux-disk project paths without treating a Windows drive as Linux storage', () => {
    const linux = '/home/dinkster/projects/studio one/models'
    const native = `\\\\wsl.localhost\\${distribution}\\home\\dinkster\\projects\\studio one\\models`
    expect(wslWindowsPath(distribution, linux)).toBe(native)
    expect(wslLocation(native)).toEqual({ distribution, path: linux })
    expect(wslLinuxPath(distribution, native)).toBe(linux)
    expect(wslLinuxPath(distribution, native.replace('wsl.localhost', 'wsl$'))).toBe(linux)
    expect(wslLocation('C:\\models')).toBeUndefined()
    expect(() => wslLinuxPath(distribution, 'C:\\models')).toThrow('copy it into WSL')
    expect(() => wslLinuxPath(distribution, native.replace('012345abcdef', 'abcdef012345'))).toThrow('copy it into WSL')
    expect(wslLocation('\\\\wsl.localhost\\Ubuntu\\home\\user')).toBeUndefined()
  })

  it('rejects traversal and Windows alternate streams instead of translating them across the boundary', () => {
    for (const suffix of ['home\\..\\mnt\\c', 'home/../../mnt/c', 'home\\models:secret', 'home\\bad\0name']) {
      expect(() => wslLocation(`\\\\wsl.localhost\\${distribution}\\${suffix}`)).toThrow('Invalid WSL path')
    }
    for (const linux of ['relative', '/home/../mnt/c', '/home/./models', '/home/models:secret', '/home\\models', '/home/invalid\0name']) {
      expect(() => wslWindowsPath(distribution, linux)).toThrow('Invalid WSL path')
    }
    expect(() => wslWindowsPath('Ubuntu', '/home/user')).toThrow('Invalid WSL path')
  })
})
