import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { acquireEnvironmentTools } from '../dist/environment-tools.js'

const [, , resources, cacheRoot] = process.argv
const pin = JSON.parse(readFileSync(join(resources, 'mac-tools-release.json'), 'utf8'))
const release = join(resources, 'tools')
const { python } = await acquireEnvironmentTools({
  manifest: join(release, pin.manifest.name), sha256: pin.manifest.sha256, release, cacheRoot,
})
execFileSync(python, ['-I', '-c', 'import ssl, sqlite3, numpy, av'])
execFileSync(join(dirname(python), 'uv'), ['--version'])
