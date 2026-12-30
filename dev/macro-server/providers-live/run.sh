#!/bin/sh
# No network outside loopback unless --free-test-accounts is explicitly selected.
set -eu
[ "$(uname -s)" = Linux ] || { echo "Linux required" >&2; exit 1; }
case "$#:${1:-}" in
    1:--simulated)
        unset MACRO_FREE_TEST_PROVIDERS
        set -- launch::providers::simulated_week --exact
        ;;
    2:--free-test-accounts)
        MACRO_FREE_TEST_PROVIDERS=$(realpath -e -- "$2")
        export MACRO_FREE_TEST_PROVIDERS
        set -- launch::providers::live_week --exact --ignored
        ;;
    *)
        echo "Usage: $0 --simulated | --free-test-accounts FILE" >&2
        exit 64
        ;;
esac
cd "$(dirname "$0")/../../.."
export CARGO_PROFILE_TEST_DEBUG=0
output=$(cargo test --offline --locked --manifest-path src-tauri/Cargo.toml \
    -p macro-server --test deployment -- "$@" --format pretty) || {
    printf '%s\n' "$output" >&2
    exit 1
}
printf '%s\n' "$output"
# libtest also exits successfully when an exact filter no longer names a test.
printf '%s\n' "$output" | grep -Fqx "test $1 ... ok" || {
    echo "Expected exactly the provider test $1" >&2
    exit 1
}
