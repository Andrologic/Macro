#!/bin/bash
# Checks of run.sh, executed as root inside the disposable virtual machine only.
set -u
export LC_ALL=C
cd /opt/q4 || exit 1
state=/var/lib/macro-server
server=/usr/lib/macro-server/macro-server
dropin=/etc/systemd/system/macro-server@.service.d
failed=0

# is NAME EXPECTED ACTUAL
is() {
    if [ "$2" = "$3" ]; then echo "ok   $1: $3"; else echo "FAIL $1: expected '$2', got '$3'"; failed=1; fi
}
code() { "$@" >/opt/q4/last.log 2>&1; echo $?; }
prop() { systemctl show --property="$2" --value "macro-server@$1.service"; }
as() { local account=ms-$1; shift; setpriv --reuid "$account" --regid "$account" --clear-groups -- "$@"; }
access() { if as "$@" >/dev/null 2>&1; then echo allowed; else echo denied; fi; }
serve() { as "$1" "$server" space --space-id "$2" --root "$state/spaces/$2"; }
witness() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$state/spaces/$1/logs/witness.json" "$2" 2>/dev/null; }
install_package() { sh install.sh --package "${1:-server.deb}" --signature server.sig --keyring "${2:-trusted.gpg}"; }
fingerprint() { sha256sum "$state/keys/$1.cred" "$state/policy/$1.json" "$state/host/owner-space" | sha256sum | cut -c1-16; }
# wait_for SECONDS COMMAND...
wait_for() { local n=$1; shift; for _ in $(seq "$n"); do "$@" && return; sleep 1; done; return 1; }
use_witness() {
    mkdir -p "$dropin"
    printf '[Service]\nBindReadOnlyPaths=/opt/q4/witness.py:%s\n' "$server" >"$dropin/witness.conf"
    systemctl daemon-reload
}
use_server() { rm -rf "$dropin"; systemctl daemon-reload; }
# real_start ID CODE: start the unit with the packaged server and read its status.
real_start() {
    systemctl reset-failed "macro-server@$1.service" 2>/dev/null
    systemctl start "macro-server@$1.service" 2>/dev/null
    is "unit status" "$2" "$(prop "$1" ExecMainStatus)"
    is "automatic restarts" 0 "$(prop "$1" NRestarts)"
}
[ ! -e spaces ] || read -r a b <spaces

case $1 in
install)
    . /etc/os-release; echo "$PRETTY_NAME, $(uname -rm), $(systemctl --version | head -n1), $(systemd-detect-virt)"
    is "user namespaces restricted by AppArmor" 1 "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)"
    cp server.deb altered.deb; printf x >>altered.deb
    is "altered package" 1 "$(code install_package altered.deb)"
    is "other key" 1 "$(code install_package server.deb other.gpg)"
    is "nothing installed" "absent absent" "$(dpkg -s macro-server >/dev/null 2>&1 && echo present || echo absent) $([ -e $state ] && echo present || echo absent)"
    is "installation" 69 "$(code install_package)"; sed 's/^/     | /' last.log | tail -n 5
    is "package" "install ok installed" "$(dpkg-query -W -f '${Status}' macro-server)"
    read -r _ a <$state/host/owner-space
    is "unit enabled" disabled "$(systemctl is-enabled "macro-server@$a.service")"
    is "unit status" 69 "$(prop "$a" ExecMainStatus)"
    is "automatic restarts" 0 "$(prop "$a" NRestarts)"
    is "server opened the storage" 1 "$(journalctl -u "macro-server@$a.service" -o cat | grep -c "storage of space $a is valid")"
    is "profile loaded" 1 "$(grep -c '^macro-server ' /sys/kernel/security/apparmor/profiles)"
    before=$(fingerprint "$a")
    is "second installation" 69 "$(code install_package)"
    is "same identifier, key and policy" "$before" "$(fingerprint "$a")"
    echo "$a" >spaces
    ;;
