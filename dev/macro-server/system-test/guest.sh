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
diagnose_space() {
    local id=$1
    systemd-run --quiet --pipe --wait --collect \
        -p User="ms-$id" -p Group="ms-$id" \
        -p LoadCredentialEncrypted="space-kek:$state/keys/$id.cred" \
        -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p LimitCORE=0 \
        -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes -p PrivateNetwork=yes \
        "$server" diagnose --space-id "$id" --root "$state/spaces/$id"
}
witness() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$state/spaces/$1/logs/witness.json" "$2" 2>/dev/null; }
install_package() { sh install.sh --package "${1:-server.deb}" --signature server.sig --keyring "${2:-trusted.gpg}"; }
update() { sh "${1:-install.sh}" --package "${2:-newer}.deb" --signature "${2:-newer}.sig" --keyring trusted.gpg; }
version() { dpkg-query --show --showformat='${Version} ${db:Status-Status}' macro-server; }
# sql DATABASE STATEMENT...: print the rows of the last one.
cat >sql.py <<'PYTHON'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
for statement in sys.argv[2:]:
    rows = db.execute(statement).fetchall()
db.commit()
print(rows)
PYTHON
# What an update must keep, then what tells one process from another.
kept() { { sha256sum $state/keys/* $state/policy/*; ls -A $state/host $state/policy; python3 -I sql.py $state/host/host.db 'SELECT * FROM host_spaces ORDER BY uid'; } | sha256sum | cut -c1-16; }
processes() { echo "$(host_prop MainPID) $(prop "$a" MainPID) $(prop "$b" MainPID)"; }
starts() { journalctl -u "macro-server@$1.service" -o cat | grep -c '^Started '; }
policy() { python3 -c 'import json,sys; p = json.load(open(sys.argv[1])); print(p["kind"], p["admission"], p["reason"])' "$state/policy/$1.json"; }
fingerprint() { sha256sum "$state/keys/$1.cred" "$state/policy/$1.json" "$state/host/owner-imported" | sha256sum | cut -c1-16; }
host_prop() { systemctl show --property="$1" --value macro-server-host.service; }
units() { echo "$(systemctl is-active macro-server-host.socket macro-server-host.service | paste -sd' ') $(systemctl is-enabled macro-server-host.socket macro-server-host.service 2>/dev/null | paste -sd' ')"; }
stop_host() { systemctl stop macro-server-host.socket macro-server-host.service; }
# ask UID OPERATION [FIELD=VALUE...]: a local command, as this user.
ask() { local uid=$1; shift; setpriv --reuid "$uid" --regid "$uid" --clear-groups -- python3 -I ask.py "$@" 2>&1 | tail -n 1; }
# wait_for SECONDS COMMAND...
wait_for() { local n=$1; shift; for _ in $(seq "$n"); do "$@" && return; sleep 1; done; return 1; }
use_witness() {
    mkdir -p "$dropin"
    printf '[Service]\nBindReadOnlyPaths=/opt/q4/witness.py:%s\n' "$server" >"$dropin/witness.conf"
    # Exercise systemd's final environment, even with proxies provided in a drop-in.
    echo 'Environment=HTTP_PROXY=test HTTPS_PROXY=test ALL_PROXY=test NO_PROXY=test http_proxy=test https_proxy=test all_proxy=test no_proxy=test Q4_ENV=present' >>"$dropin/witness.conf"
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
    is "installation without a configuration" 1 "$(code install_package)"; sed 's/^/     | /' last.log | tail -n 1
    is "host units" "inactive inactive disabled disabled" "$(units)"
    install -d -m 755 /etc/macro-server
    echo '{"v":1,"relayOrigin":"https://relay.example","retentionDays":30}' >/etc/macro-server/host.json
    # Fail before any offer or outbound request. This VM exercises a signed
    # installation with an invalid relay CA. service.sh covers a valid relay.
    touch /etc/macro-server/relay-ca.pem
    is "installation with invalid trust store" 1 "$(code install_package)"; sed 's/^/     | /' last.log | tail -n 5
    is "package" "install ok installed" "$(dpkg-query -W -f '${Status}' macro-server)"
    is "host units after the failure" "inactive inactive disabled disabled" "$(units)"
    is "owner taken over by the host" "host.db machine.key owner-imported" "$(ls $state/host | paste -sd' ')"
    read -r _ a <$state/host/owner-imported
    is "unit enabled" disabled "$(systemctl is-enabled "macro-server@$a.service")"
    # Setup clears the failed unit before offering an association.
    is "unit inactive" inactive "$(prop "$a" ActiveState)"
    is "association required before startup" 1 "$(journalctl -b -u "macro-server@$a.service" -o cat | grep -c 'SPACE_ADMISSION_CLOSED: the space is not associated yet')"
    is "automatic restarts" 0 "$(prop "$a" NRestarts)"
    is "storage initialized" yes "$([ -s "$state/spaces/$a/data/macro.db" ] && echo yes)"
    is "profile loaded" 1 "$(grep -c '^macro-server ' /sys/kernel/security/apparmor/profiles)"
    before=$(fingerprint "$a")
    # The real service opened SQLite but did not yet associate or create secrets.
    snapshot=$(sha256sum "$state/spaces/$a/data/macro.db")
    is "diagnosis before association" 1 "$(code diagnose_space "$a")"
    for check in identity policy sqlite.identity sqlite.history sqlite.integrity vault.files; do
        is "diagnosis $check" ok "$(awk -v check="$check" '$2 == check {print $1}' last.log)"
    done
    is "diagnosis reads credential" 1 "$(grep -c 'a key is available, but no entry' last.log)"
    is "diagnosis reports missing association" 1 "$(grep -c '^defect .*association .*space is not associated' last.log)"
    is "diagnosis discloses no space ID" 0 "$(grep -Fc "$a" last.log)"
    is "diagnosis leaves SQLite intact" yes "$([ "$snapshot" = "$(sha256sum "$state/spaces/$a/data/macro.db")" ] && echo yes || echo no)"
    is "second installation" 1 "$(code install_package)"
    rm /etc/macro-server/relay-ca.pem
    is "same identifier, key and policy" "$before" "$(fingerprint "$a")"
    echo "$a" >spaces
    ;;
backup)
    root=$state/spaces/$a
    work=$(as "$a" mktemp -d /var/tmp/transfer.XXXXXXXX) || exit 1
    as "$a" sh -c 'umask 077; echo synthetic >"$1/config/receipt"' sh "$root" || exit 1
    # Synthetic state of a stopped server. All SQLite files belong to its account.
    as "$a" python3 -I - "$root" <<'PYTHON' || exit 1
import os, sqlite3, sys
from pathlib import Path
os.umask(0o077)
root = Path(sys.argv[1])
folder = root / "data/agsdl-working-folders/run-live"
folder.mkdir(parents=True)
(folder / "report").write_text("before interruption")
db = sqlite3.connect(root / "data/macro.db")
db.execute("PRAGMA foreign_keys=ON")
digest = "c" * 64
artifact = "f" * 36
with db:
    db.execute("""UPDATE server_space SET hold='none', relay_origin='https://relay.example',
        account_id='account-demo', instance_id='instance-source', rights_validated_at_ms=1""")
    db.execute("INSERT INTO architect_projects (id,name) VALUES ('project','Synthetic')")
    db.execute("""INSERT INTO architect_blueprints (id,project_id,name,artifact_id,storage_state)
        VALUES ('blueprint','project','Synthetic',?,'draft')""", (artifact,))
    db.execute("""INSERT INTO architect_versions
        (blueprint_id,number,revision,artifact_id,storage_state,archive_sha256)
        VALUES ('blueprint',1,1,?,'archive',?)""", (artifact,digest))
    db.execute("""INSERT INTO architect_launch_schedules
        (id,blueprint_id,number,settings_json,timing_json,next_at_ms,inflight_at_ms)
        VALUES ('schedule','blueprint',1,'{}','{}',20,10)""")
    db.execute("""INSERT INTO engine_flow030_runs VALUES
        ('live','flow','snap','0','{}','{}','{"verdict":null,"stopping":false,"activations":[]}')""")
    db.execute("""INSERT INTO engine_start030_requests VALUES
        ('request-live','{}','live','flow','snap','0','{}','{}')""")
    db.execute("""INSERT INTO engine_flow030_owners VALUES
        ('live','flow','snap','0','0','generation','live',?)""", (digest,))
    db.execute("""INSERT INTO architect_launch_runs VALUES
        ('live','blueprint',1,?,NULL,?,1,'{}')""", (digest,str(folder)))
    db.execute("INSERT INTO server_deployments VALUES ('deploy','system','enabled','active',1)")
    db.execute("INSERT INTO server_deployment_revisions VALUES ('deploy',1,'blueprint',1,?,'{}')", (digest,))
    db.execute("INSERT INTO server_runs VALUES ('live','deploy',1,NULL,5,NULL)")
    db.execute("""INSERT INTO server_operations VALUES
        ('lost','actor','run.start','target',?,'accepted',NULL,1)""", (digest,))
db.close()
PYTHON
    is "offline backup" 0 "$(code as "$a" "$server" backup --space-id "$a" --root "$root" --to "$work/copy")"
    as "$a" tar -C "$work" -cf - copy >backup.tar || exit 1
    ;;
restore)
    # Stop before the first start. A database already opened by another
    # installation would make this target ineligible for transfer.
    is "prepare empty target without configuration" 1 "$(code install_package)"
    read -r _ a <"$state/host/owner-space" || exit 1
    echo "$a" >spaces
    root=$state/spaces/$a
    is "no target database yet" absent "$([ -e "$root/data/macro.db" ] && echo present || echo absent)"
    work=$(as "$a" mktemp -d /var/tmp/transfer.XXXXXXXX) || exit 1
    as "$a" tar -C "$work" -xf - <backup.tar || exit 1
    key=$(sha256sum "$state/keys/$a.cred")
    is "restore as target account" 0 "$(code as "$a" "$server" restore --space-id "$a" --root "$root" --from "$work/copy")"
    is "restore reports unfinished work" 1 "$(grep -c '1 former instances, 1 interrupted runs, 1 uncertain operations' last.log)"
    is "configuration transferred" synthetic "$(as "$a" cat "$root/config/receipt")"
    is "target credential retained" yes "$([ "$key" = "$(sha256sum "$state/keys/$a.cred")" ] && echo yes || echo no)"
    ;&
restored)
    root=$state/spaces/$a
    real_start "$a" 78
    query() { as "$a" python3 -I sql.py "$root/data/macro.db" "$1"; }
    is "one interrupted run" "[(1, 1)]" "$(query 'SELECT count(*), count(ended_at_ms) FROM server_runs')"
    is "engine quarantine" "[('live',)]" "$(query 'SELECT system_id FROM engine_stop_quarantine')"
    is "command without receipt" "[('unknown', 'OUTCOME_UNKNOWN')]" "$(query "SELECT state,json_extract(receipt_json,'$.code') FROM server_operations WHERE operation_id='lost'")"
    is "old mandate revoked" "[('revoked',)]" "$(query 'SELECT mandate FROM server_deployments')"
    is "deadline still reserved" "[(10, 20)]" "$(query 'SELECT inflight_at_ms,next_at_ms FROM architect_launch_schedules')"
    is "new working folder" "[('$root/data/agsdl-working-folders/run-live',)]" "$(query 'SELECT working_folder FROM architect_launch_runs')"
    is "previous report unchanged" "before interruption" "$(as "$a" cat "$root/data/agsdl-working-folders/run-live/report")"
    is "diagnosis after reopening" 1 "$(code diagnose_space "$a")"
    is "database bound to target" ok "$(awk '$2 == "sqlite.identity" {print $1}' last.log)"
    is "restore hold after reopening" 1 "$(grep -c '^defect .*association .*restored space waits' last.log)"
    ;;
isolation)
    # Setup only creates the owner's space. Reuse its code for a second one.
    sed 's/fail "spaces exist, but .*/true/' /usr/sbin/macro-server-setup >setup-second
    mv $state/host host-a
    is "second space" 0 "$(code sh setup-second prepare)"
    read -r _ b <$state/host/owner-space
    mv $state/host host-b; mv host-a $state/host
    echo "$a $b" >spaces
    real_start "$b" 78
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
    real_start "$b" 78
    kill -KILL $holder; wait $holder 2>/dev/null
    echo "-- lock released by SIGKILL"
    real_start "$a" 78

    echo "-- witness"
    use_witness
    systemctl reset-failed 'macro-server@*'
    is "setup start" 0 "$(code macro-server-setup start)"
    is "unit" "active enabled" "$(systemctl is-active "macro-server@$a") $(systemctl is-enabled "macro-server@$a" 2>/dev/null)"
    is "host units" "active active enabled enabled" "$(units)"
    systemctl start "macro-server@$b"
    is "second unit" active "$(systemctl is-active "macro-server@$b")"
    for id in "$a" "$b"; do
        is "UID" "$(id -u "ms-$id")" "$(witness "$id" uid)"
        for expected in key=32 home=True proxyFree=True "profile=macro-server (unconfined)" nnp=1 capabilities=0000000000000000 cgroup=host \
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
    # Its own host does not know the second space, created by hand.
    is "update beside a space unknown to the host" 1 "$(code install_package)"; sed 's/^/     | /' last.log | tail -n 1
    is "nothing stopped" "active active" "$(systemctl is-active "macro-server@$a" "macro-server@$b" | paste -sd' ')"

    echo "-- local commands to the host"
    owner=$(id -u "ms-$a") other=$(id -u "ms-$b")
    is "socket" "root:root 666 root:root 755" "$(stat -c '%U:%G %a' /run/macro-server/host.sock /run/macro-server | paste -sd' ')"
    is "owner's space" "$a associating" "$(ask "$owner" space.self)"
    # The host does not know the second space, created by hand.
    for uid in "$other" 1000 0; do is "UID $uid" FORBIDDEN "$(ask "$uid" space.self)"; done
    is "UID in the request" INVALID_REQUEST "$(ask "$owner" space.self uid=0)"
    for _ in 1 2; do is "binding" "$a instance-q4" "$(ask "$owner" space.bind accountId=account-q4 instanceId=instance-q4)"; done
    is "admission" open "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["admission"])' $state/policy/$a.json)"
    is "another instance" SPACE_IDENTITY_MISMATCH "$(ask "$owner" space.bind accountId=account-q4 instanceId=instance-other)"
    is "replacement requires proof" INVALID_REQUEST "$(ask "$owner" space.replace accountId=account-q4 instanceId=instance-other)"
    is "unverified replacement" PROOF_REFUSED "$(ask "$owner" space.replace accountId=account-q4 instanceId=instance-other proof=cTQ)"
    is "binding unchanged" "$a active instance-q4" "$(ask "$owner" space.self)"
    silent=(); for _ in 1 2 3; do setpriv --reuid "$owner" --regid "$owner" --clear-groups -- python3 -I ask.py silent & silent+=($!); done
    sleep 0.5; started=$(date +%s%N)
    is "answer beside silent clients" "$a active instance-q4" "$(ask "$owner" space.self)"
    is "answered at once" yes "$([ $((($(date +%s%N) - started) / 1000000)) -lt 1500 ] && echo yes || echo no)"
    wait "${silent[@]}"
    is "setup beside the host" 1 "$(code macro-server-setup prepare)"
    host=$(host_prop MainPID); kill -KILL "$host"
    is "request during the restart of the host" "$a active instance-q4" "$(ask "$owner" space.self)"
    is "host restarted" yes "$([ "$(host_prop MainPID)" != "$host" ] && echo yes || echo no)"
    is "space kept through the restart" "active 0" "$(systemctl is-active "macro-server@$a") $(prop "$a" NRestarts)"
    host=$(host_prop MainPID)
    flags=$(for fd in /proc/$host/fd/*; do [ "$(readlink "$fd")" = "$(readlink /proc/$host/fd/3)" ] && awk '/^flags/ { print $2 }' "/proc/$host/fdinfo/${fd##*/}"; done)
    is "listener closed in the tools" yes "$([ $((8#${flags:-0} & 8#2000000)) -ne 0 ] && echo yes || echo no)"
    is "network of the host" "" "$(nsenter --net="/proc/$host/ns/net" ip -oneline link show up | grep -v ' lo:')"

    echo "-- tools for guests, inside the limits of the host unit"
    is "guest DNS and nftables" 0 "$(code env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libnss-resolve nftables)"
    sed -e 's/^Type=.*/Type=oneshot/' -e 's/^Restart=.*//' -e '/^Requires=/d' -e '/^After=/d' -e '/^WantedBy=/d' -e '/^\[Install\]/d' \
        -e 's#^ExecStart=.*#ExecStart=/bin/bash /opt/q4/guest.sh tools#' /usr/lib/systemd/system/macro-server-host.service \
        >/run/systemd/system/macro-q4-tools.service
    systemctl daemon-reload
    is "accounts, keys and units" 0 "$(code systemctl start macro-q4-tools.service)"
    [ "$(systemctl show --property=ExecMainStatus --value macro-q4-tools.service)" = 0 ] || journalctl -u macro-q4-tools.service -o cat | tail -n 20
    is "nothing left" "" "$(getent passwd ms-q4tools; ls -d /etc/systemd/system/macro-q4.service.d 2>/dev/null)"

    echo "-- crash, then repeated failure"
    pid=$(prop "$a" MainPID); kill -KILL "$pid"
    # Right after the signal, the unit can still be active without any process.
    restarted() { local next; next=$(prop "$a" MainPID); [ "$next" -gt 0 ] && [ "$next" != "$pid" ] && [ "$(systemctl is-active "macro-server@$a")" = active ]; }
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
    is "host units" "active active enabled enabled" "$(units)"
    is "association after the restart" "$a active instance-q4" "$(ask "$(id -u "ms-$a")" space.self)"
    is "key delivered after the restart" 32 "$(witness "$a" key)"
    is "Bubblewrap after the restart" 0 "$(witness "$a" bwrap)"
    stop_host
    is "space without the host" active "$(systemctl is-active "macro-server@$a")"
    systemctl stop "macro-server@$a"; use_server
    is "same identifier, key and policy" "$(cat fingerprint)" "$(fingerprint "$a")"
    is "prepare" 0 "$(code macro-server-setup prepare)"
    # The earlier bind belongs to a witness. There is no matching instance
    # in SQLite, so an open policy alone must never produce READY=1.
    real_start "$a" 78
    real_start "$b" 78
    # The unit stays enabled: the power cut must start the real server at boot.
    sync; is "real unit enabled" enabled "$(systemctl is-enabled "macro-server@$a")"
    ;;
power-cut)
    refused() { [ "$(prop "$a" ActiveState)" = failed ]; }
    wait_for 20 refused
    # This boot should be degraded by the deliberately incomplete association.
    # Record the failed units before the next negative test starts a second space.
    echo "-- failed units after the power cut"
    systemctl list-units --state=failed --plain --no-legend --no-pager | awk '{print $1}'
    is "real server at startup" "78 0" "$(prop "$a" ExecMainStatus) $(prop "$a" NRestarts)"
    # Once by itself, and perhaps once more by the host.
    is "incomplete binding rejected" yes "$([ "$(journalctl -b -u "macro-server@$a.service" -o cat | grep -c 'the space is held until it is associated again')" -ge 1 ] && echo yes)"
    is "host units" "active active enabled enabled" "$(units)"
    is "space reported by the host" 1 "$(journalctl -b -u macro-server-host.service -o cat | grep -c "space $a needs attention: HOST_SYSTEM_FAILED")"
    is "host without a working space" "$a active instance-q4" "$(ask "$(id -u "ms-$a")" space.self)"
    is "same identifier, key and policy" "$(cat fingerprint)" "$(fingerprint "$a")"
    real_start "$b" 78
    ;;
update)
    is "update beside spaces that cannot run" 0 "$(code update)"; sed 's/^/     | /' last.log | tail -n 1
    is "version" "$(dpkg-deb --field newer.deb Version) installed" "$(version)"
    is "host units" "active active enabled enabled" "$(units)"

    echo "-- a working owner and a suspended guest, entered by hand in host.db"
    stop_host; use_witness
    # A local address outside the static private ranges. The VM loses it at reboot.
    ip address add 192.0.2.7/32 dev lo || exit 1
    touch check-local-address
    python3 -I sql.py $state/host/host.db "INSERT INTO host_spaces (space_id, kind, uid, relay_origin, account_id, instance_id, created_at_ms)
        VALUES ('$b', 'guest', $(id -u "ms-$b"), 'https://relay.example', 'account-guest', 'instance-guest', 1)" \
        "UPDATE host_spaces SET state = 'associating' WHERE space_id = '$b'" "UPDATE host_spaces SET state = 'active' WHERE space_id = '$b'" \
        "UPDATE host_spaces SET state = 'suspended' WHERE space_id = '$b'" >/dev/null
    systemctl reset-failed 'macro-server*'; systemctl start macro-server-host.service
    is "spaces" "active active" "$(systemctl is-active "macro-server@$a" "macro-server@$b" | paste -sd' ')"
    is "policies" "owner open None, guest closed suspended" "$(policy "$a"), $(policy "$b")"
    is "no guest IP exception" "" "$(prop "$b" IPAddressAllow)"
    is "guest DNS via Unix socket" 0 "$(witness "$b" resolver)"
    is "local address accessible to owner" allowed "$(witness "$a" localAddress)"
    is "local address denied to guest" "Operation not permitted" "$(witness "$b" localAddress)"
    rm check-local-address
    before=$(kept) pids=$(processes)
    unchanged() { is "nothing changed" "$before $pids" "$(kept) $(processes)"; }

    is "dpkg alone" 1 "$(code dpkg --install newer.deb)"; grep '^macro-server:' last.log | sed 's/^/     | /'
    unchanged
    is "older version" 100 "$(code update install.sh server)"; unchanged
    database=$state/spaces/$a/data/macro.db
    work="INSERT INTO server_runs VALUES ('system-q4', 'deployment-q4', 1, NULL, 1, NULL)"
    as "$a" python3 -I sql.py "$database" "$work" >/dev/null
    is "work in progress" 1 "$(code update)"; sed 's/^/     | /' last.log | tail -n 1
    unchanged
    is "database files owned by the space" "" "$(find $state/spaces/$a ! -user "ms-$a")"

    # The work starts once the host is stopped: only the second check sees it.
    as "$a" python3 -I sql.py "$database" "DELETE FROM server_runs" >/dev/null
    echo "setpriv --reuid ms-$a --regid ms-$a --clear-groups python3 -I /opt/q4/sql.py '$database' \"$work\"" >late.sh
    sed 's|^suspend_admission$|&; sh /opt/q4/late.sh|' install.sh >install-late.sh
    is "work found at the last moment" 1 "$(code update install-late.sh)"; sed 's/^/     | /' last.log | tail -n 2
    is "same spaces, never stopped" "$before ${pids#* }" "$(kept) $(prop "$a" MainPID) $(prop "$b" MainPID)"
    is "host units" "active active enabled enabled" "$(units)"
    as "$a" python3 -I sql.py "$database" "DELETE FROM server_runs" >/dev/null

    pids=$(processes) count="$(starts "$a") $(starts "$b")"
    is "update of idle spaces" 0 "$(code update)"; sed 's/^/     | /' last.log | tail -n 1
    is "identities, keys, policies and host.db" "$before" "$(kept)"
    is "new processes" 3 "$(comm -13 <(tr ' ' '\n' <<<"$pids" | sort) <(processes | tr ' ' '\n' | sort) | wc -l)"
    for id in "$a" "$b"; do
        is "one start" "$(($(cut -d' ' -f1 <<<"$count") + 1))" "$(starts "$id")"; count=${count#* }
        is "one process, no restart" "1 0" "$(pgrep -c -U "ms-$id") $(prop "$id" NRestarts)"
    done
    is "enabled" "enabled disabled" "$(systemctl is-enabled "macro-server@$a" "macro-server@$b" | paste -sd' ')"
    is "association" "$a active instance-q4" "$(ask "$(id -u "ms-$a")" space.self)"

    echo "-- installer killed just before apt, then a power cut"
    kept >kept
    sed 's/^install_package$/kill -KILL $$/' install.sh >install-cut.sh
    is "installer killed" 137 "$(code update install-cut.sh)"
    is "everything stopped" "inactive inactive inactive inactive" "$(systemctl is-active macro-server-host.socket macro-server-host.service "macro-server@$a" "macro-server@$b" | paste -sd' ')"
    is "admissions closed" ".closed-$a .closed-$b" "$(cd $state/policy && for id in "$a" "$b"; do ls -A | grep "$id"; done | paste -sd' ')"
    sync
    ;;
update-cut)
    is "spaces started again by the host" "active active" "$(systemctl is-active "macro-server@$a" "macro-server@$b" | paste -sd' ')"
    is "policies" "owner open None, guest closed suspended" "$(policy "$a"), $(policy "$b")"
    is "next update" 0 "$(code update)"; sed 's/^/     | /' last.log | tail -n 1
    is "identities, keys, policies and host.db" "$(cat kept)" "$(kept)"
    for id in "$a" "$b"; do is "one process" 1 "$(pgrep -c -U "ms-$id")"; done
    # New addresses after startup, even for a process outside the guest cgroup.
    pid=$(prop "$b" MainPID)
    is "late IPv4" 0 "$(code ip addr add 192.0.2.8/32 dev lo)"
    is "late IPv6" 0 "$(code ip -6 addr add 2001:db8::8/128 dev lo nodad)"
    send_local() {
        as "$1" python3 -I - "$2" <<'PYTHON'
import socket, sys
ip = sys.argv[1]
with socket.socket(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_DGRAM) as sock:
    try:
        sock.sendto(b"x", (ip, 9))
        print("sent")
    except PermissionError:
        print("denied")
PYTHON
    }
    for ip in 192.0.2.8 2001:db8::8; do
        is "owner $ip" sent "$(send_local "$a" "$ip")"
        is "guest $ip" denied "$(send_local "$b" "$ip")"
    done
    is "same guest process" "$pid" "$(prop "$b" MainPID)"
    is "control table" 0 "$(code nft add table inet q4_control)"
    is "remove guest table" 0 "$(code nft delete table inet "macro_server_$b")"
    systemctl kill -s SIGKILL "macro-server@$b"
    restored() { systemctl is-active --quiet "macro-server@$b" && [ "$(prop "$b" MainPID)" != "$pid" ]; }
    is "guest restarted" 0 "$(code wait_for 20 restored)"
    is "control table preserved" 0 "$(code nft list table inet q4_control)"
    is "guest rules restored" denied "$(send_local "$b" 192.0.2.8)"
    use_server
    ;;
