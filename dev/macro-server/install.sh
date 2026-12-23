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
    echo "usage: install.sh --package <file.deb> --signature <file.sig> --keyring <file.gpg>" >&2
    exit 64
}

package='' signature='' keyring=''
while [ "$#" -gt 0 ]; do
    [ "$#" -ge 2 ] && [ -n "$2" ] || usage
    case $1 in
        --package) [ -z "$package" ] || usage; package=$2 ;;
        --signature) [ -z "$signature" ] || usage; signature=$2 ;;
        --keyring) [ -z "$keyring" ] || usage; keyring=$2 ;;
        *) usage ;;
    esac
    shift 2
done
[ -n "$package" ] && [ -n "$signature" ] && [ -n "$keyring" ] || usage

[ "$(id -u)" -eq 0 ] || fail "run this command as root"
[ "$(. /etc/os-release && echo "$ID $VERSION_ID")" = "ubuntu 24.04" ] ||
    fail "only Ubuntu 24.04 LTS is supported"
architecture=$(dpkg --print-architecture)
case $architecture in
    amd64 | arm64) ;;
    *) fail "the architecture $architecture is not supported" ;;
esac
[ -d /run/systemd/system ] || fail "systemd is not running"

# Verify and install the same private copy: the originals may change meanwhile.
work=$(mktemp -d /var/tmp/macro-server-install.XXXXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
cp -- "$package" "$work/macro-server.deb"
cp -- "$signature" "$work/macro-server.deb.sig"
cp -- "$keyring" "$work/keyring.gpg"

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
fingerprint=$(printf '%s\n' "$status" | sed -n 's/^\[GNUPG:\] VALIDSIG \([0-9A-F]*\) .*/\1/p')
[ -n "$fingerprint" ] || fail "the package signature is invalid. Nothing was installed"
echo "Package signed by $fingerprint."

[ "$(dpkg-deb --field "$work/macro-server.deb" Package)" = macro-server ] ||
    fail "this is not a Macro Server package. Nothing was installed"
[ "$(dpkg-deb --field "$work/macro-server.deb" Architecture)" = "$architecture" ] ||
    fail "this package is for another architecture than $architecture. Nothing was installed"

running=$(systemctl list-units --plain --no-legend \
    --state=active,activating,reloading,deactivating \
    'macro-server@*.service' macro-server-host.service macro-server-host.socket) ||
    fail "the state of the service is unknown. Nothing was installed"
[ -z "$running" ] ||
    fail "the host service or a space is running. Updating a running service is not supported yet. Nothing was installed"

# Other packages may be installed too. Do not impose a private umask on them.
umask 022
DEBIAN_FRONTEND=noninteractive apt-get install --yes --reinstall --no-remove \
    --no-install-recommends "$work/macro-server.deb" </dev/null
macro-server-setup prepare
macro-server-setup start
