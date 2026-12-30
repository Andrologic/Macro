# Changelog

All notable changes to Macro will be documented in this file.

The format is based on Keep a Changelog, and this project uses versions from `package.json` as the source of truth.

## Unreleased

These changes accumulated after 0.1.8. The desktop workflow now centers on
AgSDL systems. Earlier Git and task fixes below refer to the transition from
the previous workflow.

### Changed

- Replaced Implement with Operate. Architect now manages local projects, editable system drafts and read-only versions. Adapting a version preserves its origin.
- Removed the earlier code projects from the interface: their manager, their skill folders, file search from the Chat composer and their configuration scope. Their folders and records stay on disk.
- An execution now belongs to the project of its blueprint. The launch window no longer asks for a project, and the Operate filter lists the Architect projects.
- A run that waits for an answer or has ended now sends a notification, which opens it in Operate. Both can be set in the notification settings.
- Replaced the guided tour with a full-page setup on first launch: language and theme (all bundled themes), next to a sample blueprint that takes the theme's colours, then AI connection, with one card per AI that connects it in place (ChatGPT and GitHub Copilot with an account, the others with a key), then notifications, agent freedom and the run folder. Removed its button from the title bar.
- Made hovered and selected rows, secondary text and delete buttons readable in every bundled theme.
- Adopted the AgSDL 0.5.0 contract and made Argentic the default agent harness.
- Scoped Chat tool switches to each conversation. Files selected in a draft enter conversation context only when submission is accepted.

### Added

- Added version launches from Architect and Operate, declared inputs, run monitoring and shared demo projects.
- Added a Files tab in Operate that shows what an execution produced in its folder, read-only.
- Added a list of former Operate conversations in Chat, under Archives. They can be read but not continued.
- Added full reports and question threads of personal server runs in Operate, read page by page with server paths and recognizable secrets hidden.
- Added secret requests in Chat with an option to save values in the vault.

- Added local profile backup and restore controls, preserving queued instructions and responses needed for recovery.

### Removed

- Removed code tasks and development plans, with their file review, merges, worktrees, GitFlow settings and task agents. Macro keeps their data: database rows, conversations, workspace files, branches and worktrees stay as they are.
- Removed the file and Git tools of agents, which only worked on the former code projects, together with the local tool server Macro started for Copilot. Saved conversations still show past calls.
- Removed the File explorer setting, which nothing used anymore.
- Removed multi-select from the Chat conversation list. Archiving and deleting stay in the menu of each conversation.
- Removed Chat goals (`/goal`), their banner, their automatic reviews and the goal auditor prompt. Goals saved by earlier versions stay in the database.
- Removed the project settings for Git and read-only access. Adding a folder no longer asks anything about Git.
- Removed the Chrome tab connector and the sharing of a local page with a task's agent. Page excerpts can be copied.
- Removed integrated Tavily and Brave web search. Saved search keys appear among unused secrets. Profiles with `webSearch.fetchEnabled: false` keep URL reading disabled until the user enables Web Fetch in global tool settings.
- Removed the source passage tools (`mark_source_passage`, `read_sources`, `edit_source_passage`) and the Chat toolbox Sources tab. Passages saved by earlier versions stay in conversation data and compaction summaries but are no longer shown or sent to the model.

### Fixed

- Replaced expandable generation-attempt details with a plain, spaced message, including while a tool awaits approval.
- Kept tool approvals reactive to subscription updates, and translated native database-lock refusals without losing task-creation choices.
- Preserved bounded process-inspection causes and an already-obtained Git exit status when native cleanup cannot be verified.
- Preserved user text across conversation transports, images before accepting a send, deferred submissions, Goal continuations, and uncertain tool outcomes after failures.
- Kept plan finalization available after completed tasks are archived, and preserved task-creation choices and errors after a rejected operation.
- Kept task reviews tied to the selected task across project filters, and made saved Architect strategy changes distinguishable from failed follow-up operations.
- Kept the task checklist available during review so work can resume after a merge is blocked by an open todo.
- Stabilized Chat archive navigation and preserved manually chosen conversation titles during automatic naming.
- Closed obsolete MCP connections after configuration changes and retained cleanup failure diagnostics.
- Improved keyboard focus and accessible labels in dialogs, project navigation, Git actions, and settings, and preserved prompt drafts during settings navigation.
- Corrected French guide text, theme categories, tool descriptions, provisional plan labels, and file counts.
- Preserved the upstream fixes for archive keyboard actions, approval drafts, transcript loading, notification dates, group controls, and diff colors.

## 0.1.8 - 2026-09-30

### Added

