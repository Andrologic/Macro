# Sourced by transfer.sh --in-place. One VM, two successive Connect bindings.
is "ready before the first deadline" yes "$([ "$(now)" -lt "$early" ] && echo yes || echo no)"
is "no model request yet" '[0,0,0]' "$(calls)"
must
wait_until $((early + 12000))
phase source source-ran
is "original instance alone" '[2,0,0]' "$(calls)"
must
phase source restore-reinstall
must
is "source instance" '"revoked"' "$(do_ revoke)"
is "no confirmation yet" false "$(do_ acknowledged)"
phase source withdraw
is "withdrawal acknowledged" true "$(do_ acknowledged)"
must
phase source restore-local
must

start_resume source
is "same machine, space and account, new instance and key" true "$(do_ replaced)"
finish_resume
phase source resumed
is "connection to authorize again" '[["reauth_required"],["active"]]' "$(do_ connect '"machine":"target"')"
is "late report approved again" '["applied",2]' "$(do_ publish '"machine":"target","report":"late"')"
is "late deadline kept" "$late" "$(do_ planned '"machine":"target","report":"late"')"
is "ready before the late deadline" yes "$([ "$(now)" -lt "$late" ] && echo yes || echo no)"
is "nothing started by the return" '[2,0,0]' "$(calls)"
must
wait_until $((late + 12000))
phase source target-ran
is "replacement alone" '[2,2,0]' "$(calls)"
must
phase source restore-diagnose
must

before=$(boot_id source)
for name in relay model; do cut_tunnel source "$name"; done
remote source sudo systemctl reboot || true
wait_boot source "$before"
for name in relay model; do tunnel source "$name"; done
phase source target-ran
sleep 12
phase source target-ran
is "nothing started again" '[2,2,0]' "$(calls)"
must
phase source restore-archive
must
echo "In-place restoration passed (${SECONDS} s)."
