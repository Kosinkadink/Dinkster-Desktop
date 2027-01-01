# Desktop process and native boundaries

## Shared process

Desktop verifies the native tools and starts or adopts Dinkster Home at
`http://127.0.0.1:3638`. Its windows load the pages served by that process.
The process owns projects, the library, installation selection and engine
opening. Desktop has no project registry, library bridge, static server or
engine gateway, and does not import an old Desktop `projects.json`.

Acquisition identifies the process by its PID and opaque instance identity.
Desktop stops only the process it started. An adopted process remains running
after Desktop quits. Shutdown checks identity and sends its request over the
same connection so it cannot reconnect to a replacement process. A competing
launcher stops its losing child before adopting the winner.

Closing the primary window normally quits Desktop. **Keep running when the
window closes** hides it instead, preserving its process. **Quit** stops the
owned process and exits; an uncertain stop leaves Desktop open with an error.
Additional workspace and detached workflow/panel windows close independently.
Window placement and grouping are native shell state, not a project catalog.

## Tools and development

Packaged builds include the native tools manifest and ZIP pinned in
`packages/desktop/src/environment-tools-release.json`. Extraction verifies
sizes and SHA256 hashes, rejects links and escaping or duplicate paths, and
preserves executable modes. Verified extractions are reused by archive digest
under the shell's `environment-tools` cache. Desktop does not install missing
tools with pip or uv or embed an engine source checkout.

For native environment-command development, `DINKSTER_TOOLS_PYTHON` selects an
interpreter containing the tools, or `DINKSTER_ENV` selects the environment
executable. These do not override the Home launcher, which uses its verified
native tools pin. Python launches use `-I`, remove inherited Python
configuration and put the tools' scripts directory first on the child PATH.
Environment-command acquisition can instead use
`DINKSTER_TOOLS_MANIFEST`, `DINKSTER_TOOLS_MANIFEST_SHA256` (or
`DINKSTER_TOOLS_SHA256`) and `DINKSTER_TOOLS_RELEASE`. Locations must be absolute
local paths or credential-free HTTPS. Downloads reject TLS downgrades and
enforce declared sizes; tools metadata is bounded to 8 MiB.

The process-ownership check is
`pnpm --filter @dinkster/e2e exec node --import tsx scripts/verify-home-process.mjs`.
It uses the real pinned native tools to exercise startup, adoption, competing
launchers, identity changes and owned-only shutdown. Set
`DINKSTER_DESKTOP_VERIFY_ROOT` to a new owned evidence directory.

The native-window check is
`node packages/e2e/scripts/verify-window-chrome.mjs` after building. It uses the
real shared Home and needs a display; on Linux use a private Xvfb display with
Openbox and xdotool. It checks native drag/no-drag, maximize/restore/fullscreen,
Keep running and owned shutdown. Its non-Windows WSL checks call the retained
preload methods and verify unavailable operations and cancelled folder choice.
These checks do not establish project-opening or successful Windows WSL setup.

## Native capabilities

The trusted shared page receives the Desktop preload for locale, app/update
information, window grouping, deep links, connection credentials, native files,
save dialogs and WSL operations. Renderer permissions are denied by default;
Node integration is disabled and context isolation and sandboxing stay enabled.
Unregistered windows and subframes cannot invoke native capabilities merely by
loading the same origin. Credentials are encrypted through Electron safeStorage,
not stored in the frontend or passed in a URL.

Project-file requests require an explicit valid `dinksterProject` parameter
on the trusted main frame's current URL, including for `default`. The Projects
page with no project parameter has no native project-file authority. Requests
are denied until Home supplies authoritative execution-host and filesystem
provenance. Root, engine, generation and a loopback URL do not establish that
authority. Native project-file operations remain unavailable until that binding
can be verified and rechecked across awaited work.

File reveal accepts an asset identity rather than a renderer-selected path.
The backend supplies the exact location and active mount or vault grant. The
file and grant are canonicalized; escaping symlinks are rejected. Windows and
macOS select the file; Linux opens its containing folder. Native drops use
Electron's File lookup and the backend's mounted-path resolver, not an upload
fallback after a failed lookup. Shared model-folder reveal accepts a registered
location ID and rechecks registration before opening the directory. Native save
dialogs remain separate from project-file folder grants.