- Added automatic Goal execution in project conversations, with a separate read-only evaluator, durable review artifacts, and pause, resume, edit, and stop controls.
- Added explicitly selected conversation sources from the same project, with bounded automatic passage selection and preserved citations.
- Added recovery controls for queued messages and retained their context and model selection across interruptions and restarts.
- Added visible unresolved tool outcomes and preserved partial responses and generation attempts for inspection.
- Added bounded parallel workspace and Git reads, on-demand discovery for large MCP tool catalogs, and reviewable forms from modern stdio and HTTP MCP servers.
- Preserved typed MCP results in conversation history and added optional language diagnostics to local desktop file edits.

### Changed

- Deferred loading of several frontend components and execution modules to reduce startup work.

### Fixed

- Preserved drafts, attachments, artifact mutations, tool results, and current workspace context during recovery and navigation.
- Strengthened task-creation recovery, provider and model selection, scoped skill execution, and command-process cleanup.

## 0.1.7 - 2026-09-25

### Fixed

- Recovered interrupted standalone task creation without losing its draft or conversation, and cleaned up incomplete creation state on restart.
- Made draft-task deletion clean up its associated metadata durably.
- Kept the GitHub Copilot model catalog available when a model omits optional capability fields.
- Fixed persistence of notifications without descriptions and prevented notification-center save errors from repeatedly notifying themselves.

## 0.1.6 - 2026-09-17

### Fixed

- Restored Andrologic reasoning-level selection and transmission to the model.
- Prevented provider reconnections and model-catalog refreshes from reusing stale credentials or results.
- Added recovery for unsaved assistant responses and preserved drafts, attachments, and conversation context during asynchronous navigation.
- Made task creation, archiving, and worktree provisioning recoverable after interruptions.
- Protected local changes during Git merges, rebases, resets, and plan finalization, with durable recovery after failures.
- Preserved edits made during diff saves and conflict resolutions already staged.
- Strengthened backup validation and retained data needed for recovery.
- Allowed verified staged updates to install offline and corrected interrupted downloads and update-channel transitions.
- Improved terminal cancellation, child-process cleanup, dialog focus, active-work checks on quit, and translations.

## 0.1.5 - 2026-09-06

### Added

- Added guarded file attachments and preserved context references in conversation composers, plus Markdown conversation export.
- Added project archives and indexed message search with project-scoped results.
- Added protected worktree diagnostics, WSL capability reporting, local profile backups, and redacted support reports.
- Added integration diagnostics and safer model-catalog refresh behavior.
- Added an explicit transition from implementation to reviewer mode.

### Changed

- Reduced redundant notification reconciliation and retained actionable workflow requests across catalog refreshes.
- Strengthened multi-repository review, commit recovery, and stale-diff handling.
- Hardened browser-runtime isolation and native recovery checks used by release validation.

### Fixed

- Preserved composer attachments, drafts, and references across asynchronous imports and failed exports.
- Prevented stale review responses and expired snapshots from mutating newer task state.
- Validated profile backups before replacement and preserved damaged profiles for recovery.
- Corrected archive navigation, message-search pagination, updater replacement, and structured Git diagnostic errors.
- Prevented autonomous runtime and integration failures from being reported as successful operations.

## 0.1.4 - 2026-09-05

Published on GitHub and the Stable update channel after validation of the
macOS universal, Windows x64/ARM64, and Linux x64 packages.

### Added

- Added attention notifications for questionnaires, tool approvals, and pending reviews, including when the desktop window is inactive.
- Added a persistent Needs attention filter for pending requests and task reviews, combined with project filtering and search.
- Added review guidance in task cards for validating or committing a repository, accepting direct changes, and opening the review.
- Added active task context and project management access in Implement.
- Added persistent project, status, and archive filters in Implement, and archive filters in Architect and Chat.
- Added recovery for interrupted tool approvals through a new turn using current context and tool policy, without restoring session permissions or authorizing the old request.

### Fixed

- Distinguished waiting for a user response from task and dependency blocks.
- Fixed Architect empty states to reflect available plans and editing permissions.
- Standardized project icon dimensions and corrected French translations.
- Preserved notification destinations across restarts and removed resolved requests from the notification center.

## 0.1.3

### Added

- Added compact, mode-specific search for Implement tasks, Conversation chats, and Architect plans.
- Added persistent composer drafts for text, pasted images, and context references, isolated per task or conversation.
- Added visible progress steps while Macro names and prepares a new standalone task and its workspace.

### Changed

- Windows installers now default to the standard per-user Programs folder and preserve valid existing install locations without reusing temporary test paths.
- Local CI reuses proven checks more aggressively while keeping release validation exhaustive.

### Fixed

