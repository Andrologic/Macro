# Development

Macro uses Bun for frontend scripts and Rust/Tauri for the desktop backend.

## Quick Start

```bash
bun install
bun run hooks:install
bun run tauri:dev
```

The Tauri dev command builds the auxiliary AI runtime first, starts the Vite dev
server, then opens the desktop shell.

## Bun

Bun is the repository package manager and script runtime. Normal development
does not require a separate Node.js install.

The repo uses:

- hoisted installs through `bunfig.toml`;
- exact dependency versions in `package.json`;
- a text lockfile, `bun.lock`, for readable diffs;
- Bun's test runner through `bun run test`.

## Common Scripts

| Script | Description |
| --- | --- |
| `bun run dev` | Start the Vite frontend dev server only. |
| `bun run dev:demo` | Explore the real UI with isolated synthetic data. See [Demo mode](docs/demo-mode.md). |
| `bun run tauri:dev` | Run Macro as a desktop app in development mode. |
| `bun run tauri:dev:browser` | Run the Tauri backend and expose its UI to a local browser for debugging. |
| `bun run build` | Build the frontend for production. |
| `bun run tauri:build` | Build the Tauri desktop app. |
| `bun run tauri:build:dmg` | Build a native macOS DMG. |
| `bun run tauri:build:dmg:mac-universal:test` | Build a universal macOS DMG for Apple Silicon and Intel Macs. |
| `bun run tauri:build:macos:qa` | Build an isolated Pilot QA app with an explicit stable macOS signing identity. |
| `bun run tauri:verify:macos:qa-signing` | Compare the designated signing requirements of two Pilot QA app bundles. |
| `bun run typecheck` | Type-check the frontend and Vite configuration. |
| `bun run typecheck:node` | Type-check the Vite configuration and its tests only. |
| `bun run lint` | Run ESLint. |
| `bun run i18n:audit` | Audit locale coverage. |
| `bun run test` | Run frontend and service tests with bounded parallelism. |
| `bun run test:coverage` | Run the same tests with per-file coverage reports under `coverage/tests/`. |
| `bun run ci:pre-push` | Run the fast changed-file gate used by the pre-push hook. |
| `bun run ci:workflows` | Validate workflow YAML and repository Actions policy. |
| `bun run version:check` | Verify synchronized version manifests. |
| `bun run ci` | Run the full local CI pipeline. |
| `bun run release:preflight` | Validate `main`, the release tag, full CI, and local native packaging. |
| `bun run release:toolchain:diagnose` | Report the resolved Rust tools, installed targets, and native packaging prerequisites. |
| `bun run test:native:recovery-smoke` | Run the bounded updater, migration, and restore-recovery native checks used on Windows and macOS. |

## Environment Variables

Create a local `.env` file only when you need to override defaults.

```env
VITE_BACKEND_TRANSPORT=desktop

# Remote backend, used when VITE_BACKEND_TRANSPORT=remote
VITE_REMOTE_API_BASE_URL=http://localhost:43117
VITE_REMOTE_API_PREFIX=/api/v1
VITE_REMOTE_WORKSPACE_ID=
VITE_REMOTE_TIMEOUT_MS=15000
```

Transport notes:

- `desktop` is the default and requires the Tauri IPC runtime.
- `remote` switches the frontend service layer to the remote provider.
- Remote mode is intentionally minimal in the 0.1 line.
- The remote bearer is entered at runtime on the first request and held only in
  memory for that session. Do not put it in a `VITE_` variable: Vite exposes
  those variables to the frontend. Remove any old `VITE_REMOTE_AUTH_TOKEN`
  value from local `.env` files and rotate that token before reuse.

## Browser UI with the Tauri runtime

macOS builds compile the native content reader bridge with Swift and require an
Xcode SDK containing the macOS 14.4 APIs. The bridge weak-links the newer
framework and checks availability at runtime. Macro's macOS 13 deployment target
stays unchanged; native file-content features require macOS 14.4 or later.

Use the browser runtime bridge when UI inspection or browser automation needs
the real local database, workspace, terminal, Git, and AI command handlers:

```bash
bun run tauri:dev:browser
```

Then open `http://127.0.0.1:1422/`. Vite still provides hot module replacement,
while Tauri runs as a hidden host and executes IPC commands for the browser.
Backend events used by configuration, terminals, authentication, downloads, and
streaming chat are relayed to the browser as well.

The bridge has a single browser owner. Connecting another tab or a Playwright
browser replaces the previous connection with WebSocket close code `4009`.
Do not open an automation browser on a runtime currently being tested by a person.
Finish and close automation before handing over the demo. A replaced tab does
not reconnect automatically, which prevents competing tabs from repeatedly
stealing the session. Reload that tab explicitly to reclaim it; the startup
error screen's Retry button also reloads the page in browser runtime mode.

