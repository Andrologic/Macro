#!/usr/bin/env bash
# Linux only. Compile before isolating HOME so Cargo can use the local cache.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[[ $(uname -s) == Linux && $(rustc -vV | awk '/^host:/ {print $2}') == "$(uname -m)"-unknown-linux-* ]]
echo "Macro Desktop IPC on $(uname -m)"
unset CARGO_BUILD_TARGET
export TAURI_CONFIG='{"bundle":{"externalBin":[]}}'
export MACRO_DESKTOP_TEST_BIN
MACRO_DESKTOP_TEST_BIN=$(cargo test --manifest-path src-tauri/Cargo.toml --locked --lib --no-run --message-format=json-render-diagnostics |
  python3 -c 'import json, sys
bins = [item["executable"] for item in map(json.loads, sys.stdin)
        if item.get("executable") and item["target"]["name"] == "macro_lib"]
binary, = bins
print(binary)')
home=$(mktemp -d)
trap 'rm -rf -- "$home"' EXIT
unset DISPLAY WAYLAND_DISPLAY GNOME_KEYRING_CONTROL DBUS_SESSION_BUS_ADDRESS
export HOME="$home" TMPDIR="$home" XDG_RUNTIME_DIR="$home" XDG_DATA_HOME="$home/data" XDG_CONFIG_HOME="$home/config" XDG_CACHE_HOME="$home/cache"
dbus-run-session -- bash -ec '
  printf %s disposable | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  "$MACRO_DESKTOP_TEST_BIN" --exact architect_launch::tests::macro_server_reference \
    architect_library::storage_tests::publication_reads_only_the_exact_archived_pair_and_releases_the_lease
  exec bun test ./dev/macro-server/relay/desktop.test.tsx
'