- Fixed browser runtime session ownership and concurrent RPC dispatch during client handoffs.
- Fixed project creation, Architect bootstrap, and post-creation work that could stall or briefly show an incorrect empty state.
- Fixed stale asynchronous completions and concurrent hydration that could overwrite newer task or project state.
- Fixed Git review recovery so checkpoints, snapshots, paths, cancellation, and restoration remain tied to the exact reviewed state.
- Fixed composer drafts being cleared before a send was confirmed.

### Security

- Tightened Git recovery boundaries for external paths, direct checkpoints, and mutation requests derived from stale snapshots.

## 0.1.2

### Added

- Added direct tasks for working in the current checkout of a Git repository without creating a worktree.
- Added direct and mixed Architect plans for folders that do not use Git.
- Added scoped `AGENTS.md` loading so agents receive the instructions that belong to each active repository.
- Added a browser runtime bridge for debugging the real Tauri backend from a local browser.

### Changed

- Signed updates now download in the background and can be installed on the next launch or immediately after Macro checks for active work.
- Conversation compaction now runs before provider limits are reached, removes superseded file reads, and records more complete diagnostics.
- Responses cut off by the model output limit can continue once in the same turn.
- Update-channel controls and shared settings components now use a denser, more consistent layout.

### Fixed

- Fixed direct and mixed task routing across preparation, execution, review, persistence, and project retargeting.
- Fixed incomplete chat streams, tool-result pairing, and compaction checkpoints that could lose the terminal cause or resume from stale state.
- Fixed archived conversation hydration, provider form state, modal borders, focus indicators, and several settings inconsistencies.
- Fixed silent update installation on Windows by using the shared background-process wrapper.

## 0.1.1

### Added

- Added native Windows ARM64 installers and a matching ARM64 AI runtime.
- Added stable and preview update manifests for every supported platform.

### Changed

- Release publication now verifies signed updater archives, checksums, immutable asset URLs, and all five platform manifests before advancing an update channel.
- Multimodal context estimation now uses image dimensions and model-specific or provider-specific visual token formulas instead of treating Base64 transport data as text.
- Image-only pressure may trigger preventive compaction but cannot cause a permanent pre-provider block on its own.

### Fixed

- Fixed the missing update-channel files that caused Macro to report that it could not fetch a valid release JSON.
- Fixed duplicate image representations in visible messages and provider payloads inflating context estimates.
- Fixed tool failures that could be presented to agents as successful results, improving recovery after invalid arguments, unavailable tools, and native execution errors.
- Preserved the shipped database migration version during startup checks.

## 0.1.0

### Added

- Added an in-app release notes modal with rich Markdown, offline images, and native video playback that appears once for each newly installed version.
- Added the production headless runtime example with explicit workspace roots, authentication outside loopback, and restrictive CORS controls.
- Added broader regression coverage for task orchestration, provider state, chat streaming, file review, preferences, accessibility, and workspace recovery.

### Changed

- Promoted the application manifests and release documentation from the release-candidate line to the stable `0.1.0` release.
- Hardened task and plan lifecycle handling so active operations cannot race with archive, deletion, cancellation, or worktree cleanup.
- Made database migrations atomic and enabled SQLite foreign-key enforcement on every connection.
- Made local CI deterministic by running filesystem-sensitive Rust tests serially.

### Fixed

- Fixed fragmented UTF-8 and incomplete-event handling in OpenAI-compatible and ChatGPT SSE streams.
- Fixed OAuth state validation and secret rollback when ChatGPT session persistence fails.
- Fixed Copilot runtime installation recovery and request identifier validation.
- Fixed workspace path confinement through symbolic links and canonicalized headless mounts under explicitly allowed roots.
- Fixed stale provider, preference, shortcut, skill, and tool hydration from overwriting newer local state.

### Security

- Headless bearer authentication is mandatory when binding outside loopback.
- Workspace reads, writes, and headless mounts reject paths that escape their authorized roots through symbolic links.

## 0.1.0-rc.8

### Added

- Added conversation compaction surfaces in chat, including transcript boundaries, in-progress compaction status, context-window diagnostics, manual compaction controls, and persisted compaction metadata for long sessions.
- Added assistant replay safeguards for code changes, including checkpoints, staged/committed change detection, and replay trimming protections.
- Added integrated terminal URL detection, clickable URL opening, and terminal search.

### Changed

- Refactored the chat runtime and `useChatStore` into dedicated orchestration, persistence, session, compaction, replay, and runtime modules.
- Hardened context budgeting with model/provider context limits, serialized payload estimates, image token estimates, source fingerprints, provider payload pruning, overflow recovery, and manual/automatic compaction decisions.
- Moved compaction status into the conversation transcript, refined the compaction timeline animation/layout, and reduced noisy live context labels.
- Refactored branch worktree handling, task preparation, metadata hydration, service runtime, smart commit drafts, and commit message generation flows.
- Updated the 0.1 documentation source of truth around the local-first desktop scope, local provider storage, and release guidance.

