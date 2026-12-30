#!/bin/bash
# Invoked by cloud-init in the isolated account-lifecycle.sh guest only.
set -eEuo pipefail
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
[[ $(hostname -s) == macro-accounts-qa && -b /dev/disk/by-label/CIDATA && $(ls /sys/class/net) == lo ]]
systemd-detect-virt --vm --quiet
cd /mnt/rehearsal
[[ ! -e /var/lib/macro-server && ! -e /opt/macro && ! -e /opt/accounts ]]
[[ $(realpath -- "$0") == /mnt/rehearsal/account-guest.sh ]]

# Never forward raw output from setup, the database, or an account to the console.
report() { printf '<3>MACRO_ACCOUNT_TEST %s\n' "$*" >/dev/kmsg; }
trap 'report "failed at guest line $LINENO"; systemctl --no-block poweroff' ERR
exec >/root/guest.log 2>&1
sha256sum --quiet --strict -c payload.sha256
echo disposable >/run/macro-accounts-qa
systemctl stop systemd-timesyncd.service || true
if ! dpkg-query -W -f='${Status}' bubblewrap 2>/dev/null | grep -qx 'install ok installed'; then
    dpkg -i bubblewrap.deb
fi
mkdir -p /opt/macro /opt/accounts
tar -xzf run.tar.gz -C /usr/local/bin
tar -xzf accounts.tar.gz -C /opt/accounts
tar -xzf app.tar.gz -C /opt/macro
chmod -R u=rwX,g=rX,o=rX /opt/accounts /opt/macro
chmod 0755 /usr/local/bin/{node,bun}
install -m 0755 /usr/local/bin/nginx /usr/sbin/nginx
groupadd --system macro-deletion
for u in macro-accounts macro-connect macro-edge; do
    useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$u"
