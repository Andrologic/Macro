#!/bin/sh
# Installs Macro Server from a signed package. See docs/macro-server/installation.md.
set -eu
umask 077
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin

fail() {
    echo "macro-server: $*" >&2
    exit 1
}

usage() {
    [ "$#" -eq 0 ] || echo "macro-server: $*. Nothing was installed" >&2
    cat >&2 <<'USAGE'
usage: install.sh --from <https URL or directory> --fingerprint <signing key> [--manifest-sha256 <digest>] [configuration]
       install.sh --from <https URL or directory> --keyring <file.gpg> [--manifest-sha256 <digest>] [configuration]
       install.sh --package <file.deb> --signature <file.sig> --keyring <file.gpg> [configuration]
configuration, for the first installation: --relay <https://host> --retention-days <1 to 65535>
USAGE
    exit 64
}

from='' package='' signature='' keyring='' expected='' manifest='' relay='' retention=''
while [ "$#" -gt 0 ]; do
    [ "$#" -ge 2 ] && [ -n "$2" ] || usage
    case $1 in
        --package) [ -z "$package" ] || usage; package=$2 ;;
        --signature) [ -z "$signature" ] || usage; signature=$2 ;;
        --keyring) [ -z "$keyring" ] || usage; keyring=$2 ;;
        --from) [ -z "$from" ] || usage; from=${2%/} ;;
        --fingerprint) [ -z "$expected" ] || usage; expected=$2 ;;
        --manifest-sha256) [ -z "$manifest" ] || usage; manifest=$2 ;;
        --relay) [ -z "$relay" ] || usage; relay=$2 ;;
        --retention-days) [ -z "$retention" ] || usage; retention=$2 ;;
        *) usage ;;
    esac
    shift 2
done
if [ -n "$from" ]; then
    [ -z "$package$signature" ] && [ -n "$keyring$expected" ] || usage
else
    [ -n "$package" ] && [ -n "$signature" ] && [ -n "$keyring" ] && [ -z "$manifest" ] || usage
fi

# matches VALUE PATTERN: the whole value, on one line, follows this expression.
matches() {
    case $1 in *'
'*) return 1 ;; esac
    printf '%s\n' "$1" | grep -qxE -- "$2"
}

case $from in
    https://*) matches "$from" 'https://[!-~]+' || usage "the address of --from is invalid" ;;
    *://*) usage "--from only accepts an https:// address or a directory" ;;
esac
if [ -n "$expected" ]; then
    # As gpg prints it, with or without its spaces.
    expected=$(printf '%s' "$expected" | tr -d ' ' | tr a-f A-F)
    matches "$expected" '[0-9A-F]{40}' || usage "--fingerprint needs the 40 hexadecimal digits of the signing key"
fi
if [ -n "$manifest" ]; then
    matches "$manifest" '[0-9a-f]{64}' || usage "--manifest-sha256 needs 64 lowercase hexadecimal digits"