### Fixed

- Fixed OpenAI-compatible reasoning/tool-call replay for Kimi, DeepSeek, OpenRouter, Mistral, Claude-like, and LiteLLM providers, including OpenCode Go Kimi preserved-thinking requests after tool calls.
- Fixed commit message generation from diff context and refined the instructions used for generated commit messages.
- Fixed File Changes panel hover/focus action overlap and related review diff interactions.
- Fixed worktree hydration, metadata sanitization, context policy defaults, non-authoritative fallback handling, post-compaction hard stops, and provider payload double-counting.
- Fixed chat scroll pinning when tool accordions expand.

### Security

- Provider API keys and ChatGPT sessions continue to use Macro's private local app data file, with the documentation updated to match the 0.1 behavior.
- Added assistant Git stage/commit guard coverage as part of the release candidate hardening.

### Removed

- Removed legacy runtime mocks, mock provider data paths, legacy AGENT instructions, and obsolete archived API documentation.
- Removed temporary provider debug console/Rust instrumentation added while diagnosing OpenCode Go errors.

## 0.1.0-rc.7

### Added

- Added task-level Architect checklists so generated plans can carry concrete todos into Implement mode.
- Added a compact Implement header dropdown for viewing the current task checklist without taking over the workspace.
- Added visible plan-finalization status in Architect graphs and Implement queues.
- Added conversation compaction boundaries and clearer loading state for long-running chats.

### Changed

- Reworked Architect task planning around one branch per task, task dependencies, and checklist progress.
- Refactored branch worktree handling and smart commit/draft flows for more reliable production use.
- Switched provider secrets from the macOS Keychain/system keyring to Macro's private local app data file to avoid repeated macOS password prompts.
- Switched Tauri and TypeScript build scripts to project-local CLIs so builds are less sensitive to global toolchain issues.
- Improved provider send latency with shared timeline instrumentation across ChatGPT, Copilot, OpenAI-compatible, and streaming IPC paths.
- Updated task badges, blocked-task states, and tool activity rendering to be calmer and easier to scan.

### Fixed

- Fixed commit message generation paths used by Implement task flows.
- Hardened task completion and plan finalization guards around open todos and legacy plans.
- Stabilized metadata repair, orphan cleanup, repository refresh backoff, and `Too many open files` / `EMFILE` handling.
- Improved integrated terminal behavior: complete PTY environment, clear/interrupt controls, user shell detection, live theme matching, and no macOS zsh migration warning.
- Prevented transient CMD/PowerShell windows on Windows background operations while keeping user-requested terminals visible.
- Hardened provider diagnostics for OpenCode Go and Copilot runtime classification.
- Stabilized native macOS traffic light positioning after fullscreen transitions.

### Security

- Provider API keys and ChatGPT sessions are now stored in a private local Macro data file with atomic writes and private Unix permissions.
- Existing OS-backed provider secrets are not imported automatically; users may need to reconnect providers or re-enter API keys once.

## 0.1.0-rc.6

### Added

- Open source readiness documents for security, support, contribution, conduct, and release notes.

### Changed

- Public package metadata now identifies Macro for open source distribution under `Andrologic/Macro`.
- JavaScript dependency pins and targeted overrides were refreshed for the 0.1 release candidate.
- Test DOM setup was updated for `happy-dom` 20 compatibility.

### Security

- Documented the security reporting process through GitHub Security Advisories.
- Resolved the remaining `bun audit` finding from Mermaid's `lodash-es` transitive dependency with a targeted `lodash-es` override.
- `bun audit` reports no known vulnerabilities for this release candidate.

### Known Limitations

- This is still a release candidate, not the final 0.1 stable release.
- The 0.1 release line is focused on the local-first desktop workflow.
- Signed and notarized release artifacts currently target macOS Apple Silicon.
- Auto-update is intentionally disabled; users update by downloading a newer release manually.
- Linux, Windows, and weekly builds are best-effort unless called out in a specific release. Remote transport and headless workflows are not product features in 0.1.

## 0.1.0-rc.5

### Added

- Release-candidate baseline for the 0.1 desktop application.
- Architect, Implement, and Chat workflows for local agentic development.
- Local Tauri backend with Git, workspace, terminal, provider, and metadata services.
- macOS release automation for signed and notarized Apple Silicon builds.

### Security

- Provider secrets are stored through the operating system keyring when available.
- Local development secret overrides are kept outside Git through ignored `dev/ai-keys.local.json`.

### Known Limitations

- The release candidate is not the final 0.1 stable release.
- Auto-update is intentionally disabled; users update by downloading a newer release manually.
