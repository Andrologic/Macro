#!/bin/bash
# With --in-place, restore on one reinstalled machine. See restore.md.
# Moves a personal space between two associated, disposable Ubuntu 24.04 virtual
# machines: backup, restoration, revocation of the source, then return to work.
# Local Connect or the test relay runs beside a synthetic model. See transfer.md.
# Needs KVM, Bun, the frontend dependencies and Cargo, not root. See
# dev/macro-server/relay/attestations.md.
set -euo pipefail
export LC_ALL=C

mode=test
machines=(source target)
if [ "${1:-}" = --in-place ]; then
    mode=in-place
    machines=(source)
    EARLY_S=${EARLY_S:-20}
    LATE_S=${LATE_S:-95}
    shift
elif [ "${1:-}" = --connect ]; then
    # The packaged client polls every ten seconds.
    mode=connect
    EARLY_S=${EARLY_S:-45}
    LATE_S=${LATE_S:-100}
    shift
fi
[ "$#" -eq 2 ] || { echo "usage: transfer.sh [--connect|--in-place] <package.deb> <noble-server-cloudimg-ARCH.img>" >&2; exit 64; }
package=$(realpath -- "$1") image=$(realpath -- "$2")
sources=$(dirname -- "$(realpath -- "$0")")
repository=$(realpath -- "$sources/../../..")
[ -w /dev/kvm ] || { echo "transfer.sh: /dev/kvm is not accessible" >&2; exit 1; }

work=$(mktemp -d "${TMPDIR:-/var/tmp}/t.XXXXXX")
declare -A pids=() ports=()
cleanup() {
    [ "${#pids[@]}" -eq 0 ] || { kill -KILL "${pids[@]}"; wait "${pids[@]}"; } 2>/dev/null || true
    GNUPGHOME=$work/gpg gpgconf --kill all 2>/dev/null || true
    if [ -n "${KEEP:-}" ]; then echo "Kept: $work"; else rm -rf -- "$work"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
fail() { echo "transfer.sh: $*" >&2; exit 1; }

mkdir "$work/input" "$work/relay"
# The library runs the steps in the machines, the program seals for the device.
(cd "$repository" && CARGO_PROFILE_TEST_DEBUG=0 cargo test --manifest-path src-tauri/Cargo.toml --offline --locked -j2 \
    -p macro-server --lib --bin macro-server --no-run --message-format=json) >"$work/cargo.json"
binary() {
    python3 -Ic 'import json, sys
for line in open(sys.argv[1]):
    item = json.loads(line)
    if item.get("executable") and item["target"]["kind"] == [sys.argv[2]]: print(item["executable"])' "$work/cargo.json" "$1"
}
strip -o "$work/steps" "$(binary lib)"
strip -o "$work/device" "$(binary bin)"
# The package must not contain the interactive test steps.
dpkg-deb --extract "$package" "$work/package"
marker=MACRO_SERVER_TRANSFER_SPACE
grep -q "$marker" "$work/steps" || fail "the marker of the steps has changed"
! grep -q "$marker" "$work/package/usr/lib/macro-server/macro-server" || fail "the package contains the steps"

if [ "$mode" != test ]; then
    touch "$work/input/connect"
else
    install -m 755 "$work/steps" "$work/input/steps"
fi
bash "$sources/sign-fixtures.sh" "$work" "$package"
rm -- "$work/input"/newer.* "$work/input/other.gpg"
cp -- "$sources/transfer-guest.sh" "$sources/../install.sh" "$work/input/"
(cd "$repository" && TMPDIR="$work" exec bun "$sources/transfer-relay.ts" "$work/relay" "$work/device" "$mode") >"$work/relay.log" 2>&1 &
pids[relay]=$!
for _ in $(seq 100); do [ ! -S "$work/relay/control.sock" ] || break; sleep 0.1; done
[ -S "$work/relay/control.sock" ] || { cat "$work/relay.log" >&2; fail "the relay did not start"; }
cp -- "$work/relay/relay.pem" "$work/relay/origin" "$work/input/"
if [ "$mode" = in-place ]; then
    cp -- "$work/relay/replacement.pub" "$sources/restore-guest.sh" "$work/input/"
fi
relay_port=$(sed 's/.*://' "$work/relay/origin") model_port=$(cat "$work/relay/model-port")

ssh-keygen -q -t ed25519 -N '' -f "$work/ssh"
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
*) fail "unsupported architecture" ;;
esac
options=(-i "$work/ssh" -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o "UserKnownHostsFile=$work/known"
    -o LogLevel=ERROR -o ConnectTimeout=2 -F /dev/null)