fi
# Same rules as the host, which refuses to start with another value.
if [ -n "$relay$retention" ]; then
    [ -n "$relay" ] && [ -n "$retention" ] || usage "--relay and --retention-days go together"
    label='[a-z0-9]([a-z0-9-]*[a-z0-9])?'
    matches "$relay" "https://$label(\\.$label)*(:[1-9][0-9]{0,4})?" ||
        usage "--relay must be https://host or https://host:port, in lowercase and without a final slash"
    authority=${relay#https://}
    port=${authority#"${authority%%:*}"}
    port=${port#:}
    host_name=${authority%%:*}
    [ "${#host_name}" -le 253 ] && [ "${port:-1}" -le 65535 ] && [ "${port:-1}" -ne 443 ] ||
        usage "the host or the port of --relay is invalid. Omit port 443"
    matches "$retention" '[1-9][0-9]{0,4}' && [ "$retention" -le 65535 ] ||
        usage "--retention-days must be between 1 and 65535"
fi

[ "$(id -u)" -eq 0 ] || fail "run this command as root"
[ "$(. /etc/os-release && echo "$ID $VERSION_ID")" = "ubuntu 24.04" ] ||
    fail "only Ubuntu 24.04 LTS is supported"
architecture=$(dpkg --print-architecture)
case $architecture in
    amd64 | arm64) ;;
    *) fail "the architecture $architecture is not supported" ;;
esac
[ -d /run/systemd/system ] || fail "systemd is not running"

config=/etc/macro-server/host.json
# These settings belong to the administrator, and an association depends on the relay.
if [ -n "$relay" ] && { [ -e "$config" ] || [ -L "$config" ]; }; then
    python3 -I -c 'import json, sys
with open(sys.argv[1]) as file: current = json.load(file)
# The optional restoration key is set separately by the administrator.
if isinstance(current, dict): current.pop("replacementPublicKey", None)
sys.exit(current != {"v": 1, "relayOrigin": sys.argv[2], "retentionDays": int(sys.argv[3])})
' "$config" "$relay" "$retention" 2>/dev/null ||
        fail "$config exists with other settings, or cannot be read. To keep it, omit --relay and --retention-days. Nothing was installed"
fi

# Verify and install the same private copy: the originals may change meanwhile.
work=$(mktemp -d /var/tmp/macro-server-install.XXXXXXXXXX)
stopped=''
finish() {
    result=$?
    trap - EXIT
    trap '' HUP INT TERM
    [ -z "$stopped" ] || recover
    rm -rf -- "$work"
    exit "$result"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

# fetch NAME FILE BYTES: copy a file of the distribution, of this size at most.
fetch() {
    case $from in
        https://*)
            curl --disable --globoff --proto '=https' --tlsv1.2 --fail --silent --show-error --location \
                --max-redirs 5 --connect-timeout 20 --speed-limit 1024 --speed-time 60 --retry 2 \
                --max-filesize "$3" --output "$2" -- "$from/$1" </dev/null
            ;;
        *) cp -- "$from/$1" "$2" ;;
    esac || fail "$1 cannot be read from $from. Nothing was installed"
}
verify_digest() {
    actual=$(sha256sum <"$2") || fail "cannot read $3. Nothing was installed"
    [ "${actual%% *}" = "$1" ] || fail "$3 does not match the selected release. Nothing was installed"
}
if [ -n "$from" ]; then
    case $from in
        https://*) command -v curl >/dev/null || fail "curl is missing. Install it, then try again. Nothing was installed" ;;
    esac
    # A generated command pins the signed manifest as well as the signing key.
    # Administrators using a key alone still use this list only for discovery.
    fetch SHA256SUMS "$work/list" 65536
    [ -z "$manifest" ] || verify_digest "$manifest" "$work/list" SHA256SUMS
    name=$(sed -nE "s/^[0-9a-f]{64}  (macro-server_[0-9][0-9A-Za-z.~+-]*_$architecture\\.deb)\$/\\1/p" "$work/list")
    matches "$name" 'macro-server_.*' ||
        fail "$from does not offer exactly one package for $architecture. Nothing was installed"
    fetch "$name" "$work/macro-server.deb" 536870912
    if [ -n "$manifest" ]; then
        verify_digest "$(awk -v file="$name" '$2 == file { print $1 }' "$work/list")" "$work/macro-server.deb" "$name"
        echo "Package matches the selected release."
    fi
    fetch "$name.sig" "$work/macro-server.deb.sig" 65536
    [ -n "$keyring" ] || fetch macro-server.gpg "$work/keyring.gpg" 65536
else
    cp -- "$package" "$work/macro-server.deb"
    cp -- "$signature" "$work/macro-server.deb.sig"
fi
[ -z "$keyring" ] || cp -- "$keyring" "$work/keyring.gpg"

# gpgv accepts every key of the keyring, and only those. An expired or revoked
# key can still give a valid signature, so the detailed status is checked too.
status=$(gpgv --homedir "$work" --keyring "$work/keyring.gpg" --weak-digest SHA1 --status-fd 1 \
    "$work/macro-server.deb.sig" "$work/macro-server.deb" 2>/dev/null) ||
    fail "the package signature is invalid. Nothing was installed"
signatures=$(printf '%s\n' "$status" | grep -E '^\[GNUPG:\] (GOODSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|BADSIG|ERRSIG) ' || true)
case $signatures in
    *'
'*) fail "the package must have exactly one signature. Nothing was installed" ;;
    '[GNUPG:] GOODSIG '*) ;;
    *) fail "the signing key is expired or revoked. Nothing was installed" ;;
