"""Check the pinned accounts template offline. Only --output writes files."""

import argparse
import hashlib
from pathlib import Path
import re

OPS = Path(__file__).resolve().parent
# ca85c8d33, ops/nginx/pilot.conf.example. Review routing before updating.
TEMPLATE = "98745d037bdfd7f6384326c698d420c83ba17c0f6c061d82753110b7adf7d647"


def hostname(value):
    labels = value.split(".")
    if (len(value) > 253 or len(labels) < 2 or labels[-1].isdigit()
            or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                   for label in labels)):
        raise argparse.ArgumentTypeError("expected a lowercase DNS name")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("template", type=Path)
    parser.add_argument("public", type=hostname)
    parser.add_argument("internal", type=hostname)
    parser.add_argument("client_id")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.public == args.internal or not re.fullmatch("[A-Za-z0-9._-]{1,128}", args.client_id):
        parser.error("use distinct hosts and a GitHub OAuth client ID")
    template = args.template.read_bytes()
    if hashlib.sha256(template).hexdigest() != TEMPLATE:
        parser.error("expected the accounts nginx template from ca85c8d33")
    # Keep both TLS servers, omit the HTTP redirect server.
    hosts = template.decode().split("server {", 2)[2]
    hosts = "server {" + hosts.replace("127.0.0.1:8443", "0.0.0.0:443")
    hosts = hosts.replace("pilot.example.invalid:8443", "pilot.example.invalid")
    hosts = hosts.replace("X-Forwarded-Port 8443", "X-Forwarded-Port 443")
    hosts = re.sub(r"pilot\.example\.invalid|accounts\.internal\.example\.invalid",
                   lambda m: args.public if m[0].startswith("pilot.") else args.internal, hosts)
    for prefix, name in [("", "public"), ("INTERNAL_", "internal")]:
        for suffix, ext in [("CERTIFICATE_CHAIN.pem", "pem"), ("PRIVATE_KEY.pem", "key")]:
            hosts = hosts.replace(f"/REPLACE_WITH_{prefix}{suffix}", f"/etc/macro-connect/{name}.{ext}")

    files = {
        "accounts.env": f"""MACRO_PILOT_ORIGIN=https://{args.public}
GITHUB_OAUTH_CLIENT_ID={args.client_id}
GITHUB_OAUTH_USER_AGENT=Macro-Preproduction
""",
        "relay.env": f"""MACRO_CONNECT_ORIGIN=https://{args.public}
MACRO_CONNECT_ACCOUNT_ORIGIN=https://{args.public}
MACRO_CONNECT_ACCOUNT_STATUS_ORIGIN=https://{args.internal}:8444
MACRO_CONNECT_ACCOUNT_STATUS_CA=/etc/macro-connect/internal-ca.pem
""",
        "hosts.conf": hosts,
        "gateway.conf": (OPS / "gateway.conf").read_text(),
        "edge.conf": (OPS / "edge.conf").read_text(),
        "macro-confirm-deletion": (OPS / "macro-confirm-deletion").read_text(),
    }
    for service in ("macro-accounts", "macro-connect", "macro-edge"):
        files[service + ".service"] = (OPS / (service + ".service.example")).read_text()
    if args.output:
        args.output.mkdir(mode=0o700)
        for name, content in files.items():
            (args.output / name).write_text(content)
        (args.output / "macro-confirm-deletion").chmod(0o755)
    print("Accounts template and parameters OK. TLS and running services unchecked.")


if __name__ == "__main__":
    main()
