#!/bin/bash
# Checks of service.sh, executed as root inside the disposable virtual machine only.
set -u
export LC_ALL=C
[ "$(systemd-detect-virt)" = kvm ] && cd /opt/macro-recipe || exit 1
state=/var/lib/macro-server
server=/usr/lib/macro-server/macro-server
config=/etc/macro-server/host.json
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
    is "declarations stored" yes "$(grep -rqs "${1:-conn_first}" "$state/spaces/$id" && echo yes || echo no)"
    is "keys readable in the space" 0 "$(grep -rls synthetic-key "$state/spaces/$id" | wc -l)"
    is "keys in the journal" 0 "$(journal | grep -c synthetic-key)"
}
# Read back a finished report: report_is NAME MODEL
report_is() {
    local summary="3 orders, from the $2 model"
    [ "$1" != confined ] || summary="write denied"
    is "$1: report in the inventory" "[\"succeeded\", \"succeeded\", \"report-$1\", \"$summary\"]" \
        "$(command "{\"do\":\"report\",\"report\":\"$1\"}" | field '')"
}
# Deployments, runs, requests to the first model, requests to the second one.
departures() { command '{"do":"departures"}' | field ''; }
# From the plan to the report: report NAME MODEL BEFORE PUBLISHED AFTER [APPROVED-REPORT]
report() {
    local name=$1 model=$2 before=$3 published=$4 after=$5 other=${6:-}
    ask() { command "{\"do\":\"$1\",\"report\":\"$name\"${2:-}}" | field ''; }
    local refused='["forbidden", ["rejected", "forbidden"]]'
    if [ "$name" = confined ]; then
        is "$name: exact command and address" '[["provider-first"], [["custom_scripts", "flow/steps/probe", null], ["local_network", "agents/analyst", "first"]]]' "$(ask propose)"
        is "$name: network approval alone" "$refused" "$(ask refuse ',"networkOnly":true')"
    else
        is "$name: address to approve" "[[\"provider-$model\"], [[\"local_network\", \"agents/analyst\", \"$model\"]]]" "$(ask propose)"
    fi
    is "$name: no approval" "$refused" "$(ask refuse)"
    [ -z "$other" ] || is "$name: approval of the report $other" "$refused" "$(ask refuse ",\"approved\":\"$other\"")"
    is "$name: launch without approval" not_found "$(ask launch)"
    # Longer than a pass of the service.
    sleep 3
    is "$name: no departure without approval" "$before" "$(departures)"
    is "$name: approved" applied "$(ask approve)"
    sleep 3
    is "$name: publication starts nothing" "$published" "$(departures)"
    is "$name: launch" applied "$(ask launch)"
    # A failed run or an error also ends the wait, then shows in the check.
    over() { [ "$(command "{\"do\":\"report\",\"report\":\"$name\"}" | field 1)" != active ]; }
    wait_for 60 over
    report_is "$name" "$model"
    is "$name: departures" "$after" "$(departures)"
}
sealed_exchanges() {
    is "capabilities" '["macro-server-connections-1", "macro-server-decisions-1", "macro-server-details-1", "macro-server-inventory-1", "macro-server-launch-1", "macro-server-lifecycle-1", "macro-server-mandates-1", "macro-server-providers-1", "macro-server-publication-1", "macro-server-receipts-1", "macro-server-rights-1", "macro-server-schedules-1", "macro-server-stop-1"]' \
        "$(call capabilities.read '{}' | python3 -Ic 'import json, sys; print(json.dumps(sorted(json.load(sys.stdin).get("capabilities", []))))')"
    is "rights" granted "$(call rights.read '{}' | field state)"
    is "inventory" "$(hostname)" "$(label)"
    is "stop of missing run" not_found "$(call run.stop '{"operation_id":"operation-stop-recipe","run_id":"run-missing"}' | field error)"
    is "write" applied "$(call rights.set "$rights" | field receipt.state)"
}
if [ -e space ]; then id=$(cat space) unit=macro-server@$(cat space).service; fi
# What a download address offers: offer NAME puts NAME.deb and its signature there. It
# only has the architecture of this machine, unlike a real distribution.
download=https://127.0.0.1:8444
offer() {
    local file
    file=macro-server_$(dpkg-deb --field "$1.deb" Version)_$(dpkg --print-architecture).deb
    rm -rf download; mkdir download
    cp "$1.deb" "download/$file"; cp "$1.sig" "download/$file.sig"; cp trusted.gpg download/macro-server.gpg
    (cd download && sha256sum "$file" >SHA256SUMS)
}
# Without the settings of the first installation, unless they are given.
install_from() { sh install.sh --from "$download" --fingerprint "$(cat trusted.fpr)" "$@"; }
rights='{"operation_id":"operation-rights-recipe","session_id":"session-second","device_id":"device-second","expected_generation":0,"permissions":["server.read"],"device_encryption_public_key":"BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU"}'

case $1 in
install)
    . /etc/os-release; echo "$PRETTY_NAME, $(uname -rm), $(systemctl --version | head -n1)"
    bench=service-relay
    case ${2:-} in connect | distribution) bench=connect-bench ;; esac
    systemd-run --quiet --unit=macro-recipe-relay --working-directory="$PWD" "$PWD/bun" "bench/v2/macro-server/$bench.js" "$PWD" "$PWD/recipe"
    if ! wait_for 15 test -S control.sock; then
        echo "FAIL local relay did not open its control socket"
        journalctl -b -u macro-recipe-relay -n 20 --no-pager
        exit 1
    fi
    is "local relay" 0 "$(relay_state sessions)"
    install -d -m 755 /etc/macro-server
    install -m 644 relay.pem /etc/macro-server/relay-ca.pem
    is "fresh machine" absent "$([ -e "$state" ] && echo present || echo absent)"

    echo "-- download over HTTPS, before anything is installed"
    [ "${2:-}" = distribution ] || offer server
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=macro-recipe -addext subjectAltName=IP:127.0.0.1 \
        -keyout download.key -out download.crt 2>/dev/null
    systemd-run --quiet --unit=macro-recipe-download --working-directory="$PWD/" python3 -Ic 'import functools, http.server, ssl