## WSL2 on Windows x64

Desktop retains `wslStatus`, `prepareWsl`, `wslProjectRoot` and `copyWslModels`
for the shared page. Desktop has no separate setup page or installation menu.
Preparation downloads Ubuntu 24.04 and creates a private Desktop-owned
distribution, without adopting or reconfiguring existing user distributions.
It disables Windows drive automount and executable interop and runs tools as
a non-root Linux user. Desktop does not change the Windows version.

Projects use `/home/dinkster/projects` on that distribution's disk. The Windows
installer and manager updates include only the native archive and manifest.
The first WSL project request downloads the Linux archive for the running
manager and checks its size and SHA256 against the verified manifest. Desktop
caches it by immutable pin under `/home/dinkster/tools` for offline reuse. If
a new pin needs a download, reconnect and retry the WSL project request. A
failed download leaves the previous interpreter and Home context in place.
Windows Python and development-executable overrides do not run WSL commands.
Copying models makes a separate copy under `/home/dinkster/models`; originals
stay in place, and links and existing destination names are refused. Windows
and Linux path spellings translate only within the owned private distribution,
not arbitrary Windows drives or another user's distribution.

## QA hosted services

Launch with `--services=qa` to select QA hosted services for this process.
Omitting it selects production even when inherited `DINKSTER_SERVICES` is set.
`--services=production` is also accepted; other values refuse startup. There
is no saved project field or UI switch, and a second launch cannot change the
running process's selection. QA windows and tray identify the shell as
`Dinkster [QA]`. Engine-provided service labeling belongs to the shared
frontend and process, not a Desktop project manager.

## Native identity and window controls

`pnpm prepare:frontend` verifies the published frontend wheel and copies its
application, native branding and shared chrome resources. Windows/NSIS use
its ICO, macOS its ICNS and Linux its PNG; Desktop maintains no second icon
set. Linux uses `dinkster-desktop.desktop` and `StartupWMClass=Dinkster`.
The tray uses the color symbol on Windows/Linux and the monochrome template
with Retina representation on macOS. About uses the shared `ProductAbout`
page, bundled Noto fonts and stylesheet with a restricted local renderer.

![About Dinkster](production-about.png)
![About Dinkster with QA services](qa-about.png)

Windows/Linux retain native controls over the application bar; macOS uses
inset traffic lights. `desktop-chrome.json` and `desktop-chrome.js` from the
verified wheel define overlay colors, height and button placement. The
DOM-only installer runs in an isolated world without Electron or Node. It
preserves interactive header controls, follows replaced headers and supplies
a fallback bar where needed. Chrome follows the page theme and removes the
native-button inset in fullscreen without broadening page CSP or IPC policy.

## Publishing installers

The owner opens a version PR changing `packages/desktop/package.json`.
The desk applies the `Release` label before merging when publication is wanted.
After fresh LOW verification and green checks, the owner must squash-merge
the same-repository PR into `main` using the usual owner account. A release
push must add one commit whose only parent is the previous `main` tip. Merge
commits and multi-commit rebases fail this check. A one-commit rebase can
have the same shape as a squash; always select squash. Do not merge with a
workflow's `GITHUB_TOKEN`: GitHub suppresses the resulting `push` workflow.

**Release from version PR** checks the pushed SHA against the merged PR and
its merge event with read-only access. It checks the `Release` label history
at merge, not current labels. Apply the label in advance: changes in the same
second as the merge are ambiguous and block release. A later label cannot
authorize an earlier merge. Without the label or a change to the package
version, no write job runs.

The job creates `desktop-vX.Y.Z` or `desktop-vX.Y.Z-rc.N` at that exact
commit and stops. An existing tag at the same commit is a no-op; a different
commit fails. The desk dispatches **Publish Desktop release** separately on
`main` with the existing tag, approved rehearsal run ID and final ZIP and DMG digests.
The publisher refuses unrelated prefixes, version/source mismatches and
existing releases before building.
It creates no refs and uses `gh release create --verify-tag`, never `--target`.
Owners do not dispatch or rerun release workflows during validation.

