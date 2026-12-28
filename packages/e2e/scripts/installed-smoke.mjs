import assert from 'node:assert/strict'
import { join } from 'node:path'

export function installedSmokeArgs(root) {
  return [
    '--no-sandbox',
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    `--user-data-dir=${join(root, 'electron')}`,
  ]
}

export async function verifyInstalledLaunch(application, root) {
  // Playwright can append Chromium switches later. Check startup argv too.
  const launch = await application.evaluate(
    ({ app }, profile) => ({
      packaged: app.isPackaged,
      isolatedProfile: process.argv.includes(`--user-data-dir=${profile}`),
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
