import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import toolsPin from '../../desktop/src/environment-tools-release.json' with { type: 'json' }
import frontendPin from '../../../scripts/frontend-release.json' with { type: 'json' }

// Starting an engine does not choose it for a portable project.
export async function selectDefaultInstallation(request, homeUrl, root) {
  const url = `${homeUrl}/supervisor/projects/default/installation`
  const response = await request.get(url)
  assert.equal(response.status(), 200)
  const choice = await response.json()
  if (choice.root === root) return
  const saved = await request.put(url, {
    data: { root, revision: choice.project.revision },
  })
  assert.equal(saved.status(), 200, await saved.text())
  assert.equal((await saved.json()).root, root)
}

export function readCandidate(text) {
  if (!text) return undefined
  const candidate = JSON.parse(text)
  assert(['stable', 'nightly'].includes(candidate.channel))
  assert.match(candidate.engineRelease, /^sha256:[a-f0-9]{64}$/)
  assert.match(candidate.toolsManifestSha256, /^[a-f0-9]{64}$/)
  assert.match(candidate.sourceCommit, /^[a-f0-9]{40}$/)
  assert.equal(typeof candidate.frontend.version, 'string')
  assert.match(candidate.frontend.sha256, /^[a-f0-9]{64}$/)
  return candidate
}

export async function readSignedRelease(
  python,
  channelName,
  candidate,
  { bootstrap = true } = {},
) {
  assert(['stable', 'nightly'].includes(channelName))
  if (candidate) assert.equal(channelName, candidate.channel)
  const publicRoot = 'https://releases.dinkster.org'
  const response = await fetch(`${publicRoot}/channels/${channelName}.json`, {
    signal: AbortSignal.timeout(30_000),
  })
  assert(response.ok)
  const channelText = await response.text()
  // Use the shipped verifier, never a harness reimplementation of signatures.
  const channel = JSON.parse(
    execFileSync(
      python,
      [
        '-I',
        '-c',
        'import json,sys; from dinkster_supervisor.environment_channel_signatures import verify_channel; print(json.dumps(verify_channel(sys.stdin.buffer.read(), sys.argv[1])))',
        channelName,
      ],
      { input: channelText, encoding: 'utf8', timeout: 30_000 },
    ),
  )
  assert(channel.tools, 'The signed channel must select environment tools')
  const location = channel.engine.locations.find(
    (location) => location.type === 'mirror',
  ).path
  const engineResponse = await fetch(`${publicRoot}/${location}`, {
    signal: AbortSignal.timeout(30_000),
  })
  assert(engineResponse.ok)
  const bytes = Buffer.from(await engineResponse.arrayBuffer())
  assert.equal(
    `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    channel.engine.release,
  )
  const manifest = JSON.parse(bytes)
  const toolsResponse = await fetch(channel.tools.manifest, {
    signal: AbortSignal.timeout(30_000),
  })
  assert(toolsResponse.ok)
  const toolsBytes = Buffer.from(await toolsResponse.arrayBuffer())
  assert.equal(
    createHash('sha256').update(toolsBytes).digest('hex'),
    channel.tools.sha256,
  )
  // Home requires either the same source or signed compatibility for these exact tools.
  const toolsManifest = JSON.parse(
    execFileSync(
      python,
      [
        '-I',
        '-c',
        `import json, sys
from dinkster_supervisor.environment_tools import validate_tools_selection
engine, tools, channel = json.load(sys.stdin.buffer)
print(json.dumps(validate_tools_selection(engine, tools.encode('utf-8'), channel)))`,
      ],
      {
        input: JSON.stringify([manifest, toolsBytes.toString('utf8'), channel]),
        encoding: 'utf8',
        timeout: 30_000,
      },
    ),
  )
  if (candidate) {
    assert.equal(channel.engine.release, candidate.engineRelease)
    assert.equal(channel.tools.sha256, candidate.toolsManifestSha256)
    assert.equal(manifest.commit, candidate.sourceCommit)
    // The bundled Home and editor can advance independently of the engine channel.
    const bundled = candidate.bootstrap ?? candidate
    if (bootstrap) {
      assert.equal(toolsPin.commit, bundled.sourceCommit)
      assert.equal(toolsPin.manifest.sha256, bundled.toolsManifestSha256)
    }
    const frontend = channel.frontend ?? manifest.frontend
    for (const key of ['version', 'sha256']) {
      assert.equal(frontend[key], candidate.frontend[key])
      assert.equal(manifest.frontend[key], candidate.frontend[key])
      if (bootstrap) assert.equal(frontendPin[key], bundled.frontend[key])
    }
  }
  return { channelText, channel, manifest, toolsBytes, toolsManifest }
}