removal)
    is "remove" 0 "$(code apt-get remove --yes macro-server)"
    is "unit link removed" absent "$([ -L "/etc/systemd/system/multi-user.target.wants/macro-server@$a.service" ] && echo present || echo absent)"
    is "host links and socket removed" "" "$(ls /etc/systemd/system/*.wants/macro-server-host.* /run/macro-server/host.sock 2>/dev/null)"
    is "purge" 0 "$(code apt-get purge --yes macro-server)"; grep kept last.log | sed 's/^/     | /'
    is "data and accounts kept" "$(cat fingerprint) 70000 70001" "$(fingerprint "$a") $(id -u "ms-$a") $(id -u "ms-$b")"
    is "installation after a purge" 1 "$(code install_package)"
    is "same identifier, key and policy" "$(cat fingerprint)" "$(fingerprint "$a")"
    ;;
tools)
    # What UbuntuSystem runs for a guest. Executed by the unit made in `service`.
    set -e
    groupadd --gid 79999 ms-q4tools
    useradd --system --uid 79999 --gid 79999 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin ms-q4tools
    directory=$(mktemp -d $state/keys/q4.XXXXXX)
    head -c 32 /dev/urandom | systemd-creds encrypt --name=space-kek - "$directory/key"
    [ "$(systemd-creds decrypt --name=space-kek "$directory/key" - | wc -c)" = 32 ]
    touch "$directory/root"; chown -h 79999:79999 "$directory/root"
    unlink "$directory/key"; unlink "$directory/root"; rmdir "$directory"
    mkdir /etc/systemd/system/macro-q4.service.d; rmdir /etc/systemd/system/macro-q4.service.d
    systemctl daemon-reload
    systemd-run --quiet --collect --wait --pipe --property=RuntimeMaxSec=10 \
        --property=User=ms-q4tools --property=IPAddressDeny=localhost --property=IPAddressAllow= \
        /usr/bin/bash -c "$(cat guest-network-check.sh)"
    userdel ms-q4tools
    [ ! -e /sys/fs/cgroup/cgroup.controllers ] && exit 1
    exit 0
    ;;
*) exit 64 ;;
esac
exit $failed
