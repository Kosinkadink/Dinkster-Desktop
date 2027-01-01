import assert from 'node:assert/strict'
import { isAbsolute, join } from 'node:path'
import { _electron } from '@playwright/test'

export function smokeProfileArgs(root) {
  assert(isAbsolute(root), 'Use an absolute, private smoke directory')
  return [
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    `--user-data-dir=${join(root, 'electron')}`,
  ]
}

export function installedSmokeArgs(root) {
  return ['--no-sandbox', ...smokeProfileArgs(root)]
}

// Use this for both the first launch and every cold reopen. Never let a
// caller's launch options replace the startup switches with a second profile.
export async function launchInstalledSmoke(root, options) {
  assert(!('args' in options), 'Smoke launch owns the startup arguments')
  const app = await _electron.launch({
    ...options,
    args: installedSmokeArgs(root),
  })
  try {
    const startup = await verifyInstalledLaunch(app, root)
    return { app, startup }
  } catch (error) {
    await app.close().catch(() => {})
    throw error
  }
}

export async function verifyInstalledLaunch(application, root) {
  // Playwright can append Chromium switches later. Check startup argv too.
  const launch = await application.evaluate(
    ({ app }, profile) => ({
      packaged: app.isPackaged,
      isolatedProfile:
        process.argv.includes(`--user-data-dir=${profile}`) &&
        app.commandLine.getSwitchValue('user-data-dir') === profile,
      mockKeychainArg: process.argv.includes('--use-mock-keychain'),
      mockKeychainEnabled: app.commandLine.hasSwitch('use-mock-keychain'),
    }),
    join(root, 'electron'),
  )
  assert.equal(launch.packaged, true)
  assert.equal(launch.isolatedProfile, true)
  assert.equal(launch.mockKeychainArg, process.platform === 'darwin')
  if (process.platform === 'darwin')
    assert.equal(launch.mockKeychainEnabled, true)
  return launch
}
