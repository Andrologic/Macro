#!/bin/bash
# Serves a space under the packaged systemd units, in a disposable Ubuntu 24.04
# virtual machine. The test binary only drives the synthetic device and offline
# configuration. Needs KVM, Bun, the frontend dependencies
# and Cargo, not root. See docs/macro-server/connect.md.
set -euo pipefail
export LC_ALL=C

usage() {
    echo "usage: [ONLY=service|reports|resilience|connect] service.sh <package.deb> <noble-server-cloudimg-ARCH.img> [<newer.deb>]" >&2
    echo "       service.sh --distribution <signed-directory> <fingerprint> <noble-server-cloudimg-ARCH.img>" >&2
    exit 64
}
sources=$(dirname -- "$(realpath -- "$0")")
only=${ONLY:-}
[ "${REPORTS_ONLY:-0}" != 1 ] || only=reports
case $only in '' | service | reports | resilience | connect) ;; *) usage ;; esac
if [ "${1:-}" = --distribution ]; then
    [ "$#" -eq 4 ] && [ -z "$only" ] || usage
    only=distribution
    distribution=$(realpath -- "$2") fingerprint=$3
    bun "$sources/../distribution.mjs" check --fingerprint "$fingerprint" "$distribution"
    set -- "$distribution"/macro-server_*_"$(dpkg --print-architecture)".deb "$4"
else
    [ "$#" -eq 2 ] || [ "$#" -eq 3 ] || usage
fi
package=$(realpath -- "$1") image=$(realpath -- "$2")
# Program of the updates. Without it, they install the same one under a later version.
newer=$(realpath -- "${3:-$1}")
repository=$(realpath -- "$sources/../../..")
[ -w /dev/kvm ] || { echo "service.sh: /dev/kvm is not accessible" >&2; exit 1; }