The publisher first requires a protected Mac promotion for the tagged commit.
For a private rehearsal leave the version PR unlabeled. Rehearse on main;
only after separate public approval can the desk tag that exact commit and
dispatch publication. Keep main at the rehearsed commit through both dispatches.
The reusable installer builds retain Windows Artifact
Signing, signature and isolated-install checks.
Only publication has `contents: write`. Releases carry the Windows NSIS
installer, Linux x64 AppImage, notarized Apple Silicon ZIP and DMG, source metadata
and checksums. Windows/Linux updater manifests and the Windows
blockmap publish with the verified installer bytes. An `X.Y.Z-rc.N` version
publishes a prerelease without moving latest; stable versions become latest.
Existing releases and assets are not overwritten. See
[Desktop signing](desktop-signing.md) for signing configuration.

## Shell updates

Desktop opens its windows before checking for releases. Stable uses
`https://github.com/Kosinkadink/Dinkster-Desktop/releases/latest/download`.
RC builds select the highest published matching prerelease. Both require a
signed `desktop-<stable|rc>-<platform>-<arch>.json` offer alongside the named
archive. Updater YAML alone cannot authorize installation. Desktop checks the
channel, release sequence, compatibility, size and SHA256. Windows also checks
the installed publisher and timestamp. Apple Silicon requires a matching
Developer ID, a stapled ticket and successful system policy checks.

Only Dinkster channel publication signs Desktop offers. Desktop never takes
the channel private key. Sign the final installers once: rebuilding after
approval changes the bytes. Dispatch both phases from protected `main` with
the same `release_tag`, `mac_run`, `mac_sha256` and `mac_dmg_sha256`. Start a new dispatch
instead of rerunning a job. Run the read-only commands from that checkout with
frozen dependencies and authenticated GitHub CLI access to both repositories'
Actions artifacts, checks and contents. Never put credentials in the inputs.

1. Run **Publish Desktop release** with `phase=prepare` and an empty `resume`.
   This freezes ten updater files and retains the manual DMG in `desktop-approved-mac`.
   Run `node scripts/desktop-actions.mjs prepare DESKTOP_RUN_ID` after success.
   Review the printed installer hashes, publishers and prepare pin against the
   approved builds. Use these fields in Dinkster's next channel approval with
   its release number, previous identity, compatibility and release notes.
2. After Dinkster signs that reviewed approval, run
   `node scripts/desktop-actions.mjs review DINKSTER_RUN_ID`. Verify the printed
   job, attempt, commit, release and artifact against the approved signing run.
3. For the first automatic RC after `0.2.10-rc.3`, run **Verify signed RC before
   promotion** from the exact candidate `main` commit with that JSON in `resume`.
   This read-only workflow installs public RC3 and serves the signed candidate
   on loopback. Require all three hosted platforms to pass discovery, download,
   Restart to update, cold recovery and retained-project generation. Check the
   source, offer digest and installer hashes in the summaries against the reviewed
   candidate. Stop on a failure or changed inputs. Do not issue a test release.
4. After publication approval, select `phase=resume` and paste that one JSON
   object into `resume`. This skips all builds and signing. It rechecks both
   jobs, notices, raw ZIPs, approval on protected main, Mac promotion settings,
   previous triplet and installed-client signatures before publishing. Keep
   the original artifacts available until verification finishes. An expired
   artifact or changed approval stops the release; never substitute a rebuild.

### Offline handoff

Run `node scripts/desktop-handoff.mjs prepare INPUT OUTPUT APPROVAL.json EVIDENCE`
from the reviewed source checkout. Use an existing private output directory.
Keep approval and trusted evidence separate from the transferred files in INPUT.
The command reads `desktop-release-assets.zip` and writes a fresh directory with the ten
original files and a `prepare.json` inventory. Approve that record's exact
SHA256 independently before Dinkster prepares the signed offers.