esac
# The last field is the primary key, also when one of its subkeys signed. gpgv ignores a
# subkey that the primary key did not certify.
fingerprint=$(printf '%s\n' "$status" | sed -n 's/^\[GNUPG:\] VALIDSIG .* \([0-9A-F]\{40\}\)$/\1/p')
[ -n "$fingerprint" ] || fail "the package signature is invalid. Nothing was installed"
# A keyring that comes with the package proves nothing by itself.
[ -z "$expected" ] || [ "$fingerprint" = "$expected" ] ||
    fail "the package is signed by $fingerprint, not by the expected key. Nothing was installed"
echo "Package signed by $fingerprint."

[ "$(dpkg-deb --field "$work/macro-server.deb" Package)" = macro-server ] ||
    fail "this is not a Macro Server package. Nothing was installed"
[ "$(dpkg-deb --field "$work/macro-server.deb" Architecture)" = "$architecture" ] ||
    fail "this package is for another architecture than $architecture. Nothing was installed"

state=/var/lib/macro-server
policies=$state/policy
host=macro-server-host
# Spaces to start again. Kept until the host runs, so that a later run of this
# script can finish an update that a power cut interrupted.
record=$state/host/upgrade

# Two installations must not stop and start the same units.
exec 8>/run/macro-server-install.lock
flock -n 8 || fail "another installation is running. Nothing was installed"

# read_units: set `units` to what is not stopped, and `spaces` to the identifiers of
# the spaces. A unit that is starting or stopping has no state to preserve yet.
read_units() {
    units=$(systemctl list-units --plain --no-legend \
        --state=active,activating,reloading,deactivating \
        'macro-server@*.service' "$host.service" "$host.socket") || return 1
    changing=$(printf '%s\n' "$units" | awk 'NF && $3 != "active" { print $1 }')
    [ -z "$changing" ] || return 1
    units=$(printf '%s\n' "$units" | awk '{ print $1 }')
    spaces=$(printf '%s\n' "$units" | sed -n 's/^macro-server@\(.*\)\.service$/\1/p')
    valid_spaces
}

valid_spaces() {
    for id in $spaces; do
        case $id in *[!a-z2-7]*) return 1 ;; esac
        [ "${#id}" -eq 26 ] || return 1
    done
}

runs() {
    printf '%s\n' "$units" | grep -qxF -- "$1"
}

