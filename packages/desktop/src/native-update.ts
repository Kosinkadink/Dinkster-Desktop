import { lstat } from 'node:fs/promises'
import type { NsisUpdater } from 'electron-updater'
import type { LocalDesktopUpdate } from './desktop-update-store.js'
import { openLocalUpdateFeed } from './local-update-feed.js'
import { verifyFile } from './io.js'
import { verifyWindowsExecutable } from './platform-update.js'

/** Rehydrate the supported NSIS API from complete, independently verified bytes. */
export async function prepareWindowsUpdate(update: LocalDesktopUpdate, target: NsisUpdater): Promise<{ readonly installer: string }> {
  if (process.platform !== 'win32' || update.offer.platform !== 'windows') throw new Error('NSIS readiness requires Windows')
  target.autoDownload = false
  target.autoInstallOnAppQuit = false
  target.disableWebInstaller = true
  target.disableDifferentialDownload = true
  const feed = await openLocalUpdateFeed(update)
  const channel = update.offer.channel === 'rc' ? 'rc' : 'latest'
  target.setFeedURL({ provider: 'generic', url: feed.url, channel })
  target.channel = channel
  target.allowPrerelease = channel === 'rc'
  target.allowDowngrade = false
  let downloaded: { readonly version: string; readonly downloadedFile: string } | undefined
  let failure: Error | undefined
  const receive = (event: { readonly version: string; readonly downloadedFile: string }): void => { downloaded = event }
  const failed = (error: Error): void => { failure = error }
  target.on('update-downloaded', receive)
  target.on('error', failed)
  let cancel: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let installer: string
  try {
    installer = await Promise.race([
      (async () => {
        const checked = await target.checkForUpdates()
        if (!checked?.isUpdateAvailable || checked.updateInfo.version !== update.offer.version) throw new Error('The local NSIS offer differs')
        cancel = () => checked.cancellationToken?.cancel()
        const paths = await target.downloadUpdate(checked.cancellationToken)
        if (failure || paths.length !== 1 || !downloaded || downloaded.version !== update.offer.version || downloaded.downloadedFile !== paths[0]) throw new Error('NSIS did not report readiness for the exact verified installer')
        const installer = paths[0]!
        if (!(await lstat(installer)).isFile() || (await lstat(installer)).size !== update.offer.size) throw new Error('NSIS cached installer differs')
        await verifyFile(installer, update.offer.sha256, AbortSignal.timeout(10_000))
        return installer
      })(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Local NSIS readiness timed out')), 30_000) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    cancel?.()
    target.removeListener('update-downloaded', receive)
    target.removeListener('error', failed)
    await feed.close()
  }
  // Cold Authenticode checks can outlast the local transfer deadline.
  await verifyWindowsExecutable(installer, update.offer.publisher.identity)
  return { installer }
}

/** Squirrel has no cancel API: call only after the committed lifecycle barrier
 * and durable attempt. A library download event is not native readiness. */
export async function prepareMacUpdate(update: LocalDesktopUpdate, target: Electron.AutoUpdater): Promise<void> {
  if (process.platform !== 'darwin' || update.offer.platform !== 'macos') throw new Error('Squirrel readiness requires macOS')
  const feed = await openLocalUpdateFeed(update)
  let timer: ReturnType<typeof setTimeout> | undefined
  let receive!: (_event: unknown, notes: string, name: string) => void
  let failed!: (error: Error) => void
  let unavailable!: () => void
  try {
    await new Promise<void>((resolve, reject) => {
      receive = (_event, _notes, name) => {
        if (name !== update.offer.version) reject(new Error('Squirrel readiness does not match the verified local ZIP'))
        else void feed.delivered.then((matched) => matched ? resolve() : reject(new Error('Squirrel did not receive the complete verified local ZIP')))
      }
      failed = reject
      unavailable = () => reject(new Error('Squirrel did not accept the verified update'))
      target.on('update-downloaded', receive)
      target.on('error', failed)
      target.on('update-not-available', unavailable)
      timer = setTimeout(() => reject(new Error('Local Squirrel readiness timed out')), 30_000)
      target.setFeedURL({ url: feed.url })
      target.checkForUpdates()
    })
  } finally {
    if (timer) clearTimeout(timer)
    target.removeListener('update-downloaded', receive)
    target.removeListener('error', failed)
    target.removeListener('update-not-available', unavailable)
    await feed.close()
  }
}
