#!/usr/bin/env bash
# Linux only. Compile before isolating HOME, or check a trusted test build.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[[ $(uname -s) == Linux ]]
prebuilt=
if [[ ${1:-} == --prebuilt ]]; then
  prebuilt=$(realpath -e -- "${2:?expected the test build directory}")
  shift 2
else
  [[ $(rustc -vV | awk '/^host:/ {print $2}') == "$(uname -m)"-unknown-linux-* ]]
fi
unset MACRO_TEST_XVFB
display=()
if [[ ${1:-} == --xvfb ]]; then
  shift
  export MACRO_TEST_XVFB=1
  display=(xvfb-run -a)
fi
usage() {
  echo "usage: $0 [--prebuilt DIR] [--xvfb] [(--connect | --accounts CHECKOUT NGINX) [PORT1 MODEL1 PORT2 MODEL2]]" >&2
  exit 64
}
case ${1:-} in
  '') (( $# == 0 )) || usage ;;
  --connect) (( $# == 1 || $# == 5 )) || usage ;;
  --accounts) (( $# == 3 || $# == 7 )) || usage ;;
  *) usage ;;
esac
echo "Macro Desktop IPC on $(uname -m)"
unset CARGO_BUILD_TARGET
export TAURI_CONFIG='{"bundle":{"externalBin":[]}}'
export CARGO_PROFILE_TEST_DEBUG=${CARGO_PROFILE_TEST_DEBUG:-0}
test_binary() {
  local name=$1
  shift
  if [[ -n $prebuilt ]]; then
    local digest machine
    cd -- "$prebuilt" || return 1
    [[ -f $name && -x $name ]] || { echo "Missing test executable: $name" >&2; return 1; }
    digest=$(sha256sum -- "$name") || return 1
    grep -Fxq -- "$digest" SHA256SUMS || { echo "Unverified test executable: $name" >&2; return 1; }
    machine=$(LC_ALL=C readelf -h "$name" | awk -F': *' '/Machine:/ {print $2}') || return 1
    case "$(uname -m):$machine" in
      aarch64:AArch64|x86_64:*X86-64) ;;
      *) echo "Test executable is not native: $name ($machine)" >&2; return 1 ;;
    esac
    printf '%s/%s\n' "$prebuilt" "$name"
    return
  fi
  cargo test --manifest-path src-tauri/Cargo.toml --offline --locked --lib --no-run --message-format=json-render-diagnostics "$@" |
    python3 -c 'import json, sys
bins = [item["executable"] for item in map(json.loads, sys.stdin)
        if item.get("executable") and item["target"]["name"] == sys.argv[1]]
binary, = bins
print(binary)' "$name"
}
export MACRO_DESKTOP_TEST_BIN
MACRO_DESKTOP_TEST_BIN=$(test_binary macro_lib)
require_test() {
  "$1" --list | grep -Fx -- "$2: test" >/dev/null || {
    echo "Missing native test: $2" >&2
    exit 1
  }
}
require_test "$MACRO_DESKTOP_TEST_BIN" commands::pilot_secrets::tests::desktop_relay::native_transport
if [[ ${1:-} == --connect || ${1:-} == --accounts ]]; then
  export MACRO_SPACE_TEST_BIN
  MACRO_SPACE_TEST_BIN=$(test_binary macro_server -p macro-server)
  require_test "$MACRO_SPACE_TEST_BIN" connect::https::tests::desktop::personal_space
else
  require_test "$MACRO_DESKTOP_TEST_BIN" architect_launch::tests::macro_server_reference
  require_test "$MACRO_DESKTOP_TEST_BIN" architect_library::storage_tests::publication_reads_only_the_exact_archived_pair_and_releases_the_lease
fi
home=$(mktemp -d)
cleanup() {
  # The WebKit document portal tears down its FUSE mount after D-Bus exits.
  # Do not walk a disconnected mount or any files served by the portal.
  local attempts=50
  while findmnt -rn --nocanonicalize --mountpoint "$home/doc" >/dev/null; do
    if (( attempts == 0 )); then
      echo "Desktop document portal is still mounted, keeping the temporary directory." >&2
      return 1
    fi
    attempts=$((attempts - 1))
    sleep 0.1
  done
  # Published snapshots leave read-only directories in the temporary space.
  # The disposable keyring can disappear while D-Bus shuts down.
  find "$home" -xdev -ignore_readdir_race -type d ! -writable -exec chmod u+w {} +
  rm -rf --one-file-system -- "$home"
}
trap cleanup EXIT
unset DISPLAY WAYLAND_DISPLAY GNOME_KEYRING_CONTROL DBUS_SESSION_BUS_ADDRESS
export HOME="$home" TMPDIR="$home" XDG_RUNTIME_DIR="$home" XDG_DATA_HOME="$home/data" XDG_CONFIG_HOME="$home/config" XDG_CACHE_HOME="$home/cache"
"${display[@]}" dbus-run-session -- bash -ec '
  printf %s disposable | gnome-keyring-daemon --unlock --components=secrets >/dev/null
  if [[ ${1:-} == --connect ]]; then
    shift
    exec timeout 240 bun --no-env-file dev/macro-server/system-test/connect-bench.ts "$HOME" --native "$@"
  fi
  if [[ ${1:-} == --accounts ]]; then
    exec timeout 420 bun --no-env-file services/macro-connect/test/account-check.ts "$2" --nginx "$3" --desktop "${@:4}"
  fi
  "$MACRO_DESKTOP_TEST_BIN" --exact architect_launch::tests::macro_server_reference \
    architect_library::storage_tests::publication_reads_only_the_exact_archived_pair_and_releases_the_lease
  exec bun test ./dev/macro-server/relay/desktop.test.tsx
' bash "$@"
