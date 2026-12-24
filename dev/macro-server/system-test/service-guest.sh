#!/bin/bash
# Checks of service.sh, executed as root inside the disposable virtual machine only.
set -u
export LC_ALL=C
[ "$(systemd-detect-virt)" = kvm ] && cd /opt/macro-recipe || exit 1
state=/var/lib/macro-server
server=/usr/lib/macro-server/macro-server
dropin=/etc/systemd/system/macro-server@.service.d
failed=0

# is NAME EXPECTED ACTUAL
is() {
    if [ "$2" = "$3" ]; then echo "ok   $1: $3"; else echo "FAIL $1: expected '$2', got '$3'"; failed=1; fi
}
code() { "$@" >last.log 2>&1; echo $?; }
prop() { systemctl show --property="$1" --value "$unit"; }
# wait_for SECONDS COMMAND...
wait_for() { local n=$(($1 * 10)); shift; for _ in $(seq "$n"); do "$@" && return; sleep 0.1; done; return 1; }
# becomes SECONDS PROPERTY VALUE: check a property once it has this value.
becomes() {
    has() { [ "$(prop "$1")" = "$2" ]; }
    wait_for "$1" has "$2" "$3"
    is "$2" "$3" "$(prop "$2")"
}
command() { curl --silent --show-error --max-time 70 --unix-socket control.sock http://relay/ --data "$1"; }
# field PATH: read one value of the JSON given on the standard input.
field() {
    python3 -Ic 'import json, sys
value = json.load(sys.stdin)
try:
    for name in filter(None, sys.argv[1].split(".")): value = value[int(name) if name.isdigit() else name]
except (KeyError, TypeError, IndexError): value = "missing in " + json.dumps(value)
print(value if isinstance(value, str) else json.dumps(value))' "$1"
}
call() { command "{\"do\":\"call\",\"operation\":\"$1\",\"body\":$2}"; }
relay_state() { command '{"do":"state"}' | field "$1"; }
label() { call inventory.read '{}' | field server_label; }
journal() { journalctl -b -u "$unit" -o cat; }
since() { journalctl -b -u "$unit" -o cat --after-cursor="$cursor"; }
mark() { cursor=$(journalctl -b -u "$unit" -n 1 --show-cursor -o cat | sed -n 's/^-- cursor: //p'); }
start() { systemctl reset-failed "$unit" 2>/dev/null; mark; systemctl start "$unit"; }
milliseconds() { echo $(($(date +%s%N) / 1000000)); }
local_only='Local storage open. Not connected to the relay.'
connected='Connected to the relay.'
offline='The relay does not answer. Trying again.'
stopped() { is "clean stop" "inactive success 0 0" "$(prop ActiveState) $(prop Result) $(prop ExecMainStatus) $(prop NRestarts)"; }
# Same account and sealed key as the unit: as_space [PROPERTY...] PROGRAM...
as_space() {
    systemd-run --quiet --pipe --wait --collect -p User="ms-$id" -p Group="ms-$id" \
        -p LoadCredentialEncrypted="space-kek:$state/keys/$id.cred" -p Environment="MACRO_SERVER_RECIPE_SPACE=$id" \
        -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p ProtectSystem=strict "$@"
}
recipe=(/opt/macro-recipe/recipe --ignored --nocapture --exact)
# offline STEP: run a step of the recipe while the unit is stopped. Without any
# network, it cannot reach a provider or an MCP server. The host has a Unix socket.
offline() {
    as_space -p PrivateNetwork=yes -p ReadWritePaths="$state/spaces/$id" "${recipe[@]}" "cli::recipe::$1" >"$1.log" 2>&1
    is "$1 process" 0 $?
    is "$1" "$2" "$(sed -n 's/^@//p' "$1.log")"
    grep -q "^@$2\$" "$1.log" || sed 's/^/     | /' "$1.log"
}
# Nothing readable in the space or in the journal, once a declaration is found there.
sealed() {
    is "declarations stored" yes "$(grep -rqs conn_first "$state/spaces/$id" && echo yes || echo no)"
    is "keys readable in the space" 0 "$(grep -rls synthetic-key "$state/spaces/$id" | wc -l)"
    is "keys in the journal" 0 "$(journal | grep -c synthetic-key)"
}
if [ -e space ]; then id=$(cat space) unit=macro-server@$(cat space).service; fi
rights='{"operation_id":"operation-rights-recipe","session_id":"session-second","device_id":"device-second","expected_generation":0,"permissions":["server.read"],"device_encryption_public_key":"BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU"}'

case $1 in
install)
    . /etc/os-release; echo "$PRETTY_NAME, $(uname -rm), $(systemctl --version | head -n1)"
    systemd-run --quiet --unit=macro-recipe-relay --working-directory="$PWD" "$PWD/bun" v2/macro-server/relay.js "$PWD" "$PWD/recipe"
    wait_for 15 test -S control.sock
    is "local relay" 0 "$(relay_state sessions)"
    install -d -m 755 /etc/macro-server
    install -m 644 relay.pem /etc/macro-server/relay-ca.pem
    printf '{"v":1,"relayOrigin":"%s","retentionDays":30}\n' "$(cat origin)" >/etc/macro-server/host.json
    is "package" 0 "$(code env DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends ./server.deb)"
    is "space" 0 "$(code macro-server-setup prepare)"
    read -r _ id <$state/host/owner-space
    echo "$id" >space
    unit=macro-server@$id.service
    echo "-- installed server, without a composition"
    is "setup" 69 "$(code macro-server-setup start)"
    is "unit" "failed 69 0" "$(prop ActiveState) $(prop ExecMainStatus) $(prop NRestarts)"
    is "never ready" 0 "$(journal | grep -c '^Started ')"

    # Same path, account, credential and limits. Only the program and its
    # arguments change: the test harness takes its own.
    mkdir -p "$dropin"
    cat >"$dropin/recipe.conf" <<UNIT
