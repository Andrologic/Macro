#!/bin/bash
# Installs a real package in a disposable Ubuntu 24.04 ARM64 or x86-64 virtual machine.
# Needs KVM, not root. See docs/macro-server/installation.md.
set -euo pipefail
export LC_ALL=C

recovery=false
if [ "${1:-}" = --recovery ]; then recovery=true; shift; fi
[ "$#" -eq 2 ] || { echo "usage: run.sh [--recovery] <package.deb> <noble-server-cloudimg-ARCH.img>" >&2; exit 64; }
package=$(realpath -- "$1") image=$(realpath -- "$2")
sources=$(dirname -- "$(realpath -- "$0")")
[ -w /dev/kvm ] || { echo "run.sh: /dev/kvm is not accessible" >&2; exit 1; }

work=$(mktemp -d "${TMPDIR:-/var/tmp}/macro-q4-vm.XXXXXX")
vm=''
cleanup() {
    [ -z "$vm" ] || kill -KILL "$vm" 2>/dev/null || true
    GNUPGHOME=$work/gpg gpgconf --kill all 2>/dev/null || true
    if [ -n "${KEEP:-}" ]; then echo "Kept: $work"; else rm -rf -- "$work"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Throwaway keys: one signs the package, the other must be refused.
mkdir -m 700 "$work/gpg" "$work/input"
export GNUPGHOME=$work/gpg
for name in trusted other; do
    gpg --batch --quiet --passphrase '' --quick-generate-key "$name" ed25519 sign 1d 2>/dev/null
    gpg --batch --quiet --output "$work/input/$name.gpg" --export "=$name"
done
cp -- "$package" "$work/input/server.deb"
# The same content under a later version, for the updates.
dpkg-deb --raw-extract "$package" "$work/newer"
sed -i 's/^Version: .*/&+q4/' "$work/newer/DEBIAN/control"
dpkg-deb --root-owner-group -Zgzip --build "$work/newer" "$work/input/newer.deb" >/dev/null
for name in server newer; do
    gpg --batch --quiet --local-user '=trusted' --output "$work/input/$name.sig" --detach-sign "$work/input/$name.deb"
done
cp -- "$sources/../package/guest-network-check.sh" "$sources/../install.sh" "$sources/guest.sh" "$sources/witness.py" "$sources/ask.py" "$work/input/"

ssh-keygen -q -t ed25519 -N '' -f "$work/ssh"
mkdir "$work/seed"
echo 'instance-id: macro-q4' >"$work/seed/meta-data"
cat >"$work/seed/user-data" <<CLOUD
#cloud-config
hostname: macro-q4
ssh_authorized_keys: ["$(cat "$work/ssh.pub")"]
package_update: true
package_upgrade: false
CLOUD
xorriso -as mkisofs -quiet -V CIDATA -J -r -o "$work/seed.iso" "$work/seed" 2>/dev/null
qemu-img create -q -f qcow2 -F qcow2 -b "$image" "$work/disk.qcow2" 8G

port=$((20000 + RANDOM % 10000))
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
*) echo "run.sh: unsupported architecture" >&2; exit 1 ;;
esac

boot() {
    # SSH only listens on the loopback of the host.
    "${emulator[@]}" -cpu host -smp 2 -m "${VM_RAM_MB:-3072}" \
        -drive "if=virtio,format=qcow2,file=$work/disk.qcow2" \
        -drive "if=virtio,format=raw,readonly=on,file=$work/seed.iso" \
        -netdev "user,id=net,hostfwd=tcp:127.0.0.1:$port-:22" -device virtio-net-pci,netdev=net,romfile= \
        -display none -monitor none -serial "file:$work/serial-$1.log" &
    vm=$!
}
options=(-i "$work/ssh" -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o "UserKnownHostsFile=$work/known"
    -o LogLevel=ERROR -o ConnectTimeout=2 -F /dev/null)
guest() { ssh "${options[@]}" -p "$port" ubuntu@127.0.0.1 "$@"; }
# SSH can connect just before reboot and never receive the command's output.
# Bound this read as well as the connection, so wait_boot can retry.
boot_id() {
    timeout --kill-after=1s 6s ssh "${options[@]}" -p "$port" ubuntu@127.0.0.1 \
        cat /proc/sys/kernel/random/boot_id 2>/dev/null
}
# wait_boot PREVIOUS: wait for SSH on another boot, then for the end of startup.
wait_boot() {
    for _ in $(seq 90); do
        kill -0 "$vm" || { echo "run.sh: the virtual machine stopped" >&2; exit 1; }
        current=$(boot_id) && [ "$current" != "$1" ] && {
            guest 'cloud-init status --wait >/dev/null; systemctl is-system-running --wait' || true
            return
        }
        sleep 1
    done
    echo "run.sh: the virtual machine did not start" >&2
    exit 1
}
failed=0
phase() { echo "== $1 (${SECONDS} s)"; guest sudo bash /opt/q4/guest.sh "$1" || failed=1; }

fresh_boot() {
    boot "$1"
    wait_boot none
    scp -q "${options[@]}" -P "$port" "$work"/input/* ubuntu@127.0.0.1:/tmp/
    guest 'sudo mkdir /opt/q4 && cd /tmp && sudo install -m 755 -t /opt/q4 install.sh guest-network-check.sh guest.sh witness.py ask.py server.deb server.sig newer.deb newer.sig trusted.gpg other.gpg'
}
fresh_boot 1
phase install
if "$recovery"; then
    phase backup
    [ "$failed" = 0 ] || exit 1
    guest 'sudo cat /opt/q4/backup.tar' >"$work/backup.tar"
    source_machine=$(guest cat /etc/machine-id)
    source_space=$(guest sudo cat /opt/q4/spaces)
    guest sudo systemctl poweroff || true
    wait "$vm"
    vm=''
    mv "$work/disk.qcow2" "$work/source.qcow2"
    qemu-img create -q -f qcow2 -F qcow2 -b "$image" "$work/disk.qcow2" 8G
    options+=(-o HostKeyAlias=macro-q4-target)
    fresh_boot target
    [ "$source_machine" != "$(guest cat /etc/machine-id)" ] || exit 1
    guest 'sudo tee /opt/q4/backup.tar >/dev/null' <"$work/backup.tar"
    phase restore
    [ "$source_space" != "$(guest sudo cat /opt/q4/spaces)" ] || exit 1
    [ "$failed" = 0 ] || exit 1
    before=$(boot_id)
    guest sudo systemctl reboot || true
    wait_boot "$before"
    phase restored
    [ "$failed" = 0 ] || exit 1
    echo "Recovery between two machines passed (${SECONDS} s)."
    exit 0
fi
phase isolation
phase service

before=$(boot_id)
guest sudo systemctl reboot || true
wait_boot "$before"
phase reboot

# Power cut: the machine gets no chance to stop its services.
power_cut() {
    before=$(boot_id)
    kill -KILL "$vm"; wait "$vm" 2>/dev/null || true
    boot "$1"
    wait_boot "$before"
}
power_cut 2
phase power-cut
phase update
power_cut 3
phase update-cut
phase removal
[ "$failed" = 0 ] && echo "All phases passed (${SECONDS} s)." || { echo "Some checks failed." >&2; exit 1; }