isolation)
    # Setup only creates the owner's space. Reuse its code for a second one.
    sed 's/fail "spaces exist, but .*/true/' /usr/sbin/macro-server-setup >setup-second
    mv $state/host/owner-space owner-a
    is "second space" 0 "$(code sh setup-second prepare)"
    read -r _ b <$state/host/owner-space
    mv $state/host/owner-space owner-b; cp -p owner-a $state/host/owner-space
    echo "$a $b" >spaces
    real_start "$b" 69
    is "UIDs" "70000 70001" "$(id -u "ms-$a") $(id -u "ms-$b")"
    for id in "$a" "$b"; do
        uid=$(id -u "ms-$id")
        is "root of $uid" "$uid:$uid 700" "$(stat -c '%u:%g %a' $state/spaces/$id)"
        is "foreign files in $uid" "" "$(find $state/spaces/$id ! -user "$uid" -o ! -group "$uid")"
        is "open modes in $uid" "" "$(find $state/spaces/$id -perm /077)"
        is "key and policy of $uid" "0:0 600 0:$uid 640" "$(stat -c '%u:%g %a' $state/keys/$id.cred $state/policy/$id.json | paste -sd' ')"
    done
    for pair in "$a $b" "$b $a"; do
        read -r me other <<<"$pair"; echo "-- as $(id -u "ms-$me")"
        is "own database" allowed "$(access "$me" cat $state/spaces/$me/data/macro.db)"
        is "own policy" allowed "$(access "$me" cat $state/policy/$me.json)"
        is "change own policy" denied "$(access "$me" sh -c "echo >>$state/policy/$me.json")"
        is "own encrypted key" denied "$(access "$me" cat $state/keys/$me.cred)"
        is "other encrypted key" denied "$(access "$me" cat $state/keys/$other.cred)"
        is "other root" denied "$(access "$me" ls $state/spaces/$other)"
        is "other database" denied "$(access "$me" cat $state/spaces/$other/data/macro.db)"
        is "write in other root" denied "$(access "$me" touch $state/spaces/$other/data/probe)"
        is "other policy" denied "$(access "$me" cat $state/policy/$other.json)"
        is "list spaces" denied "$(access "$me" ls $state/spaces)"
        is "host directory" denied "$(access "$me" ls $state/host)"
        is "server on other space" 78 "$(code serve "$me" "$other")"
    done
    ;;
