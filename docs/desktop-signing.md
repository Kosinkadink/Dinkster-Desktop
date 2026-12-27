# Desktop signing

How Dinkster releases get a verified publisher on Windows (Azure
Artifact Signing) and macOS (Apple Developer ID with notarization). Both
platforms sign as the individual account holder; converting to the company is a
later, optional step covered at the end. Never put identity documents,
passwords, private keys, client secrets, personal street addresses, or account,
subscription, tenant, or enrollment identifiers in this repository, support
posts, build logs, or the installed application. The signing account name, the
certificate profile name, the regional endpoint, and the certificate subject
are public: they appear on every signed binary.

## Windows

### What is set up

The Windows path uses Microsoft's Artifact Signing service, formerly Trusted
Signing: a managed Public Trust certificate, no EV token and no Key Vault.
Resources that exist, all in the subscription's West US 2 region:

- Artifact Signing account `dinkster`, Basic tier, endpoint
  `https://wus2.codesigning.azure.net`.
- A Completed Public identity validation of type Individual for the account
  holder, imported from the subscription's Individual billing account.
- Certificate profile `dinkster-desktop` of type Public Trust. Its subject
  carries the legal name as CN and O plus city, state, and country; street
  address and postal code are excluded.

Keep the account; do not create a second one or buy a certificate elsewhere.
Identity validations are scoped to the subscription, so a later company
validation can live beside this one.

### Build configuration

[packages/desktop/package.json](../packages/desktop/package.json) stays
unsigned (`win.forceCodeSigning: false`, no signing options) so local and
validation builds need no Azure credentials.
[packages/desktop/electron-builder.signed.mjs](../packages/desktop/electron-builder.signed.mjs)
is the release configuration: it reuses the `build` object from package.json
and adds `win.forceCodeSigning: true` plus `win.signtoolOptions` whose `sign`
hook is built by
[packages/desktop/scripts/artifact-sign.mjs](../packages/desktop/scripts/artifact-sign.mjs)
from the account, profile, and endpoint. The script
`pnpm --filter @dinkster/desktop package:win:signed` runs the normal packaging
chain with `--config electron-builder.signed.mjs`.