work=$(mktemp -d "${TMPDIR:-/var/tmp}/macro-service-vm.XXXXXX")
vm=''
cleanup() {
    GNUPGHOME=$work/gpg gpgconf --kill all 2>/dev/null || true
    [ -z "$vm" ] || kill -KILL "$vm" 2>/dev/null || true
    if [ -n "${KEEP:-}" ]; then echo "Kept: $work"; else rm -rf -- "$work"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkdir "$work/input" "$work/seed"
# The debug information would only slow the copy.
recipe=$(cd "$repository" && CARGO_PROFILE_TEST_DEBUG=0 cargo test --manifest-path src-tauri/Cargo.toml --offline --locked -j"${CARGO_BUILD_JOBS:-4}" \
    -p macro-server --bin macro-server --no-run --message-format=json |
    python3 -Ic 'import json, sys
for line in sys.stdin:
    item = json.loads(line)
    if item.get("executable") and item["target"]["name"] == "macro-server": print(item["executable"])')
[ -x "$recipe" ] || { echo "service.sh: no recipe binary" >&2; exit 1; }

# The package must not contain what makes the recipe work.
marker=MACRO_SERVER_RECIPE_SPACE
grep -q "$marker" "$recipe" || { echo "service.sh: the marker of the recipe has changed" >&2; exit 1; }
for deb in "$package" "$newer"; do
    rm -rf -- "$work/package"
    dpkg-deb --extract "$deb" "$work/package"
    if grep -q "$marker" "$work/package/usr/lib/macro-server/macro-server"; then
        echo "service.sh: the package contains the recipe" >&2
        exit 1
    fi
done
dependencies=$(cd "$repository" && cargo tree --manifest-path src-tauri/Cargo.toml --offline --locked -p macro-server -e normal,build --prefix none)
grep -q '^ring ' <<<"$dependencies" || { echo "service.sh: unreadable dependencies" >&2; exit 1; }
if grep '^aws-lc' <<<"$dependencies"; then
    echo "service.sh: the package links the HPKE library of the tests" >&2
    exit 1
fi

strip -o "$work/input/recipe" "$recipe"
chmod 755 "$work/input" "$work/input/recipe"
cp -- "$sources/service-guest.sh" "$work/input/"
if [ "$only" = distribution ]; then
    mkdir "$work/input/download"
    cp -- "$distribution"/{install.sh,SHA256SUMS,macro-server.gpg,*.deb,*.sig} "$work/input/download/"
    cp -- "$work/input/download/install.sh" "$work/input/"
    printf '%s\n' "$fingerprint" >"$work/input/trusted.fpr"
    printf '%040d\n' 0 >"$work/input/other.fpr"
else
    bash "$sources/sign-fixtures.sh" "$work" "$package" "$newer"
    cp -- "$sources/../install.sh" "$work/input/"
fi
# Bun resolves import.meta.url relative to the bundle. Keep the v2 schemas
# beside it, v1 at ../../v1 and accounts.ts at depth three from the input root
# so ../../../contracts resolves inside the VM recipe.
contracts=$repository/contracts/macro-pilot
mkdir -p "$work/input/bench/v1" "$work/input/bench/v2/macro-server"
cp -- "$contracts/v1/common.schema.json" "$work/input/bench/v1/"
cp -- "$contracts"/v2/macro-server/schema*.json "$work/input/bench/v2/macro-server/"
for name in service-relay connect-bench; do
    (cd "$repository" && bun build --target=bun --outfile "$work/input/bench/v2/macro-server/$name.js" "$sources/$name.ts" >/dev/null)
done
# The machine `connect` runs the real service from its sources, without the relay of the tests.
if ! grep -q 'class TestRelay' "$work/input/bench/v2/macro-server/service-relay.js" ||
    grep -q 'class TestRelay' "$work/input/bench/v2/macro-server/connect-bench.js"; then
    echo "service.sh: the bench of the real service contains the relay of the tests" >&2
    exit 1
fi
(cd "$repository" && cp -r --parents services/macro-connect/src contracts/macro-pilot/v1 \
    contracts/macro-pilot/v2/strict-json.mjs contracts/macro-pilot/v2/macro-server/{rules.mjs,validate.mjs,schema.json,schema-set.json} \
    node_modules/{ajv,ajv-formats,fast-deep-equal,fast-uri,json-schema-traverse,require-from-string,@noble/hashes} "$work/input/")
cp -- "$(cd "$repository" && bun -e 'console.log(process.execPath)')" "$work/input/bun"

# Fail before boot if a bundled schema loader cannot find its inputs.
(cd "$work/input" && ./bun --no-env-file bench/v2/macro-server/connect-bench.js --check-schemas)

ssh-keygen -q -t ed25519 -N '' -f "$work/ssh"
echo 'instance-id: macro-service' >"$work/seed/meta-data"
cat >"$work/seed/user-data" <<CLOUD
#cloud-config
hostname: macro-service
ssh_authorized_keys: ["$(cat "$work/ssh.pub")"]
package_update: true
package_upgrade: false
CLOUD
xorriso -as mkisofs -quiet -V CIDATA -J -r -o "$work/seed.iso" "$work/seed" 2>/dev/null

case $(uname -m) in
aarch64)
    # One kind of core only: KVM cannot move a virtual CPU between different ones.
    midr=/sys/devices/system/cpu/cpu%d/regs/identification/midr_el1
    kind=$(cat "$(printf "$midr" 0)")
    cores=$(for n in $(seq 0 $(($(nproc --all) - 1))); do
        [ "$(cat "$(printf "$midr" "$n")")" != "$kind" ] || echo "$n"
    done | paste -sd, | cut -d, -f1-4)
    emulator=(taskset -c "$cores" nice qemu-system-aarch64 -machine virt,accel=kvm,gic-version=host
        -bios /usr/share/qemu-efi-aarch64/QEMU_EFI.fd)
    ;;
x86_64) emulator=(nice qemu-system-x86_64 -machine q35,accel=kvm) ;;
*) echo "service.sh: unsupported architecture" >&2; exit 1 ;;
esac
# boot NAME: start a fresh machine, in place of the previous one.
boot() {
    machine=$1
    if [ -n "$vm" ]; then
        kill -KILL "$vm" 2>/dev/null || true
        wait "$vm" 2>/dev/null || true
        [ -n "${KEEP:-}" ] || rm -f -- "$work"/*.qcow2
    fi
    rm -f -- "$work/known"
    qemu-img create -q -f qcow2 -F qcow2 -b "$image" "$work/$1.qcow2" 8G
    port=$((20000 + RANDOM % 10000))
    # SSH only listens on the loopback of the host.
    "${emulator[@]}" -cpu host -smp 2 -m "${VM_RAM_MB:-3072}" \
        -drive "if=virtio,format=qcow2,file=$work/$1.qcow2" \
        -drive "if=virtio,format=raw,readonly=on,file=$work/seed.iso" \
        -netdev "user,id=net,hostfwd=tcp:127.0.0.1:$port-:22" -device virtio-net-pci,netdev=net,romfile= \
        -display none -monitor none -serial "file:$work/$1.log" &
    vm=$!
    wait_boot none 'cloud-init status --wait >/dev/null'
    tar -C "$work/input" -cf - . | guest 'sudo install -d -m 755 /opt/macro-recipe && sudo tar -C /opt/macro-recipe --no-same-owner -xf -'
}

options=(-i "$work/ssh" -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o "UserKnownHostsFile=$work/known"
    -o LogLevel=ERROR -o ConnectTimeout=2 -F /dev/null)
guest() { ssh "${options[@]}" -p "$port" ubuntu@127.0.0.1 "$@"; }
boot_id() {
    timeout --kill-after=1s 6s ssh "${options[@]}" -p "$port" ubuntu@127.0.0.1 \
        cat /proc/sys/kernel/random/boot_id 2>/dev/null
}
# wait_boot PREVIOUS COMMAND: wait for SSH on another boot, then for this command.
wait_boot() {
    for _ in $(seq 90); do
        kill -0 "$vm" || { echo "service.sh: the virtual machine stopped" >&2; exit 1; }
        current=$(boot_id) && [ "$current" != "$1" ] && {
            guest "$2" || true
            return
        }
        sleep 1
    done
    echo "service.sh: the virtual machine did not start" >&2
    exit 1
}
failed=0
phase() { echo "== $1 (${SECONDS} s)"; guest sudo bash /opt/macro-recipe/service-guest.sh "$1" "$machine" || failed=1; }

phases() {
    for name in "$@"; do
        phase "$name"
        # Without an association, nothing else can run. Later failures are all shown.
        case $name in install | associate) [ "$failed" = 0 ] || exit 1 ;; esac
    done
}

selected() { [ -z "$only" ] || [ "$only" = "$1" ]; }
if [ "$only" = distribution ]; then
    boot distribution
    phases install
    relay=$(guest sudo cat /opt/macro-recipe/origin)
    [[ $relay =~ ^https://127\.0\.0\.1:[0-9]+$ ]] || exit 1
    # Generate the user command against the exact directory served inside the VM.
    bun "$sources/../distribution.mjs" command --from https://127.0.0.1:8444 \
        --fingerprint "$fingerprint" --relay "$relay" --retention-days 30 "$work/input/download" >"$work/command.sh"
    sh -n "$work/command.sh"
    guest 'sudo install -m 644 /dev/stdin /opt/macro-recipe/command.sh' <"$work/command.sh"
    phases associate connect
fi
if selected service; then
    boot service
    phases install associate exchange stop configure recover
    before=$(boot_id)
    guest sudo systemctl reboot || true
    wait_boot "$before" 'systemctl is-system-running --wait'
    phase reboot
fi
# Other machines: the phases above compare the exact provider settings of theirs.
for name in reports resilience connect; do
    selected "$name" || continue
    machines_failed=$failed failed=0
    boot "$name"
    phases install associate "$name"
    [ "$machines_failed" = 0 ] || failed=1
done
[ "$failed" = 0 ] && echo "All phases passed (${SECONDS} s)." || { echo "Some checks failed." >&2; exit 1; }