Before upload, the signing job runs `node scripts/desktop-offer.mjs checksums packages/desktop`
after acquiring all three installers. It verifies receipts and pins, then
creates `release/SHA256SUMS` exclusively with exactly one line per final
Windows, Linux and macOS archive: lowercase SHA256, two spaces and the file
name. Order is immaterial. A Windows-only file fails preparation. Resume and
publication verify the original bytes without rewriting them.

The manual DMG has no update offer. Its name, size, digest and separate Apple
submission are in the frozen Mac receipt's `dmg` field. Resume downloads it
from `desktop-approved-mac` in the approved prepare run, checks it against
that receipt and the second approved hash, and publishes a `.dmg.sha256`
file alongside it. The three-archive `SHA256SUMS` remains unchanged.

The approval object has a `prepare` pin: `workflow` (repo-relative path),
`workflowCommit`, `runId`, `runAttempt`, `artifactId` and `artifactSha256`
(raw Actions ZIP). Both approval pins also require the independently approved
numeric `jobId`. It belongs to approval only, not the six transfer fields.
Never derive these pins from returned evidence. The fixture workflow path and
revision are synthetic; the producer checkout does not identify a protected
workflow. For each upload, collect four files in EVIDENCE prefixed with
`desktop-release-assets` (Desktop) or `desktop-offers` (Dinkster):

- `.run.json`: current Actions run by ID. Require the approved path, commit,
  repository and successful `workflow_dispatch` attempt, not a cached earlier attempt.
- `.job.json`: successful producing job by ID in that run and attempt.
- `.artifact.json`: artifact by ID with the same repository, run and commit,
  SHA256 digest and unexpired retention. This response alone cannot prove the attempt.
- `.upload.json`: authenticated producing-job output normalized to numeric
  `jobId`, `runId`, `runAttempt`, `artifactId`, lowercase hex `artifactSha256`,
  Desktop `sourceCommit` and `tag`. The return also binds `channel`, `release`
  and `prepareSha256`. Never infer the upload from an artifact name search.

For resume, refresh both sets and `EVIDENCE/previous-releases.json` from
independent trusted sources. The latter maps each channel to its last issued
counter (zero only for an explicitly approved unsigned baseline). An unchanged unpublished
transfer can be retried. Once its counter is published, resume rejects it.
The offline command cannot authenticate Actions, refresh a stale evidence
directory or allocate a release number. Do not use evidence from an archive.

For `resume`, replace `prepare` in the command and supply the original ZIP,
`prepare.json`, `desktop-offers.zip` (three flat envelopes) and `offers.json`
in INPUT. Add the `offers` pin for the
Dinkster run, including the approved `release` number. Both pins now require
`recordSha256` for their respective detached records. Each record uses compact
sorted ASCII JSON without a final newline and includes the six pin fields,
repository, artifact name, Desktop `sourceCommit`, `tag` and `files` mapping
each path to `size` and `sha256`. The return adds `channel`, `release` and
`prepareSha256` over the exact prepare record. Resume extracts both ZIPs anew,
checks all files and installed-client signatures, and returns a fresh tree.
Do not rebuild, re-sign, or substitute another run on failure. This check
neither invokes native signing nor publishes a release.

For a disposable cross-repository rehearsal, use a reviewed Dinkster checkout
with `tests.fixtures.desktop_offers`, its contributor Python environment and
Desktop's pinned Node dependencies. From Desktop run
`python packages/e2e/scripts/verify-desktop-handoff.py /path/to/Dinkster`.
The fixture checks Stable and RC using synthetic run evidence, non-executable
archives and a fresh in-memory signing key per channel. It checks the frozen
inventory independently, rejects a changed publisher and a return for another
prepare digest, and verifies both feeds and the ten original files on resume.
It does not authenticate Actions, check native signatures or accept live keys.

### Private Apple Silicon rehearsal

Use `node packages/e2e/scripts/verify-mac-hops.mjs check INPUT PINS.json`
offline. Copy `macos-release/` from the reviewed A prepare and B and C
resume trees under `INPUT/A`, `INPUT/B` and `INPUT/C` respectively. Keep
the matching `offers/desktop-<channel>-macos-arm64.json` under B and C.
Verify each full three-platform handoff at its own clean source tip before
copying. The subset check cannot authenticate the producing runs.

