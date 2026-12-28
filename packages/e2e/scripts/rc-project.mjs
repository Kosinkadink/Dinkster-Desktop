import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { selectDefaultInstallation } from './acceptance-candidate.mjs'

export async function generate(
  request,
  home,
  root,
  evidence,
  version,
  previous,
) {
  const get = async (url) => {
    const response = await request.get(url, { timeout: 180_000 })
    assert.equal(response.status(), 200, await response.text())
    return response.json()
  }
  const opened = await request.post(`${home}/supervisor/engine`, {
    data: { root, engine: 'main' },
    timeout: 180_000,
  })
  assert.equal(opened.status(), 200, await opened.text())
  let status
  await expect
    .poll(
      async () => {
        status = await get(`${home}/supervisor/status`)
        assert.equal(status.open.root, root)
        assert.notEqual(status.state, 'failed', JSON.stringify(status.error))
        return status.state
      },
      { timeout: 180_000 },
    )
    .toBe('ready')
  if (!previous) await selectDefaultInstallation(request, home, root)
  const api = new URL('/api/', status.installationFrontend).href
  const { project } = await get(`${api}projects/default`)
  if (previous) {
    const prior = JSON.parse(
      await readFile(join(evidence, `${previous}.json`), 'utf8'),
    )
    const name = prior.result.artifacts[0].name
    assert.match(name, /^RCproof-[a-f0-9-]+_00001\.png$/)
    assert.deepEqual(
      await readFile(join(project.folder, name)),
      await readFile(join(evidence, `${previous}.png`)),
    )
    console.log('Retained original project output', name)
  }
  const { environment } = await get(`${api}environment`)
  const binding = await get(`${home}/supervisor/projects/default/installation`)
  assert.equal(binding.project.uid, project.uid)
  assert.equal(binding.preferredEnvironmentId, environment.id)
  const { plan } = await get(
    `${home}/supervisor/installations/update?root=${encodeURIComponent(root)}`,
  )
  assert.equal(plan.channel, 'stable')
  assert.equal(plan.stale, false)
  const lockBytes = await readFile(
    join(root, 'builds', environment.snapshot, 'dinkster.lock'),
  )
  const lock = JSON.parse(lockBytes.toString('utf8'))
  const packs = lock.packs.map((pack) => pack.pack).sort()
  assert(packs.includes('dinkster-image'))
  const components = plan.components
    .filter((row) => row.kind === 'pack')
    .map((row) => row.name)
  for (const name of packs)
    assert(components.includes(name), `Missing pack review: ${name}`)
  const jobId = randomUUID()
  const response = await request.post(`${api}jobs`, {
    data: {
      clientId: 'desktop-proof',
      jobId,
      project: project.id,
      graph: {
        nodes: {
          image: {
            nodeType: 'dinkster.image.empty_image',
            inputs: { width: 48, height: 32, batch_size: 1, color: 0x123456 },
          },
          save: {
            nodeType: 'dinkster.image.save_image',
            slotVariants: { format: 'png', images: 'one' },
            inputs: {
              images: { $link: { node: 'image', output: 'IMAGE' } },
              filename_prefix: `RCproof-${jobId}`,
            },
          },
        },
      },
      targets: ['save'],
    },
  })
  assert.equal(response.status(), 202, await response.text())
  let result
  await expect
    .poll(
      async () => {
        result = await get(`${api}jobs/desktop-proof/${jobId}`)
        assert(
          !['failed', 'cancelled'].includes(result.state),
          JSON.stringify(result.error),
        )
        return result.state
      },
      { timeout: 180_000 },
    )
    .toBe('completed')
  assert.equal(result.artifacts.length, 1)
  const [image] = result.artifacts
  assert.equal(image.mediaType, 'image/png')
  assert.equal(image.name, `RCproof-${jobId}_00001.png`)
  const bytes = await readFile(join(project.folder, image.name))
  assert.equal(bytes.length, image.size)
  assert.equal(bytes.readUInt32BE(16), 48)
  assert.equal(bytes.readUInt32BE(20), 32)
  const identity = {
    project: project.uid,
    environment,
    lockSha256: createHash('sha256').update(lockBytes).digest('hex'),
    packs,
    engine: plan.engineRelease,
  }
  await writeFile(join(evidence, `${version}.png`), bytes)
  await writeFile(
    join(evidence, `${version}.json`),
    JSON.stringify({ identity, result, choices: plan.choices }, null, 2),
  )
  return identity
}
