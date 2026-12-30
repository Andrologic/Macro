#!/bin/sh
# Opt-in bench of the MCP connections of a personal server. See README.md.
set -eu
[ "$(uname -s)" = Linux ] || { echo "Linux required" >&2; exit 1; }
case "$#:${1:-}" in
    1:--local | 1:--public) mode=$1 ;;
    *) echo "Usage: $0 --local | --public" >&2; exit 64 ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
unset MACRO_MCP_LIVE
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}" CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0

# An exact filter that no longer names a test also succeeds, so read the result.
check() {
    target=$1
    name=$2
    # shellcheck disable=SC2086 # The target is one or two options.
    output=$(cargo test --offline --locked --manifest-path "$root/src-tauri/Cargo.toml" \
        -p macro-server $target -- "$name" --exact --ignored --show-output --format pretty) || {
        printf '%s\n' "$output" >&2
        exit 1
    }
    printf '%s\n' "$output" | grep -Fqx "test $name ... ok" || {
        echo "Expected exactly the test $name" >&2
        exit 1
    }
    printf '%s\n' "$output" | grep '^https://' || true
    echo "ok: $name"
}

if [ "$mode" = --public ]; then
    echo "Contacting public services: catalogues, one documentation search and login metadata."
    check --lib connections::mcp::account::tests::the_login_of_real_services_is_understood
    check "--test mcp" the_catalogue_of_real_services_is_read_without_a_key
    check "--test deployment" launch::mcp::a_run_reads_real_public_documentation
    exit
fi

(cd "$here" && bun install --frozen-lockfile --ignore-scripts)
umask 077
folder=$(mktemp -d)
services=
finish() {
    [ -z "$services" ] || { kill "$services" 2>/dev/null || true; wait "$services" 2>/dev/null || true; }
    rm -rf -- "$folder"
}
trap finish EXIT
trap 'exit 130' INT TERM
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 \
    -subj /CN=macro-mcp-bench -addext basicConstraints=critical,CA:FALSE \
    -addext "subjectAltName=DNS:mcp.example.test,DNS:login.example.test" \
    -keyout "$folder/key.pem" -out "$folder/authority.pem" 2>"$folder/openssl.log" || {
    cat "$folder/openssl.log" >&2
    exit 1
}
node "$here/services.mjs" "$folder" >"$folder/services.log" 2>&1 &
services=$!
for _ in $(seq 150); do
    [ ! -e "$folder/port" ] || break
    kill -0 "$services" 2>/dev/null || break
    sleep 0.1
done
[ -e "$folder/port" ] || { cat "$folder/services.log" >&2; exit 1; }
export MACRO_MCP_LIVE="$folder"
# The first test leaves its tokens, inside the folder, to the last one.
check --lib connect::personal::tests::live::an_account_is_connected_renewed_and_ended_with_a_real_authority
check "--test deployment" launch::mcp::a_run_calls_the_reference_server
check "--test deployment" launch::mcp::a_run_presents_a_token_of_a_real_authority
