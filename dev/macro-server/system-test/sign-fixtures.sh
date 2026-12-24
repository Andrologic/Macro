#!/bin/bash
# Called only by the disposable VM recipes. The private key stays outside input/.
set -euo pipefail
work=$1
package=$2
newer=${3:-$2}
# Throwaway keys: one signs the package, the other must be refused.
mkdir -m 700 "$work/gpg"
export GNUPGHOME=$work/gpg
for name in trusted other; do
    gpg --batch --quiet --passphrase '' --quick-generate-key "$name" ed25519 sign 1d 2>/dev/null
    gpg --batch --quiet --output "$work/input/$name.gpg" --export "=$name"
    gpg --batch --with-colons --list-keys "=$name" | awk -F: '$1 == "fpr" { print $10; exit }' >"$work/input/$name.fpr"
done
cp -- "$package" "$work/input/server.deb"
# The same content, or the one of another build, under a later version for the updates.
dpkg-deb --raw-extract "$newer" "$work/newer"
sed -i 's/^Version: .*/&+q4/' "$work/newer/DEBIAN/control"
dpkg-deb --root-owner-group -Zgzip --build "$work/newer" "$work/input/newer.deb" >/dev/null
for name in server newer; do
    gpg --batch --quiet --local-user '=trusted' --output "$work/input/$name.sig" --detach-sign "$work/input/$name.deb"
done