The hook exists because electron-builder 26's built-in `win.azureSignOptions`
calls the `TrustedSigning` PowerShell module, which Microsoft retired along
with the Trusted Signing name; PowerShell Gallery no longer serves it, so a
build using `azureSignOptions` fails with `Invoke-TrustedSigning` not
recognized. The replacement module is
[ArtifactSigning](https://www.powershellgallery.com/packages/ArtifactSigning)
and its `Invoke-ArtifactSigning` command takes the same parameters. The hook
installs that module for the current user once per build, then runs
`Invoke-ArtifactSigning` for each file electron-builder hands it: every `.exe`
in the packaged application, the NSIS uninstaller, and the installer. Each file is
signed once with SHA-256 (`signingHashAlgorithms: ['sha256']`); the builder's
default would call the hook a second time for SHA-1. The build machine needs
`pwsh` (PowerShell 7) on PATH, the .NET runtime, and access to PowerShell
Gallery and the endpoint. Authentication comes only from the environment:
`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET`.

Two publisher settings matter and they differ:

- `win.signtoolOptions.publisherName` is the certificate common name, exactly
  as issued. Nothing in the current targets reads it, but it is the value
  electron-builder would otherwise try to extract from a local certificate.
- `publish[0].publisherName` is the list of publishers an installed
  application accepts when it verifies the signature of a downloaded update.
  It is written to the application's `app-update.yml`. The list holds the
  current publisher and `Dinkster Inc`, so installs shipped now will accept a
  later company-signed release. Never remove the current publisher while
  installs signed by it exist.

### Give the build its own identity

Follow Microsoft's [role assignment tutorial](https://learn.microsoft.com/en-us/azure/artifact-signing/tutorial-assign-roles):

1. Entra ID -> App registrations -> New registration, single tenant, no
   redirect URI. Record the Application (client) ID and Directory (tenant) ID.
2. Certificates & secrets -> New client secret. Copy the Value once into a
   password manager; the Secret ID is not the credential. Microsoft recommends
   certificate or federated credentials over client secrets for production;
   a short-lived secret is acceptable for the first signed builds.
3. On the `dinkster` account (or the certificate profile) -> Access control
   (IAM) -> Add role assignment -> **Artifact Signing Certificate Profile
   Signer** -> assign to the app registration. Owner or Contributor on the
   subscription does not grant signing. Allow a few minutes to propagate.
4. Keep the existing repository-level secrets `AZURE_TENANT_ID`,
   `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET`. No environment-secret migration
   is needed to use `desktop-signing`. The
   [release workflow](../.github/workflows/release-desktop.yml) and the
   [signed package workflow](../.github/workflows/signed-package.yml) pass
   them only to their packaging step.

### Signing environment and optional approval

Both signing jobs reference the existing `desktop-signing` environment. Its
approval gate is off while the program is being established: it has no required
reviewers, wait timer or deployment-branch restrictions. Signing runs unattended
with the existing repository-level Azure secrets after validation. An environment
reference alone does not impose an approval pause.

To enable the gate later, the owner adds themselves as a required reviewer in
`Kosinkadink/Dinkster-Desktop` -> Settings -> Environments -> desktop-signing.
No workflow change or secret move is required. Leave "Prevent self-review" off
if the owner will approve runs they started. Agents never approve a deployment.
Do not copy secret values into source, workflow inputs, issues or build logs.

The desk applies `Release` to a version PR before its qualified squash merge,
which tags and dispatches publication. Release candidates publish without moving
latest; the desk deletes test releases after recording evidence. Once required
reviewers are configured, both publication and manual signing
runs wait for that approval. Before approving, inspect the exact commit and
workflow source; stop if either differs from the reviewed head. Require
successful publisher-signature and installed-app checks and record the run link
on the tracking issue. An approval pause and signed output require a real run
and cannot be certified from the YAML alone.

### Sign in GitHub Actions without releasing

The **Windows signed package** workflow (`signed-package.yml`) runs manually
from a selected branch.
Its signing job references `desktop-signing`; it pauses only when the owner has
enabled required reviewers. It builds the pinned frontend,
packages with `package:win:signed`, verifies both signatures, installs into a
scratch directory, exercises first launch, and keeps the installer plus its
SHA256 as the `desktop-signed-installer` artifact for 14 days. It never
creates a tag or release and does not run the main validation gate, so it is
the fastest way to prove the signing setup or to hand testers a signed build.
Actions -> Windows signed package -> Run workflow -> pick a reviewed branch.

The **Publish Desktop release** workflow runs at an existing version tag,
dispatched by the merged labelled version PR or by the desk for recovery.
It invokes **Desktop installer builds** at that tag's exact commit, retaining signing, signature and installed-app
checks, waiting for approval only when required reviewers are enabled. Every
successful build retains the signed installer and checksums as the
`desktop-signed-installer` artifact. The version comes from the target's
[packages/desktop/package.json](../packages/desktop/package.json); the tag is
`desktop-v<version>`, with `-rc.N` for a release candidate. The publisher uses
`gh release create --verify-tag` with the five verified assets and no `--target`;
it never mutates a ref. Release candidates are prereleases, never latest.
The complete procedure is in [Publishing installers](desktop.md#publishing-installers).

### Sign locally

In PowerShell at the repository root. Packaging downloads and verifies the
pinned frontend release as described in [README](../README.md). The shell package does not embed backend
source or native wheels. Local-project bootstrap still needs the standalone
environment tools payload; signing a shell package does not supply it. The
secret is read interactively so it never appears in a command line or shell
history:

```powershell
$env:AZURE_TENANT_ID = 'DIRECTORY-TENANT-ID'
$env:AZURE_CLIENT_ID = 'APPLICATION-CLIENT-ID'
$secret = Read-Host 'Signing client secret VALUE' -AsSecureString
try {
  $env:AZURE_CLIENT_SECRET = [System.Net.NetworkCredential]::new('', $secret).Password
  pnpm install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed' }
  pnpm --filter @dinkster/desktop package:win:signed
  if ($LASTEXITCODE -ne 0) { throw 'Packaging or signing failed' }
  pnpm --filter @dinkster/desktop verify:update-feed
  if ($LASTEXITCODE -ne 0) { throw 'Update feed verification failed' }
} finally {
  Remove-Item Env:\AZURE_CLIENT_SECRET -ErrorAction SilentlyContinue
  Remove-Item Env:\AZURE_CLIENT_ID -ErrorAction SilentlyContinue
  Remove-Item Env:\AZURE_TENANT_ID -ErrorAction SilentlyContinue
  $secret.Dispose()
}
```

With `forceCodeSigning` on, any signing failure fails the build; do not switch
back to the unsigned configuration to get a release through. For a 403, check
that the identity validation is Completed, the profile is active, the endpoint
matches the account region, the account and profile names are exact, and the
Certificate Profile Signer role is on the app registration's service
principal. For an authentication failure, check that the secret Value (not its
ID) was used, that it has not expired, and that the tenant and client IDs
belong to the same registration.

### Verify the result

The release workflow runs this check before installing; run the same thing
after a local build:

```powershell
$files = @(
  Get-ChildItem packages/desktop/release -Filter '*-Setup.exe'
  Get-Item 'packages/desktop/release/win-unpacked/Dinkster.exe'
)
foreach ($file in $files) {
  $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
  $signature | Select-Object Path, Status, @{Name='Publisher'; Expression={$_.SignerCertificate.Subject}}, @{Name='Timestamp'; Expression={$_.TimeStamperCertificate.Subject}}
  if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate) {
    throw "Invalid or untimestamped signature: $($file.Name)"
  }
}
```

Require **Valid**, the intended publisher, and a timestamp on both files. Then
install into a scratch directory, check the installed executable and generated
uninstaller the same way, and exercise first launch. A valid signature proves
the publisher and the file's integrity; SmartScreen reputation is earned
separately per publisher and can still warn on early downloads.

### Common identity validation problems

- `New identity` is dimmed: assign yourself Artifact Signing Identity Verifier
  on the account.
- The Individual form shows wrong name, address, or casing: the fields are
  imported read-only from the billing account's sold-to address. The portal
  cannot change casing; `az billing account update --sold-to ...` can (see
  the [FAQ](https://learn.microsoft.com/en-us/azure/artifact-signing/faq)).
  Updating the billing account can trigger a short account review and an
  email re-verification, and the portal's own address editor re-adds ZIP+4.
  Microsoft's documented failure reasons are content mismatches (address,
  name, FaceCheck), not letter case, so the casing fix is cosmetic: it only
  changes how the state appears in the certificate subject.
- Status stays Action Required after the ID scan: the scan only issued a
  Verified ID into Microsoft Authenticator. Reopen the verification link,
  scan the "Present your Verified ID" QR code from Authenticator's Verified
  IDs tab, and share it. Completed follows within minutes.
- "You don't have permission": the browser is signed in with a different
  account than the request's primary email. Use a private window with only
  that account.
- Address or name mismatch, FaceCheck failure: delete the request and the
  Verified ID in Authenticator, then submit a new request.

Microsoft routes identity validation questions to Microsoft Q&A or Stack
Overflow with the `artifact-signing` tag; requests cannot be expedited.

## macOS

### Enrollment

The Apple Developer Program enrollment is an Individual enrollment. If the
Apple Developer app cannot read the identity document during enrollment, Apple
offers [verification by another method](https://developer.apple.com/help/account/membership/identity-verification/)
through Developer Support: start at the [contact page](https://developer.apple.com/contact/)
signed in with the enrollment Apple Account, choose the membership topic, and
request a call; support calls are scheduled online, during US business hours.
Have the Enrollment ID, the exact error, and the device and app version ready.
Do not create a second Apple Account or a second enrollment.

Suggested request, filled in privately:

```text
I started an Individual Apple Developer Program enrollment with this Apple
Account. Enrollment ID: [ID]. The Apple Developer app's identity verification
fails at document capture with [exact error] for both passport and driver's
license. Please complete this existing enrollment using an alternative method
of identity verification. My goal is Developer ID Application signing and
notarization for a macOS app distributed outside the Mac App Store.
```

When membership is active, continue below rather than re-enrolling.

### Developer ID certificate

Follow Apple's [Developer ID certificate guide](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)
as the Account Holder: Certificates -> `+` -> Developer ID Application. Create
the certificate signing request in Keychain Access on the Mac that will hold
the key (Certificate Assistant -> Request a Certificate From a Certificate
Authority -> Saved to disk), upload it, download the `.cer`, and import it
into the same keychain. Under My Certificates expand Developer ID Application
and check the private key and displayed name. An individual's legal name will
be visible to recipients. Do not select Developer ID Installer.

### One-time private setup

1. Export just that identity including its private key as a `.p12`. Use a
   password manager to generate 32 random letters and digits. In App Store
   Connect -> Users and Access -> Integrations -> App Store Connect API,
   request access if necessary, then create a dedicated **Team Key** with
   Developer access for notarization. Download the `.p8` once. Keep both files
   outside the checkout and back them up encrypted. Never paste either file,
   a password or key material in messages, shell commands or logs.
2. In Dinkster-Desktop Settings -> Environments create `mac-signing`. Require
   a trusted reviewer, disable administrator bypass and allow only the selected
   **branch** `main`, no tags. Restrict pushes to trusted maintainers. Never
   approve a PR, unexpected workflow or unreviewed commit. Use a second
   reviewer and prevent self-review when available.
3. On that private Mac, authenticate GitHub CLI with `gh auth login --web`
   as a repository administrator. From a clean, reviewed checkout run
   `python3 -I scripts/setup-mac-signing.py` in an unrecorded terminal. Enter
   the Apple membership Team ID, API Key ID and Issuer ID, then absolute file
   paths and the export password at its prompts. It checks deployment rules
   and pipes values to GitHub CLI, never through command arguments. Back up
   `~/.dinkster-signing/candidate.key` encrypted. Rotate before certificate
   expiry (the job warns at 30 days); revoke compromised credentials at Apple
   and repeat setup. Never configure repository-wide signing secrets.

### Private rehearsal

After review and authorized integration, run **Desktop installer builds** on
`main` with `rehearse` checked. Confirm the exact commit in the environment
review. No release label, tag or publisher is involved. PRs exercise ad hoc
signing on a disposable copy. The protected job uses a fresh hosted Mac, no
dependency install, a temporary keychain and a dedicated notary credential.
For the original unsigned 0.0.19 tools digest only, it signs Mach-O files
inside the tools ZIP and refreshes the bundled manifest and app-sealed pin.
For a standalone release, it checks every native file against the app team,
hardened runtime, timestamp and notarization requirements. It preserves the
verified ZIP, manifest and pin byte for byte. A failed check stops the build;
it never repairs a rejected standalone release by signing it again.
The job then signs Electron libraries, helpers, frameworks and the outer app. Only Electron apps
get JIT. The signed ZIP must be Accepted by Apple. The job staples the app,
rebuilds the ZIP with ditto and checks an extracted copy, including tool
signatures and rejection after modification. An outage stops the job.

After sealing, a separate step checks the final ZIP digest and extracts a fresh
copy on the disposable Mac. Desktop uses a mock keychain and receives only
isolated data paths and the system search path. Upload requires a loaded
primary window, a live Home child and a clean quit of both processes. Test
browser quarantine, real Keychain behavior and MPS separately on Apple Silicon.

The repository is public. Only encrypted signed bytes and evidence go into
`desktop-mac-candidate`. Download that artifact, unpack its `candidate.bin`
outside the checkout and use Node 26.15.1 on the private setup Mac:

```sh
node scripts/mac-candidate.mjs inspect ~/Downloads/candidate.bin ~/.dinkster-signing/review < ~/.dinkster-signing/candidate.key
```

Use a new output directory each time. Check `desktop-macos-release.json`
against the run commit, expected team, displayed signer, Apple submission ID,
status and final SHA256. Keep `native-inventory.json` private. Transfer only
the exact ZIP through an access-controlled HTTPS download to a clean Apple
Silicon Mac running macOS 14 or later. Never share the decryption key.

1. Download in a browser with automatic extraction off. Check `shasum -a 256`
   and `xattr -p com.apple.quarantine` on the ZIP. Disconnect all networking
   before extracting with Finder. Drag to Applications, confirm quarantine on
   the app, then open normally. Record the OS, architecture, offline state,
   Gatekeeper result and Home startup. Never clear quarantine or use Open Anyway.
2. Reconnect, create a fresh Stable project and record the selected mac-arm64
   base, engine and wheel identities. These downloads are outside the app's
   ticket. Inspect the installed interpreter, native executables and libraries
   separately with `file`, `codesign --verify --strict`, `codesign -dv` and
   `xattr`; assess downloaded launch targets with `spctl --assess --type execute`.
   Record origin, digest, signing team or ad hoc status and whether each needs
   its own ticket. Do not override any block. Run a small workflow, confirm
   MPS in execution diagnostics and check the output. Save a disposable
   credential, quit fully, reopen and verify reuse without recording its value.
3. Modify a sealed resource in a disposable copy and require
   `codesign --verify --deep --strict` to reject it. Return the receipt and
   clean-install results privately for a decision. Failure means no promotion.

### Standalone Home tools

Desktop starts its bundled Home without a separate tools download. An installed
Desktop that owns Home can later request a newer launcher from the signed Stable
channel. It checks the channel's tools manifest and downloads the Mac arm64 ZIP
from that release. The CLI also downloads that ZIP. The app signature does not
cover downloaded code: Desktop checks each extracted native file against the
installed app's publisher and requires notarization before staging a restart.

Only Desktop's existing `mac-signing` environment may sign the standalone ZIP.
Keep the Dinkster build and finalizer free of Apple credentials. Bind the raw
ZIP and supervisor wheel to their reviewed source and immutable producer run.
Run `sign-tools` once, then `verify-tools` on a separate Mac without signing
credentials. Preserve the accepted ZIP and evidence together. Finalize the
manifest from those exact bytes and the original Linux and Windows ZIPs. Reuse
that release for subsequent app pins and downloads. A retained result is only
reusable for the same source, raw ZIP, wheel, team and reviewed signer; verify
the original artifact and receipt again rather than rebuilding or repacking it.

`scripts/mac-transfer.mjs` rehearses the exchange offline. It refuses Actions.
No build, wheel, evidence or record belongs in public artifacts or logs.
Use Node 26.15.1, a clean reviewed Desktop checkout and separate private working
directories (mode 700). Independently pin `DINKSTER_COMMIT`, `DESKTOP_COMMIT`,
`PREPARE_SHA256`, `MAC_TEAM`, `DESKTOP_RUN_ID` and `DESKTOP_RUN_ATTEMPT=1`.
Run IDs and workflow paths in a local rehearsal identify the exchange, not
proof that a hosted job ran. Use disposable keys and synthetic data offline.

1. Run Dinkster's `mac_transfer verify-prepare` at the pinned source on the
   approved `prepare.json` and adjacent `mac-tools-inputs.zip`. Keep the
   native siblings on the producer. Use its checked `raw/` output and the
   original `prepare.json` on the setup Mac. `pack` writes `inputs.bin`.
2. `unpack` authenticates `inputs.bin` before writing `raw/`. Only the
   protected signer may sign. `seal` takes the exact ZIP and evidence in
   `sealed/` and writes `candidate.bin`. The four envelope commands (`pack`,
   `unpack`, `seal`, `inspect`) take the candidate key on stdin only.
3. The setup Mac runs `inspect` on `candidate.bin`. Send `inspected/`, the
   ciphertext, checked raw pair and prepare record privately to a separate
   Mac. Deliver the printed `INSPECTION_SHA256` over an independent channel.
   Never transfer the candidate key. Only `verify` on that credential-free
   Mac runs the relocated tools and produces `return.json` on success.
4. Return the ciphertext, inspected pair and record privately to Dinkster.
   Obtain the return and evidence hashes independently from the verifier for
   `resume`. Require the resulting manifest to select the identical ZIP.

This does not connect the private lanes to a hosted signer. Live work requires
separate approval of the encrypted transport, run provenance and signing.

### Promotion requires separate public approval

Only after approval, protect `mac-promotion` with a required reviewer, no
administrator bypass and selected **tags** `desktop-v*` only. Set environment
variables `MAC_RUN` (successful rehearsal run ID), `MAC_SHA256` (tested final
digest) and `MAC_TEAM` (expected team). Give it only the candidate secret:

```sh
gh secret set CANDIDATE_KEY -R Kosinkadink/Dinkster-Desktop --env mac-promotion < ~/.dinkster-signing/candidate.key
```

Only the desk tags the tested commit. Check the exact run, tag and digest
before approval: this makes verified bytes public. The publisher independently
checks the stapled app and hashes the final ZIP again without rebuilding it.
Expired artifacts (30 days), changed source or changed bytes require a fresh
rehearsal and approval. Never substitute the unsigned validation ZIP.

## Converting to Dinkster Inc later

Nothing above has to be redone when the company becomes the publisher; the
individual certificates keep working until replaced. Prerequisites for both
platforms: a D-U-N-S Number (free, request through Apple's
[D-U-N-S lookup](https://developer.apple.com/enroll/duns-lookup/)), a working
website on a company domain, and a mailbox on that domain.

- Apple: submit the [individual to organization migration request](https://developer.apple.com/contact/request/migrate-individual-account)
  for the existing team rather than enrolling a second time; the founder
  submits it, and Certificates, Identifiers & Profiles is unavailable while
  Apple processes it. Afterwards the team carries the organization name:
  create a new Developer ID Application certificate under that name, then
  rebuild and re-notarize.
- Windows: add an Organization identity validation on the same subscription
  (website, two addresses on the company domain, EIN as the business
  identifier, 1-20 business days), create a second certificate profile from
  it, and switch `artifactSigning` in `electron-builder.signed.mjs` to the new
  profile and common name. `acceptedUpdatePublishers` already lists the
  company, so existing installs accept the first company-signed update.
  SmartScreen reputation starts over for the new publisher.

## Completion evidence

Record redacted results, never credentials or documents:

- Windows: a signed package or release workflow run whose `Verify publisher
signatures` step passed, followed by a successful install and first launch
  of that installer.
- macOS: Developer Support confirms the enrollment is active; later, a
  notarized, stapled build passes Gatekeeper on a clean Mac.
