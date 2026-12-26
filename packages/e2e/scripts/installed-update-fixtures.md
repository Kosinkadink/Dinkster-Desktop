# Private installed update fixtures

Build with the pinned Node and pnpm versions, then run
`build-update-fixtures.mjs` with `DINKSTER_UPDATE_FIXTURE_ROOT` naming a new
directory. The source must be committed and its build identity must match HEAD.
Prepare the bundled frontend and tools with the normal packaging commands first.

For private Linux integration only, `DINKSTER_UPDATE_FIXTURE_INPUTS` may point
to a trusted local build directory with `frontend-manifest.json`, its wheel,
and `tools/` containing `tools-manifest.json` and the pinned Linux archive.
These replace the published inputs only in disposable fixture packages.

The builder copies compiled output into that directory. Only the copies receive
a disposable public offer root, loopback feed default and loopback renderer
debugging port. Private Ed25519 keys stay in memory. Production source, compiled
output, platform trust verification and signing configuration remain unchanged.
Never publish or distribute the resulting installers as releases.

Install version A into a disposable location, then run `verify-private-updates.mjs`
with these environment variables:

- `DINKSTER_UPDATE_OLD_EXECUTABLE`: the installed A executable or writable AppImage.
- `DINKSTER_UPDATE_RELEASE`: the generated `feed` directory.
- `DINKSTER_UPDATE_PROOF_ROOT`: a new evidence directory.

The default run checks failed-feed startup, invalid signature, unknown authority,
wrong channel, downgrade, incompatible data and changed archive bytes. Windows
also checks that a correctly signed offer cannot authorize an unsigned native
installer. Windows runs only on disposable hosted users because NSIS successors
do not inherit data-directory overrides. The harness refuses existing user data
and retains its own data in the evidence directory instead of deleting it.

## Two successful upgrades require integrated project health

Set `DINKSTER_UPDATE_POSITIVE=1` with integrated Home and Frontend builds.
The harness opens the default project and clicks Restart to update in the editor
for the first upgrade. For the second it opts in, checks that quitting did not
install the update and launches offline for automatic installation. It attaches
to each successor over its private loopback debugging endpoint.
It verifies A -> B -> C, readiness with the update feed unavailable, retained
data, runtime versions, new Home processes, project health and AppImage bytes.
Only the real editor can confirm health. The hosted workflow uses published
pins and runs refusal checks and Linux staging until those pins support restart.

The unsigned Windows fixture builds cannot qualify successful updates. Those
require separately approved, timestamped Authenticode fixtures with the installed
publisher in each signed offer. This builder does not create a trust exemption,
certificate, signing credential or signing workflow. Mac Developer ID, stapled
notarization and Squirrel parity remain separate packaged qualification gates.