Keep the independent review outside INPUT. Its JSON has `team`, `channel`
(`stable` or `rc`) and `builds` in A, B, C order. Each build pins `commit`,
`version`, `sha256` (final ZIP) and `receiptSha256` (exact Mac receipt).
B and C also pin `release` and `offerSha256` (exact signed envelope).
Check mode neither starts a server nor verifies native signatures.

Only after separate replacement approval, use `observe INPUT PINS.json ROOT`
instead of `check INPUT PINS.json` on a disposable arm64 Mac account with
no personal data or running Home. Squirrel may drop environment overrides
and launch arguments; a fresh directory alone cannot isolate a shared login.
Use a short new absolute ROOT on a writable volume. The observer extracts
and checks A, then prints its app path, isolated environment and argument.
Launch that executable once with those settings. Do not change quarantine,
modify a bundle, approve unexpected prompts, or manually relaunch a successor.
Record the normal first open and both Restart to update actions separately.

Follow the terminal prompts with execution stopped. The loopback feed only
exposes B after the baseline check and C after B confirms project health.
Each successful checkpoint writes a versioned JSON file in ROOT. Stop on
translocation, profile loss or a missing automatic successor. A manual relaunch
can mask a failed native restart, so require the recording alongside the files.

Published update verification pairs builds on the same channel that carry
the `Dinkster-<version>-` installer name. The first such build establishes
the clean-install baseline for that platform and channel.

`DINKSTER_UPDATE_FEED_URL` accepts credential-free HTTPS or loopback HTTP for
validation without changing the channel. On Linux run the AppImage from a
user-writable directory; package-manager installs are not this update target.

Manual checks fetch signed metadata only. Automatic checks run after opening
and every 30 minutes in the primary host instance, independently of its windows.
Automatic checking and Desktop-only automatic downloading have separate saved
preferences, both enabled by default. Disabling checks does not disable manual
checks or explicitly approved downloads. A failed check preserves the last
result and timestamp, and verified local bytes remain usable offline.

The native bridge exposes `checkForUpdates()` and `downloadUpdate(offerSha256)`
separately. The latter revalidates the reviewed signed offer before acquiring
an archive. `setAutomaticChecks`, `setAutomaticDownload` and
`setAutomaticInstall` persist independent boolean preferences. `info()` and
`onInfo` report those preferences, available versions, notes, sizes, offer
identities, check timestamps and download progress.

Restart to update requires all windows and the owned Home to agree. Save edits
or choose Later to keep working. Normal quit never installs. Automatic startup
installation defaults off. When explicitly enabled, the next normal startup
can apply a previously verified queue without feed access. A running
Home, pending tools restart or incoming deep link defers the handoff. Desktop
records the attempt before installation and requires a project to open with the
new build and owned Home before confirming health. A failed handoff needs an
explicit retry or repair; it cannot loop automatically.

Shared Home tools use metadata-only Stable checks, both manual and automatic.
`checkForToolsUpdates()` reports the running and available manager versions,
why a restart is needed and an offer identity. Size is omitted when unknown.
An offer included in Desktop is marked `bundled` instead of becoming a second
download. Only `downloadAndRestartToolsUpdate(offerSha256)` acquires independent
manager bytes. It revalidates the reviewed offer and the requesting document's
owned Home authority before staging, then uses the same restart agreement.
Changed offers require fresh review. Later retains verified staged bytes.

Manager status reports `ownership` as `owned` or `external` explicitly.
`restartBlockedReason` identifies known current native blockers: an external
Home, a development build or pending health confirmation. `lastRestartError`
reports the previous failed restart attempt separately. Neither the absence of
a blocker nor available metadata proves that queues and setup jobs are idle;
the native restart agreement obtains fresh idle proof when invoked.

Desktop keeps the previous confirmed tools until the new Home opens a project.
A corrupt or unconfirmed candidate falls back on launch. A newer compatible
confirmed manager survives a Desktop upgrade with an older bundled manager.
Desktop never replaces an adopted Home. Installation updates and project
bindings remain under Home's control.