# Only the host starts the spaces again, so it must know each one that runs.
require_known() {
    [ -n "$spaces" ] || return 0
    known=$(python3 -I -c 'import sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=10)
for (space,) in db.execute("SELECT space_id FROM host_spaces WHERE state IN (?, ?, ?)",
                           ("associating", "active", "suspended")): print(space)
' "$state/host/host.db" 2>/dev/null) || fail "the spaces of the host cannot be read. $1"
    for id in $spaces; do
        printf '%s\n' "$known" | grep -qxF -- "$id" ||
            fail "the space $id is running, but the host would not start it again. $1"
    done
}

# Exit status 0: no work. 3: work in progress. Anything else proves nothing.
probe=$(cat <<'PYTHON'
import sqlite3, sys
mode, path = sys.argv[1:]
db = sqlite3.connect(f"file:{path}?mode={mode}", uri=True, timeout=10)
if mode == "rw":
    # PolicyGate::admit takes the writer lock before checking the policy.
    # Wait for any earlier admission to commit before reading the WAL snapshot.
    db.execute("BEGIN IMMEDIATE")
known, busy = db.execute("""SELECT (SELECT count(*) FROM server_space),
    EXISTS (SELECT 1 FROM server_runs WHERE ended_at_ms IS NULL)
    OR EXISTS (SELECT 1 FROM server_operations WHERE state = 'accepted')
    OR EXISTS (SELECT 1 FROM server_departures WHERE state = 'reserved')""").fetchone()
sys.exit(1 if known != 1 else 3 if busy else 0)
PYTHON
)

# require_idle MESSAGE: the server interrupts a run when it stops and never resumes
# it. The database is read as the account of the space: root never opens it.
require_idle() {
    for id in $spaces; do
        code=0
        setsid --wait setpriv --reuid "ms-$id" --regid "ms-$id" --clear-groups --no-new-privs \
            --inh-caps=-all --bounding-set=-all -- env -i LC_ALL=C PATH=/usr/bin:/bin \
            timeout 20 python3 -I -c "$probe" "${2:-ro}" "$state/spaces/$id/data/macro.db" \
            </dev/null >/dev/null 2>&1 8>&- || code=$?
        case $code in
            0) ;;
            3) fail "the space $id has work in progress, which an update would interrupt for good. Wait for its end or stop it, then try again. $1" ;;
            *) fail "the space $id is running and its work cannot be checked. $1" ;;
        esac
    done
}

write_record() {
    printf '%s\n' "$spaces" >"$record.new"
    sync -- "$record.new"
    mv -T -- "$record.new" "$record"
    sync -- "$state/host"
}

# Suspend an open policy, with the revision that the host would give it.
suspension=$(cat <<'PYTHON'
import json, sys
with open(sys.argv[1], "r+") as file:
    policy = json.load(file)
    if policy["admission"] == "open":
        policy.update(revision=policy["revision"] + 1, admission="closed", reason="suspended")
        file.seek(0)
        file.truncate()
        file.write(json.dumps(policy) + "\n")
PYTHON
)

# A suspended space admits no departure but finishes its work. Without a policy, it
# would stop within a second and interrupt a run that started since the first check.
suspend_admission() {
    for id in $spaces; do
        [ -e "$policies/$id.json" ] || continue
        cp --preserve=all -- "$policies/$id.json" "$work/$id.tmp"
        mv -T -- "$work/$id.tmp" "$work/$id.json"
        # Same temporary name as the host, which removes what a cut leaves here.
        cp --preserve=all -- "$policies/$id.json" "$policies/.new-$id"
        python3 -I -c "$suspension" "$policies/.new-$id" ||
            fail "the policy of the space $id cannot be suspended. Nothing was installed"
        sync -- "$policies/.new-$id"
        mv -T -- "$policies/.new-$id" "$policies/$id.json"
    done
    sync -- "$policies"
}

# Set the policies aside, as the host does when it cannot replace one: no space can
# start before the host writes them again from its own database.
close_admission() {
    for id in $spaces; do
        if [ -e "$policies/$id.json" ]; then
            mv -T -- "$policies/$id.json" "$policies/.closed-$id"
        elif [ ! -e "$policies/.closed-$id" ]; then
            fail "the policy of the space $id is missing. Nothing was installed"
        fi
    done
    sync -- "$policies"
}

# Only the host starts the spaces: it knows which ones are suspended or withdrawn.
start_host() {
    # Repeated updates must not reach the start limit of the units.
    systemctl reset-failed "$host.socket" "$host.service" 'macro-server@*.service' 2>/dev/null || true
    systemctl start "$host.service" || return 1
    rm -f -- "$record"
    failed=''
    for id in $spaces; do
        systemctl is-active --quiet "macro-server@$id.service" || failed="$failed macro-server@$id.service"
    done
}