class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if not self.path.startswith("/plain/"): return super().do_GET()
        self.send_response(302); self.send_header("Location", "http://127.0.0.1:8445" + self.path[6:]); self.end_headers()
server = http.server.ThreadingHTTPServer(("127.0.0.1", 8444), functools.partial(Handler, directory="download"))
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); context.load_cert_chain("download.crt", "download.key")
server.socket = context.wrap_socket(server.socket, server_side=True); server.serve_forever()'
    wait_for 15 curl --insecure --silent --fail --output /dev/null "$download/SHA256SUMS"
    # Each refusal must have its own reason. They all return 1.
    refused() { is "$1" "1 1" "$(code "${@:3}") $(grep -c -- "$2" last.log)"; }
    refused "unknown certificate" 'SSL certificate problem' install_from
    cp download.crt /usr/local/share/ca-certificates/macro-recipe.crt
    update-ca-certificates >/dev/null 2>&1
    refused "redirection to plain HTTP" 'Protocol "http"' sh install.sh --from "$download/plain" --fingerprint "$(cat trusted.fpr)"
    refused "other announced key" 'not by the expected key' sh install.sh --from "$download" --fingerprint "$(cat other.fpr)"
    is "still nothing installed" "absent absent" \
        "$(dpkg -s macro-server >/dev/null 2>&1 && echo present || echo absent) $([ -e "$state" ] && echo present || echo absent)"
    ;;