# remote MACHINE SSH-ARGUMENTS...
remote() { local machine=$1; shift; ssh "${options[@]}" -o "HostKeyAlias=macro-$machine" -p "${ports[$machine]}" ubuntu@127.0.0.1 "$@"; }
boot_id() { timeout --kill-after=1s 6s ssh "${options[@]}" -o "HostKeyAlias=macro-$1" -p "${ports[$1]}" ubuntu@127.0.0.1 cat /proc/sys/kernel/random/boot_id 2>/dev/null; }
boot() {
    local machine=$1
    mkdir "$work/seed-$machine"
    echo "instance-id: macro-$machine" >"$work/seed-$machine/meta-data"
    cat >"$work/seed-$machine/user-data" <<CLOUD
#cloud-config
hostname: macro-$machine
ssh_authorized_keys: ["$(cat "$work/ssh.pub")"]
package_update: true
package_upgrade: false
CLOUD
    xorriso -as mkisofs -quiet -V CIDATA -J -r -o "$work/$machine.iso" "$work/seed-$machine" 2>/dev/null
    qemu-img create -q -f qcow2 -F qcow2 -b "$image" "$work/$machine.qcow2" 8G
    # SSH only listens on the loopback of the host.
    "${emulator[@]}" -cpu host -smp 2 -m "${VM_RAM_MB:-3072}" \
        -drive "if=virtio,format=qcow2,file=$work/$machine.qcow2" \
        -drive "if=virtio,format=raw,readonly=on,file=$work/$machine.iso" \
        -netdev "user,id=net,hostfwd=tcp:127.0.0.1:${ports[$machine]}-:22" -device virtio-net-pci,netdev=net,romfile= \
        -display none -monitor none -serial "file:$work/$machine.log" &
    pids[$machine]=$!
}
# wait_boot MACHINE PREVIOUS: wait for SSH on another boot, then for the end of startup.
wait_boot() {
    local current
    for _ in $(seq 90); do
        kill -0 "${pids[$1]}" || fail "the virtual machine $1 stopped"
        if current=$(boot_id "$1") && [ "$current" != "$2" ]; then
            remote "$1" 'cloud-init status --wait >/dev/null; systemctl is-system-running --wait >/dev/null' || true
            # The dates of the relay come from the clock of the host.
            remote "$1" "sudo timedatectl set-ntp false; sudo date -s @$(date +%s.%N) >/dev/null"
            return
        fi
        sleep 1
    done
    fail "the virtual machine $1 did not start"
}
# tunnel MACHINE relay|model: the only way to the relay or to the model, at the same address.
tunnel() {
    local port=$relay_port
    [ "$2" = relay ] || port=$model_port
    ssh "${options[@]}" -o "HostKeyAlias=macro-$1" -o ExitOnForwardFailure=yes -N -p "${ports[$1]}" \
        -R "127.0.0.1:$port:127.0.0.1:$port" ubuntu@127.0.0.1 &
    pids[$1-$2]=$!
}
cut_tunnel() { kill "${pids[$1-$2]}"; wait "${pids[$1-$2]}" 2>/dev/null || true; unset "pids[$1-$2]"; }

