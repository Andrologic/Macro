"""Starts the real host through systemd's own socket activation, inside the test
sandbox only. Prints its notifications, the answer to one request and its status."""
import os, signal, socket, subprocess, sys, time

PATH = "/run/macro-server/host.sock"
os.makedirs(os.path.dirname(PATH), mode=0o755, exist_ok=True)
for path in (PATH, "/run/test/notify"):
    if os.path.lexists(path):
        os.unlink(path)
notify = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
notify.bind("/run/test/notify")
notify.settimeout(20)
variables = [f"--setenv={value}" for value in [*sys.argv[1:], "NOTIFY_SOCKET=/run/test/notify"]]
server = subprocess.Popen(
    ["systemd-socket-activate", f"--listen={PATH}", *variables, "/usr/lib/macro-server/macro-server", "host",
     "--state", "/var/lib/macro-server", "--config", "/etc/macro-server/host.json"],
    stderr=subprocess.PIPE, text=True)
try:
    while not os.path.exists(PATH):
        time.sleep(0.01)
    # This connection starts the service, and waits for it.
    client = socket.socket(socket.AF_UNIX)
    client.settimeout(20)
    client.connect(PATH)
    client.sendall(b'{"v":1,"op":"space.self","operationId":"operation-self"}\n')
    answer = client.makefile().readline().strip()
    ready = notify.recv(64).decode()
    server.send_signal(signal.SIGTERM)
    stopping = notify.recv(64).decode()
    _, errors = server.communicate(timeout=20)
except Exception as error:
    server.kill()
    sys.exit(f"{error!r}: {server.communicate()[1]}")
for line in errors.splitlines():
    if line.startswith("macro-server:"):
        print(line)
print(ready, answer, stopping, server.returncode)
