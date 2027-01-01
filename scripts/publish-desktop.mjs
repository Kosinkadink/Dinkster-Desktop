import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { validateMac } from './mac-candidate.mjs'

const repository = 'Kosinkadink/Dinkster-Desktop'
const tag = process.env.RELEASE_TAG
assert.match(
  tag ?? '',
  /^desktop-v\d+\.\d+\.\d+(?:-rc\.\d+)?$/,
  'Expected desktop-vX.Y.Z or desktop-vX.Y.Z-rc.N',
)
const gh = (...args) =>
  execFileSync('gh', [...args, '--repo', repository], { encoding: 'utf8' })
const view = () =>
  JSON.parse(
    gh(
      'release',
      'view',
      tag,
      '--json',
      'tagName,isDraft,isPrerelease,targetCommitish,assets,body',
    ),
  )
assert.equal(
  process.env.GITHUB_REF,
  'refs/heads/main',
  'Publication requires a main dispatch',
)
const source = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim()
assert.equal(
  source,
  process.env.GITHUB_SHA,
  'Checkout differs from the main dispatch',
)
const pkg = JSON.parse(readFileSync('packages/desktop/package.json', 'utf8'))
assert.equal(
  tag,
  `desktop-v${pkg.version}`,
  'Tag does not match package version',
)
const tagged = JSON.parse(
  execFileSync('gh', ['api', `repos/${repository}/commits/refs/tags/${tag}`], {
    encoding: 'utf8',
  }),
)
assert.equal(tagged.sha, source, 'Tag no longer matches the checked-out commit')
const existing = JSON.parse(
  execFileSync(
    'gh',
    [
      'api',
      'graphql',
      '-f',
      'query=query($tag:String!){repository(owner:"Kosinkadink",name:"Dinkster-Desktop"){release(tagName:$tag){id}}}',
      '-f',
      `tag=${tag}`,
    ],
    { encoding: 'utf8' },
  ),
)
assert.equal(existing.errors, undefined, 'Release lookup failed')
assert.equal(
  existing.data.repository.release,
  null,
  'Release already exists; refusing to overwrite',
)
const mode = process.argv[2]
if (mode === 'validate') {
  appendFileSync(process.env.GITHUB_OUTPUT, `source=${tagged.sha}\n`)
} else {
  assert.equal(mode, 'publish', 'Expected validate or publish')
  assert.equal(
    source,
    process.env.DESKTOP_SOURCE_COMMIT,
    'Publication source changed during build',
  )
  const root = 'release-assets'
  const windows = JSON.parse(
    readFileSync(join(root, 'release/desktop-release.json'), 'utf8'),
  )
  const mac = JSON.parse(
    readFileSync(
      join(root, 'macos-release/desktop-macos-release.json'),
      'utf8',
    ),
  )
  const linux = JSON.parse(
    readFileSync(
      join(root, 'linux-release/desktop-linux-release.json'),
      'utf8',
    ),
  )
  assert.equal(linux.archive, `Dinkster-${pkg.version}-linux-x86_64.AppImage`)
  assert.deepEqual(linux.platform, { os: 'linux', arch: 'x64' })
  assert.equal(windows.archive, `Dinkster-${pkg.version}-Setup.exe`)
  const image = join('manual-mac', `Dinkster-${pkg.version}-macos-arm64.dmg`)
  validateMac(
    mac,
    readFileSync(
      join(root, 'macos-release', `Dinkster-${pkg.version}-macos-arm64.zip`),
    ),
    readFileSync(image),
    source,
    process.env.MAC_TEAM,
    process.env.APPROVED_SHA256,
    process.env.APPROVED_DMG_SHA256,
  )
  // The channel signer freezes SHA256SUMS for exactly the three updater archives.
  writeFileSync(`${image}.sha256`, `${mac.dmg.sha256}  ${mac.dmg.archive}\n`, {
    flag: 'wx',
  })
  const { verifyReleaseOffers } = await import('./desktop-offer.mjs')
  const offers = await verifyReleaseOffers(root, source, pkg.version)
  const { verifyUpdateFeed } = await import(
    '../packages/desktop/scripts/verify-update-feed.mjs'
  )
  await verifyUpdateFeed(join(root, 'release'), pkg.version, 'win32')
  await verifyUpdateFeed(join(root, 'linux-release'), pkg.version, 'linux')
  const test = /-rc\.\d+$/.test(pkg.version)
  const channel = test ? 'rc' : 'latest'
  const notes = tag === 'desktop-v0.2.10-rc.3' ? `docs/${tag}.md` : null
  const files = [
    ...offers,
    join(root, 'release', windows.archive),
    join(root, 'release/desktop-release.json'),
    join(root, 'release/SHA256SUMS'),
    image,
    `${image}.sha256`,
    join(root, 'macos-release', mac.archive),
    join(root, 'macos-release/desktop-macos-release.json'),
    join(root, 'linux-release', linux.archive),
    join(root, 'linux-release/desktop-linux-release.json'),
    join(root, 'release', `${channel}.yml`),
    join(root, 'release', `${windows.archive}.blockmap`),
    join(root, 'linux-release', `${channel}-linux.yml`),
  ]
  const summary = (message) => {
    console.log(message)
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`)
  }
  gh(
    'release',
    'create',
    tag,
    ...files,
    '--verify-tag',
    '--title',
    `Dinkster ${pkg.version}`,
    ...(notes ? ['--notes-file', notes] : []),
    ...(test ? ['--prerelease', '--latest=false'] : ['--latest']),
  )
  const published = view()
  assert.equal(published.isDraft, false, 'Publication did not complete')
  assert.equal(published.tagName, tag)
  if (notes)
    assert.equal(published.body.trim(), readFileSync(notes, 'utf8').trim())
  assert.deepEqual(
    published.assets.map((asset) => asset.name).sort(),
    files.map((file) => basename(file)).sort(),
  )
  const publishedImage = published.assets.find(
    (asset) => asset.name === mac.dmg.archive,
  )
  assert.equal(publishedImage.size, mac.dmg.size)
  assert.equal(publishedImage.digest, `sha256:${mac.dmg.sha256}`)
  if (test)
    assert.equal(
      published.isPrerelease,
      true,
      'Release candidate must be a prerelease',
    )
  summary(
    `Publication permitted for ${tag}; all ${files.length} verified assets published using GITHUB_TOKEN.${test ? ' Retain the prerelease and its tag. Latest is unchanged.' : ''}`,
  )
}