[Service]
BindReadOnlyPaths=/opt/macro-recipe/recipe:$server
Environment=MACRO_SERVER_RECIPE_SPACE=%i
ExecStart=
ExecStart=$server --exact cli::recipe::unit --ignored --nocapture
UNIT
    systemctl daemon-reload
    echo "-- recipe, before the association"
    systemctl reset-failed 'macro-server*'
    is "host" 0 "$(code systemctl start macro-server-host.service)"
    is "unit" "failed 78 0" "$(prop ActiveState) $(prop ExecMainStatus) $(prop NRestarts)"
    is "never ready" 0 "$(journal | grep -c '^Started ')"
    is "no session" 0 "$(relay_state sessions)"
    ;;
associate)
    systemctl reset-failed "$unit"; mark
    as_space -p ReadWritePaths="$state/spaces/$id" "${recipe[@]}" cli::recipe::associate >associate.log 2>&1 &
    process=$!
    wait_for 15 grep -q '^@association_id=' associate.log || cat associate.log
    fragment=$(sed -n 's/^@\(association_id=.*\)/\1/p' associate.log)
    instance=$(command "{\"do\":\"associate\",\"fragment\":\"$fragment\"}" | field '')
    wait $process
    is "association process" 0 $?
    is "answer to space.bind" bound "$(sed -n 's/^@//p' associate.log | tail -n 1)"
    is "policy" open "$(field admission <"$state/policy/$id.json")"
    is "ActiveState" active "$(prop ActiveState)"
    is "ready once" 1 "$(since | grep -c '^Started ')"
    is "no automatic retry" 0 "$(prop NRestarts)"
    prop MainPID >bound-pid
    printf '%s\n' "$cursor" >bound-cursor
    ;;
