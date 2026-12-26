#!/bin/bash
# Steps of transfer.sh, executed as root inside its disposable virtual machines only.
set -u
export LC_ALL=C
[ "$(systemd-detect-virt)" = kvm ] && cd /opt/transfer || exit 1
state=/var/lib/macro-server
server=/usr/lib/macro-server/macro-server
failed=0

# is NAME EXPECTED ACTUAL
is() {
    if [ "$2" = "$3" ]; then echo "ok   $1: $3"; else echo "FAIL $1: expected '$2', got '$3'"; failed=1; fi
}
code() { "$@" >last.log 2>&1; echo $?; }
prop() { systemctl show --property="$1" --value "$unit"; }
wait_for() { local n=$(($1 * 10)); shift; for _ in $(seq "$n"); do "$@" && return; sleep 0.1; done; return 1; }
connected() { [ "$(prop StatusText)" = 'Connected to the relay.' ]; }
online() { wait_for 45 connected; is "service" "active, connected to the relay" "$(prop ActiveState), $(prop StatusText | sed 's/^C/c/; s/\.$//')"; }
as() { setpriv --reuid "ms-$id" --regid "ms-$id" --clear-groups -- "$@"; }
# As the unit: same account and sealed key. Only the recipe binary reads the variable.
step() {
    systemd-run --quiet --pipe --wait --collect -p User="ms-$id" -p Group="ms-$id" \
        -p LoadCredentialEncrypted="space-kek:$state/keys/$id.cred" -p Environment="MACRO_SERVER_TRANSFER_SPACE=$id" \
        -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p ProtectSystem=strict -p ReadWritePaths="$state/spaces/$id" \
        /opt/transfer/steps --ignored --nocapture --exact "recovery::tests::relay::machines::$1"
}
# Same credential and account as the installed service. Keep the link off the journal.
installed() {
    systemd-run --quiet --pipe --wait --collect -p User="ms-$id" -p Group="ms-$id" \
        -p LoadCredentialEncrypted="space-kek:$state/keys/$id.cred" -p LimitCORE=0 \
        -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p ProtectSystem=strict -p ReadWritePaths="$state/spaces/$id" \
        "$server" "$1" --space-id "$id" --root "$state/spaces/$id" </dev/null
}
query() {
    as python3 -Ic 'import sqlite3, sys
print(sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=10).execute(sys.argv[2]).fetchall())' "$state/spaces/$id/data/macro.db" "$1"
}
# Departures of the scheduled reports: name, outcome, whether a run is linked.
departures() {
    query "SELECT b.name, d.state, d.system_id IS NOT NULL FROM server_departures d
           JOIN server_deployment_revisions r USING (deployment_id, revision)
           JOIN architect_blueprints b ON b.id = r.blueprint_id ORDER BY 1, 2"
}
configure() {
    install -d -m 755 /etc/macro-server
    install -m 644 relay.pem /etc/macro-server/relay-ca.pem
    local extra=''
    if [ -f replacement.pub ]; then extra=',"replacementPublicKey":"'$(cat replacement.pub)'"'; fi
    printf '{"v":1,"relayOrigin":"%s","retentionDays":30%s}\n' "$(cat origin)" "$extra" >/etc/macro-server/host.json
}
if [ -e space ]; then id=$(cat space) unit=macro-server@$(cat space).service; fi

case $1 in
associate)
    configure
    # The link is a one-time credential: only the caller receives it.
    install -m 600 /dev/null link
    timeout 180 sh install.sh --package server.deb --signature server.sig --keyring trusted.gpg >link 2>install.log &
    echo $! >installing
    ready() { grep -q '#association_id=' link || ! kill -0 "$(cat installing)" 2>/dev/null; }
    wait_for 170 ready
    sed -n 's/^.*#\(association_id=.*\)/\1/p' link | head -n1
    : >link
    exit
    ;;
associated)
    finished() { ! pgrep -f 'install.sh --package' >/dev/null; }
    wait_for 60 finished
    read -r _ id <$state/host/owner-imported
    echo "$id" >space
    unit=macro-server@$id.service
    online
    ;;
backup)
    is "stop" 0 "$(code systemctl stop "$unit")"
    if [ -e connect ]; then
        is "active instance refuses withdrawal" 78 "$(code installed withdraw)"
        is "proof refused" 1 "$(grep -c proof_refused last.log)"
    else
        step source_withdraws >step.log 2>&1
        is "no withdrawal without a revocation" "not revoked" "$(sed -n 's/^@//p' step.log)"
    fi
    is "space still open" "[('none', 2)]" "$(query "SELECT hold, (SELECT count(*) FROM server_deployments WHERE mandate = 'active') FROM server_space")"
    work=$(as mktemp -d /var/tmp/transfer.XXXXXXXX) || exit 1
    is "offline backup" 0 "$(code as "$server" backup --space-id "$id" --root "$state/spaces/$id" --to "$work/copy")"
    as tar -C "$work" -cf - copy >backup.tar || exit 1
    # The risk of a transfer: the source goes on with its valid mandates.
    systemctl start "$unit"
    online
    ;;