associate)
    # The link is a one-time credential. Keep it out of argv and the logs.
    install -m 600 /dev/null associate.out
    install -m 600 /dev/null associate.log
    if [ "${2:-}" = distribution ]; then
        # A regular Ubuntu user runs the generated command, including its own sudo.
        timeout 180 sudo -u ubuntu sh command.sh >associate.out 2>associate.log &
    else
        timeout 180 sh install.sh --from "$download" --fingerprint "$(cat trusted.fpr)" \
            --relay "$(cat origin)" --retention-days 30 >associate.out 2>associate.log &
    fi
    process=$!
    link_ready() { grep -q '#association_id=' associate.out || ! kill -0 "$process" 2>/dev/null; }
    wait_for 110 link_ready
    if ! grep -q '#association_id=' associate.out; then
        sed -E '/association_id=|secret=/d' associate.log | tail -n 12
        kill -TERM "$process" 2>/dev/null || true
        wait "$process" || true
        echo "FAIL no association link"
        exit 1
    fi
    read -r _ id <$state/host/owner-imported
    echo "$id" >space
    unit=macro-server@$id.service
    mark
    is "package" "install ok installed" "$(dpkg-query -W -f '${Status}' macro-server)"
    is "configuration" "$(cat origin) 30 0:0:644" \
        "$(field relayOrigin <$config) $(field retentionDays <$config) $(stat -c %u:%g:%a $config)"
    is "notices" 3 "$(find /usr/share/doc/macro-server -type f -size +0 | wc -l)"
    is "no readiness before confirmation" 0 "$(journal | grep -c '^Started ')"
    is "no session" 0 "$(relay_state sessions)"
    sed -n 's/^.*#\(association_id=.*\)/\1/p' associate.out | head -n1 |
        python3 -Ic 'import json,sys; print(json.dumps({"do":"associate","fragment":sys.stdin.read().strip()}))' |
        curl --silent --show-error --max-time 70 --unix-socket control.sock http://relay/ --data-binary @- >decision.json
    wait "$process"
    is "association process" 0 $?
    is "link in system journal" 0 "$(journalctl -b -o cat | grep -c '#association_id=')"
    is "link emitted once" 1 "$(grep -c '#association_id=' associate.out)"
    if [ "${2:-}" = distribution ]; then
        is "installer verified before sudo" 1 "$(grep -cx 'install.sh: OK' associate.out)"
        is "pinned package verified" 1 "$(grep -Fxc 'Package matches the selected release.' associate.out)"
        is "association instructions" 1 "$(grep -c 'Macro Connect' associate.log)"
        is "offer fingerprint matches the link" yes "$(python3 -Ic '
import re
link = re.findall(r"&offer_sha256=([0-9a-f]{64})&", open("associate.out").read())
shown = re.findall(r"^Offer SHA-256:\n([0-9a-f]{64})$", open("associate.log").read(), re.M)
print("yes" if len(link) == 1 and shown == link else "no")')"
    fi
    : >associate.out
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
    sealed_exchanges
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
    is "answer delivered" "$(hostname)" "$(field server_label <answer.json)"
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
    start
    becomes 15 StatusText "$connected"
    is "provider generations after replay" '[["conn_first", 2, "active"], ["conn_second", 1, "active"]]' "$(command '{"do":"providers"}' | field '')"
    is "default model" first/synthetic-model "$(call providers.read '{}' | field default_model)"
    is "MCP connection" active "$(command '{"do":"mcp"}' | field '')"
    is "stop after settings" 0 "$(code systemctl stop "$unit")"
    stopped
    sealed

    echo "-- the service starts again with these connections"
    before=$(relay_state sessions)
    start
    is "ActiveState" active "$(prop ActiveState)"
    becomes 15 StatusText "$connected"
    is "new session" $((before + 1)) "$(relay_state sessions)"
    is "inventory" "$(hostname)" "$(label)"
    # The installed program, beside the service. It takes no lock and writes nothing.
    as_space -p PrivateNetwork=yes "$server" diagnose --space-id "$id" --root "$state/spaces/$id" >diagnose.log 2>&1
    finding() { sed -n "s/  *$1  */ /p" diagnose.log; }
    is "sealed key" "ok" "$(finding vault.key | cut -d' ' -f1)"
    is "installed diagnosis" "ok 2 active model connections, each with its secret" "$(finding models)"
    is "stop" 0 "$(code systemctl stop "$unit")"
    stopped
    offline restored restored
    ;;
reports)
    echo "-- two local models, declared from the device"
    becomes 15 StatusText "$connected"
    is "local network" approval_required "$(call capabilities.read '{}' | python3 -Ic 'import json, sys