exchange)
    echo "-- started by the host during association"
    cursor=$(cat bound-cursor)
    is "same service" "$(cat bound-pid)" "$(prop MainPID)"
    becomes 15 StatusText "$connected"
    is "enabled by the host" enabled "$(systemctl is-enabled "$unit")"
    is "one session" 1 "$(relay_state sessions)"
    is "account" "ms-$id" "$(ps -o user:40= -p "$(prop MainPID)" | tr -d ' ')"
    is "AppArmor profile" "macro-server (unconfined)" "$(cat "/proc/$(prop MainPID)/attr/current")"
    is "journal" "macro-server: connected to the relay" "$(since | grep '^macro-server: connected')"

    echo "-- sealed exchanges"
    is "capabilities" '["macro-server-inventory-1", "macro-server-receipts-1", "macro-server-rights-1"]' \
        "$(call capabilities.read '{}' | python3 -Ic 'import json, sys; print(json.dumps(sorted(json.load(sys.stdin).get("capabilities", []))))')"
    is "rights" granted "$(call rights.read '{}' | field state)"
    is "inventory" "Synthetic server" "$(label)"
    is "function not qualified" capability_unavailable "$(call run.stop '{"operation_id":"operation-stop-recipe","run_id":"run-missing"}' | field error)"
    is "write" applied "$(call rights.set "$rights" | field receipt.state)"
    ;;
stop)
    pid=$(prop MainPID)
    echo "-- SIGTERM from systemd while the relay holds an answer"
    command '{"do":"hold"}' >/dev/null
    call inventory.read '{}' >answer.json & client=$!
    held() { [ "$(relay_state held)" = 1 ]; }
    wait_for 15 held; is "held answer" 1 "$(relay_state held)"
    mark
    systemctl stop --no-block "$unit"
    becomes 5 StatusText "Finishing the current work."
    sleep 3
    is "still finishing" "deactivating stop-sigterm $pid" "$(prop ActiveState) $(prop SubState) $(prop MainPID)"
    is "answer not delivered" 0 "$(stat -c %s answer.json)"
    command '{"do":"release"}' >/dev/null
    wait $client
    is "answer delivered" "Synthetic server" "$(field server_label <answer.json)"
    becomes 10 ActiveState inactive
    stopped
    is "no SIGKILL" 0 "$(since | grep -ci 'kill')"
    is "nothing left" 0 "$(pgrep -c -U "ms-$id")"

    echo "-- another process on the same space"
    start
    is "ActiveState" active "$(prop ActiveState)"
    is "new process" yes "$([ "$(prop MainPID)" != "$pid" ] && echo yes || echo no)"
    becomes 15 StatusText "$connected"
    is "second session" 2 "$(relay_state sessions)"
    is "earlier receipt" applied "$(call operation.read '{"operation_id":"operation-rights-recipe","operation":"rights.set"}' | field receipt.state)"
    is "write repeated once" true "$(call rights.set "$rights" | field replayed)"

    echo "-- SIGTERM sent to the process, during a full poll of 25 s"
    command '{"do":"poll","ms":25000}' >/dev/null
    # Let the current short poll end.
    sleep 2
    began=$(milliseconds)
    kill -TERM "$(prop MainPID)"
    becomes 60 ActiveState inactive
    elapsed=$(($(milliseconds) - began))
    command '{"do":"poll","ms":1000}' >/dev/null
    echo "     | stopped after $elapsed ms"
    is "bounded by the poll" yes "$([ $elapsed -lt 40000 ] && echo yes || echo no)"
    # Longer than RestartSec: a requested stop is not a failure.
    sleep 6
    stopped
    ;;
configure)
    echo "-- two providers and an MCP server, configured with the device of the association"
    is "unit stopped" inactive "$(prop ActiveState)"
    command '{"do":"confirmed"}' >confirmed.json
    offline configure configured
    sealed

    echo "-- the service starts again with these connections"
    before=$(relay_state sessions)
    start
    is "ActiveState" active "$(prop ActiveState)"
    becomes 15 StatusText "$connected"
    is "new session" $((before + 1)) "$(relay_state sessions)"
    is "inventory" "Synthetic server" "$(label)"
    # The installed program, beside the service. It takes no lock and writes nothing.
    as_space -p PrivateNetwork=yes "$server" diagnose --space-id "$id" --root "$state/spaces/$id" >diagnose.log 2>&1
    finding() { sed -n "s/  *$1  */ /p" diagnose.log; }
    is "sealed key" "ok" "$(finding vault.key | cut -d' ' -f1)"
    is "installed diagnosis" "ok 2 active model connections, each with its secret" "$(finding models)"
    is "stop" 0 "$(code systemctl stop "$unit")"
    stopped
    offline restored restored
    ;;
