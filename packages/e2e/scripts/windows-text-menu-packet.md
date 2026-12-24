# Electron text menu regression

Run in an isolated checkout with the declared Node and pnpm versions.
The script also runs on Linux (with a virtual display) and macOS. No live
engine, environment manager, registry changes, or OS pointer helper is used.

Build the pinned frontend and Desktop normally, then use a new test root:

```powershell
pnpm build
$env:DINKSTER_TEXT_MENU_ROOT = '<new-test-root>'
New-Item -ItemType Directory $env:DINKSTER_TEXT_MENU_ROOT | Out-Null
node packages/e2e/scripts/verify-windows-text-menu.mjs
```

For a source preview, additionally set DINKSTER_TEXT_MENU_SOURCE to a clean
frontend checkout and DINKSTER_TEXT_MENU_SOURCE_HEAD to its exact commit.
Build that checkout's app first. Results distinguish source previews from
the declared wheel pin and record served-file SHA256 digests. The optional
prepare-text-menu-packet.mjs preserves the downloaded wheel and extracted
files when preparing a lane whose Desktop checkout is its `desktop` child.

The HTTP fixture provides one schema-defined text node, not an engine.
Other engine APIs return unavailable. A generated Electron entry loads the
real frontend in a BrowserWindow and installs the production text context menu.
It does not load Desktop's application entry or lifecycle services. Playwright
right-clicks the real search, palette-created text widget, and selected log
text. The harness captures the production Electron Menu at its popup boundary,
checks enabled actions, and invokes MenuItem roles against the owned window.
Copy/Cut/Paste/Select All must produce the expected DOM selection, field value,
and eventual clipboard contents. The canvas must show only its DOM app menu.

Each execution refuses an existing run directory. Application and Chromium
state stay under the root; CUDA is hidden and the accelerator is CPU. Results
record frontend digests and actual menu items. Page screenshots do not include
OS popups. This is not proof of native popup positioning, OS pointer dragging,
or dictionary download/suggestion availability; those OS-dependent probes were
removed because they depend on foreground desktop state rather than the
product's menu contract. Search must still disable spellcheck, and node text
spellcheck state is recorded without requiring a platform dictionary.

The separate verify-window-chrome.mjs runs the real process-owned Desktop.
It checks DOM toolbar interaction, native caption space reservation, theme and
fullscreen layout, BrowserWindow minimize/maximize/restore, project/workflow
windows, tray retention, and owned Home shutdown on all three hosted platforms.
Native caption buttons are not DOM controls; their window-state transitions
are exercised through BrowserWindow, not fabricated DOM buttons.