done
install -d -m 0755 /etc/macro-connect
install -d -m 0700 -o macro-accounts -g macro-accounts /var/lib/macro-accounts
(umask 077; openssl rand -base64 32 | tr "+/" "-_" | tr -d "=\n" >/etc/macro-connect/status-token)
install -m 0600 -o macro-accounts -g macro-accounts /etc/macro-connect/status-token /var/lib/macro-accounts/status-token
runuser -u macro-accounts -- sh -ec 'umask 077; openssl rand -base64 32 | tr "+/" "-_" | tr -d "=\n" > /var/lib/macro-accounts/key; echo "{}" >/var/lib/macro-accounts/identity'
# Exercise the exact staging generator and service units before simulating GitHub.
ops=/opt/macro/services/macro-connect/ops
out=/root/staging
python3 -B "$ops/prepare.py" /opt/accounts/ops/nginx/pilot.conf.example pilot.test status.test synthetic --output "$out"
install -m 0644 "$out"/*.service /etc/systemd/system/
install -m 0644 "$out"/*.conf /etc/macro-connect/
install -m 0600 "$out"/*.env /etc/macro-connect/
install -m 0755 "$out/macro-confirm-deletion" /usr/local/bin/
echo '127.0.0.1 pilot.test status.test' >>/etc/hosts
for cert in public internal; do
    name=pilot.test
    if [[ $cert == internal ]]; then name=status.test; fi
    base=/etc/macro-connect/$cert
    openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 4 \
        -subj "/CN=$name test CA" -addext basicConstraints=critical,CA:TRUE \
        -keyout "/root/$cert-ca.key" -out "$base-ca.pem" 2>/dev/null
    openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/CN=$name" \
        -keyout "$base.key" -out "/root/$cert.csr" 2>/dev/null
    printf 'subjectAltName=DNS:%s\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n' "$name" >"/root/$cert.ext"
    openssl x509 -req -in "/root/$cert.csr" -CA "$base-ca.pem" -CAkey "/root/$cert-ca.key" \
        -extfile "/root/$cert.ext" -days 4 -out "$base.pem"
    chmod 0644 "$base.pem" "$base-ca.pem"
    chgrp macro-edge "$base.key"
    chmod 0640 "$base.key"
done
echo 'MACRO_CONNECT_ACCOUNT_CA=/etc/macro-connect/public-ca.pem' >>/etc/macro-connect/relay.env
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/{macro-accounts,macro-connect,macro-edge}.service
systemctl start macro-connect macro-accounts macro-edge
cd /opt/macro

wait_for() {
    local end=$((SECONDS + $1))
    shift
    until "$@"; do
        (( SECONDS < end )) || return 1
        sleep 1
    done
}
ready() {
    # /me checks the request ID before it checks the session.
    [[ $(curl -s --max-time 2 --cacert /etc/macro-connect/public-ca.pem -o /dev/null -w '%{http_code}' \
        -H "x-request-id: request:$(cat /proc/sys/kernel/random/uuid)" \
        https://pilot.test/pilot/v1/me) == 401 ]]
}
socket=/run/macro-connect/deletion.sock
wait_for 30 test -S "$socket"
wait_for 30 ready
probe() { SSL_CERT_FILE=/etc/macro-connect/public-ca.pem python3 -B "$ops/probe.py" pilot.test --local; }
probe
systemctl reload macro-edge
probe
report 'ok generated units, HTTPS on 443, private account status and gateway reload'
runuser -u macro-accounts -- test ! -x /var/lib/macro-connect
report 'ok separate service accounts and private deletion socket'

# This temporary override is confined to a guest without a network adapter.
install -d -m 0755 /run/systemd/system/macro-accounts.service.d
cat >/run/systemd/system/macro-accounts.service.d/github.conf <<'EOF'
[Service]
Environment=MACRO_CHECK_IDENTITY=/var/lib/macro-accounts/identity
ExecStart=
ExecStart=/usr/local/bin/node --import tsx --import /opt/macro/services/macro-connect/test/account-github.mjs ops/pilot-server.mjs
EOF
systemctl daemon-reload
systemctl restart macro-accounts
wait_for 30 ready
probe

# Confirm only the phase name. Associations, account data and tokens stay in the guest.
client() { timeout 100 bun --no-env-file services/macro-connect/test/account-lifecycle.ts "$1"; }
state=/var/lib/macro-server
install -d -m755 /etc/macro-server
install -m644 /etc/macro-connect/public-ca.pem /etc/macro-server/relay-ca.pem
seed=/mnt/rehearsal
umask 077
timeout 200 sh "$seed/distribution/install.sh" --from "$seed/distribution" --fingerprint "$(cat "$seed/fingerprint")" \
    --manifest-sha256 "$(cat "$seed/manifest")" --relay https://pilot.test --retention-days 1 >/root/install.out &
installer=$!
link_ready() { grep -q '#association_id=' /root/install.out || ! kill -0 "$installer" 2>/dev/null; }
wait_for 110 link_ready
[[ $(grep -c '#association_id=' /root/install.out) == 1 ]]
read -r _ id <"$state/host/owner-imported"
[[ $id =~ ^[a-z2-7]{26}$ ]]
unit="macro-server@$id.service"
root="$state/spaces/$id"
policy="$state/policy/$id.json"
key="$state/keys/$id.cred"
user="ms-$id"
client pair
wait "$installer"
[[ $(dpkg-query -W -f='${Status}' macro-server) == 'install ok installed' ]]

# The two clocks below are wall times in the same guest. SQL reads do not modify product state.
inspect() {
    python3 -I - "$state/host/host.db" "$id" "$1" <<'PY'
import sqlite3, sys

def db(path):
    return sqlite3.connect("file:" + path + "?mode=ro", uri=True, timeout=4)

host = db(sys.argv[1])
relay = db("/var/lib/macro-connect/connect.db")
state, deadline, origin, account, instance = host.execute("""
    SELECT state, purge_after_ms, relay_origin, account_id, instance_id
    FROM host_spaces WHERE kind='owner' AND space_id=?""", (sys.argv[2],)).fetchone()
owner = open("/root/owner.id").read()
(identity, associated, revoked, ack), = relay.execute("SELECT instance_id, associated_at, revoked_at, acknowledged_at FROM instances")
deletion = relay.execute("SELECT confirmed_at FROM account_deletions WHERE account_id=?", (owner,)).fetchone()
if sys.argv[3] in ("active", "associated_at"):
    assert (state, deadline, account, instance) == ("active", None, owner, identity)
    assert not (deletion or revoked or ack)
    if sys.argv[3] == "associated_at":
        print(associated)
elif sys.argv[3] == "retired":
    assert (state, account, instance) == ("retired", owner, identity)
    assert deletion and ack >= revoked > 0 and deadline > 0
    print(deadline)
elif sys.argv[3] == "purged":
    assert (state, origin, account, instance) == ("purged", None, None, None)
    assert host.execute("PRAGMA integrity_check").fetchone() == ("ok",)
else:
    raise ValueError("Unexpected state")
PY
}
active() {
    inspect active
    systemctl is-active --quiet "$unit"
    [[ -d $root && -s $policy && -s $key && $(stat -c '%U' "$root") == "$user" ]]
}
active
report 'ok signed installation, Desktop association and logout preserved the space'

# Without Desktop or a mandate, the service must renew on its own. Check both the
# account endpoint at the proxy and the validation actually stored by the space.
rights() {
    runuser -u "$user" -- python3 -I - "$root/data/macro.db" <<'PY'
import sqlite3, sys
con = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True, timeout=4)
(validated, hold), = con.execute("SELECT rights_validated_at_ms, hold FROM server_space")
assert hold == "none" and validated > 0
assert not con.execute("SELECT 1 FROM server_mandates WHERE revoked_at IS NULL").fetchone()
print(validated)
PY
}
count_status() {
    awk -v kind="$1" '$2=="status" && int($3/100)==kind {n++} END{print n+0}' /var/lib/macro-edge/logs/macro-services.log
}
failed_status() { (( $(count_status 5) > $1 )); }
renewed() { [[ $(rights) -ge $1 ]]; }
pid() { systemctl show -p MainPID --value "$unit"; }
advance() {
    [[ $1 -gt $(date +%s) ]]
    date -u -s "@$1" >/dev/null
}
renew_in() {
    local previous requests process target
    previous=$(rights)
    requests=$(count_status 2)
    process=$(pid)
    target=$(( $(date +%s) + $1 * 60 ))
    advance "$target"
    wait_for 100 renewed "$((target * 1000))"
    [[ $(rights) -gt $previous && $(count_status 2) -gt $requests && $(pid) == "$process" && $process -gt 0 ]]
}
# The association receipt already sets rights_validated_at_ms. Let the running
# service finish its first independent validation before moving the wall clock.
# Allow one five-minute retry and two synchronization periods at startup.
associated=$(inspect associated_at)
wait_for 365 renewed "$((associated + 1))"
report 'ok initial validation by the running service superseded the association receipt'
renew_in 31
report 'ok running space renewed rights without Desktop or mandate after 31 minutes on the guest clock'

# Keep Connect reachable but make its account authority unavailable.
systemctl stop macro-accounts
previous=$(rights)
errors=$(count_status 5)
advance "$((previous / 1000 + 25 * 3600))"
wait_for 90 failed_status "$errors"
[[ $(rights) == "$previous" ]]
active
report 'ok status outage at plus 25 hours neither renewed rights nor retired the space'
errors=$(count_status 5)
systemctl restart "$unit"
wait_for 90 failed_status "$errors"
[[ $(rights) == "$previous" ]]
active
report 'ok space restart preserved the expired validation time'
systemctl start macro-accounts
wait_for 30 ready
renew_in 6
[[ $(rights) -gt $((previous + 86400000)) ]]
report 'ok rights renewed after status recovery with Desktop still closed'

# The account transaction finishes before the asynchronous transmission.
delivery() {
    journalctl -b -u macro-accounts -o cat --no-pager | grep -F "\"status\":\"$1\"" >/dev/null
}
systemctl stop macro-connect
client remove
wait_for 40 delivery retry
active
report 'ok no retirement until Connect receives confirmation'
before=$(date +%s)
systemctl start macro-connect
wait_for 30 test -S "$socket"
systemctl restart macro-accounts
wait_for 30 ready
wait_for 150 inspect retired
wait_for 40 delivery confirmed
deadline=$(inspect retired)
(( deadline >= (before + 86400) * 1000 && deadline < ($(date +%s) + 86401) * 1000 ))
report 'ok delivery resumed and the installed space acknowledged its own withdrawal'

retained() {
    [[ $(inspect retired) == "$deadline" && -d $root && ! -e $policy && ! -e $key ]]
    [[ $(stat -c '%U' "$root") == root ]]
    getent passwd "$user" >/dev/null
    runuser -u "$user" -- test ! -x "$root"
    [[ $(systemctl is-active "$unit" || true) == inactive && $(systemctl is-enabled "$unit" || true) == disabled ]]
    client verify
}
retained
report 'ok data protected, key and policy gone, other account active'
advance "$((deadline / 1000 - 60))"
systemctl restart macro-server-host.service
retained
(( $(date +%s) * 1000 < deadline ))
report 'ok one-day deadline and retained data survived a host service restart just before expiry'
advance "$((deadline / 1000 + 2))"
systemctl restart macro-server-host.service
wait_for 30 inspect purged
[[ ! -e $root && ! -e $policy && ! -e $key ]]
result=0
getent passwd "$user" >/dev/null || result=$?
(( result == 2 ))
client verify
report 'ok data, Linux user and local account identity purged at expiry, other account active'
systemctl restart macro-server-host.service
inspect purged
[[ ! -e $root ]]
report 'ok purge stable after a new service restart'
report complete
systemctl --no-block poweroff