recover)
    echo "-- the host is absent"
    systemctl stop macro-server-host.socket macro-server-host.service
    before=$(relay_state sessions)
    start
    is "ready without the host" active "$(prop ActiveState)"
    unanswered() { since | grep -q 'the host does not answer yet'; }
    wait_for 10 unanswered
    is "reported once" 1 "$(since | grep -c 'the host does not answer yet')"
    is "StatusText" "$local_only" "$(prop StatusText)"
    is "relay not contacted" "$before" "$(relay_state sessions)"
    pid=$(prop MainPID)
    systemctl start macro-server-host.service
    becomes 40 StatusText "$connected"
    is "same process" "$pid" "$(prop MainPID)"

    echo "-- the relay is unreachable, then returns"
    port=$(sed 's/.*://' origin)
    iptables -I INPUT -p tcp --dport "$port" -j REJECT --reject-with tcp-reset
    becomes 45 StatusText "$offline"
    is "still active" "active $pid" "$(prop ActiveState) $(prop MainPID)"
    iptables -D INPUT -p tcp --dport "$port" -j REJECT --reject-with tcp-reset
    becomes 45 StatusText "$connected"
    is "inventory" "Synthetic server" "$(label)"

    echo "-- crash"
    kill -KILL "$pid"
    restarted() { [ "$(prop ActiveState)" = active ] && [ "$(prop MainPID)" != "$pid" ]; }
    wait_for 15 restarted
    is "restart" "active 1" "$(prop ActiveState) $(prop NRestarts)"
    becomes 15 StatusText "$connected"
    is "inventory" "Synthetic server" "$(label)"

    echo "-- policy changed while the space runs"
    pid=$(prop MainPID); mark
    # As the host does: a new file, renamed over the former one.
    policy=$state/policy/$id.json
    cp --preserve=all "$policy" "$policy.new"
    python3 -Ic 'import json, sys
policy = json.load(open(sys.argv[1])); policy["revision"] += 2
open(sys.argv[1], "w").write(json.dumps(policy))' "$policy.new"
    mv -T "$policy.new" "$policy"
    wait_for 20 restarted
    is "code 74" 1 "$(since | grep -c 'status=74')"
    is "restart" "active 2" "$(prop ActiveState) $(prop NRestarts)"
    becomes 15 StatusText "$connected"
    is "inventory" "Synthetic server" "$(label)"
    systemctl enable macro-server-host.socket macro-server-host.service 2>/dev/null
    sync
    ;;
reboot)
    # The relay lived in memory: nothing answers at its address any more.
    is "relay" inactive "$(systemctl is-active macro-recipe-relay.service)"
    is "unit and host" "active active" "$(systemctl is-active "$unit" macro-server-host.service | paste -sd' ')"
    becomes 20 StatusText "$offline"
    is "no connection claimed" 0 "$(journal | grep -c 'connected to the relay')"
    is "automatic restarts" 0 "$(prop NRestarts)"
    is "stop" 0 "$(code systemctl stop "$unit")"
    stopped

    echo "-- providers and MCP server after the restart of the machine"
    offline restored restored
    sealed

    echo "-- installed server again"
    rm -r "$dropin"; systemctl daemon-reload
    systemctl reset-failed "$unit" 2>/dev/null; mark
    is "start" 1 "$(code systemctl start "$unit")"
    is "unit" "failed 69 0" "$(prop ActiveState) $(prop ExecMainStatus) $(prop NRestarts)"
    is "storage of the recipe opened" 1 "$(since | grep -c "storage of space $id is valid")"
    is "never ready" 0 "$(since | grep -c '^Started ')"
    ;;
*) exit 64 ;;
esac
if [ $failed = 1 ] && [ -n "${unit:-}" ]; then journalctl -b -u "$unit" -u macro-server-host -u macro-recipe-relay -n 40 --no-pager | sed 's/^/     | /'; fi
exit $failed
