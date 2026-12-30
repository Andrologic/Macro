# SQLite migration history

Versions 1, 3 and 4 retain their published SQL. Version 2 was a provider data
migration removed from the source tree; its existing record remains valid and
is not recreated. The file `002_agent_runs.sql` implements version 3. Older
builds stamped this SQL as `2/002_agent_runs`. The runner saves that original
stamp in the identity ledger and uses it for version 3 when no version 3 stamp
already exists.

Version 5, `005_runtime_schema`, freezes the former startup compatibility
helpers in `reconcile_runtime_schema_v5`. SQLite cannot conditionally add a
column in plain SQL, so this transition uses the existing Rust introspection
and additive statements. `005_runtime_schema_check.sql` checks the resulting
columns and indexes before version 5 is recorded. Keep both this transition
and its helpers immutable after publication. Add future schema changes under
a new version, including when the change is implemented in Rust.

Version 6 adds generation attempt metadata to messages. Version 7 adds the
conversation-owned tool invocation journal. It stores only the SHA-256 digest
of canonical JSON arguments, never argument or result bodies. The owning
runtime must record an invocation before dispatch and call completion only
after its transport confirms acceptance of the result. A startup pass changes
remaining `pending` rows to `unknown`; neither state authorizes replay.
Only a newly inserted row (`is_new=true`) authorizes a first dispatch. Repeated
records never authorize dispatch, even when the stored state is still `pending`.
Receipt IDs are checked per invocation and may be reused by separate calls.

Version 8 records ordered goal-audit transitions under `agent_runs`. The
`(run_id, sequence)` key makes an identical transition replay safe and rejects
conflicting or out-of-order writes. The run row and transition row are changed
in one SQLite transaction. Version 7 remains unchanged.

Version 9 adds current and historical conversation goals, success criteria and
revision counters, plus unique audit identities per conversation/executor turn
and per goal/revision.
Each audit keeps its current run and append-only links to earlier attempts.
The queued run, transition, audit identity and run link commit in one transaction.
An identical queued payload may be replayed after a lost response. The audit
status follows durable run transitions; startup marks remaining
queued/running audits interrupted so a caller must explicitly resume them with
a fresh queued run. Verdict application checks the exact audit, turn, run,
completed run output and goal revision in one transaction. A new claim requires
`audit_pending`; resume requires an interrupted audit and paused goal. Achieved
goals are terminal, though they can be replaced by a new goal. The migration
does not decide when the UI should start an audit.

## Published branch reconciliation

Develop retains its published migration identities 1 through 19. AgSDL's
independently published versions 10 through 16 overlap those numbers. The
runner recognizes each exact version/name pair before changing the database.
Unknown identities and inconsistent dependencies fail without mutation.

The unified AgSDL identities are 20 tool results, 21 execution, 22 host,
23 UI intents, 24 process receipts, 25 visible message search, and 26 native
operations. SQL filenames retain their historical numbers. The old visible
search version 10 maps to 25. The old reconciliation version 15 proves both
20 and 25 are installed, regardless of which version-10 branch preceded it.

Within the existing migration transaction, `migration_identity_history` saves
every displaced original version, name and applied_at. The runner validates
the ledger's exact schema and verifies each saved timestamp
before removing its original record. A schema or timestamp conflict rolls back.
The active migration records then identify the canonical schema. Renumbered records retain their
original timestamp; missing migrations receive a stamp only after their SQL
succeeds. Application rows are preserved. Failure rolls back the ledger,
records, schema and data together. Reopening does not rebuild search again.

Backup validation resolves the same identities without writing to the archive.
It prunes a disposable current reference to the schema declared by the archive,
including AgSDL tables, triggers, search projection and optional historical
absence of the identity ledger. It compares schema objects and constraints
before the existing restore workflow migrates a temporary copy.

The supported inputs are:

- An empty database, initialized with version 1 and upgraded through version 26.
- An unversioned database with historical runtime tables, adopted through the
  legacy path. Missing tables and known additive columns are supplied by the
  frozen compatibility helpers. Existing extra columns, tables, indexes and
  triggers remain in place.
- A database stamped with version 1, optionally 2, then 3 and 4, whose runtime
  tables still lack historical additive columns or tables. Version 5 performs
  the same bounded reconciliation once. It runs before any pending versions
  3 and 4 because those migrations require the runtime tables; version 5 is
  recorded only after their completion and its checks.
- A version 7 database, upgraded to version 8 without rebuilding its tool journal.
- A version 8 database, upgraded to version 9 without rebuilding its run journal.
- A version 9 database, upgraded with the additive Pilot migrations 10 and 11.
- A version 11 database, reopened without compatibility helpers, DDL, timestamp
  backfills or FTS rebuilds. Default provider seeding retains its existing
  startup behavior and is separate from schema migration.

All pending work, including legacy adoption, checks and version stamps, runs
under the existing `BEGIN IMMEDIATE` transaction. SQL failure or foreign-key
violations roll back the entire attempt. Closing the connection before commit
also rolls back; the next opening retries from the previous committed version.
The development tests use synthetic databases and preserve their transcript
tables and message rows.

Unknown versions and histories missing a required predecessor fail before
schema reconciliation. Missing core columns, required indexes or FTS triggers
that the compatibility transition cannot supply also fail rather than recording
version 5. Foreign-key violations must be repaired separately from migration;
this path does not discard or rewrite orphaned records. Error details are
returned through the existing database error path.