print({item["capability"]: item["state"] for item in json.load(sys.stdin).get("agent_capabilities", [])}.get("local_network"))')"
    is "models" '["first/synthetic-model", "active", "active"]' "$(command '{"do":"models"}' | field '')"

    echo "-- reopen the configured providers before launching either report"
    is "stop after model setup" 0 "$(code systemctl stop "$unit")"
    stopped
    start
    becomes 15 StatusText "$connected"

    echo "-- a report with the default model"
    report default first '[0, 0, 0, 0]' '[1, 0, 0, 0]' '[1, 1, 2, 0]'
    echo "-- a report that names its model, at another address"
    report explicit second '[1, 1, 2, 0]' '[2, 1, 2, 0]' '[2, 2, 2, 2]' default

    echo "-- suspend and resume without losing the schedule, then remove it"
    is "deployment lifecycle" '[["active", "daily"], ["suspended", "daily"], ["active", "daily"], ["active", "manual"]]' \
        "$(command '{"do":"lifecycle","report":"default"}' | field '')"
    is "no launch during lifecycle changes" '[2, 2, 2, 2]' "$(departures)"

    echo "-- the reports after a restart of the service"
    is "stop" 0 "$(code systemctl stop "$unit")"
    stopped
    sealed provider-first
    start
    becomes 15 StatusText "$connected"
    report_is default first
    report_is explicit second
    sleep 3
    is "nothing started again" '[2, 2, 2, 2]' "$(departures)"

    echo "-- a daily report while the relay is unavailable"
    is "daily schedule" '["applied", true]' "$(command '{"do":"schedule","report":"default"}' | field '')"
    command '{"do":"disconnect","offline":true}' >/dev/null
    becomes 10 StatusText "$offline"
    calls() { command '{"do":"modelCalls"}' | field ''; }
    is "no early call" '[2, 2]' "$(calls)"
    delivered() { [ "$(calls)" = '[4, 2]' ]; }
    wait_for 45 delivered
    is "model reached while offline" '[4, 2]' "$(calls)"
    command '{"do":"disconnect","offline":false}' >/dev/null
    becomes 45 StatusText "$connected"
    sleep 6
    is "one scheduled report and a future date" '[1, "succeeded", "3 orders, from the first model", true]' \
        "$(command '{"do":"scheduledReport","report":"default"}' | field '')"
    is "no replay on reconnect" '[2, 3, 4, 2]' "$(departures)"

    echo "-- a direct command in the installed service, before the model"
    is "Bubblewrap installed" "install ok installed" "$(dpkg-query -W -f '${Status}' bubblewrap)"
    is "Bubblewrap >= 0.9.0" 0 "$(code dpkg --compare-versions "$(dpkg-query -W -f '${Version}' bubblewrap)" ge 0.9.0)"
    is "AppArmor profile" "macro-server (unconfined)" "$(cat "/proc/$(prop MainPID)/attr/current")"
    report confined first '[2, 3, 4, 2]' '[3, 3, 4, 2]' '[3, 4, 6, 2]'
    is "no command write in the run folders" "" "$(find "$state/spaces/$id/data/agsdl-working-folders" -name forbidden -print -quit || echo failed)"
    ;;
