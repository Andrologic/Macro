"""Read-only public checks, plus local checks with --local on the deployed host."""

import argparse
from datetime import datetime, timezone
import http.client
import json
from pathlib import Path
import re
import socket
import ssl
import stat
import uuid

from prepare import hostname

ROOT = Path("/etc/macro-connect")
STATUS = "/internal/v1/account-status"


def check(ok, label):
    if not ok:
        raise SystemExit(f"FAILED: {label}")


def request(host, path, expected, *, internal=False, body=None, token=None):
    context = ssl.create_default_context(cafile=ROOT / "internal-ca.pem" if internal else None)
    conn = http.client.HTTPSConnection(host, 8444 if internal else 443, timeout=5, context=context)
    try:
        conn.connect()
        headers = {"X-Request-Id": f"request:{uuid.uuid4()}"}
        if internal:
            check(conn.sock.getpeername()[0] == "127.0.0.1", "internal peer")
        if token:
            headers["Authorization"] = "Bearer " + token
        if body is not None:
            headers["Content-Type"] = "application/json"
        conn.request("GET" if body is None else "POST", path,
                     None if body is None else json.dumps(body), headers)
        response = conn.getresponse()
        label = f"{host}{path} HTTP {response.status}"
        check(response.status == expected, label)
        print(label)
        if expected == 200:
            return json.loads(response.read(16384))
    finally:
        conn.close()


def local(public):
    env = dict(line.split("=", 1) for line in (ROOT / "relay.env").read_text().splitlines())
    check(env["MACRO_CONNECT_ORIGIN"] == env["MACRO_CONNECT_ACCOUNT_ORIGIN"] == f"https://{public}",
          "public origin")
    origin = env["MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN"]
    internal = hostname(origin.removeprefix("https://").removesuffix(":8444"))
    check(origin == f"https://{internal}:8444" and internal != public, "internal origin")
    check({addr[4][0] for addr in socket.getaddrinfo(internal, 8444)} == {"127.0.0.1"}, "internal DNS")
    for path, owner, mode in [
        ("/var/lib/macro-connect", "macro-connect", 0o700),
        ("/var/lib/macro-connect/connect.db", "macro-connect", 0o600),
        ("/var/lib/macro-accounts", "macro-accounts", 0o700),
        ("/var/lib/macro-accounts/accounts.sqlite", "macro-accounts", 0o600),
        ("/var/lib/macro-accounts/key", "macro-accounts", 0o600),
        ("/var/lib/macro-accounts/status-token", "macro-accounts", 0o600),
        ("/etc/macro-connect/status-token", "root", 0o600),
        ("/run/macro-connect", "macro-connect", 0o750),
    ]:
        file = Path(path)
        check(file.owner() == owner and stat.S_IMODE(file.lstat().st_mode) == mode, path)
    sock = Path("/run/macro-connect/deletion.sock")
    check(sock.is_socket() and sock.owner() == "macro-connect" and sock.group() == "macro-deletion"
          and stat.S_IMODE(sock.lstat().st_mode) == 0o660, "deletion socket")
    request(internal, "/pilot/health/live", 404, internal=True)
    request(internal, STATUS, 401, internal=True, body={})
    token = (ROOT / "status-token").read_text().strip()
    check(re.fullmatch(r"[A-Za-z0-9_-]{43}", token), "status credential")
    check(token == Path("/var/lib/macro-accounts/status-token").read_text().strip(),
          "matching status credentials")
    question = {"contract": "macro-account-status-1", "request_id": f"request:{uuid.uuid4()}",
                "account_id": f"account:{uuid.uuid4()}"}
    result = request(internal, STATUS, 200, internal=True, body=question, token=token)
    observed = datetime.fromisoformat(result["observed_at"].replace("Z", "+00:00"))
    check(abs((datetime.now(timezone.utc) - observed).total_seconds()) <= 60, "status clock")
    check(result["state"] == "inactive" and all(result[k] == v for k, v in question.items()),
          "status contract")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("public", type=hostname)
    parser.add_argument("--local", action="store_true")
    args = parser.parse_args()
    for path, state in [("live", "alive"), ("ready", "ready")]:
        check(request(args.public, "/pilot/health/" + path, 200)["status"] == state, path)
    request(args.public, "/pilot/v1/me", 401)
    request(args.public, STATUS, 404, body={})
    relay = request(args.public, "/pilot/v2/macro-server", 200)
    check("macro-server-1" in relay["contracts"] and {
        "macro-server-space-renewal-1", "macro-server-space-rights-1",
        "macro-server-account-deletion-1", "macro-server-device-rights-1",
    }.issubset(relay["extensions"]), "Connect capabilities")
    if args.local:
        local(args.public)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException) as error:
        raise SystemExit(f"Probe failed ({type(error).__name__})") from None