service)
    echo "-- real server, lock held by another process of the account"
    # Not through `as`: $! must be the holder itself, not a shell around it.
    setpriv --reuid "ms-$a" --regid "ms-$a" --clear-groups -- \
        flock --exclusive --no-fork $state/spaces/$a/space.lock sleep 300 & holder=$!
    sleep 1
    real_start "$a" 73
    real_start "$b" 69
    kill -KILL $holder; wait $holder 2>/dev/null
    echo "-- lock released by SIGKILL"
    real_start "$a" 69

    echo "-- witness"
    use_witness
    systemctl reset-failed 'macro-server@*'
    is "setup start" 0 "$(code macro-server-setup start)"
    is "unit" "active enabled" "$(systemctl is-active "macro-server@$a") $(systemctl is-enabled "macro-server@$a" 2>/dev/null)"
    systemctl start "macro-server@$b"
    is "second unit" active "$(systemctl is-active "macro-server@$b")"
    for id in "$a" "$b"; do
        is "UID" "$(id -u "ms-$id")" "$(witness "$id" uid)"
        for expected in key=32 home=True "profile=macro-server (unconfined)" nnp=1 capabilities=0000000000000000 cgroup=host \
            bwrap=0 writeOwn=allowed "writeEtc=Read-only file system" "writeState=Read-only file system" \
            "listHome=Permission denied" "others=['Permission denied']"; do
            is "${expected%%=*}" "${expected#*=}" "$(witness "$id" "${expected%%=*}")"
        done
    done
    is "Bubblewrap without the profile" 1 "$(code as "$a" bwrap --unshare-all --ro-bind / / true)"; sed 's/^/     | /' last.log
    group=/sys/fs/cgroup$(prop "$a" ControlGroup)
    memory=$(awk '/^MemTotal/ { print $2 * 1024 }' /proc/meminfo)
    is "memory limit, % of the machine" 75 "$((($(cat "$group/memory.max") * 100 + memory / 2) / memory))"
    is "tasks and CPU limits" "4096 400000 100000" "$(cat "$group/pids.max" "$group/cpu.max" | paste -sd' ')"
    is "delegated cgroup owner" "$(id -u "ms-$a")" "$(stat -c %u "$group/host")"
    is "environment of the other process" denied "$(access "$b" cat "/proc/$(prop "$a" MainPID)/environ")"
    is "real server while the witness runs" 73 "$(code serve "$a" "$a")"
    is "installation over a running space" 1 "$(code install_package)"; sed 's/^/     | /' last.log | tail -n 1

    echo "-- crash, then repeated failure"
    pid=$(prop "$a" MainPID); kill -KILL "$pid"
    restarted() { [ "$(systemctl is-active "macro-server@$a")" = active ] && [ "$(prop "$a" MainPID)" != "$pid" ]; }
    wait_for 15 restarted; is "restart after SIGKILL" "active 1" "$(systemctl is-active "macro-server@$a") $(prop "$a" NRestarts)"
    systemctl stop "macro-server@$b"; systemctl reset-failed 'macro-server@*'
    echo 74 >"exit-$b"; systemctl start "macro-server@$b" 2>/dev/null
    gave_up() { [ "$(systemctl is-active "macro-server@$b")" = failed ]; }
    wait_for 50 gave_up
    is "code 74 is retried, then abandoned" "failed 5" "$(systemctl is-active "macro-server@$b") $(prop "$b" NRestarts)"
    rm "exit-$b"
    fingerprint "$a" >fingerprint
    ;;
reboot)
    is "enabled unit started with the machine" "active enabled" "$(systemctl is-active "macro-server@$a") $(systemctl is-enabled "macro-server@$a")"
    is "unit that was not enabled" inactive "$(systemctl is-active "macro-server@$b")"
    is "key delivered after the restart" 32 "$(witness "$a" key)"
    is "Bubblewrap after the restart" 0 "$(witness "$a" bwrap)"
    systemctl stop "macro-server@$a"; use_server
    is "same identifier, key and policy" "$(cat fingerprint)" "$(fingerprint "$a")"
    is "prepare" 0 "$(code macro-server-setup prepare)"
    real_start "$a" 69
    real_start "$b" 69
    # The unit stays enabled: the power cut must start the real server at boot.
    sync; is "real unit enabled" enabled "$(systemctl is-enabled "macro-server@$a")"
    ;;
power-cut)
    is "real server at startup" "69 0" "$(prop "$a" ExecMainStatus) $(prop "$a" NRestarts)"
    is "storage opened during this boot" 1 "$(journalctl -b -u "macro-server@$a.service" -o cat | grep -c "storage of space $a is valid")"
    is "same identifier, key and policy" "$(cat fingerprint)" "$(fingerprint "$a")"
    real_start "$b" 69
    ;;
removal)
    is "remove" 0 "$(code apt-get remove --yes macro-server)"
    is "unit link removed" absent "$([ -L "/etc/systemd/system/multi-user.target.wants/macro-server@$a.service" ] && echo present || echo absent)"
    is "purge" 0 "$(code apt-get purge --yes macro-server)"; grep kept last.log | sed 's/^/     | /'
    is "data and accounts kept" "$(cat fingerprint) 70000 70001" "$(fingerprint "$a") $(id -u "ms-$a") $(id -u "ms-$b")"
    is "installation after a purge" 69 "$(code install_package)"
    is "same identifier, key and policy" "$(cat fingerprint)" "$(fingerprint "$a")"
    ;;
*) exit 64 ;;
esac
exit $failed