failed=0
is() {
    if [ "$2" = "$3" ]; then echo "ok   $1: $3"; else echo "FAIL $1: expected '$2', got '$3'"; failed=1; fi
}
# Without one step, the next ones prove nothing.
must() { [ "$failed" = 0 ] || { cat "$work"/re{lay,sume}.log 2>/dev/null; exit 1; }; }
command() { curl --silent --show-error --max-time 70 --unix-socket "$work/relay/control.sock" http://relay/ --data-binary @-; }
do_() { printf '{"do":"%s"%s}' "$1" "${2:+,$2}" | command; }
phase() { echo "== $1: $2 (${SECONDS} s)"; remote "$1" sudo bash /opt/transfer/transfer-guest.sh "$2" || failed=1; }
# together MACHINE PHASE MACHINE PHASE: two independent phases at once.
together() {
    remote "$1" sudo bash /opt/transfer/transfer-guest.sh "$2" >"$work/first.out" 2>&1 & local first=$!
    remote "$3" sudo bash /opt/transfer/transfer-guest.sh "$4" >"$work/second.out" 2>&1 & local second=$!
    wait $first || failed=1
    wait $second || failed=1
    echo "== $1: $2 (${SECONDS} s)"; cat "$work/first.out"
    echo "== $3: $4"; cat "$work/second.out"
}
now() { date +%s%3N; }
wait_until() { local left=$(($1 - $(now))); [ $left -le 0 ] || sleep "$((left / 1000 + 1))"; }
calls() { do_ calls; }
# associate MACHINE: read the link from the standard input. It never enters argv or a log.
associate() {
    python3 -Ic 'import json, sys
print(json.dumps({"do": "associate", "machine": sys.argv[1], "fragment": sys.stdin.readline().strip().lstrip("@")}))' "$1" | command
}

start_resume() {
    # The packaged command retries on its own. Read its link directly from the pipe.
    mkfifo -m 600 "$work/offer"
    remote "$1" sudo bash /opt/transfer/transfer-guest.sh resume 2>"$work/resume.log" >"$work/offer" &
    resuming_pid=$!
    IFS= read -r -t 60 link <"$work/offer" || { cat "$work/resume.log" >&2; fail "no offer"; }
    is "new instance confirmed" '"confirmed"' "$(printf '%s\n' "${link#*#}" | associate target)"
    unset link
    must
}
finish_resume() {
    for _ in $(seq 450); do kill -0 "$resuming_pid" 2>/dev/null || break; sleep 0.1; done
    if kill -0 "$resuming_pid" 2>/dev/null || ! wait "$resuming_pid"; then
        cat "$work/resume.log" >&2
        fail "resume did not finish successfully"
    fi
}

ports[source]=$((20000 + RANDOM % 5000)) ports[target]=$((25000 + RANDOM % 5000))
for machine in "${machines[@]}"; do boot $machine; done
for machine in "${machines[@]}"; do
    wait_boot $machine none
    tar -C "$work/input" -cf - . | remote $machine 'sudo install -d -m 755 /opt/transfer && sudo tar -C /opt/transfer --no-same-owner -xf - && sudo chmod 755 /opt/transfer'
    tunnel $machine relay
    tunnel $machine model
done
echo "== association of the source (${SECONDS} s)"
remote source sudo bash /opt/transfer/transfer-guest.sh associate >"$work/link" &
linking=$!
if [ "$mode" != in-place ]; then
    is "two machines" different "$([ "$(remote source cat /etc/machine-id)" != "$(remote target cat /etc/machine-id)" ] && echo different || echo same)"
    phase target prepare
fi
wait $linking || failed=1
is "source confirmed" '"confirmed"' "$(associate source <"$work/link")"
rm -- "$work/link"
must
phase source associated
is "model of the source" '[[],["active"]]' "$(do_ connect '"machine":"source"')"
for report in early late; do
    is "$report report published" '["applied",1]' "$(do_ publish "\"machine\":\"source\",\"report\":\"$report\"")"
done
# Only the source may keep the first deadline, and only the target the second one.
early=$(($(now) + ${EARLY_S:-30} * 1000)) late=$(($(now) + ${LATE_S:-65} * 1000))
is "early deadline" '["applied",true]' "$(do_ schedule "\"report\":\"early\",\"at\":$early")"
is "late deadline" '["applied",true]' "$(do_ schedule "\"report\":\"late\",\"at\":$late")"
must

