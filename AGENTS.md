# AGENTS.md

Macro is an open-source, local-first desktop environment for agentic software
work. Use this file as a compact map, not as a full manual. Prefer the repository's
source code and linked docs when a task needs detail.

## Project Map

- Frontend: React 19, TypeScript, Vite, Tailwind CSS, Zustand.
- Desktop backend: Tauri v2 and Rust in `src-tauri/`.
- Package manager and repo script runtime: Bun.
- UI code lives under `src/components/`.
- Client state lives under `src/stores/`.
- Frontend service and orchestration code lives under `src/services/`.
- Shared types live under `src/types/`.
- Static assets and themes live under `public/`.
- User onboarding and task execution: read `docs/user-guide/getting-started.md`
  for UI steps or `docs/agents/getting-started.md` for preconditions and evidence.
  Use `docs/agents/README.md` to find configuration, workflow, and tool contracts.
- Product behavior source of truth: `docs/functional-spec.md`.
- Technical architecture source of truth: `docs/technical-architecture.md`.
- Development setup and script overview: `DEVELOPMENT.md`.
- Release downloads, installation, and source builds: `INSTALL.md`.
- Contribution and PR checks: `CONTRIBUTING.md`.
- Stable release work: read `docs/release-agent-runbook.md` before preparing,
  tagging, publishing, recovering, or cleaning up a release.

## Working Rules

- Treat all tracked content as public, including code, documentation, agent
  instructions, examples, fixtures, and commit messages. Keep private personal
  data, private conversations, confidential customer information, internal
  business plans, and machine-specific paths or local configuration outside the
  repository. Use synthetic examples and portable paths. Before adding
  third-party code or assets, check compatibility with the repository's license
  and preserve required attribution.
- Read nearby code before editing. Follow existing service, store, hook, and
  component patterns instead of inventing a parallel style.
- Keep changes scoped to the user's request. Do not refactor unrelated code while
  solving a narrow task.
- Treat a dirty worktree as user-owned unless you made the change in this task.
  Do not revert unrelated changes.
- Prefer structured APIs, typed contracts, and existing helpers over ad hoc
  string parsing or one-off utilities.
- For behavior changes, update or add focused tests near the affected code.
- For UI changes, preserve Macro's dense desktop-app feel. Avoid marketing-page
  layout patterns inside the product shell.
- For UI behavior or layout changes, visually validate the affected state when
  it can be exercised locally. When that check needs real Tauri IPC or local app
  data, follow `Browser UI with the Tauri runtime` in `DEVELOPMENT.md`: run
  `bun run tauri:dev:browser`, inspect `http://127.0.0.1:1422/` with browser
  automation, and verify the changed state. Use `bun run dev` when the
  frontend-only runtime is sufficient.
- Keep user-facing strings routed through the existing i18n patterns when the
  surrounding code already does so.
- Never commit secrets, local provider keys, build artifacts, local databases,
  signing material, or generated release bundles.
- Treat GitHub Actions as the exhaustive merge gate, never as a development
  loop. Before pushing, opening a ready pull request, or updating an existing
  pull request, run the fast changed-file gate with `bun run ci:pre-push` and
  fix failures locally. Run `bun run ci` before releases and when a full local
  rehearsal is explicitly needed.
- Never bypass repository hooks with `--no-verify` unless the user explicitly
  authorizes it. After a remote CI failure, reproduce or explain the failure
  locally and pass the relevant focused check or full local profile before
  pushing another fix.
- Rerun an unchanged GitHub Actions job at most once, and only when its logs
  demonstrate a transient runner, service, or network failure.

## Commands

Use the smallest validation set that proves the change.

- Install dependencies: `bun install`.
- Run the desktop app in development: `bun run tauri:dev`.
- Run the Tauri backend with its UI in a local browser: `bun run tauri:dev:browser`.
- Run the frontend dev server only: `bun run dev`.
- Type-check TypeScript: `bun run typecheck`.
- Lint TypeScript and React code: `bun run lint`.
- Audit translations: `bun run i18n:audit`.
- Run frontend tests: `bun run test`.
- Run Rust tests: `cargo test --manifest-path src-tauri/Cargo.toml`.
- Build the frontend: `bun run build`.
- Check version manifests: `bun run version:check`.
- Full local CI: `bun run ci`.
- Fast differential pre-push gate: `bun run ci:pre-push`.
- Validate GitHub workflow policy: `bun run ci:workflows`.
- Install repository hooks: `bun run hooks:install`.
- Validate a release before creating or pushing its tag: `bun run release:preflight`.

For documentation-only changes, do not run the full application test suite unless
the edited docs affect generated artifacts or commands.

## Architecture Guardrails

- Components should render UI and capture user intent. Put reusable behavior in
  stores, services, hooks, or local UI primitives as appropriate.
- Zustand stores coordinate durable client state and cross-surface workflow
  decisions. Avoid duplicating orchestration logic inside components.
- Frontend services isolate transport details. Keep Tauri IPC, remote transport,
  and DTO mapping out of presentation components.
- Use the type-safe Tauri IPC wrappers in `src/services/tauriIpc.ts` when
  frontend code needs native backend capabilities.
- When adding a Rust command, register it in the backend command registry and
  expose the matching TypeScript wrapper before using it in UI or stores.
- Keep tool execution policy, approval UI, and backend validation aligned when
  changing agent-visible tools.
- Blueprints and executions belong in Macro's local database. Do not create ad
  hoc sidecar files for durable product state.
- Data written by former code tasks and plans is user data. Never delete or
  rewrite it, and never edit an applied migration.
- Use `docs/technical-architecture.md` for layer boundaries and
  `docs/functional-spec.md` for product workflow intent before changing core
  Architect, Operate, Chat, metadata, or remote-kernel behavior.

## Notifications

- Use `notify.*` from `src/components/ui/toastService` for user-facing
  notifications emitted by feature code.
- Use `notify.info`, `notify.success`, `notify.warning`, or `notify.error` for
  simple status notifications.
- Use `notify.actionRequired` when the notification asks the user to decide,
  retry, review, or follow up. Keep it to at most two actions.
- Do not call raw `toast.success`, `toast.info`, `toast.warning`, or
  `toast.error` from feature code.
- Do not build notification JSX locally in feature code. Reuse or extend the
  shared notification system under `src/components/ui/notifications/`.
- Pass desktop title/body overrides through shared helper inputs rather than
  inventing local payload shapes.

## When Unsure

- Start with `README.md`, then move to the specific code area and the linked docs
  above.
- Search before asking for project facts. Ask only when product intent or a
  tradeoff is genuinely ambiguous.
- If a rule here conflicts with code reality, trust the code for the immediate
  fix and update the relevant documentation as part of the same scoped change
  when appropriate.
