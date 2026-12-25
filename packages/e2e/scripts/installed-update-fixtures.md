# Private installed update fixtures

Build with the pinned Node and pnpm versions, then run
`build-update-fixtures.mjs` with `DINKSTER_UPDATE_FIXTURE_ROOT` naming a new
directory. The source must be committed and its build identity must match HEAD.
Prepare the bundled frontend and tools with the normal packaging commands first.

For cross-repository integration, `DINKSTER_UPDATE_SOURCE_ROOT` can name a clean
Desktop checkout with a matching compiled build identity, and
`DINKSTER_UPDATE_FRONTEND_WHEEL` can name a local wheel made by Frontend's
`scripts/build_release.py`. These inputs replace only disposable fixture assets.
The fixture manifest records the Desktop commit and Frontend manifest and wheel
SHA256; production pins remain unchanged. Bundled tools still come from the
selected Desktop checkout's immutable pin.

The builder copies compiled output into that directory. Only the copies receive
a disposable public offer root, loopback feed default and loopback renderer
debugging port. Private Ed25519 keys stay in memory. Production source, compiled
output, platform trust verification and signing configuration remain unchanged.
Never publish or distribute the resulting installers as releases.

Install version A into a disposable location, then run `verify-shell-update.mjs`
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

Set `DINKSTER_UPDATE_POSITIVE=1` and `DINKSTER_UPDATE_UI_DRIVER` to a trusted local
ES module exporting two async functions:

- `openProject({ page, root, version })`: use the integrated Home/Frontend UI to
  create or open a real project under `root`, wait for its editor and workspace,
  and let the production Frontend report health through its native bridge.
- `restart({ page, root, version })`: click the integrated update/restart UI and
  answer any save-all confirmation. Do not close the process yourself.

`update-project-ui.mjs` drives the integrated Frontend's project and restart
controls. It requires a compatible Frontend wheel and Home tools; it does not
substitute implementations for missing packaged contracts.

The driver must not invent restart replies or health reports, edit journals,
replace IPC handlers, or mock Home. It receives only a renderer page, including
when the harness attaches to the native successor over the fixture's loopback
debugging endpoint. The harness verifies A -> B -> C, readiness after an offline
reopen, retained data, successor runtime versions, new Home process identities,
health-confirmed journals and AppImage bytes. A version change alone never
counts as health. The workflow's optional `linux_ui_driver` input must name a
tracked module; without it, the workflow reports only negative controls.

The unsigned Windows fixture builds cannot qualify successful updates. Those
require separately approved, timestamped Authenticode fixtures with the installed
publisher in each signed offer. This builder does not create a trust exemption,
certificate, signing credential or signing workflow. Mac Developer ID, stapled
notarization and Squirrel parity remain separate packaged qualification gates.