resilience)
    ask() { command "{\"do\":\"$1\"${2:-}}" | field ''; }
    # Deployments, runs, then the calls that each model received.
    counts() { is "$1" "$2" "$(departures)"; }
    deployment() { is "$1" "$2" "$(ask deployment ',"report":"default"')"; }
    # What a report shows once its run is over: verdict NAME VERSION EXPECTED
    verdict() {
        over() { ! [[ $(command "{\"do\":\"report\",\"report\":\"$1\"}" | field 1) =~ ^(active|stopping)$ ]]; }
        wait_for 60 over "$2"
        is "$1" "$3" "$(ask report ",\"report\":\"$2\"")"
    }
    calling() { [ "$(ask heldCalls)" = "$1" ]; }
    # Launch a version and leave its model without an answer.
    launch_held() {
        ask holdModels ',"held":true' >/dev/null
        is "launch" applied "$(ask launch ",\"report\":\"$1\"")"
        wait_for 30 calling 1
        is "model call in progress" 1 "$(ask heldCalls)"
    }
    answer() { ask holdModels ',"held":false' >/dev/null; }
    version() { dpkg-query -W -f '${Version}' macro-server; }
    update() { sh "${1:-install.sh}" --package newer.deb --signature newer.sig --keyring trusted.gpg; }
    # Longer than a pass of the planner, which records the end of a run for the
    # installer and starts what is due.
    settle() { sleep 6; }
    first='"3 orders, from the first model"' second='"3 orders, from the second model"'
    becomes 15 StatusText "$connected"
    is "models" '["first/synthetic-model", "active", "active"]' "$(ask models)"
    is "version 1" '["applied", false]' "$(ask publish ',"report":"default"')"
    is "daily schedule" '["applied", true]' "$(ask schedule ",\"report\":\"default\",\"seconds\":${DUE_SECONDS:-120}")"
    due=$(($(date +%s) + ${DUE_SECONDS:-120}))

    echo "-- systemctl stop during a model call"
    launch_held default
    pid=$(prop MainPID); mark; began=$(milliseconds)
    is "stop" 0 "$(code systemctl stop "$unit")"
    elapsed=$(($(milliseconds) - began)); echo "     | stopped after $elapsed ms"
    is "within TimeoutStopSec" yes "$([ $elapsed -lt 40000 ] && echo yes || echo no)"
    stopped
    is "no SIGKILL" 0 "$(since | grep -ci 'kill')"
    is "nothing left" 0 "$(pgrep -c -U "ms-$id")"
    is "call closed" 0 "$(ask heldCalls)"
    answer
    start
    becomes 15 StatusText "$connected"
    is "nothing left to reconcile" 1 "$(since | grep -c 'space resumed, 0 interrupted runs, 0 uncertain operations')"
    verdict "run stopped with the service" default '["interrupted", "interrupted", "report-default", null]'
    is "launch repeated" '["applied", true, true]' "$(ask repeat ',"report":"default"')"
    settle
    counts "nothing started again" '[1, 1, 1, 0]'
    deployment "schedule kept" '["active", 1, "kept"]'
    is "next launch" applied "$(ask launch ',"report":"default"')"
    verdict "next report" default "[\"succeeded\", \"succeeded\", \"report-default\", $first]"
    counts "one more run" '[1, 2, 3, 0]'

    echo "-- SIGKILL during a model call"
    launch_held default
    pid=$(prop MainPID); mark
    kill -KILL "$pid"
    restarted() { [ "$(prop MainPID)" -gt 0 ] && [ "$(prop MainPID)" != "$pid" ] && [ "$(prop ActiveState)" = active ]; }
    wait_for 20 restarted
    is "restart" "active 1" "$(prop ActiveState) $(prop NRestarts)"
    answer
    becomes 15 StatusText "$connected"
    is "interruption reported" 1 "$(since | grep -c 'space resumed, 1 interrupted runs, 0 uncertain operations')"
    verdict "run lost with the process" default '["interrupted", "interrupted", "report-default", null]'
    is "launch repeated" '["applied", true, true]' "$(ask repeat ',"report":"default"')"
    settle
    counts "nothing started again" '[1, 3, 4, 0]'
    deployment "schedule kept" '["active", 1, "kept"]'

    echo "-- another program, then another version, during a model call"
    launch_held default
    pid=$(prop MainPID) installed=$(version) policy=$(sha256sum "$state/policy/$id.json")
    is "update refused" 1 "$(code update)"; grep '^macro-server:' last.log | sed 's/^/     | /'
    is "reason" 1 "$(grep -c 'has work in progress' last.log)"
    is "nothing changed" "$installed $pid $policy" "$(version) $(prop MainPID) $(sha256sum "$state/policy/$id.json")"
    is "version 2" '["applied", false]' "$(ask publish ',"report":"updated"')"
    deployment "same deployment" '["active", 2, "kept"]'
    is "same call in progress" "1 active" "$(ask heldCalls) $(command '{"do":"report","report":"default"}' | field 1)"
    is "no second run beside it" "deployment_busy" "$(ask launch ',"report":"updated"')"
    answer
    verdict "admitted run ends on version 1" default "[\"succeeded\", \"succeeded\", \"report-default\", $first]"
    counts "publication started nothing" '[1, 4, 6, 0]'
    is "launch of version 2" applied "$(ask launch ',"report":"updated"')"
    verdict "version 2" updated "[\"succeeded\", \"succeeded\", \"report-default\", $second]"
    counts "one more run" '[1, 5, 6, 2]'

    echo "-- a run admitted while the update closes the admission"
    # The pause gives the space the time to notice how the admission was closed.
    sed 's|^suspend_admission$|touch /opt/macro-recipe/closing; while [ ! -e /opt/macro-recipe/admitted ]; do sleep 0.1; done; suspend_admission; sleep 3|' \
        install.sh >install-late.sh
    is "recipe hook" 1 "$(grep -c 'macro-recipe/closing' install-late.sh)"
    settle
    pid=$(prop MainPID)
    update install-late.sh >late.log 2>&1 & process=$!
    wait_for 60 test -e closing
    is "first check passed" yes "$([ -e closing ] && echo yes || echo no)"
    launch_held updated
    touch admitted
    wait "$process"
    is "update cancelled" 1 $?; grep '^macro-server:' late.log | sed 's/^/     | /'
    is "reason" 1 "$(grep -c 'has work in progress' late.log)"
    is "same program and process" "$installed $pid" "$(version) $(prop MainPID)"
    is "policy restored" "$policy" "$(sha256sum "$state/policy/$id.json")"
    is "call still in progress" "1 active" "$(ask heldCalls) $(command '{"do":"report","report":"updated"}' | field 1)"
    answer
    verdict "run finished" updated "[\"succeeded\", \"succeeded\", \"report-default\", $second]"
    counts "one more run" '[1, 6, 6, 4]'

    echo "-- version 3 and another program for a suspended deployment"
    is "suspend" applied "$(ask change ',"report":"updated","operation":"suspend"')"
    is "version 3" '["applied", true]' "$(ask publish ',"report":"latest"')"
    deployment "still suspended" '["suspended", 3, "kept"]'
    settle
    pid=$(prop MainPID)
    is "update" 0 "$(code update)"; tail -n 1 last.log | sed 's/^/     | /'
    is "installed version" "$(dpkg-deb --field newer.deb Version)" "$(version)"
    is "new process" yes "$([ "$(prop MainPID)" != "$pid" ] && echo yes || echo no)"
    becomes 30 StatusText "$connected"
    deployment "suspension, revision and schedule" '["suspended", 3, "kept"]'
    is "no launch while suspended" validation_failed "$(ask launch ',"report":"latest"')"
    verdict "earlier report" updated "[\"succeeded\", \"succeeded\", \"report-default\", $second]"
    is "earlier launch repeated" '["applied", true, true]' "$(ask repeat ',"report":"updated"')"
    is "resume" applied "$(ask change ',"report":"latest","operation":"resume"')"
    deployment "resumed" '["active", 3, "kept"]'
    settle
    counts "nothing started by the updates" '[1, 6, 6, 4]'

    echo "-- the deadline agreed before the updates, interrupted during its model call"
    left=$((due - $(date +%s))); echo "     | $left s before the deadline"
    is "deadline still ahead" yes "$([ $left -gt 5 ] && echo yes || echo no)"
    ask holdModels ',"held":true' >/dev/null
    wait_for $((left > 0 ? left + 30 : 30)) calling 1
    counts "one departure, on version 3" '[1, 7, 7, 4]'
    is "restart of the service" 0 "$(code systemctl restart "$unit")"
    answer
    becomes 15 StatusText "$connected"
    # Still within the minute during which a late departure is accepted.
    settle
    is "one scheduled run, not replayed" '[1, "interrupted", null, true]' "$(ask scheduledReport ',"report":"default"')"
    counts "no duplicate" '[1, 7, 7, 4]'
    deployment "next day" '["active", 3, "next"]'
    is "launch of version 3" applied "$(ask launch ',"report":"latest"')"
    verdict "version 3" latest "[\"succeeded\", \"succeeded\", \"report-default\", $first]"
    counts "one more run" '[1, 8, 9, 4]'
    ;;
