#!/usr/bin/python3 -I
"""One local command to the host, or a client that stays silent for some seconds."""
import json, socket, sys, time

client = socket.socket(socket.AF_UNIX)
client.settimeout(30)
client.connect("/run/macro-server/host.sock")
if sys.argv[1] == "silent":
    client.sendall(b'{"v":1,')
    time.sleep(2.5)
    sys.exit()
fields = dict(field.split("=", 1) for field in sys.argv[2:])
try:
    client.sendall(json.dumps({"v": 1, "op": sys.argv[1], "operationId": "operation-q4", **fields}).encode() + b"\n")
except BrokenPipeError:
    pass  # Refused before the request was read. The answer is already there.
answer = json.loads(client.makefile().readline())
result = answer.get("result", {})
print(answer.get("code") or " ".join(result[name] for name in ("spaceId", "state", "instanceId") if result.get(name)))