offline)
    disconnected() { ! connected; }
    wait_for 45 disconnected
    is "source without its relay" "active, The relay does not answer. Trying again." "$(prop ActiveState), $(prop StatusText)"
    ;;
source-ran)
    is "departure of the source alone" "[('report-early', 'started', 1)]" "$(departures)"
    ;;
withdraw)
    is "stop" 0 "$(code systemctl stop "$unit")"
    if [ -e connect ]; then
        is "withdrawal" 0 "$(code installed withdraw)"
        is "confirmation" 1 "$(grep -c 'withdrawal acknowledged' last.log)"
    else
        step source_withdraws >step.log 2>&1
        is "withdrawal, then its confirmation" withdrawn "$(sed -n 's/^@//p' step.log)"
        grep -q '^@withdrawn$' step.log || tail -n 20 step.log
    fi
    ;&
withdrawn)
    systemctl reset-failed "$unit" 2>/dev/null
    systemctl start "$unit" 2>/dev/null
    # It starts only to confirm its stop again, then ends.
    ended() { [ "$(prop ActiveState)" = failed ]; }
    wait_for 45 ended
    is "withdrawn source refused by its service" "failed 78" "$(prop ActiveState) $(prop ExecMainStatus)"
    is "no mandate left" "[('association', 0, 0)]" "$(query "SELECT hold, (SELECT count(*) FROM server_deployments WHERE mandate = 'active'), (SELECT count(*) FROM server_mandates WHERE revoked_at IS NULL) FROM server_space")"
    is "no other departure" "[('report-early', 'started', 1)]" "$(departures)"
    ;;
prepare)
    is "empty target, without configuration" 1 "$(code sh install.sh --package server.deb --signature server.sig --keyring trusted.gpg)"
    read -r _ id <"$state/host/owner-space" || exit 1
    echo "$id" >space
    is "no database yet" absent "$([ -e "$state/spaces/$id/data/macro.db" ] && echo present || echo absent)"
    ;;
restore)
    work=$(as mktemp -d /var/tmp/transfer.XXXXXXXX) || exit 1
    as tar -C "$work" -xf - <backup.tar || exit 1
    is "restore" 0 "$(code as "$server" restore --space-id "$id" --root "$state/spaces/$id" --from "$work/copy")"
    is "one former instance" 1 "$(grep -c 'restored on hold, 1 former instances' last.log)"
    configure
    # What the package offers: no way out of the hold, and no offer for nothing.
    is "installed setup refused" 1 "$(code timeout 60 macro-server-setup start)"
    is "for the hold" 1 "$(grep -c SPACE_ADMISSION_CLOSED last.log)"
    is "no association link" 0 "$(grep -c '#association_id=' last.log)"
    systemctl start macro-server-host.service
    ;&
held)
    is "target refused by its service" "failed 78" "$(prop ActiveState) $(prop ExecMainStatus)"
    is "on hold, no mandate" "[('restore', 0)]" "$(query "SELECT hold, (SELECT count(*) FROM server_deployments WHERE mandate = 'active') FROM server_space")"
    is "no departure" "[]" "$(departures)"
    ;;
resume)
    if [ -e connect ]; then installed resume; else step target_resumes; fi
    exit
    ;;
resumed)
    online
    is "host enabled by the installed setup" 0 "$(code timeout 60 macro-server-setup start)"
    is "mandates still revoked" "[('none', 0)]" "$(query "SELECT hold, (SELECT count(*) FROM server_deployments WHERE mandate = 'active') FROM server_space")"
    ;;
target-ran)
    online
    is "one departure of the target" "[('report-early', 'refused', 0), ('report-late', 'started', 1)]" "$(departures)"
    # The model can have answered twice while the service is committing its
    # report. Wait only for that one run. A missing or extra run fails at once.
    settled() {
        runs=$(query 'SELECT count(*), count(ended_at_ms) FROM server_runs')
        [ "$runs" != "[(1, 0)]" ]
    }
    wait_for 60 settled
    is "one run, finished" "[(1, 1)]" "$runs"
    ;;
restore-*) source ./restore-guest.sh ;;
*) exit 64 ;;
esac
if [ $failed = 1 ]; then
    tail -n 20 last.log install.log 2>/dev/null | grep -v 'association_id='
    journalctl -b -u "macro-server@*" -u macro-server-host -n 30 --no-pager
fi 2>/dev/null | sed 's/^/     | /'
exit $failed