connect)
    # The service of services/macro-connect, in its own process. See connect-bench.ts.
    # Its polls last 25 seconds, and the status only follows the end of one.
    # `report` has its own `ask`.
    bench() { command "{\"do\":\"$1\"${2:-}}" | field ''; }
    # How many messages of this operation the service accepted from Macro Server.
    seen() { command '{"do":"state"}' | python3 -Ic 'import json, sys; print(json.load(sys.stdin)["operations"].get(sys.argv[1], 0))' "$1"; }
    admin() { bench admin ",\"args\":[$1]"; }
    becomes 45 StatusText "$connected"

    echo "-- association: Desktop lost the answer, closed, and finds its receipt"
    is "Desktop" '["recover", "online"]' "$(bench desktop)"
    is "identity only from the account service" '["GET /pilot/v1/me"]' "$(command '{"do":"state"}' | field routes)"
    instance=$(admin '"instances"' | field 0.instance_id)
    is "active instances" '[null]' "$(admin '"instances"' | python3 -Ic 'import json, sys; print(json.dumps([item["revoked_at"] for item in json.load(sys.stdin)]))')"
    is "account in the policy of the host" "$(bench account)" "$(field account.accountId <"$state/policy/$id.json")"
    is "one session" 1 "$(relay_state sessions)"
    is "revocations synchronized" yes "$([ "$(seen mandate.sync)" -gt 0 ] && echo yes || echo no)"

    echo "-- sealed exchanges"
    sealed_exchanges

    echo "-- another device of the account, with read access"
    is "access given" '["applied", "accepted", ["server.read", "deployments.read", "runs.read"]]' "$(bench share ',"access":"read"')"
    is "read, then a missing right" '["accepted", "forbidden", "connected"]' "$(bench secondDevice)"

    echo "-- a report published and launched from Desktop"
    is "models" '["first/synthetic-model", "active", "active"]' "$(bench models)"
    report default first '[0, 0, 0, 0]' '[1, 0, 0, 0]' '[1, 1, 2, 0]'

    echo "-- the service stops, then crashes"
    pid=$(prop MainPID)
    for signal in SIGTERM SIGKILL; do
        [ $signal = SIGTERM ] && expected=0 || expected=SIGKILL
        is "$signal" $expected "$(bench stopService ",\"signal\":\"$signal\"")"
        becomes 45 StatusText "$offline"
        is "start" started "$(bench startService)"
        becomes 45 StatusText "$connected"
        is "same process, same session" "$pid 1" "$(prop MainPID) $(relay_state sessions)"
        is "inventory" "$(hostname)" "$(label)"
        is "earlier receipt" applied "$(call operation.read '{"operation_id":"operation-rights-recipe","operation":"rights.set"}' | field receipt.state)"
    done
    is "association kept by a new Desktop" '["online", "online"]' "$(bench desktop)"

    echo "-- Macro Server crashes, then renews the mandate in a new session"
    # Desktop reaches online before its first Operate inventory has finished.
    # Do not kill the server in the middle of that read.
    before_crash=$(bench refresh)
    is "Operate before crash" '["online", true]' "$before_crash"
    [ "$before_crash" = '["online", true]' ] || exit 1
    validated=$(seen mandate.validate)
    kill -KILL "$pid"
    restarted() { [ "$(prop MainPID)" -gt 0 ] && [ "$(prop MainPID)" != "$pid" ] && [ "$(prop ActiveState)" = active ]; }
    wait_for 20 restarted
    becomes 45 StatusText "$connected"
    is "new session" 2 "$(relay_state sessions)"
    renewed() { [ "$(seen mandate.validate)" -gt "$validated" ]; }
    wait_for 10 renewed
    is "mandate validated again" yes "$(renewed && echo yes || echo no)"
    is "renewals refused" 0 "$(journal | grep -Ec 'macro-server: a mandate (was|or the rights of the space were) not renewed:')"
    report_is default first
    is "nothing started again" '[1, 1, 2, 0]' "$(departures)"

    echo "-- the mandate is revoked while Macro Server is stopped"
    is "Operate" '["online", true]' "$(bench refresh)"
    is "stop" 0 "$(code systemctl stop "$unit")"
    is "revocation recorded" '[true, "pending"]' "$(bench revoke)"
    bench stopService ',"signal":"SIGKILL"' >/dev/null
    bench startService >/dev/null
    is "receipt after a crash of the service" pending "$(bench receipt)"
    start
    becomes 45 StatusText "$connected"
    applied() { [ "$(bench receipt)" != pending ]; }
    wait_for 40 applied
    is "receipt after the synchronization" revoked "$(bench receipt)"
    is "launch" mandate_revoked "$(bench launch ',"report":"default"')"
    is "no departure" '[1, 1, 2, 0]' "$(departures)"

    echo "-- the account service ends the session of the other device"
    is "session" closed "$(bench closeSecondDevice)"
    is "second device" '["unauthorized", "no server", "signed_out"]' "$(bench secondDevice)"
    is "first device" "$(hostname)" "$(label)"

    echo "-- nothing secret in the files of the service"
    is "instance found, secrets known, secrets found" '[true, true, 0]' "$(bench stored)"

    echo "-- the account is withdrawn explicitly, during a run"
    query() { python3 -Ic 'import sqlite3, sys
print(sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True).execute(sys.argv[2]).fetchall())' "$state/spaces/$id/data/macro.db" "$1"; }
    account=$(bench account)
    is "another report" '["applied", false]' "$(bench publish ',"report":"explicit"')"
    bench holdModels ',"held":true' >/dev/null
    is "launch" applied "$(bench launch ',"report":"explicit"')"
    calling() { [ "$(bench heldCalls)" = "$1" ]; }
    wait_for 30 calling 1
    is "model call in progress" 1 "$(bench heldCalls)"
    mark
    confirmation() { admin "\"withdraw-account\",\"$account\"" | field 0.instances.0.acknowledged_at; }
    is "recorded, not confirmed" null "$(confirmation)"
    # Without any command on this machine.
    ended() { [ "$(prop ActiveState)" = failed ]; }
    wait_for 60 ended
    is "service ended for good" "failed 78 0" "$(prop ActiveState) $(prop ExecMainStatus) $(prop NRestarts)"
    is "journal" "1 1" "$(since | grep -c 'closed for good') $(since | grep -c 'withdrawal acknowledged')"
    is "model call closed" 0 "$(bench heldCalls)"
    acknowledged=$(confirmation)
    is "confirmed" yes "$([ "$acknowledged" != null ] && echo yes || echo no)"
    closure="SELECT hold, (SELECT count(*) FROM server_mandates WHERE revoked_at IS NULL),
        (SELECT count(*) FROM server_connections WHERE state <> 'revoked'),
        (SELECT count(*) FROM server_runs), (SELECT count(ended_at_ms) FROM server_runs) FROM server_space"
    is "nothing left open" "[('association', 0, 0, 2, 2)]" "$(query "$closure")"
    is "Desktop" unauthorized "$(bench refused)"

    echo "-- another start only confirms again"
    before=$(relay_state sessions)
    start
    wait_for 60 ended
    is "ended again" "failed 78 0" "$(prop ActiveState) $(prop ExecMainStatus) $(prop NRestarts)"
    is "same confirmation, no session" "$acknowledged $before" "$(confirmation) $(relay_state sessions)"
    is "still closed" "[('association', 0, 0, 2, 2)]" "$(query "$closure")"
    bench stopService ',"signal":"SIGTERM"' >/dev/null
    is "unexpected failures of the service" "" "$(bench failures)"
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
    is "inventory" "$(hostname)" "$(label)"

    echo "-- crash"
    kill -KILL "$pid"
    restarted() {
        local next
        next=$(prop MainPID)
        [ "$next" -gt 0 ] && [ "$next" != "$pid" ] && [ "$(prop ActiveState)" = active ]
    }
    wait_for 15 restarted
    is "restart" "active 1" "$(prop ActiveState) $(prop NRestarts)"
    becomes 15 StatusText "$connected"
    is "inventory" "$(hostname)" "$(label)"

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
    is "inventory" "$(hostname)" "$(label)"

    echo "-- signed update of the associated service"
    pid=$(prop MainPID)
    key=$(sha256sum "$state/keys/$id.cred")
    settings=$(sha256sum $config)
    offer newer
    is "update with another relay" 1 "$(code install_from --relay https://other.example --retention-days 30)"
    is "still the same process" "$pid" "$(prop MainPID)"
    is "update" 0 "$(code install_from)"
    is "no new link" 0 "$(grep -c '#association_id=' last.log)"
    is "configuration unchanged" "$settings" "$(sha256sum $config)"
    is "installed version" "$(dpkg-deb --field newer.deb Version)" "$(dpkg-query -W -f '${Version}' macro-server)"
    is "credential unchanged" "$key" "$(sha256sum "$state/keys/$id.cred")"
    is "new process" yes "$([ "$(prop MainPID)" != "$pid" ] && echo yes || echo no)"
    becomes 30 StatusText "$connected"
    is "same association" "$(hostname)" "$(label)"
    is "receipt retained" applied "$(call operation.read '{"operation_id":"operation-rights-recipe","operation":"rights.set"}' | field receipt.state)"
    is "host enabled" "enabled enabled" "$(systemctl is-enabled macro-server-host.socket macro-server-host.service | paste -sd' ')"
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

    echo "-- resume an existing association without emitting another link"
    is "setup again" 0 "$(code timeout 40 macro-server-setup start)"
    is "no new link" 0 "$(grep -c '#association_id=' last.log)"
    is "running" active "$(prop ActiveState)"
    becomes 20 StatusText "$offline"
    ;;
*) exit 64 ;;
esac
if [ $failed = 1 ] && [ -n "${unit:-}" ]; then journalctl -b -u "$unit" -u macro-server-host -u macro-recipe-relay -n 40 --no-pager | sed 's/^/     | /'; fi
exit $failed
