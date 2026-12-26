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
chmod 0755 /usr/local/bin/{node,bun,nginx}
groupadd --system macro-deletion
for u in macro-accounts macro-connect macro-edge; do
    useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$u"
done
install -d -m 0755 /etc/macro-connect /etc/edge
install -d -m 0700 -o macro-accounts -g macro-accounts /var/lib/macro-accounts
install -d -m 0700 -o macro-edge -g macro-edge /var/lib/macro-edge /var/lib/macro-edge/logs
(umask 077; openssl rand -base64 32 | tr "+/" "-_" | tr -d "=\n" >/etc/macro-connect/status-token)
install -m 0600 -o macro-accounts -g macro-accounts /etc/macro-connect/status-token /var/lib/macro-accounts/status-token
runuser -u macro-accounts -- sh -ec 'umask 077; openssl rand -base64 32 | tr "+/" "-_" | tr -d "=\n" > /var/lib/macro-accounts/key; echo "{}" >/var/lib/macro-accounts/identity'
for cert in public internal; do
    openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 4 \
        -subj /CN=qa.example.invalid -addext subjectAltName=IP:127.0.0.1 -addext basicConstraints=critical,CA:FALSE \
        -keyout "/etc/edge/$cert.key" -out "/etc/edge/$cert.pem" 2>/dev/null
    chmod 0644 "/etc/edge/$cert.pem"
    chmod 0600 "/etc/edge/$cert.key"
    chown macro-edge:macro-edge "/etc/edge/$cert.key"
done
cp /opt/macro/services/macro-connect/ops/macro-connect.service.example /etc/systemd/system/macro-connect.service
cat >/etc/macro-connect/relay.env <<EOF
MACRO_CONNECT_ORIGIN=https://127.0.0.1:8443
MACRO_CONNECT_ACCOUNT_ORIGIN=https://127.0.0.1:8443
MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN=https://127.0.0.1:8444
MACRO_CONNECT_ACCOUNT_CA=/etc/edge/public.pem
MACRO_CONNECT_ACCOUNT_STATUS_CA=/etc/edge/internal.pem
EOF
cat >/usr/local/bin/confirm <<'EOF'
#!/bin/sh
exec /usr/local/bin/bun --no-env-file /opt/macro/services/macro-connect/src/deletion-client.ts /run/macro-connect/deletion.sock "$@"
EOF
chmod 0755 /usr/local/bin/confirm
cat >/etc/systemd/system/macro-accounts.service <<'EOF'
[Unit]
Description=Accounts test origin
After=network.target
[Service]
Type=exec
User=macro-accounts
Group=macro-accounts
SupplementaryGroups=macro-deletion
WorkingDirectory=/opt/accounts
StateDirectory=macro-accounts
StateDirectoryMode=0700
Environment=HOME=/var/lib/macro-accounts NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000
Environment=MACRO_PILOT_ORIGIN=https://127.0.0.1:8443 MACRO_TRUSTED_PROXY_IPS=127.0.0.1
Environment=MACRO_ACCOUNT_DB=/var/lib/macro-accounts/accounts.sqlite MACRO_PILOT_KEY_FILE=/var/lib/macro-accounts/key
Environment=MACRO_CONNECT_STATUS_TOKEN_FILE=/var/lib/macro-accounts/status-token MACRO_CONNECT_DELETION_COMMAND=/usr/local/bin/confirm
Environment=GITHUB_OAUTH_CLIENT_ID=synthetic GITHUB_OAUTH_USER_AGENT=Macro-tests MACRO_CHECK_IDENTITY=/var/lib/macro-accounts/identity
ExecStart=/usr/local/bin/node --import tsx --import /opt/macro/services/macro-connect/test/account-github.mjs ops/pilot-server.mjs
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
EOF
cat >/etc/edge/gateway.conf <<'EOF'
daemon off;
worker_processes 1;
pid edge.pid;
events {}
http {
  client_body_temp_path body;
  proxy_temp_path proxy;
  fastcgi_temp_path fastcgi;
  scgi_temp_path scgi;
  uwsgi_temp_path uwsgi;
  include /opt/macro/services/macro-connect/ops/edge.conf;
  include /etc/edge/hosts.conf;
}
EOF
sed -e 's/pilot.example.invalid/127.0.0.1/g' -e 's/accounts.internal.example.invalid/127.0.0.1/g' \
   -e 's@/REPLACE_WITH_CERTIFICATE_CHAIN.pem@/etc/edge/public.pem@g' -e 's@/REPLACE_WITH_PRIVATE_KEY.pem@/etc/edge/public.key@g' \
   -e 's@/REPLACE_WITH_INTERNAL_CERTIFICATE_CHAIN.pem@/etc/edge/internal.pem@g' -e 's@/REPLACE_WITH_INTERNAL_PRIVATE_KEY.pem@/etc/edge/internal.key@g' \
   /opt/accounts/ops/nginx/pilot.conf.example >/etc/edge/hosts.conf
cat >/etc/systemd/system/macro-edge.service <<'EOF'
[Unit]
Description=Private HTTPS gateway
After=network.target
[Service]
User=macro-edge
Group=macro-edge
WorkingDirectory=/var/lib/macro-edge
ExecStartPre=/usr/local/bin/nginx -t -e stderr -p /var/lib/macro-edge/ -c /etc/edge/gateway.conf
ExecStart=/usr/local/bin/nginx -e stderr -p /var/lib/macro-edge/ -c /etc/edge/gateway.conf
StateDirectory=macro-edge
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
[Install]
WantedBy=multi-user.target
EOF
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
    [[ $(curl -s --max-time 2 --cacert /etc/edge/public.pem -o /dev/null -w '%{http_code}' \
        -H "x-request-id: request:$(cat /proc/sys/kernel/random/uuid)" \
        https://127.0.0.1:8443/pilot/v1/me) == 401 ]]
}
socket=/run/macro-connect/deletion.sock
wait_for 30 test -S "$socket"
wait_for 30 ready
[[ $(stat -c '%a:%U:%G' /run/macro-connect) == 750:macro-connect:macro-deletion ]]
[[ $(stat -c '%a:%U:%G' "$socket") == 660:macro-connect:macro-deletion ]]
[[ $(stat -c '%a:%U' /var/lib/macro-connect) == 700:macro-connect ]]
[[ $(stat -c '%a:%U' /var/lib/macro-connect/connect.db) == 600:macro-connect ]]
runuser -u macro-accounts -- test ! -x /var/lib/macro-connect
report 'ok separate service accounts and private deletion socket'

# Confirm only the phase name. Associations, account data and tokens stay in the guest.
client() { timeout 100 bun --no-env-file services/macro-connect/test/account-lifecycle.ts "$1"; }
state=/var/lib/macro-server
install -d -m755 /etc/macro-server
install -m644 /etc/edge/public.pem /etc/macro-server/relay-ca.pem
seed=/mnt/rehearsal
umask 077
timeout 200 sh "$seed/distribution/install.sh" --from "$seed/distribution" --fingerprint "$(cat "$seed/fingerprint")" \
    --manifest-sha256 "$(cat "$seed/manifest")" --relay https://127.0.0.1:8443 --retention-days 1 >/root/install.out &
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
(identity, revoked, ack), = relay.execute("SELECT instance_id, revoked_at, acknowledged_at FROM instances")
deletion = relay.execute("SELECT confirmed_at FROM account_deletions WHERE account_id=?", (owner,)).fetchone()
if sys.argv[3] == "active":
    assert (state, deadline, account, instance) == ("active", None, owner, identity)
    assert not (deletion or revoked or ack)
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
