# Dinkster-Desktop guidance

- Use ASCII in code, comments, documentation, commits, pull requests, and issue comments.
- The prohibited predecessor project name must not appear in this repository in any case form.
- Keep Desktop a native Electron shell. Home (`dinkster_supervisor.home` in Dinkster) owns projects, environments, packs, hardware selection and libraries. Render Home and the app; do not add a second CLI client, project registry, server or business-logic bridge.
- `HomeProcess` starts or adopts Home. Stop only the child Desktop started, after checking its loopback connection, tracked PID and instance token. Leave adopted processes alone; preserve the tray keep-running choice.
- Keep native capabilities in the preload contract aligned with `Dinkster-Frontend/packages/app/src/desktop-bridge.ts`: window controls, file/folder dialogs, zero-copy file paths, reveal/save, keychain credentials, updater, deep links and window-owned WSL jobs. Home consumes `DINKSTER_DESKTOP_WSL_CONTEXT` for the private WSL distribution.
- Grant native file authority only to the registered main-frame document and its current owned Home execution context. Revalidate after asynchronous work. Keep credentials in OS-backed `safeStorage`, never in renderer state, logs or release artifacts.
- Delete unused IPC, modules and tests together. There are no legacy users; do not add deprecated aliases, migration wrappers or compatibility shims.
- Pin published frontend wheels in `scripts/frontend-release.json` and tools in `packages/desktop/src/environment-tools-release.json` by immutable identity, size and SHA256. Business-logic releases belong to Home, not a Desktop backend pin.
- Use the pinned Node and pnpm versions in `.github/workflows/ci.yml`. Run `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build`. Desktop source/tests are intentionally excluded from Prettier; keep their existing TypeScript style.
- Verify window controls through real Electron `BrowserWindow` state and DOM actions on hosted Linux, macOS and Windows. Use bounded state/event waits, not OS focus manipulation, synthetic system mouse input, registry changes or kernel tracing.
- Installer workflows may build without publication during validation. Do not dispatch signing or publication workflows, create tags or publish releases to test changes. Comfy-Org repositories remain read-only.
