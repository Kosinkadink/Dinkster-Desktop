const { app } = require('electron')
const { NsisUpdater } = require('electron-updater')
const assert = require('node:assert/strict')
const { join } = require('node:path')
const { writeFile } = require('node:fs/promises')
async function run() {
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
  assert.equal(app.getVersion(), '0.2.10-rc.1')
  const { verifyDesktopOffer, DESKTOP_OFFER_KEYS } = await import('../dist/desktop-offer.js')
  const { prepareWindowsUpdate } = await import('../dist/native-update.js')
  const base = 'https://github.com/Kosinkadink/Dinkster-Desktop/releases/download/desktop-v0.2.10-rc.2/'
  const offer = verifyDesktopOffer(await (await fetch(base + 'desktop-rc-windows-x64.json')).text(), {
    currentVersion: app.getVersion(), keys: DESKTOP_OFFER_KEYS, platform: 'windows', arch: 'x64',
  })
  assert.equal(offer.sha256, '3d877d0efd529266148577fa2ec8334fb3d12d35d45f8b56eefc47b69139f60e')
  const archive = join(process.env.RUNNER_TEMP, offer.archive)
  const response = await fetch(base + offer.archive)
  assert(response.ok)
  await writeFile(archive, response.body, { flag: 'wx' })
  const updater = new NsisUpdater()
  updater.forceDevUpdateConfig = true
  const { installer } = await prepareWindowsUpdate({ archive, offer }, updater)
  assert.notEqual(installer, archive)
  console.log('Verified RC2 NSIS readiness and publisher', installer, offer.sha256)
}
app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1) })
