# Sourced only inside the disposable VM by transfer-guest.sh.
identity() {
    sha256sum /etc/machine-id "$state/host/machine.key" "$state/host/owner-imported" "$state/keys/$id.cred" || return 1
    id "ms-$id" || return 1
    python3 -Ic 'import sqlite3
db = sqlite3.connect("file:/var/lib/macro-server/host/host.db?mode=ro", uri=True)
print(db.execute("SELECT space_id, uid, account_id, instance_id FROM host_spaces").fetchall())'
}
case $1 in
restore-reinstall)
    identity >before || exit 1
    is "remove package" 0 "$(code apt-get remove --yes macro-server)"
    is "binary removed" 1 "$(code test -e "$server")"
    is "signed reinstall" 0 "$(code timeout 120 sh install.sh --package server.deb --signature server.sig --keyring trusted.gpg)"
    identity >after || exit 1
    is "machine, host binding, Linux account and sealed key retained" 0 "$(code cmp before after)"
    online
    is "original departure retained" "[('report-early', 'started', 1)]" "$(departures)"
    is "stop before revocation" 0 "$(code systemctl stop "$unit")"
    ;;
restore-local)
    work=$(as mktemp -d /var/tmp/restore.XXXXXXXX) || exit 1
    as tar -C "$work" -xf - <backup.tar || exit 1
    is "restore in place" 0 "$(code as "$server" restore --space-id "$id" --root "$state/spaces/$id" --from "$work/copy")"
    is "one former instance" 1 "$(grep -c 'restored on hold, 1 former instances' last.log)"
    systemctl reset-failed "$unit"
    systemctl start "$unit" 2>/dev/null
    is "service refuses restored space" "failed 78" "$(prop ActiveState) $(prop ExecMainStatus)"
    is "on hold, no mandate" "[('restore', 0)]" "$(query "SELECT hold, (SELECT count(*) FROM server_deployments WHERE mandate = 'active') FROM server_space")"
    is "backup predates first departure" "[]" "$(departures)"
    ;;
restore-diagnose)
    installed diagnose >diagnose.log 2>&1
    status=$?
    case $status in 0|75) echo "diagnose exit $status";; *) failed=1; cat diagnose.log ;; esac
    is "vault key" ok "$(awk '$2=="vault.key" {print $1}' diagnose.log)"
    is "model connection" ok "$(awk '$2=="models" {print $1}' diagnose.log)"
    is "free storage" ok "$(awk '$2=="storage.free" {print $1}' diagnose.log)"
    is "completed runs" "ok 1" "$(awk '$2=="runs.completed" {print $1, $3}' diagnose.log)"
    is "no uncertain operations" ok "$(awk '$2=="operations" {print $1}' diagnose.log)"
    grep "^unknown" diagnose.log || true
    ;;
restore-archive)
    is "stop for archive" 0 "$(code systemctl stop "$unit")"
    work=$(as mktemp -d /var/tmp/archive.XXXXXXXX) || exit 1
    read -r run folder < <(as python3 -Ic 'import sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
print(*db.execute("SELECT system_id, working_folder FROM server_runs JOIN architect_launch_runs USING(system_id)").fetchone())' "$state/spaces/$id/data/macro.db") || exit 1
    inode=$(stat -c '%d:%i' "$folder") || exit 1
    is "archive completed run" 0 "$(code as "$server" archive-run --space-id "$id" --root "$state/spaces/$id" --run-id "$run" --to "$work/run")"
    is "same directory" "$inode" "$(stat -c '%d:%i' "$work/run")"
    is "original moved" 1 "$(code test -e "$folder")"
    is "history retained" "[(1, 1)]" "$(query 'SELECT count(*), count(ended_at_ms) FROM server_runs')"
    ;;
*) exit 64 ;;
esac
