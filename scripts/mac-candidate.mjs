import assert from 'node:assert/strict'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pkg from '../packages/desktop/package.json' with { type: 'json' }
import frontend from './frontend-release.json' with { type: 'json' }

const archive = `Dinkster-${pkg.version}-macos-arm64.zip`
const image = `Dinkster-${pkg.version}-macos-arm64.dmg`
const metadata = 'desktop-macos-release.json'
const inventory = 'native-inventory.json'

export function validateMac(
  mac,
  zip,
  dmg,
  source,
  team,
  approved,
  approvedDmg,
) {
  assert.match(team, /^[A-Z0-9]{10}$/)
  assert.equal(mac.repository, 'Kosinkadink/Dinkster-Desktop')
  assert.equal(mac.commit, source)
  assert.equal(mac.version, pkg.version)
  assert.deepEqual(mac.frontend, frontend)
  assert.equal(mac.archive, archive)
  assert.equal(mac.dmg.archive, image)
  assert.deepEqual(mac.platform, { os: 'macos', arch: 'arm64' })
  assert.equal(mac.signed, true)
  assert.equal(mac.notarized, true)
  assert.equal(mac.team, team)
  assert.match(mac.signer, /^Developer ID Application: .+/)
  assert(mac.signer.endsWith(` (${team})`))
  for (const [file, bytes, hash] of [
    [mac, zip, approved],
    [mac.dmg, dmg, approvedDmg],
  ]) {
    assert.match(hash, /^[a-f0-9]{64}$/)
    assert.equal(file.apple.status, 'Accepted')
    assert.match(
      file.apple.id,
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
    )
    assert.match(file.apple.submittedSha256, /^[a-f0-9]{64}$/)
    assert(bytes.length > 0)
    assert.equal(file.size, bytes.length)
    assert.equal(file.sha256, hash)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash)
  }
  assert.notEqual(mac.apple.id, mac.dmg.apple.id)
}

// Actions artifacts in a public repository are public. Authenticate the receipt,
// inventory, ZIP and DMG together. Never write plaintext before checking the tag.
if (import.meta.main) {
  process.umask(0o077)
  const [, , mode, file, directory] = process.argv
  const key = Buffer.from(
    process.env.CANDIDATE_KEY ?? readFileSync(0, 'utf8').trim(),
    'base64',
  )
  assert.equal(key.length, 32)
  if (mode === 'seal') {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    const header = [metadata, inventory].map((name) =>
      JSON.parse(readFileSync(join(directory, name))),
    )
    const zip = readFileSync(join(directory, archive))
    const dmg = readFileSync(join(directory, image))
    validateMac(
      header[0],
      zip,
      dmg,
      process.env.GITHUB_SHA,
      process.env.MAC_TEAM,
      header[0].sha256,
      header[0].dmg.sha256,
    )
    writeFileSync(
      file,
      Buffer.concat([
        nonce,
        cipher.update(JSON.stringify(header) + '\n'),
        cipher.update(zip),
        cipher.update(dmg),
        cipher.final(),
        cipher.getAuthTag(),
      ]),
      { flag: 'wx' },
    )
  } else {
    assert(['inspect', 'promote'].includes(mode))
    const sealed = readFileSync(file)
    const cipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12))
    cipher.setAuthTag(sealed.subarray(-16))
    const plain = cipher.update(sealed.subarray(12, -16))
    cipher.final()
    const split = plain.indexOf(10)
    const [mac, files] = JSON.parse(plain.subarray(0, split))
    const zip = plain.subarray(split + 1, split + 1 + mac.size)
    const dmg = plain.subarray(split + 1 + mac.size)
    if (mode === 'promote')
      validateMac(
        mac,
        zip,
        dmg,
        process.env.DESKTOP_SOURCE_COMMIT,
        process.env.MAC_TEAM,
        process.env.APPROVED_SHA256,
        process.env.APPROVED_DMG_SHA256,
      )
    else
      validateMac(
        mac,
        zip,
        dmg,
        mac.commit,
        mac.team,
        mac.sha256,
        mac.dmg.sha256,
      )
    mkdirSync(directory)
    writeFileSync(
      join(directory, metadata),
      JSON.stringify(mac, null, 2) + '\n',
    )
    writeFileSync(
      join(directory, inventory),
      JSON.stringify(files, null, 2) + '\n',
    )
    writeFileSync(join(directory, archive), zip)
    writeFileSync(join(directory, image), dmg)
  }
}
