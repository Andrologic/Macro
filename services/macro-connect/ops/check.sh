#!/bin/bash
# Offline regression check. All writes are confined to a disposable directory.
set -euo pipefail
umask 077
template=$(realpath -e "${1:?expected ops/nginx/pilot.conf.example}")
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
reject() {
    if "$@" >/dev/null 2>&1; then
        echo "Unexpected acceptance: $1" >&2
        exit 1
    fi
}
prepare=(python3 -B prepare.py "$template" pilot.test status.test example)
"${prepare[@]}"
"${prepare[@]}" --output "$work/out"
reject "${prepare[@]}" --output "$work/out"
reject python3 -B prepare.py "$template" pilot.test pilot.test example
reject python3 -B prepare.py "$template" 'bad.test;' status.test example
reject python3 -B prepare.py "$template" pilot.test status.test $'id\nOTHER=1'
reject python3 -B prepare.py /dev/null pilot.test status.test example
python3 -B probe.py --help >/dev/null
sh -n macro-confirm-deletion
cd "$work/out"
./macro-confirm-deletion withdraw-account account:example && exit 1 || test "$?" = 64
grep -Fxq 'MACRO_PILOT_ORIGIN=https://pilot.test' accounts.env
grep -Fxq 'MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN=https://status.test:8444' relay.env
grep -Fxq 'MACRO_CONNECT_ACCOUNT_ORIGIN=https://pilot.test' relay.env
grep -Fxq 'ExecStart=/usr/local/bin/node --import tsx ops/pilot-server.mjs' macro-accounts.service
reject grep -E 'REPLACE|8443|8080|example.invalid' hosts.conf
test "$(grep -c 'listen ' hosts.conf)" = 2
for directive in 'listen 0.0.0.0:443 ssl;' 'listen 127.0.0.1:8444 ssl;' \
    'location ^~ /internal/ { return 404; }' 'location = /internal/v1/account-status {' \
    'proxy_read_timeout 75s;' 'proxy_pass http://127.0.0.1:8787;' \
    'ssl_certificate /etc/macro-connect/public.pem;' 'ssl_certificate /etc/macro-connect/internal.pem;'; do
    grep -Fq "$directive" hosts.conf
done
echo 'Offline checks passed'