# After a failure, run what is installed again, unless it is incomplete.
recover() {
    stopped=''
    if [ "$(dpkg-query --show --showformat='${Status}' macro-server 2>/dev/null)" != "install ok installed" ]; then
        echo "macro-server: the package is only partly installed, so the host and the spaces stay stopped. Correct the error above, then run this installation again." >&2
        return
    fi
    for id in $spaces; do
        [ -e "$work/$id.json" ] || continue
        rm -f -- "$policies/.new-$id" "$policies/.closed-$id"
        cp --preserve=all -- "$work/$id.json" "$policies/.new-$id" &&
            mv -T -- "$policies/.new-$id" "$policies/$id.json" || true
    done
    systemctl daemon-reload || true
    if start_host && [ -z "$failed" ]; then
        echo "macro-server: the installed version is running again with the same spaces." >&2
    else
        echo "macro-server: the host or a space did not start again. See: journalctl --unit=$host.service --unit='macro-server@*'" >&2
    fi
}

# Other packages may be installed too. Do not impose a private umask on them.
install_package() (
    umask 022
    DEBIAN_FRONTEND=noninteractive apt-get install --yes --reinstall --no-remove \
        --no-install-recommends "$@" "$work/macro-server.deb" </dev/null 8>&-
)

# An interrupted installation leaves a package that apt can neither reinstall nor, if
# dpkg itself was cut, touch at all. Complete this package only, as far as possible.
complete_package() {
    case $(dpkg-query --show --showformat='${db:Status-Status}' macro-server 2>/dev/null) in
        '' | installed | config-files | not-installed) ;;
        *) dpkg --configure macro-server </dev/null 8>&- || true ;;
    esac
}

# Written once the package is installed, and never over existing settings.
write_config() {
    if [ -z "$relay" ] || [ -e "$config" ]; then return 0; fi
    [ -d "${config%/*}" ] || mkdir -m 755 -- "${config%/*}"
    printf '{ "v": 1, "relayOrigin": "%s", "retentionDays": %s }\n' "$relay" "$retention" >"$config.new"
    chmod 644 -- "$config.new"
    sync -- "$config.new"
    mv -T -- "$config.new" "$config"
    sync -- "${config%/*}"
    echo "The configuration was written to $config."
}

cd /
read_units || fail "the host service or a space is starting or stopping, or its state is unknown. Try again later. Nothing was installed"
if [ -z "$units" ] && [ ! -e "$record" ]; then
    complete_package
    install_package
    write_config
    macro-server-setup prepare
    macro-server-setup start
    exit 0
fi

if [ ! -e "$record" ]; then
    { runs "$host.service" && runs "$host.socket"; } ||
        fail "only a part of the host service and its spaces is running. Start or stop all of it, then try again. Nothing was installed"
fi
[ -e "$config" ] ||
    fail "$config is missing, so the host could not start again. Nothing was installed"
require_known "Nothing was installed"
require_idle "Nothing was installed"
if [ -z "$units" ]; then
    complete_package
fi
# Find out now what would make apt refuse, and download what it needs.
install_package --simulate >/dev/null
install_package --download-only >/dev/null

finishing=''
if [ -e "$record" ] && ! runs "$host.service"; then
    # Some spaces may already be stopped: only the record knows them all.
    echo "Finishing the interrupted update."
    finishing=1
else
    write_record
fi
stopped=1
systemctl stop "$host.socket" "$host.service"
# The host may have started or stopped a space until now. No departure can follow.
read_units || fail "the state of a space is unknown. Nothing was installed"
[ -n "$finishing" ] || write_record
require_known "Nothing was installed"
suspend_admission
require_idle "Nothing was installed" rw
close_admission
for id in $spaces; do
    systemctl stop "macro-server@$id.service"
done
read_units && [ -z "$units" ] || fail "a unit did not stop. Nothing was installed"
spaces=$(cat -- "$record")
valid_spaces || fail "$record is invalid. Nothing was installed"

install_package
stopped=''
start_host ||
    fail "the new version is installed, but $host.service did not start. No space is running. See: journalctl --unit=$host.service. Then run this installation again"
[ -z "$failed" ] ||
    fail "the new version is installed and the host is running, but these units did not start:$failed. See: journalctl --unit=<unit>"
echo "Macro Server was updated. The host is running, with the spaces that were running before."