This bridge is intentionally unavailable in production builds: enabling its
Cargo feature in a release build is a compile-time error. The dedicated launcher
creates a new 256-bit token for every run and gives it to the Tauri host and Vite,
which injects it into the local browser page. The token is therefore visible in
that page's DevTools; it protects against unrelated browser origins, not against
a hostile process already running on the machine. The WebSocket server also
requires the exact configured loopback browser origin and binds only to
`127.0.0.1` on `MACRO_TAURI_BROWSER_BRIDGE_PORT`, defaulting to `1430`.
Always use `bun run tauri:dev:browser`; do not expose either local port through
a proxy.

Automated checks that exercise mutable state must use a separate Tauri identifier,
not only a temporary `MACRO_CONFIG_DIR`. Set `MACRO_TAURI_BROWSER_CONFIG` to an
absolute merged browser-runtime config whose identifier matches
`com.macro.desktop.qa.*`. The launcher rejects the ordinary production identifier.
It also derives a dedicated log directory under the operating system's temporary
directory; the QA host therefore neither reads nor writes Macro's production logs.
If port 1422 is occupied, set `build.devUrl` in the merged QA config to another
`http://127.0.0.1:<port>` origin. The launcher uses that port for Vite and the
bridge origin check. Set `MACRO_TAURI_BROWSER_BRIDGE_PORT` to choose a separate
authenticated WebSocket port; it defaults to `1430`.
Before creating fixtures, inspect the native process's open SQLite files;
continue only when they belong to the intended isolated profile.

A QA identifier isolates the database and app data, not the workspace. In debug
builds the default workspace is the launch directory: from a Macro checkout or
worktree, the host reads the shared `@macro` metadata and the real project
registry. Point `MACRO_CONFIG_DIR` at a temporary directory whose `runtime.json`
sets an empty workspace; the file must be valid, or the host silently keeps the
default:

```json
{
  "$schema": "./schemas/v1/runtime.schema.json",
  "schemaVersion": 1,
  "defaultWorkspace": "/absolute/path/to/empty/workspace"
}
```

Check that the host log reports `Resolved workspace path: ... (Configured)` before
opening the UI. Use a UI port that no earlier run used: browser storage is kept
per origin. The bridge accepts one page load per host run; restart the host
rather than reloading, and close tabs left by an earlier run, which keep
reconnecting with a stale token.

## Local Provider Configuration

For Tauri development, you can preload provider definitions and avoid re-entering
development API keys after every restart:

```bash
cp dev/ai-keys.local.example.json dev/ai-keys.local.json
```

Then edit `dev/ai-keys.local.json`.

Example:

```json
{
  "providers": {
    "openai": {
      "apiKey": "OPENAI_API_KEY_HERE"
    },
    "minimax": {
      "name": "MiniMax",
      "providerType": "openai",
      "baseUrl": "https://api.minimax.io/v1",
      "apiKey": "MINIMAX_API_KEY_HERE"
    }
  }
}
```

Notes:

- The file is ignored by Git.
- The preload only works in `bun run tauri:dev`.
- `bun run dev`, `bun run build`, and `bun run tauri:build` do not load it.
- Remove any legacy `public/ai-keys.local.json`; builds fail if secret files are
  left in `public/`.

## macOS Universal Builds

Use `bun run tauri:build:dmg:mac-universal:test` to produce a DMG that runs on
Apple Silicon and Intel Macs. The build requires both Rust targets,
`aarch64-apple-darwin` and `x86_64-apple-darwin`, and Apple's `lipo` tool from
Xcode Command Line Tools. With rustup:

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

## Release Workflow

GitHub releases are created by `.github/workflows/release.yml`. The workflow
runs only from a newly created annotated `vX.Y.Z` tag whose commit belongs to
`main`. It validates that `package.json` contains the same stable `x.y.z`
version, builds macOS, Windows, and Linux packages, then creates a GitHub
Release draft for manual review.

Local validation and release publication are separate steps. Passing local
checks does not validate installers for every supported platform or publish a
release. Windows and Linux release packages are built in GitHub Actions;
local macOS universal builds remain available for smoke testing.

The release preflight starts with `release:toolchain:diagnose`. It checks the
`rustc` and Cargo binaries actually resolved from `PATH`, compares `rustc` with
`rust-toolchain.toml`, lists installed targets, and probes platform packaging
prerequisites. A newer system compiler does not satisfy this check when it masks
the pinned compiler. Fix `PATH` or the rustup override before continuing; the
diagnostic does not skip or weaken any later release gate.

Ordinary CI adds a bounded native recovery smoke on Windows and macOS when native
or release configuration changes. It runs one regression each for durable updater
replacement, database migration, and interrupted profile restoration. Linux still
runs the complete native validation profile. These smoke jobs compile and test
native code, but they do not build or publish installers.

## Settings and themes

Use `SettingsSectionHeader`, `Button` and the shared `settings-group`,
`settings-row` and `settings-segments` styles for settings screens. Pair each
surface with its theme foreground, for example `bg-secondary text-secondary-foreground`.
Use `readable-controls` for dense labels and captions. Keep meaning visible
through text or an icon when a theme changes the color of a status.

