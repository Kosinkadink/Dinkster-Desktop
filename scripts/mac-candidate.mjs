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
const metadata = 'desktop-macos-release.json'
const inventory = 'native-inventory.json'

export function validateMac(mac, bytes, source, team, approved) {
  assert.match(team, /^[A-Z0-9]{10}$/)
  assert.match(approved, /^[a-f0-9]{64}$/)
  assert.equal(mac.repository, 'Kosinkadink/Dinkster-Desktop')
  assert.equal(mac.commit, source)
  assert.equal(mac.version, pkg.version)
  assert.deepEqual(mac.frontend, frontend)
  assert.equal(mac.archive, archive)
  assert.deepEqual(mac.platform, { os: 'macos', arch: 'arm64' })
  assert.equal(mac.signed, true)
  assert.equal(mac.notarized, true)
  assert.equal(mac.team, team)
  assert.match(mac.signer, /^Developer ID Application: .+/)
  assert(mac.signer.endsWith(` (${team})`))
  assert.equal(mac.apple.status, 'Accepted')
  assert.match(mac.apple.id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)
  assert.match(mac.apple.submittedSha256, /^[a-f0-9]{64}$/)
  assert.equal(mac.size, bytes.length)
  assert.equal(mac.sha256, approved)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), approved)
}

// Keep the app envelope compatible; standalone tools bind their direction and
// approved identities as additional authenticated data.
export function seal(key, header, bytes, context) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  if (context) cipher.setAAD(context)
  return Buffer.concat([
    nonce,
    cipher.update(JSON.stringify(header) + '\n'),
    cipher.update(bytes),
    cipher.final(),
    cipher.getAuthTag(),
  ])
}

export function openCandidate(key, sealed, context) {
  const cipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12))
  if (context) cipher.setAAD(context)
  cipher.setAuthTag(sealed.subarray(-16))
  const plain = cipher.update(sealed.subarray(12, -16))
  cipher.final()
  const split = plain.indexOf(10)
  assert(split > 0)
  return [JSON.parse(plain.subarray(0, split)), plain.subarray(split + 1)]
}

if (import.meta.main) {
  process.umask(0o077)
  const [, , mode, file, directory] = process.argv
  const key = Buffer.from(
    process.env.CANDIDATE_KEY ?? readFileSync(0, 'utf8').trim(),
    'base64',
  )
  assert.equal(key.length, 32)
  if (mode === 'seal') {
    const header = [metadata, inventory].map((name) =>
      JSON.parse(readFileSync(join(directory, name))),
    )
    const bytes = readFileSync(join(directory, archive))
    validateMac(
      header[0],
      bytes,
      process.env.GITHUB_SHA,
      process.env.MAC_TEAM,
      header[0].sha256,
    )
    writeFileSync(file, seal(key, header, bytes), { flag: 'wx' })
  } else {
    assert(['inspect', 'promote'].includes(mode))
    const [[mac, files], bytes] = openCandidate(key, readFileSync(file))
    if (mode === 'promote')
      validateMac(
        mac,
        bytes,
        process.env.DESKTOP_SOURCE_COMMIT,
        process.env.MAC_TEAM,
        process.env.APPROVED_SHA256,
      )
    else validateMac(mac, bytes, mac.commit, mac.team, mac.sha256)
    mkdirSync(directory)
    writeFileSync(
      join(directory, metadata),
      JSON.stringify(mac, null, 2) + '\n',
    )
    writeFileSync(
      join(directory, inventory),
      JSON.stringify(files, null, 2) + '\n',
    )
    writeFileSync(join(directory, archive), bytes)
  }
}
