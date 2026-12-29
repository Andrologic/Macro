# macOS Pilot QA signing

The Pilot QA app is a separate local macOS build for exercising the stable-signature path. Its fixed Tauri bundle identifier is `com.macro.desktop.qa.pilot`. The native vault implementation in `f828ef86` derives its macOS keychain service from the trusted Tauri identifier, so this QA app uses `macro.pilot.v1.app:com.macro.desktop.qa.pilot`. Frontend input must not be able to choose the namespace.

Tauri uses the separate identifier for the app's macOS preferences and application data directories. The desktop app uses that Tauri configuration directory by default. `MACRO_CONFIG_DIR` overrides it, and the deprecated `MACRO_CONFIG` can load a separate legacy settings file. Unset both variables when launching the standard QA build. Do not copy the normal Macro profile, its configuration, or any secret references into this QA profile. The QA bundle is named `Macro Connect QA`, creates no updater artifacts, has no configured updater endpoints, and builds only an `.app` bundle. It does not publish or deploy an artifact, and its updater cannot contact the production channel.

## Prerequisite

Use an existing, stable code-signing identity installed on the Mac. An Apple Development identity is suitable for local development. A stable local test identity can also be used if it is already configured. This workflow does not create or import certificates, change keychain access controls, or reveal private keys.

List available valid identities with:

```sh
security find-identity -v -p codesigning
```

Select the 40-character SHA-1 fingerprint printed for the intended identity. To reuse it across shells, store the public fingerprint in Git configuration. With `extensions.worktreeConfig` enabled this affects only this worktree. Otherwise Git shares the setting with the other worktrees of this repository. For a single shell, set `MACOS_QA_SIGNING_IDENTITY` instead.

```sh
git config --worktree macro.qaSigningIdentity 0123456789ABCDEF0123456789ABCDEF01234567
```

Replace the sample fingerprint with the selected fingerprint. An explicit `MACOS_QA_SIGNING_IDENTITY` takes precedence, including an invalid or empty value. The script requires an exact match in the valid signing identity list and checks the signed bundle against the selected certificate. It never automatically picks a replacement identity. The generic DMG test commands still use ad hoc signing. Keep those builds away from a persistent QA profile.

## Build and compare two bundles

Run each build from the repository root. Use a fresh absolute output path outside the repository for each one. The paths below are examples under the system temporary directory.

```sh
unset MACRO_CONFIG MACRO_CONFIG_DIR
bun run tauri:build:macos:qa -- --output /tmp/macro-pilot-qa-run-1/Macro.app
```

On macOS 27, a Rust release build may fail while loading a proc-macro with a `mis-aligned LINKEDIT string pool` error. For that specific toolchain failure, set `CARGO_PROFILE_RELEASE_STRIP=none` for **both** QA build commands. This avoids the affected `-C strip=debuginfo` option for these builds without changing the repository's release profile. See [rust-lang/rust#157750](https://github.com/rust-lang/rust/issues/157750). It does not replace code-signing or keychain authorization.

After the first build, make one temporary local edit to `src-tauri/tauri.qa.conf.json`. Change `app.windows[0].title` from `Macro Connect QA` to `Macro Connect QA recipe B`. Keep `identifier`, `productName`, the signing fingerprint, and all profile settings unchanged. Build the second bundle:

```sh
bun run tauri:build:macos:qa -- --output /tmp/macro-pilot-qa-run-2/Macro.app
```

Restore the title to `Macro Connect QA` before continuing. The title change is the recipe variation. Compare the saved bundles:

```sh
bun run tauri:verify:macos:qa-signing -- --bundles /tmp/macro-pilot-qa-run-1/Macro.app --bundles /tmp/macro-pilot-qa-run-2/Macro.app
```

The verifier resolves both paths to ensure they name separate bundles, runs `codesign --verify` against each, extracts each bundle's public signing certificate, and requires its SHA-1 fingerprint to equal the configured fingerprint. It checks the `com.macro.desktop.qa.pilot` identifier, requires the designated code requirements to match exactly, and reads the `arm64` CDHash only after signature verification. The CDHashes must differ, so identical bundle copies fail even if their signature requirement matches.

## Private relay builds

For a locally assembled QA app with a dedicated test relay, sign each freshly staged copy **before its first launch**. This command replaces the main signature in place. Use a simple app outside the repository with no custom entitlements or nested code requiring signing. Pass the exact existing QA identifier from the trusted Tauri configuration. Changing that identifier selects a different keychain namespace.

```sh
id=com.macro.desktop.qa.integration
bun dev/macos-qa-signing.mjs sign --identifier "$id" --bundles /tmp/qa-a/Macro.app
bun dev/macos-qa-signing.mjs sign --identifier "$id" --bundles /tmp/qa-b/Macro.app
bun dev/macos-qa-signing.mjs verify --identifier "$id" --bundles /tmp/qa-a/Macro.app --bundles /tmp/qa-b/Macro.app
```

## Verify session recovery

1. Launch A with the isolated QA profile. When moving away from ad hoc signing, macOS may still ask separately for each existing item during **Restore connection**. Only the operator can grant lasting access for the verified QA app. Never remove the access controls or copy credentials between profiles.
2. Confirm that the account and test server are available. Quit A and launch B with the same profile. Do not click **Restore connection** on B.
3. Check that the session and server reports return automatically. For a paired profile, expect successful silent reads of the session token, instance key, server binding and device key. Check only operation types, modes and status codes. Comparing signatures alone cannot prove that the keychain granted access.

The script checks only the QA bundle signature inputs. It does not inspect, migrate, or copy the normal Macro profile. The native vault owns keychain namespace selection and derives it from the trusted bundle identifier above.

### Isolated check on macOS ARM64

On 29 December 2026, two small native test programs used the same QA bundle identifier and different executables. The first created four synthetic generic passwords in a disposable keychain. The second tried to read them with Keychain Services interaction disabled. With ad hoc signing, the first read returned OSStatus `-25293`. With both programs signed by the same Apple Development identity, all four reads matched. Both runs removed the disposable keychain and checked that the search list was unchanged. This check covers newly created items. Existing items created by an earlier signature still require the session recovery check above.

### Native session recovery on macOS ARM64

On 29 December 2026, two separately compiled Tauri QA apps had different arm64 CDHashes, the same Apple Development certificate, the same designated requirement and the same isolated profile. Build A initially received `-25293` on a silent session read. After the operator authorized the four existing items, the GitHub account and paired QA server were online. A was then closed.

Build B restored the session on startup without **Restore connection** or a new GitHub sign-in. All four reads ran silently with status zero and took 21 ms in total. This measures keychain calls only. Operate displayed eight deployments and twelve completed runs. The task agent and the native report reader agreed on the results of two scheduled runs, independently checked on the server. No new run or schedule was created.

The installed QA server exposed agent reports but lacked the newer support for displaying approved command output as a report. Two such outputs were still present on the server. Their absence from the detail view was independent of session recovery.
