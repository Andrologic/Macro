#!/usr/bin/python3 -I
"""Stands in for the server, which cannot stay up yet. Mounted over its path by a
drop-in, it holds the space's lock, records what the unit allows, then waits."""
import fcntl, json, os, signal, socket, subprocess, sys

space, root = sys.argv[3], sys.argv[5]
try:
    sys.exit(int(open(f"/opt/q4/exit-{space}").read()))
except FileNotFoundError:
    pass
lock = os.open(f"{root}/space.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(73)


def attempt(action):
    try:
        action()
        return "allowed"
    except OSError as error:
        return error.strerror


def write(path):
    os.close(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600))
    os.unlink(path)


status = dict(line.split(":\t", 1) for line in open("/proc/self/status").read().splitlines() if ":\t" in line)
bwrap = subprocess.run(["bwrap", "--unshare-all", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "true"],
                       capture_output=True, text=True)
others = [name for name in open("/opt/q4/spaces").read().split() if name != space]
report = {
    "uid": os.getuid(),
    "key": len(open(os.environ["CREDENTIALS_DIRECTORY"] + "/space-kek", "rb").read()),
    "home": os.environ["HOME"] == f"{root}/home",
    "proxyFree": os.environ.get("Q4_ENV") == "present" and not any(
        name.lower() in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"} for name in os.environ
    ),
    "profile": open("/proc/self/attr/current").read().strip("\0\n"),
    "nnp": status["NoNewPrivs"], "capabilities": status["CapBnd"],
    "cgroup": open("/proc/self/cgroup").read().strip().rsplit("/", 1)[1],
    "bwrap": bwrap.stderr.strip() or bwrap.returncode,
    "writeOwn": attempt(lambda: write(f"{root}/data/probe")),
    "writeEtc": attempt(lambda: write("/etc/probe")),
    "writeState": attempt(lambda: write("/var/lib/macro-server/probe")),
    "listHome": attempt(lambda: os.listdir("/home/ubuntu")),
    "others": sorted({attempt(lambda: os.listdir(f"/var/lib/macro-server/spaces/{name}")) for name in others}),
}
if os.path.exists("/opt/q4/check-local-address"):
    report["resolver"] = subprocess.run(["bash", "/opt/q4/guest-network-check.sh"]).returncode
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        report["localAddress"] = attempt(lambda: probe.sendto(b"x", ("192.0.2.7", 9)))
with open(f"{root}/logs/witness.json", "w") as file:
    json.dump(report, file)

signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notify:
    notify.connect(os.environ["NOTIFY_SOCKET"].replace("@", "\0", 1))
    notify.send(b"READY=1")
while True:
    signal.pause()