This is not a repair engine for arbitrary corruption. It preserves historical
constraints instead of rebuilding tables to impose today's canonical SQL.
The checks do not certify arbitrary hand-edited types, constraint definitions,
trigger bodies or FTS contents. A committed version 5 is trusted on subsequent
openings; normal migration startup does not run a full integrity audit. Backup
validation and recovery retain their separate schema validation contracts.

Version 10 adds conversation tool-trace revision counters and triggers. Version
11 adds conversation archive metadata, action receipts and per-response read
revisions. Their original SQL files retain their historical filenames so the
shipped migrations remain immutable.

Local Pilot builds previously stamped these additions as versions 6 and 7.
Only the exact names `006_pilot_tool_trace_revisions` and
`007_conversation_management` are moved to 10 and 11 inside the migration
transaction, preserving their timestamps and application data. Canonical
versions 6 through 9 are then supplied. The historical Pilot version 5 stamp
is reconciled with the frozen runtime schema before becoming the canonical
version 5. Failure rolls back the entire transition.

Version 17 adds local global-chat ownership and a durable operation journal.
Ownership survives transcript deletion. Ordinary writers reject frozen, ceded,
restored, or removed owners; a deleted chat ID cannot be recreated. An accepted
replacement of an open chat gets a new incarnation. The guards use actual
REPLACE deletions, so native connections enable `recursive_triggers`. Their
configuration check requires `trusted_schema=ON`; validation rejects OFF rather
than changing that setting. Ready attests the exact admission schema.

Official restoration migrates the schema and installs read-only ownership in
one transaction before clearing its restore marker. This path does not seed
provider settings. Normal startup retains its provider seeding and reconciles
unfinished local operations as unknown. These tables expose no transfer command
and do not activate an inactive import. Provider and browser admission still
require their runtime integration.

Versions 43 through 45 add the Connect archive lifecycle, target abort and
target activation. The runner recognizes their original Connect identities
`20/020_connect_archive_lifecycle`, `21/021_connect_target_abort` and
`22/022_connect_target_activation` alongside the AgSDL identities that use the
same numbers. It preserves the original Connect stamps in the identity ledger.

Version 44 lets a transfer target release what it staged once the relay has
recorded the transfer as aborted. The `connect_aborted_targets` view names such
targets: resolved and terminal `aborted`, outside a restore hold, with nothing
published. The guards of version 43 are recreated with this one exception, so
the target can delete its projection and import content and compact the
import's charge. The transfer, preparation and import rows remain as
tombstones. Backup comparison removes version 44 before version 43.

Version 45 adds `connect_recorded_activations`. A published transfer target
writes its row once the relay has acknowledged its activation receipt. A
published target without that row resumes `activation.record` at startup. The
rows are immutable and reference the local activation receipt. Backup
comparison removes version 45 before version 44.

Version 46 stores Architect projects, blueprints, draft revisions, frozen
versions and their execution or schedule references in the profile database.
Each blueprint allocates its version numbers from a counter that survives
deletion of a version. Adaptations retain the source blueprint ID and version
number even if the source version is later deleted. Imports use the source
project and blueprint identities to recognize retries across restarts.

Version 47 adds the durable completion row. Existing version 46 databases
keep their library and start with discovery pending.

After SQLite is ready, the desktop starts
`architect_migrate_legacy` with a snapshot of the legacy plan keys from its
webview. The command first converts the library rows already in SQLite to the
version 49 artifact index. A source discovery failure leaves the converted
library usable and the historical import pending. The command then scans the configured
workspace from the effective runtime configuration, the metadata and active roots,
and the profile's default workspace if present. An unreadable or unsupported
runtime configuration leaves discovery pending.
It reads registered project paths from those workspaces and conversation links
from the profile database. A configured root must be readable, even if another
root is usable.

A new profile completes with a zero-count row in `architect_legacy_import`
after an empty scan. An older profile without that row imports the discovered
drafts, provenance and version 1 in the same SQLite transaction as the row.
Unreadable sources and documents the editor cannot open leave the transaction
uncommitted. The shell opens with a diagnostic and a retry action when discovery
is incomplete or the import fails. Retrying captures a fresh webview snapshot.
An interruption before commit rolls the entire batch back. If the acknowledgement
is lost after commit, the retry returns the stored counts without reading
historical files again. Subsequent edits, archive history and identities survive.

Restoring a database with the completion row restores its library and completion
state together. A restored older database, or one captured before the import
committed, runs discovery using the restored profile and available legacy sources.

Version 48 adds the local Operate inbox. It records wall-clock dates for new
runs, acknowledges terminal runs, and tracks per-instance snoozes against an
activity counter. Older runs remain readable with unknown start and finish dates.

Version 55 installs the pinned Argentic recovery tables for call termination,
Stop quarantine and resolution, and idempotent human answers.

Version 56 installs the `server_*` tables of a Macro Server space, described in
[the space contract](../../../../docs/macro-server/spaces.md). Desktop keeps them
empty. Backup comparison removes them for archives that predate version 56.

Version 57 adds the Connect state of a space: rights and key of each device,
receipts, revocations and mandates, described in
[the Connect document](../../../../docs/macro-server/connect.md#stockage). It
requires version 56, and Desktop keeps its tables empty too. Backup comparison
removes them before those of version 56.

Version 58 links schedules to deployments and records reserved and refused
departures. It requires version 57. Desktop applies it before the Architect library cutover, so it must not install
triggers on tables created by that cutover.

Macro Server creates its databases from
[its own ordered list](../../../crates/macro-server/src/migrations.rs) of these
same files. `server_schema_tests.rs` checks that both paths give the same schema.
Add every new migration to that list.