phase source backup
must
if [ "$mode" = in-place ]; then
    source "$sources/restore.sh"
    exit
fi
remote source sudo cat /opt/transfer/backup.tar >"$work/backup.tar"
remote target 'sudo tee /opt/transfer/backup.tar >/dev/null' <"$work/backup.tar"
phase target restore
must

echo "== new instance of the target (${SECONDS} s)"
if [ "$mode" = connect ]; then
    start_resume target
    waiting() {
        local before=$1
        for _ in $(seq 200); do
            if [ "$(waits)" -gt "$before" ]; then echo FORMER_SERVER_ACTIVE; return; fi
            sleep 0.1
        done
        echo "no new refusal"
    }
    waits() { grep -c FORMER_SERVER_ACTIVE "$work/resume.log" || true; }
    resume() { waiting "$(waits)"; }
else
    coproc RESUMING { remote target sudo bash /opt/transfer/transfer-guest.sh resume 2>"$work/resume.log"; }
    resuming_pid=$RESUMING_PID
    exec {answers}<&"${RESUMING[0]}" {requests}>&"${RESUMING[1]}"
    # The test harness prints other lines, never with this mark.
    answer() { local line; while read -r -t 60 -u "$answers" line; do case $line in @*) echo "${line#@}"; return ;; esac; done; echo "no answer"; }
    resume() { echo resume >&"$requests"; answer; }
    is "target confirmed" '"confirmed"' "$(answer | associate target)"
    is "association received" confirmed "$(answer)"
    must
fi
is "other machine, space, instance and key" true "$(do_ distinct)"
is "source active: hold kept" FORMER_SERVER_ACTIVE "$(resume)"

echo "== revocation that the source does not receive (${SECONDS} s)"
cut_tunnel source relay
is "source instance" '"revoked"' "$(do_ revoke)"
is "no confirmation of the source" false "$(do_ acknowledged)"
is "source revoked but silent: hold kept" FORMER_SERVER_ACTIVE "$(resume)"
phase source offline
is "ready before the early deadline" yes "$([ "$(now)" -lt "$early" ] && echo yes || echo no)"
is "no model request yet" '[0,0,0]' "$(calls)"
must
wait_until $((early + 12000))
is "early deadline: the source alone" '[2,0,0]' "$(calls)"
together source source-ran target held
is "hold kept after the deadline" FORMER_SERVER_ACTIVE "$(resume)"
must

tunnel source relay
phase source withdraw
is "confirmation received by the relay" true "$(do_ acknowledged)"
must
if [ "$mode" = connect ]; then
    finish_resume
else
    is "target back to work" Recorded "$(resume)"
    exec {requests}>&-
    wait "$resuming_pid" 2>/dev/null || true
fi
phase target resumed
is "connection to authorize again" '[["reauth_required"],["active"]]' "$(do_ connect '"machine":"target"')"
is "late report approved again" '["applied",2]' "$(do_ publish '"machine":"target","report":"late"')"
is "late deadline kept" "$late" "$(do_ planned '"machine":"target","report":"late"')"
is "ready before the late deadline" yes "$([ "$(now)" -lt "$late" ] && echo yes || echo no)"
is "nothing started by the return" '[2,0,0]' "$(calls)"
must
wait_until $((late + 12000))
is "late deadline: the target alone" '[2,2,0]' "$(calls)"
together source withdrawn target target-ran

echo "== restart of both machines (${SECONDS} s)"
declare -A before=()
for machine in source target; do
    before[$machine]=$(boot_id $machine)
    for name in relay model; do cut_tunnel $machine $name; done
    remote $machine sudo systemctl reboot || true
done
for machine in source target; do
    wait_boot $machine "${before[$machine]}"
    tunnel $machine relay
    tunnel $machine model
done
together source withdrawn target target-ran
# Longer than two passes of the planner.
sleep 12
is "nothing started again" '[2,2,0]' "$(calls)"
[ "$failed" = 0 ] && echo "Transfer between two associated machines passed (${SECONDS} s)." || { echo "Some checks failed." >&2; exit 1; }
