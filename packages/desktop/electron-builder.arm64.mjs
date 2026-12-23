import pkg from './package.json' with { type: 'json' }

const channel = pkg.version.split('-')[1]?.split('.')[0] ?? 'latest'
export default {
  ...pkg.build,
  publish: pkg.build.publish.map((feed) => ({ ...feed, channel: process.platform === 'win32' ? `${channel}-arm64` : channel })),
  win: { ...pkg.build.win, target: [{ target: 'nsis', arch: ['arm64'] }], artifactName: 'Dinkster-Desktop-${version}-windows-arm64.${ext}' },
  linux: { ...pkg.build.linux, target: [{ target: 'AppImage', arch: ['arm64'] }] },
}
