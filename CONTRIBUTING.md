# Contributing to Macro

Thanks for helping improve Macro. The project is open to issues and pull requests, with a little structure around larger changes so the 0.1 line stays stable.

## Before You Start

Open an issue or discussion before working on changes that affect:

- security boundaries or tool approval behavior;
- architecture across React, Tauri, Rust, stores, or services;
- Git/worktree/metadata workflows;
- AI provider behavior, model routing, or prompt/tool execution;
- persistence, migrations, provider secret storage, or local files;
- licensing, bundled runtimes, or third-party notices.

Small bug fixes, docs improvements, tests, and narrowly scoped UI fixes can usually go straight to a pull request.

## Local Setup

Macro uses Bun for frontend scripts and Rust for the Tauri backend.

```bash
bun install
bun run hooks:install
bun run tauri:dev
```

For provider keys during local Tauri development, copy the example file and keep real secrets out of Git:

```bash
cp dev/ai-keys.local.example.json dev/ai-keys.local.json
```

## Branches and pull requests

Macro uses GitHub Flow. Create a short-lived branch from current `origin/main`
for each change and open a pull request targeting `main`. Merge after review
and passing checks, then delete the topic branch. Stable versions are published
from version tags on `main`.

## Required Checks

Use Bun 1.3.14 and the Rust toolchain pinned in `rust-toolchain.toml`. Install
the repository hooks once per clone. Before every push, run the differential
local gate; the `pre-push` hook runs the same command again and reuses the
successful result for the exact commit range:

```bash
bun run ci:pre-push
```

See [docs/test-strategy.md](docs/test-strategy.md) for test scope, coverage
interpretation, maintenance rules, and the current refactoring sequence.

Push each revision from a clean worktree at that revision. The gate uses the
remote destination to select its comparison, including for pushes from `HEAD`.
It compares the complete pull request range against `origin/main` for topic
branches and always checks pushed whitespace, versions, and tracked binaries. It then runs
ESLint for changed scripts and related tests for changed TypeScript,
`cargo fmt --check` for changed Rust, and the relevant dependency-lock,
workflow, updater, or translation policy checks. Changes affecting domain
boundaries also run the import-boundary guard. Copilot bridge inputs, Bun
manifests, and CI scripts trigger `typecheck:copilot`. The gate does not install
dependencies or run repository-wide frontend typechecks, builds, or test suites.

GitHub's pull request checks are the merge authority and run the exhaustive
profiles on clean runners. Use `bun run ci` when a full validation is useful
locally regardless of the changed paths. Use `bun run ci:workflows` after
editing workflow policy.

If a check cannot run on your machine, mention the exact command and reason in
the pull request. Do not bypass hooks with `--no-verify`. Do not use GitHub
Actions as a development loop: agents and contributors must validate locally,
then push one consolidated pull request update after the local checks pass.
After a remote failure, make and validate a local correction before pushing
again. An unchanged failed job may be rerun once only when its logs demonstrate
a transient infrastructure failure.

## CI Cost Model

The change classifier always reports a check. Draft pull requests and documentation-only changes stop there. The required Linux check reports the frontend and Argentic job's result and, on native changes, the Macro backend job's result. The two jobs run in parallel. Rust, Tauri, sidecar, workflow, manifest, lockfile, and build-script changes also run Windows native validation and macOS recovery smoke tests. The release and preview workflows build the full desktop installers.

See [`docs/ci.md`](docs/ci.md) for path classification details, required branch and tag rules, and protected release-environment setup.

## Development Guidelines

- Keep changes scoped to the issue or pull request.
- Prefer existing services, stores, Tauri IPC wrappers, and Rust command patterns over new abstractions.
- Add or update tests for behavior changes, especially around Git, tool execution, security policy, persistence, and review flows.
- Do not commit generated release artifacts, local databases, provider keys, signing material, build output, or large binaries.
- Keep user-facing strings routed through the existing i18n patterns when applicable.
- Use the shared notification system for user-facing notifications.

## Documentation

Practical documentation lives in [docs/README.md](docs/README.md), with separate
paths for users and agents. Follow its authoring checklist when adding a guide.
Update the relevant guide in the same pull request as a user-facing workflow
change. Record the application version used for a walkthrough and distinguish
source review from an actual run in the desktop app.

## Pull Requests

Pull requests should include:

- a short summary of the user-visible or developer-visible change;
- test commands run locally;
- screenshots or recordings for meaningful UI changes;
- notes for any limitations, follow-up work, or intentionally deferred checks.

Keep a pull request in draft while work is incomplete. Mark it ready only after
`bun run ci:pre-push` succeeds for its current HEAD, then require every GitHub
check before merge. Before creating a release tag, run
`bun run release:preflight` from a clean `main` checkout matching `origin/main`.

By contributing, you agree that your contribution will be licensed under the repository license, AGPL-3.0-or-later.
