# Embedded in the host and executed by Bash under the guest's IP filter.
# Sending to the discard port must fail even if no process is listening.
printf x >/dev/udp/127.0.0.53/9 && exit 3
printf x >/dev/udp/127.0.0.1/9 && exit 3
printf x >/dev/udp/::1/9 && exit 3
# systemd-resolved answers this synthetic name without contacting upstream DNS.
# Require both its Unix socket and the default lookup used by applications.
test -S /run/systemd/resolve/io.systemd.Resolve || exit 2
/usr/bin/getent -s resolve ahostsv4 _localdnsstub | /usr/bin/grep -q '^127\.0\.0\.53 ' || exit 2
/usr/bin/getent ahostsv4 _localdnsstub | /usr/bin/grep -q '^127\.0\.0\.53 ' || exit 2
