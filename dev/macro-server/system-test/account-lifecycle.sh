#!/bin/bash
# Test account loss and recovery only in an offline, disposable Ubuntu guest.
# No production credentials, host installation, port forwarding or VM login.
set -euo pipefail
export LC_ALL=C
umask 077

fail() { echo "account-lifecycle: $*" >&2; exit 1; }
if (( $# != 8 )); then
    echo "usage: account-lifecycle.sh ACCOUNTS NGINX BUBBLEWRAP.deb DISTRIBUTION FINGERPRINT MANIFEST_SHA256 IMAGE IMAGE_SHA256" >&2
    exit 64
fi
(( EUID != 0 )) || fail "Run as a regular KVM user"
[[ -w /dev/kvm ]] || fail "No KVM access"
accounts=$(realpath -e -- "$1")
nginx=$(realpath -e -- "$2")
bubblewrap=$(realpath -e -- "$3")
dist=$(realpath -e -- "$4")
image=$(realpath -e -- "$7")
sources=$(dirname -- "$(realpath -- "$0")")
cd "$sources/../../.."
[[ -f $accounts/.next/BUILD_ID && -f $accounts/ops/pilot-server.mjs ]] || fail "Expected a clean built copy of the account service"
[[ -x $nginx && -f $nginx ]] || fail "Expected the nginx executable"
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 24 && minor >= 14 ? 0 : 1)' ||
    fail "Use Node 24.14 or later in the 24 series"
[[ $(dpkg-deb -f "$bubblewrap" Package) == bubblewrap && $(dpkg-deb -f "$bubblewrap" Architecture) == "$(dpkg --print-architecture)" ]] ||
    fail "Expected the native bubblewrap package"
dpkg --compare-versions "$(dpkg-deb -f "$bubblewrap" Version)" ge 0.9.0 || fail "Need bubblewrap 0.9.0 or later"
image_digest=$8
verify_image() { [[ $image_digest =~ ^[0-9a-f]{64}$ && $(sha256sum <"$image") == "$image_digest  -" ]] || fail "Unexpected image digest"; }
verify_image
work=$(mktemp -d "${TMPDIR:-/var/tmp}/macro-account-vm.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
seed=$work/seed
mkdir "$seed"
cp -r -- "$dist" "$seed/distribution"
[[ $6 =~ ^[0-9a-f]{64}$ && $(sha256sum <"$seed/distribution/SHA256SUMS") == "$6  -" ]] || fail "Unexpected signed manifest"
bun --no-env-file dev/macro-server/distribution.mjs check --fingerprint "$5" "$seed/distribution"
printf '%s\n' "$5" >"$seed/fingerprint"
printf '%s\n' "$6" >"$seed/manifest"
cp -- "$bubblewrap" "$seed/bubblewrap.deb"
cp -- "$sources/account-guest.sh" "$seed/"
mkdir "$work/bin"
cp -- "$(node -p process.execPath)" "$work/bin/node"
cp -- "$(bun --no-env-file -e 'console.log(process.execPath)')" "$work/bin/bun"
cp -- "$nginx" "$work/bin/nginx"
tar -I 'gzip -1' -cf "$seed/run.tar.gz" -C "$work/bin" node bun nginx
# Use a clean build for this purpose only. Never copy a home, .git, or service state.
tar -I 'gzip -1' -cf "$seed/accounts.tar.gz" -C "$accounts" --exclude='.env*' --exclude=.next/cache \
    .next node_modules ops/pilot-server.mjs ops/nginx/pilot.conf.example package.json next.config.ts src tsconfig.json vendor
git ls-files -z -- src contracts | tar -I 'gzip -1' -cf "$seed/app.tar.gz" --null -T - \
    services/macro-connect/{ops,src} services/macro-connect/test/{account-client.ts,account-github.mjs,account-lifecycle.ts,desktop.ts} \
    dev/macro-server/relay/hpke.ts tsconfig.json package.json \
    node_modules/{ajv,ajv-formats,fast-deep-equal,fast-uri,json-schema-traverse,require-from-string,@noble/hashes,@tauri-apps/api,i18next}
(cd "$seed"; sha256sum ./*.tar.gz distribution/* fingerprint manifest bubblewrap.deb account-guest.sh >payload.sha256)
cat >"$seed/user-data" <<'GUEST'
#cloud-config
hostname: macro-accounts-qa
manage_etc_hosts: true
package_update: false
package_upgrade: false
ssh_pwauth: false
runcmd:
  - |
    set -e
    mkdir /mnt/rehearsal
    mount -o ro /dev/disk/by-label/CIDATA /mnt/rehearsal
    /bin/bash /mnt/rehearsal/account-guest.sh
GUEST
echo 'instance-id: macro-accounts-qa' >"$seed/meta-data"
# The guest has no NIC. Do not spend the networkd boot timeout waiting for
# a required default interface from the cloud image.
cat >"$seed/network-config" <<'GUEST'
version: 2
ethernets:
  offline:
    match:
      name: "en*"
    dhcp4: false
    dhcp6: false
    optional: true
GUEST
xorriso -as mkisofs -quiet -V CIDATA -J -r -o "$work/seed.iso" "$seed"
qemu-img create -q -f qcow2 -F qcow2 -b "$image" "$work/guest.qcow2" 8G
case $(uname -m) in
aarch64)
    # KVM requires matching core types on a heterogeneous machine.
    midr() { cat "/sys/devices/system/cpu/cpu$1/regs/identification/midr_el1"; }
    kind=$(midr 0)
    cores=$(for n in $(seq 0 $(($(nproc --all) - 1))); do
        [[ $(midr "$n") != "$kind" ]] || echo "$n"
    done | paste -sd, | cut -d, -f1-4)
    emulator=(taskset -c "$cores" nice qemu-system-aarch64 -machine 'virt,accel=kvm,gic-version=host'
        -bios /usr/share/qemu-efi-aarch64/QEMU_EFI.fd)
    ;;
x86_64) emulator=(nice qemu-system-x86_64 -machine 'q35,accel=kvm') ;;
*) fail "Unsupported architecture" ;;
esac
echo "Waiting for the offline account exercise on $(uname -m)"
rc=0
timeout --kill-after=10 900 "${emulator[@]}" -cpu host -smp 2 -m 3584 -nic none -display none -monitor none \
    -drive "if=virtio,format=qcow2,file=$work/guest.qcow2" -drive "if=virtio,format=raw,readonly=on,file=$work/seed.iso" \
    -serial "file:$work/console" || rc=$?
verify_image
# The guest console itself is private, including on failure.
sed -nE 's/^.*MACRO_ACCOUNT_TEST (.*)\r?$/\1/p' "$work/console" | tr -d '\r' >"$work/status"
cat "$work/status"
if (( rc != 0 )) || [[ $(tail -1 "$work/status") != complete ]]; then
    fail "The VM did not finish its checks"
fi
