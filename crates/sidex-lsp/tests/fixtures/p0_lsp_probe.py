#!/usr/bin/env python3
"""Local deterministic LSP fixture recording the real client's wire messages."""
import json
import sys

events = []


def send(message):
    payload = json.dumps(message, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(f"Content-Length: {len(payload)}\r\n\r\n".encode() + payload)
    sys.stdout.buffer.flush()


while True:
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if not line:
            sys.exit(0)
        if line in (b"\r\n", b"\n"):
            break
        key, value = line.decode().split(":", 1)
        headers[key.lower()] = value.strip()
    data = json.loads(sys.stdin.buffer.read(int(headers["content-length"])))
    method = data.get("method")
    if method == "initialize":
        root = data["params"]["rootUri"]
        sync_kind = 1 if root.endswith("/full") else 2
        capabilities = {"hoverProvider": True, "textDocumentSync": {"openClose": True, "change": sync_kind}}
        if root.endswith("/numeric"):
            capabilities["textDocumentSync"] = 2
        send({"jsonrpc": "2.0", "id": data["id"], "result": {"capabilities": capabilities}})
    elif method in ("textDocument/didOpen", "textDocument/didChange", "textDocument/didClose"):
        events.append({"method": method, "params": data["params"]})
    elif method == "textDocument/hover":
        send({"jsonrpc": "2.0", "id": data["id"], "result": {"events": events}})
    elif "id" in data:
        send({"jsonrpc": "2.0", "id": data["id"], "result": None})