Check the same screen in Macro Dark, Macro Light and a tinted theme such as
Dracula. Include a selected control and an error state. Run
`bun run test src/utils/themeUtils.test.ts` to check contrast across the full
theme catalog. ESLint checks literal Tailwind palette classes in settings components, their
local helpers and MCP status styles. Check dynamic styles and imported UI
components visually as well.

## Validation

Run the smallest check that proves the change during development. The focused
commands available for that work are:

```bash
bun run version:check
bun run repo:check-binaries
bun run typecheck
bun run lint
bun run i18n:audit
bun run test
cargo test --manifest-path src-tauri/Cargo.toml
```

To include the Rust comparisons against the AgSDL editor, run
`bun dev/ci/argentic.mjs macro test --locked --lib`. The script gets the
Argentic source location from Cargo's locked dependency graph. The `argentic`
CI profile uses the same graph to test the standalone engine and host.

The pull request workflow runs the required exhaustive profiles before merge.
When the risk justifies reproducing those profiles locally, the full local CI
command also builds the frontend and checks bundle size:

```bash
bun run ci
```

Notes on validation cost and behavior:

- Tests run one `bun test` process per file for isolation, with a bounded
  concurrency of `max(1, min(available cores - 1, 6))` by default. Override it
  with `--concurrency=<n>` or `MACRO_TEST_CONCURRENCY`. Pass a filter such as
  `bun run test composer` to run a subset, or `--list` to print the selected files.
- Coverage is opt-in through `bun run test:coverage`; plain runs skip
  instrumentation entirely. Each run clears stale data, keeps isolated raw
  reports in `coverage/tests/<file>/`, and writes the merged application-line
  report to `coverage/lcov.info` plus a domain summary in
  `coverage/summary.json`. The summary lists application files that no test
  loaded. On a filtered coverage run, that list describes only the selected
  subset and the console summary labels it accordingly. Bun 1.3.14 does not
  expose function or branch identities in LCOV, so
  those metrics remain explicitly unavailable instead of being approximated.
- `bun run build` type-checks then bundles; it is meant for humans and release
  packaging (`tauri:build`). Local CI profiles typecheck once and then build
  with Vite only (`build:vite`), so tsc never runs twice.
- Native profiles run Rust tests with `--all-targets`, then reuse the same Cargo
  artifacts for documentation tests instead of recompiling examples through a
  separate `cargo check` pass.

Before pushing, prefer the differential gate:

```bash
bun run ci:pre-push
```

It compares the whole proposed integration range and runs only cheap global
policies plus lint, related tests, Rust formatting, or repository policy checks
selected from changed paths. It does not install, build, type-check the whole
application, or run complete suites. GitHub performs those exhaustive checks
before merge; use `bun run ci` for the same full validation locally when needed.
The successful fast plan is cached for the exact range and platform.

The tracked `pre-push` hook enforces the same command. Install it with
`bun run hooks:install`; bypassing it with `--no-verify` is reserved for an
explicitly authorized emergency.

### Native Operate browser test on Linux

The ignored WebKitGTK test needs a display, a D-Bus session and the usual
Tauri development libraries. Run it in its own process with Xvfb. If this
checkout has no runtime sidecars, build them with `bun run build:ai-runtime`
first.

```bash
xvfb-run -a dbus-run-session -- cargo test --manifest-path src-tauri/Cargo.toml \
  --lib operate_browser::desktop_test::webkit_operate_round_trip -- --ignored --exact
```

The test serves a synthetic page on a temporary loopback port and uses private
webviews. It checks GTK layout, commands from the main view with a child present,
binary recording playback, and
detaching and reattaching the live page. It also checks that a hidden or
detached page cannot be captured. It uses no Chrome profile or model provider.
To repeat the check at 200% scale, replace `xvfb-run -a` with
`GDK_SCALE=2 xvfb-run -a --server-args='-screen 0 2400x1600x24'`. The DOM
geometry stays in CSS pixels while the recording uses physical pixels.

## Project Map

- `src/` - React and TypeScript frontend.
- `src/components/` - UI surfaces.
- `src/stores/` - Zustand client state.
- `src/services/` - service layer and orchestration.
- `src/types/` - shared TypeScript types.
- `src-tauri/` - Rust/Tauri backend.
- `public/` - static assets and themes.
- `docs/` - product, architecture, and roadmap references.

The QA browser bridge defaults to port 1430. Set
`MACRO_TAURI_BROWSER_BRIDGE_PORT` to an unused loopback port when another QA
session owns that port. The launcher passes the same validated port to the native
bridge and browser client. Values must be canonical decimal integers from 1 to
65535. The UI port remains controlled by the QA config's `build.devUrl`.
Use a separate `com.macro.desktop.qa.*` identifier and data directory; leave
other sessions running.
