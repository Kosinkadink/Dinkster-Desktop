# Windows native text menu regression

Run in an isolated Windows checkout with the declared Node and pnpm versions.
Set application/model/registry paths and TEMP/TMP/TMPDIR inside the test root
before setup. No live engine or another user's Desktop is used.

Build the pinned frontend and Desktop normally, then use a new test root:

```powershell
pnpm build
$env:DINKSTER_TEXT_MENU_ROOT = '<new-test-root>'
New-Item -ItemType Directory $env:DINKSTER_TEXT_MENU_ROOT | Out-Null
New-Item -ItemType Directory "$env:DINKSTER_TEXT_MENU_ROOT\tmp" | Out-Null
node packages/e2e/scripts/verify-windows-text-menu.mjs
```

For a source preview, additionally set DINKSTER_TEXT_MENU_SOURCE to a clean
frontend checkout and DINKSTER_TEXT_MENU_SOURCE_HEAD to its exact commit.
Build that checkout's app first. Results distinguish source previews from
the declared wheel pin and record served-file SHA256 digests. The optional
prepare-text-menu-packet.mjs preserves the downloaded wheel and extracted
files when preparing a lane whose Desktop checkout is its `desktop` child.

The HTTP fixture provides one schema-defined text node, not an engine.
Other engine APIs return unavailable. The test uses the real palette, node
widget and connection-status logs, with no injected controls or debug bridge.
Native input requires the exact owned foreground HWND/PID and hit-tested
coordinates. Native dictionary suggestions must replace a misspelling in the
existing multiline node text when that field already enables spelling;
search remains spelling-disabled. Copy/Cut/Paste/Select All use actual native keys and
exact eventual clipboard readback. Canvas app-menu behavior is also checked.

Each execution refuses an existing run directory and stops below 20 GB free.
Application home, registry, Desktop and Chromium state stay under the root;
CUDA is hidden and the accelerator is CPU. Native screenshots include OS
popups that page screenshots omit. Inspect them for disabled actions, blank
space silence, Copy-only log selection and absence of duplicate menus.
