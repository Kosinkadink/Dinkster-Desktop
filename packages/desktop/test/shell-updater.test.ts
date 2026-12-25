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

function target(): ShellUpdaterTarget {
  return { channel: null, allowPrerelease: false, allowDowngrade: false, autoDownload: true,
    autoInstallOnAppQuit: true, disableWebInstaller: false, disableDifferentialDownload: false,
    setFeedURL() {} }
}

function updater(value: ShellUpdaterTarget, dataDirectory: string): ShellUpdater {
  return new ShellUpdater({ target: value, dataDirectory, currentVersion: '1.0.0',
    offerPolicy: { keys: {}, currentVersion: '1.0.0', platform: 'linux', arch: 'x64' },
    updateFeed: 'https://updates.example.test/desktop', packaged: true, installedExecutable: process.execPath })
}

describe('shell updater', () => {
  it('opens without consulting a stalled feed and preserves interrupted attempts without handing off', async () => {
    const root = await directory()
    const updates = join(root, 'updates')
    await mkdir(updates)
    const marker = join(updates, 'shell-attempts.json')
    const stalled = target()
    await expect(updater(stalled, root).start()).resolves.toMatchObject({ state: 'idle' })
    for (const text of ['{broken', JSON.stringify({ version: 1, pending: { version: '2.0.0', attempts: 1 } })]) {
      await writeFile(marker, text)
      const shell = updater(stalled, root)
      await expect(shell.start()).resolves.toMatchObject({ state: 'failed' })
      expect((await shell.install()).state).toBe('blocked')
      expect(await readFile(marker, 'utf8')).toBe(text)
    }
  })

  it('refuses discovery without Desktop signing authority rather than accepting unsigned feed metadata', async () => {
    const root = await directory()
    const shell = updater(target(), root)
    await expect(shell.check()).resolves.toMatchObject({ state: 'failed', detail: expect.stringContaining('No Desktop release signing authority') })
    await expect(shell.install()).resolves.toMatchObject({ state: 'blocked' })
    await expect(readFile(join(root, 'updates', 'shell-attempts.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('opens a damaged Mac install but refuses update discovery without an installed trust anchor', async () => {
    const root = await directory()
    const value = target()
    const shell = new ShellUpdater({ target: value, dataDirectory: root, currentVersion: '1.0.0',
      updateFeed: 'https://updates.example.test/desktop', packaged: true,
      installedMacApp: join(root, 'Missing.app'), installedExecutable: process.execPath })
    await expect(shell.start()).resolves.toMatchObject({ state: 'idle' })
    await expect(shell.check()).resolves.toMatchObject({ state: 'failed', detail: expect.stringContaining('trusted installer') })
    expect((await shell.install()).state).toBe('blocked')
  })
})
