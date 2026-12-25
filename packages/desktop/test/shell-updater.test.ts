import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ShellUpdater, type ShellUpdaterTarget } from '../src/shell-updater.js'

const directories: string[] = []
afterEach(async () => Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'dinkster-shell-updater-'))
  directories.push(path)
  return path
}

function target(checkForUpdates: ShellUpdaterTarget['checkForUpdates'], downloadUpdate: ShellUpdaterTarget['downloadUpdate']): ShellUpdaterTarget {
  return { channel: null, allowPrerelease: false, allowDowngrade: false, autoDownload: true,
    autoInstallOnAppQuit: true, disableWebInstaller: false, disableDifferentialDownload: false,
    setFeedURL() {}, checkForUpdates, downloadUpdate }
}

function updater(value: ShellUpdaterTarget, dataDirectory: string): ShellUpdater {
  return new ShellUpdater({ target: value, dataDirectory, currentVersion: '1.0.0',
    updateFeed: 'https://updates.example.test/desktop', packaged: true })
}

describe('shell updater', () => {
  it('opens without consulting a stalled feed and preserves interrupted attempts without handing off', async () => {
    const root = await directory()
    const updates = join(root, 'updates')
    await mkdir(updates)
    const marker = join(updates, 'shell-attempts.json')
    const stalled = target(() => new Promise(() => {}), async () => { throw new Error('Unexpected download') })
    await expect(updater(stalled, root).start()).resolves.toMatchObject({ state: 'idle' })
    for (const text of ['{broken', JSON.stringify({ version: 1, pending: { version: '2.0.0', attempts: 1 } })]) {
      await writeFile(marker, text)
      const shell = updater(stalled, root)
      await expect(shell.start()).resolves.toMatchObject({ state: 'failed' })
      expect(shell.install().state).toBe('failed')
      expect(await readFile(marker, 'utf8')).toBe(text)
    }
  })

  it('retains a background download without treating unsigned feed metadata as permission to install', async () => {
    const root = await directory()
    const installer = join(root, 'installer.exe')
    await writeFile(installer, 'candidate')
    const shell = updater(target(async () => ({ isUpdateAvailable: true, updateInfo: { version: '2.0.0' } }), async () => [installer]), root)
    await expect(shell.check()).resolves.toMatchObject({ state: 'available' })
    expect(await readFile(join(root, 'updates', 'downloads', '2.0.0', 'installer.exe'), 'utf8')).toBe('candidate')
    expect(shell.install()).toMatchObject({ state: 'failed' })
    await expect(readFile(join(root, 'updates', 'shell-attempts.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('opens a damaged Mac install but refuses update discovery without an installed trust anchor', async () => {
    const root = await directory()
    let feedRequests = 0
    const value = target(async () => { feedRequests += 1; return null }, async () => [])
    const shell = new ShellUpdater({ target: value, dataDirectory: root, currentVersion: '1.0.0',
      updateFeed: 'https://updates.example.test/desktop', packaged: true,
      installedMacApp: join(root, 'Missing.app') })
    await expect(shell.start()).resolves.toMatchObject({ state: 'idle' })
    await expect(shell.check()).resolves.toMatchObject({ state: 'failed', detail: expect.stringContaining('trusted installer') })
    expect(feedRequests).toBe(0)
    expect(shell.install().state).toBe('failed')
  })

  it('refuses old, invalid and cross-channel offers before consuming their installers', async () => {
    for (const version of ['0.9.9', '1.0.0', '2.0.0-rc.1', '2.0.0-beta.1', '../../escape']) {
      const root = await directory()
      const shell = updater(target(async () => ({ isUpdateAvailable: true, updateInfo: { version } }), async () => {
        throw new Error('Rejected offers must not download')
      }), root)
      const status = await shell.check()
      expect(status.state).toBe('failed')
      expect(status.detail).toContain('channel or is not newer')
    }
  })
})
