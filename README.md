# Dinkster Desktop

## Install and open Desktop

For CUDA 13.2 on Windows or Linux x64, use an NVIDIA Turing GPU (such as
an RTX 20 series card) or newer with driver 580 or newer. On a Mac, use
Apple Silicon with macOS 14 or newer for MPS.

Choose your download for the [0.2.10-rc.4 preview](https://github.com/Kosinkadink/Dinkster-Desktop/releases/tag/desktop-v0.2.10-rc.4).
RC4 means the fourth release candidate for Desktop 0.2.10. It includes guided
setup in Home. Stay online for the engine download. Desktop includes Python.

- [Windows x64 with NVIDIA CUDA (.exe)](https://github.com/Kosinkadink/Dinkster-Desktop/releases/download/desktop-v0.2.10-rc.4/Dinkster-0.2.10-rc.4-Setup.exe): run the installer and open Dinkster.
- [Linux x64 with NVIDIA CUDA (.AppImage)](https://github.com/Kosinkadink/Dinkster-Desktop/releases/download/desktop-v0.2.10-rc.4/Dinkster-0.2.10-rc.4-linux-x86_64.AppImage): allow execution in the file's permissions, then open it.
- [Apple Silicon with MPS (.zip)](https://github.com/Kosinkadink/Dinkster-Desktop/releases/download/desktop-v0.2.10-rc.4/Dinkster-0.2.10-rc.4-macos-arm64.zip): on macOS 14 or newer, unzip in Finder, drag Dinkster to Applications and open it. This build is signed and notarized. Never bypass Gatekeeper.

The Linux AppImage needs `libfuse.so.2` even if FUSE 3 is installed. On
Ubuntu 24.04 or 26.04, if the AppImage reports that library is missing, run
`sudo apt install libfuse2t64` in Terminal, then open the AppImage again.
Keep FUSE 3 installed.

On [releases](https://github.com/Kosinkadink/Dinkster-Desktop/releases) with both Mac downloads, choose **macos-arm64.dmg** for manual installation. Check its matching `.dmg.sha256` file, open the disk image, drag Dinkster onto the Applications shortcut, eject the image and open Dinkster from Applications. Desktop uses the ZIP for automatic updates. RC4 has only the ZIP.

Check your file against [SHA256SUMS](https://github.com/Kosinkadink/Dinkster-Desktop/releases/download/desktop-v0.2.10-rc.4/SHA256SUMS) before opening it.
For example, on Linux save both files in the same folder and run
`sha256sum -c SHA256SUMS --ignore-missing` there. Look for `OK` beside the
AppImage filename.

## First run

1. In **Set up Dinkster**, check **Build**. The NVIDIA variants are
   `win-nvidia` and `linux-nvidia`; Apple Silicon uses `mac-arm64`.
   If Home offers multiple choices, use **Change build**. Windows also offers
   `win-nvidia-cu126` for [compatible older cards and drivers](https://github.com/Kosinkadink/Dinkster/blob/main/docs/environments-and-updates.md#choosing-the-nvidia-variant).
2. Review the folder and download size, choose **Set up**, then open a local
   project from **Projects**.
3. Download the [first-image workflow](https://github.com/Kosinkadink/Dinkster/blob/main/docs/quickstart-sd15.json)
   with **Download raw file**. Choose **Import workflow from file** in the
   editor, select the JSON and click **Run**. If prompted, review the model
   download. The [Dinkster guide](https://github.com/Kosinkadink/Dinkster)
   explains how to use an existing checkpoint and find the saved image.

## Update Desktop

Open **Updates** in Home and choose **Check for updates**. For a Desktop
update, download it if needed, save your work, stop running engines and
choose **Restart to update** when ready. The installation manager and engine
have separate updates. Review the installation changes before choosing
**Apply update**. Restarting the app alone does not upgrade the engine.

Desktop checks its own release channel. RC3 can update to RC4 in the app.
On RC1 or RC2, install [RC3](https://github.com/Kosinkadink/Dinkster-Desktop/releases/tag/desktop-v0.2.10-rc.3)
manually first. Stable does not offer RC4. To try the preview, use the
[downloads above](#install-and-open-desktop).

## Stable 0.2.9 setup and engine updates

On [Stable 0.2.9](https://github.com/Kosinkadink/Dinkster-Desktop/releases/tag/desktop-v0.2.9)
for Windows or Linux, open **Projects > Manage a local installation**.

- To install, enter the project name and full installation path. In
  **Assigned NVIDIA devices**, enter your GPU index (`0` for the first GPU)
  before choosing **Inspect hardware and variants**. Leaving the field blank
  assigns no GPU, even if you select an NVIDIA build. Choose the compatible
  NVIDIA variant, then **Review environment plan > Confirm and apply**.
- To update the engine, select your **Saved project**, set **Operation** to
  **Update / change variant**, then **Review environment plan > Confirm and apply**.

The [0.2.9 Mac ZIP is unsigned](https://github.com/Kosinkadink/Dinkster-Desktop/releases/download/desktop-v0.2.9/desktop-macos-release.json).
Use the signed preview or wait for a signed stable release.

## How Desktop works

Electron host for the shared Dinkster process and its pages. Desktop verifies
the native tools, starts or adopts Home, and retains native window, file,
credential and update capabilities. Projects and engines belong to the shared
process, not a second Desktop manager. See [Desktop boundaries](docs/desktop.md).

## Inputs

The desktop shell and its external inputs are pinned independently:

- `scripts/frontend-release.json` pins the permanent `dinkster-frontend` PyPI wheel by version, URL, size and SHA256. `pnpm prepare:frontend` verifies that wheel and copies its application and native branding into the package inputs. The engine selects the same published frontend release; Desktop does not build frontend source.
- `packages/desktop/src/environment-tools-release.json` pins the native tools that start Home. Shell packaging does not embed backend source or engine wheels. Home acquires project snapshots; Desktop has no separate environment CLI client or single-engine launcher.

## Build the shell from source

Use Node.js 26.15.1 and pnpm 11.28.8 to match CI. Run these commands from
the repository root with network access for the pinned frontend wheel.
You do not need a frontend checkout. This builds the shell, not an installer.

```powershell
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

`pnpm --filter @dinkster/desktop package:win` produces an unsigned Windows installer; `package:linux` produces a Linux AppImage; `package:mac` produces an unsigned Apple Silicon ZIP. All include the native standalone environment tools ZIP and its tools manifest, not backend source, engine wheels or base bundles. `packages/desktop/src/environment-tools-release.json` pins the independent tools publication label, sizes, SHA256 digests and pin date independently of the checkout-development backend. Build preparation downloads and verifies those public inputs from `https://releases.dinkster.org/tools/<label>` before packaging. The Windows release uses `package:win:signed` through the Artifact Signing account described in [Desktop signing](docs/desktop-signing.md). A merged version PR carrying the desk-applied `Release` label tags its squash commit. The desk dispatches publication separately on `main` with the approved Mac rehearsal. The verified installers, source metadata, checksums, Windows/Linux updater manifests and Windows blockmap publish on that existing `desktop-v<version>` tag. Release candidates publish without moving latest. See [Publishing installers](docs/desktop.md#publishing-installers). Local validation must not dispatch workflows or publish a release.

## WSL2 engine on Windows x64

Desktop offers WSL status, preparation, project-root and model-copy operations
to the shared page without a separate installation manager. Preparation creates
a private Ubuntu 24.04 distribution, disables Windows drive automount and
executable interop, and does not adopt other distributions. Tools run through
`wsl.exe` as a non-root user. Model copying leaves the Windows originals in
place. See [WSL2 boundaries](docs/desktop.md#wsl2-on-windows-x64).

## Windows installer prerequisites

Windows builds from source embed the Microsoft Visual C++ x64 Redistributable
in Setup.exe. The published RC4 installer predates this check. Packaging
verifies the pinned download's SHA256 and Microsoft signature. Before
distributing an installer, confirm that your Visual Studio license permits
[redistribution](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files).

Setup skips a registered x64 runtime at or above the bundled version. An
older or missing runtime requires administrator approval for the Microsoft
installer. Canceling or failing that step stops Setup before it replaces
Desktop. If the runtime requires a restart, Setup exits with code 3010.
Restart Windows yourself and run Setup again.

## Windows native pack sandbox

Windows packages build the MXC executor from source at commit
`c66201839d63cae2239db5e92f1f1d6076cf5181` using Rust 1.93 and the MSVC
x86-64 toolchain. `MXC_TELEMETRY_COMPONENT_PATH` is explicitly empty during
the release build, so diagnostics are not routed to Microsoft. Packaging
requires Rust and the Windows C++ build tools, in addition to Node and pnpm.
The signed package signs the executor through the same Artifact Signing hook
as Desktop, then records the signed bytes' SHA-256 in `mxc-build.json`.

The executor, build manifest, source provenance and MIT license ship together
under `resources/sandbox`. Packaged Windows Desktop sets the host-owned
`DINKSTER_MXC_EXECUTABLE` to that absolute executor path before running the
environment tools. The selected engine's readiness report and launcher use
that same input; neither searches PATH. Missing or unsupported native
isolation refuses a requested sandbox rather than launching it unjailed.
The selected engine must include native Windows launcher support. Windows 10
and Windows 11 without process isolation can use the explicit WSL2 option.

## Apple Silicon macOS

Apple Silicon on macOS 14 or newer is the supported Mac target. Intel Macs
are not supported. `pnpm --filter @dinkster/desktop package:mac` builds an
arm64 ZIP containing an unsigned `.app`, without an Apple signing identity
or notarization. The engine uses the `mac-arm64` base and MPS, not CUDA.

The Desktop release workflow builds this ZIP on hosted `macos-latest`,
checks the extracted executable's arm64 architecture, and retains the ZIP,
source metadata and SHA256 in `desktop-unsigned-macos-arm64`. Packaging
changes also run this job on pull requests without signing credentials.
That artifact is for validation only. [Mac signing](docs/desktop-signing.md#macos)
puts the same signed, notarized and stapled app in the updater ZIP and the
manual-install DMG. The image is also signed, notarized and stapled. Both
downloads need approval of their exact final bytes before publication.
Do not remove quarantine or override a Gatekeeper rejection. Engine and base
payloads are acquired during setup, not included in the app.
Local project commands use the native environment tools, not host Python or uv.

## Home shell development

Startup loads the shared Home page at `http://127.0.0.1:3638`, starting verified
native tools if the process is not already running. Desktop does not import
`projects.json`, select an engine snapshot or provide an installation manager.
The shared process owns those operations. Quit stops only a process Desktop
started; an adopted process is left running.

Development interpreter and manifest overrides, tools verification and the
real process/native-window checks are documented under
[Tools and development](docs/desktop.md#tools-and-development). Isolate HOME,
the shared library/model registry and Desktop data when running those checks.
For custom signed-out packaged UI tests, import `launchInstalledSmoke` from
[`installed-smoke.mjs`](packages/e2e/scripts/installed-smoke.mjs). Call
`const { app, startup } = await launchInstalledSmoke(root, { executablePath, env })`
on first launch and every reopen, with an absolute disposable root and the
isolated environment above. Close `app` in `finally`. The helper checks the
private Electron profile and, on macOS, `--use-mock-keychain` in both startup
arguments and effective switches. Changing HOME alone leaves the login
Keychain in scope. Do not use these runs to validate credential storage or
interact with personal Keychain prompts.
Pull requests run formatting, types, unit tests, a Linux build, cross-platform
process ownership and Linux, Windows and macOS native-window checks. Installer and update
validation remain separate workflows; local checks never publish releases.

## Acknowledgements

[Electron](https://www.electronjs.org/) provides the native window and app
runtime. [electron-builder](https://www.electron.build/) packages the app and
its electron-updater library handles installer updates. On Windows we build
the sandbox executor from [Microsoft's MXC](https://github.com/microsoft/mxc/tree/c66201839d63cae2239db5e92f1f1d6076cf5181)
and ship its MIT license and source provenance with it.

Send Desktop fixes and proposals to this repository. See [Contributing](CONTRIBUTING.md)
and the [project license](LICENSE).
