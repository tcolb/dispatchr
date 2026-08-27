# M3 tests: WebSocket transport, bytes attach, retention, watch, hooks.
import base64, hashlib, json, os, socket, struct, sys, time

SOCK = os.environ.get("XDG_RUNTIME_DIR", "/tmp") + "/landline.sock"
WS_ADDR = os.environ["LANDLINE_WS_ADDR"]
WS_HOST, WS_PORT = WS_ADDR.rsplit(":", 1)
STATE = os.environ["LANDLINE_STUB_STATE"]
TOKEN = open(os.path.expanduser("~/.local/share/landline/ws-token")).read().strip()

def conn():
    s = socket.socket(socket.AF_UNIX); s.connect(SOCK); return s

def rpc(s, req):
    s.sendall((json.dumps(req) + "\n").encode())

def lines(s, timeout=5):
    s.settimeout(timeout)
    buf = b""
    while True:
        try:
            chunk = s.recv(65536)
        except socket.timeout:
            return
        if not chunk: return
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            yield json.loads(line)

def b64(data): return base64.b64encode(data).decode()

# --- minimal RFC6455 client (text frames only; server never masks) ---
class WS:
    def __init__(self, path):
        self.sock = socket.create_connection((WS_HOST, int(WS_PORT)))
        key = base64.b64encode(os.urandom(16)).decode()
        req = (f"GET {path} HTTP/1.1\r\nHost: {WS_ADDR}\r\nUpgrade: websocket\r\n"
               f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
               f"Sec-WebSocket-Version: 13\r\n\r\n")
        self.sock.sendall(req.encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = self.sock.recv(4096)
            if not chunk: break
            resp += chunk
        self.status = int(resp.split(b" ", 2)[1])
        self.buf = resp.split(b"\r\n\r\n", 1)[1] if b"\r\n\r\n" in resp else b""

    def _exact(self, n, timeout):
        self.sock.settimeout(timeout)
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk: raise EOFError("ws closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send_json(self, obj):
        payload = json.dumps(obj).encode()
        head = bytearray([0x81])
        n = len(payload)
        if n < 126: head.append(0x80 | n)
        elif n < 65536: head += bytes([0x80 | 126]) + struct.pack(">H", n)
        else: head += bytes([0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        head += mask
        self.sock.sendall(bytes(head) + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    def recv_json(self, timeout=5):
        while True:
            b0, b1 = self._exact(2, timeout)
            op, ln = b0 & 0x0F, b1 & 0x7F
            if ln == 126: ln = struct.unpack(">H", self._exact(2, timeout))[0]
            elif ln == 127: ln = struct.unpack(">Q", self._exact(8, timeout))[0]
            payload = self._exact(ln, timeout)
            if op in (1, 2):
                return json.loads(payload)
            if op == 9:  # ping -> pong
                mask = os.urandom(4)
                self.sock.sendall(bytes([0x8A, 0x80 | len(payload)]) + mask +
                                  bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
            elif op == 8:
                raise EOFError("ws close frame")

def spawn_req(name, cmd, cwd=None, rows=24, cols=80):
    return {"type": "spawn", "spawn": {"name": name, "cmd": cmd, "cwd": cwd,
            "template": None, "params": {}, "env": None, "image": None,
            "rows": rows, "cols": cols}}

def rowtext(row): return "".join(" " if (c["fl"] & 64) else (c["t"] or " ") for c in row["cells"]).rstrip()

def wait_exited(name):
    for _ in range(100):
        s = conn(); rpc(s, {"type": "ls"}); ls = next(lines(s)); s.close()
        st = [x["status"] for x in ls["sessions"] if x["name"] == name]
        if st and st[0]["state"] == "exited":
            return st[0]
        time.sleep(0.1)
    raise AssertionError(f"{name} never exited")

# 1. bad token is refused at the HTTP layer
bad = WS("/ws?token=wrong")
assert bad.status == 401, bad.status
print("ws auth: bad token rejected (401)")

# 2. hello negotiation over WS
w = WS(f"/ws?token={TOKEN}")
assert w.status == 101, w.status
w.send_json({"type": "hello", "version": 1})
h = w.recv_json()
assert h["type"] == "hello" and h["version"] == 1, h
assert {"frames", "bytes", "watch"} <= set(h["features"]), h
print("ws hello ok:", h["features"])

# 3. spawn + frames attach entirely over WS
w.send_json(spawn_req("net1", ["bash", "-lc", "echo WS_MARKER; exec sleep 30"]))
sp = w.recv_json()
assert sp["type"] == "spawned", sp
time.sleep(0.5)
wa = WS(f"/ws?token={TOKEN}")
wa.send_json({"type": "attach", "session": "net1", "mode": "frames"})
fr = wa.recv_json()
assert fr["type"] == "frame" and fr["frame"]["kind"] == "snapshot", fr
assert any("WS_MARKER" in rowtext(r) for r in fr["frame"]["lines"]), "marker not rendered"
print("ws frames attach ok")

# 4. bytes attach (unix): reconstruction snapshot carries the screen
a = conn()
rpc(a, {"type": "attach", "session": "net1", "mode": "bytes"})
msg = next(lines(a))
assert msg["type"] == "bytes", msg
dump = base64.b64decode(msg["data"])
assert b"WS_MARKER" in dump, dump[:200]
print(f"bytes reconstruction ok ({len(dump)} bytes)")
a.close()

# 5. live bytes stream: input flows in, raw output flows out
s = conn()
rpc(s, spawn_req("net2", ["bash", "-i"]))
assert next(lines(s))["type"] == "spawned"
time.sleep(0.5)
a = conn()
rpc(a, {"type": "attach", "session": "net2", "mode": "bytes"})
first = next(lines(a))
assert first["type"] == "bytes", first
rpc(a, {"type": "input", "data": b64(b"echo LIVE_$((6*7))\r")})
seen = b""
for msg in lines(a, timeout=5):
    if msg["type"] == "bytes":
        seen += base64.b64decode(msg["data"])
        if b"LIVE_42" in seen:
            break
assert b"LIVE_42" in seen, seen[-200:]
print("bytes live stream ok (input -> raw output)")
a.close()

# 5b. seq/ack correlation + stats (docs/PROFILING.md)
a = conn()
rpc(a, {"type": "attach", "session": "net2", "mode": "frames"})
first = next(lines(a))
assert first["type"] == "frame", first
rpc(a, {"type": "input", "data": b64(b"echo SEQ_$((2+3))\r"), "seq": 7})
acked = None
for msg in lines(a, timeout=5):
    if msg["type"] == "frame" and msg["frame"].get("ack") is not None:
        acked = msg["frame"]["ack"]
        break
assert acked is not None and acked >= 7, acked
print("seq/ack ok: frame acked seq", acked)
a.close()
s = conn()
rpc(s, {"type": "stats", "session": "net2"})
st = next(lines(s))
assert st["type"] == "stats", st
d = st["stats"]
assert d["inputs"] >= 1 and d["frames"] >= 1, d
assert d["input_latency_us"]["count"] >= 1, d
assert d["vt_diff_us"]["count"] >= 1, d
print("stats ok:", {k: d[k] for k in ("inputs", "frames", "frames_immediate", "frames_coalesced")})
s.close()

# 5c. template discovery
import pathlib
tdir = pathlib.Path(os.environ["LANDLINE_CONFIG_DIR"]) / "templates"
tdir.mkdir(parents=True, exist_ok=True)
(tdir / "e2e-agent.toml").write_text(
    'description = "e2e agent"\n'
    '[params]\n'
    'mode = { default = "fast" }\n'
    'branch = { required = true }\n'
    '[harness]\n'
    'cmd = ["bash", "-lc", "echo TEMPLATED"]\n'
)
s5 = conn()
rpc(s5, {"type": "templates"})
tl = next(lines(s5))
assert tl["type"] == "templates", tl
entry = next(t for t in tl["templates"] if t["name"] == "e2e-agent")
assert entry["description"] == "e2e agent", entry
pnames = {p["name"]: p for p in entry["params"]}
assert pnames["mode"]["default"] == "fast" and not pnames["mode"]["required"]
assert pnames["branch"]["required"]
assert entry["command"].startswith("bash"), entry
print("templates list ok:", [t["name"] for t in tl["templates"]])
rpc(s5, {"type": "environments"})
el = next(lines(s5))
assert el["type"] == "environments", el
names = [e["name"] for e in el["environments"]]
assert names[0] == "host", names
print("environments list ok:", names)
s5.close()

# 5d. chat view: hybrid interface via transcript tailing (claude format)
import shutil, tempfile
chat_cwd = tempfile.mkdtemp(prefix="landline-chat-")
slug = chat_cwd.replace("/", "-").replace(".", "-")
chat_tdir = os.path.expanduser(f"~/.claude/projects/{slug}")
ctpl = pathlib.Path(os.environ["LANDLINE_CONFIG_DIR"]) / "templates"
script = (
    'TDIR="$HOME/.claude/projects/$(pwd | tr /. --)"; '
    'mkdir -p "$TDIR"; sleep 1; '
    "echo '" + json.dumps({"type": "user", "message": {"role": "user", "content": "do the thing"}}) + "' >> \"$TDIR/e2e.jsonl\"; sleep 1; "
    "echo '" + json.dumps({"type": "assistant", "message": {"content": [
        {"type": "thinking", "thinking": "let me think"},
        {"type": "text", "text": "done!"},
        {"type": "tool_use", "id": "t1", "name": "Edit",
         "input": {"file_path": "/tmp/x.rs", "old_string": "a", "new_string": "b"}}]}}) + "' >> \"$TDIR/e2e.jsonl\"; sleep 1; "
    "echo '" + json.dumps({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}}) + "' >> \"$TDIR/e2e.jsonl\"; sleep 1; "
    "echo '" + json.dumps({"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": "task1", "name": "Task",
         "input": {"description": "scan", "subagent_type": "Explore", "prompt": "find it"}}]}}) + "' >> \"$TDIR/e2e.jsonl\"; sleep 1; "
    "echo '" + json.dumps({"type": "user", "isSidechain": True, "uuid": "u1", "parentUuid": None,
        "message": {"role": "user", "content": "find it"}}) + "' >> \"$TDIR/e2e.jsonl\"; sleep 1; "
    "echo '" + json.dumps({"type": "summary", "summary": "compacted stuff", "leafUuid": "x"}) + "' >> \"$TDIR/e2e.jsonl\"; sleep 1; "
    # An async subagent: spawn, launch ack (not a result), completion
    # notification (a "user message" that is really the result).
    "echo '" + json.dumps({"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": "ag1", "name": "Agent",
         "input": {"description": "spin", "subagent_type": "general-purpose", "prompt": "go"}}]}}) + "' >> \"$TDIR/e2e.jsonl\"; sleep 1; "
    "echo '" + json.dumps({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": "ag1",
         "content": [{"type": "text", "text": "Async agent launched successfully. agentId: z9"}]}]}}) + "' >> \"$TDIR/e2e.jsonl\"; sleep 1; "
    "echo '" + json.dumps({"type": "user", "message": {"role": "user", "content":
        "<task-notification>\n<task-id>z9</task-id>\n<tool-use-id>ag1</tool-use-id>\n"
        "<status>completed</status>\n<summary>Agent \"spin\" finished</summary>\n"
        "<result>SPUN</result>\n</task-notification>"}}) + "' >> \"$TDIR/e2e.jsonl\"; sleep 30"
)
(ctpl / "chatty.toml").write_text(
    "[chat]\nformat = \"claude\"\n[harness]\ncmd = [\"sh\", \"-c\", " + json.dumps(script) + "]\n"
)
s6 = conn()
rpc(s6, {"type": "spawn", "spawn": {"name": "chatty", "template": "chatty", "params": {},
        "cmd": None, "cwd": chat_cwd, "env": None, "image": None,
        "interface": "chat", "rows": 24, "cols": 80}})
sp6 = next(lines(s6))
assert sp6["type"] == "spawned", sp6
assert sp6["info"]["chat"] is True, sp6["info"]
assert sp6["info"]["interface"] == "chat", sp6["info"]
s6.close()
a6 = conn()
rpc(a6, {"type": "attach", "session": "chatty", "mode": "chat"})
items = []
statuses = []
for msg in lines(a6, timeout=20):
    if msg["type"] == "chat_snapshot":
        items.extend(msg["items"])
    elif msg["type"] == "chat_item":
        items.append(msg["item"])
    elif msg["type"] == "chat_status":
        statuses.append(msg["working"])
    if len(items) >= 10:
        break
kinds = [(i["role"], i["kind"]) for i in items]
assert ("user", "text") in kinds and ("assistant", "text") in kinds, kinds
assert ("assistant", "thinking") in kinds and ("assistant", "action") in kinds, kinds
assert ("tool", "action_result") in kinds, kinds
action = next(i for i in items if i["kind"] == "action")
assert action["tool"] == "Edit", action
assert action["category"] == "file_edit", action
assert (action["verb"], action["title"]) == ("Edit", "/tmp/x.rs"), action
assert action["target"] == "/tmp/x.rs", action
assert action["call_id"] == "t1", action
result = next(i for i in items if i["kind"] == "action_result")
assert result["call_id"] == "t1", result
assert result["ok"] is True, result
side = next(i for i in items if i.get("parent_call_id"))
assert side["parent_call_id"] == "task1", side
event = next(i for i in items if i["kind"] == "event")
assert event["category"] == "compaction", event
# The async subagent: its launch ack never becomes an item, and the
# completion notification lands as the spawn action's result.
spawn_action = next(i for i in items if i.get("call_id") == "ag1" and i["kind"] == "action")
assert spawn_action["category"] == "subagent", spawn_action
assert not any(
    i["kind"] == "action_result" and "agent launched" in i["text"] for i in items
), [i["text"][:40] for i in items]
assert not any("task-notification" in i["text"] for i in items), "notification leaked as text"
done = next(i for i in items if i.get("call_id") == "ag1" and i["kind"] == "action_result")
assert done["ok"] is True and done["text"] == "SPUN", done
assert len(statuses) >= 1, statuses
print("chat view ok:", kinds, "statuses:", statuses[:3])

# 5d-bis. interrupt: the daemon types the harness's declared stop key, so
# no client has to know it.
ai = conn()
rpc(ai, {"type": "attach", "session": "chatty", "mode": "frames"})
next(lines(ai))
rpc(ai, {"type": "interrupt"})
refused = any(m["type"] == "error" for m in lines(ai, timeout=1))
assert not refused, "interrupt refused"
print("interrupt ok: harness stop key typed")
ai.close()
a6.close()
s = conn(); rpc(s, {"type": "kill", "session": "chatty"}); next(lines(s)); s.close()

# 5e. interface axis: the same chat-capable template spawned terminal-only
# keeps its mirror shut (no chat attach), asking a mirror-less harness for
# chat is an error rather than a silent downgrade, and hybrid is offered by
# no harness today.
s7 = conn()
rpc(s7, {"type": "spawn", "spawn": {"name": "term-only", "template": "chatty", "params": {},
        "cmd": None, "cwd": chat_cwd, "env": None, "image": None,
        "interface": "terminal", "rows": 24, "cols": 80}})
sp7 = next(lines(s7))
assert sp7["type"] == "spawned", sp7
assert sp7["info"]["interface"] == "terminal", sp7["info"]
assert sp7["info"]["chat"] is False, sp7["info"]
s7.close()
a7 = conn()
rpc(a7, {"type": "attach", "session": "term-only", "mode": "chat"})
err = next(lines(a7))
assert err["type"] == "error", err
a7.close()
s7 = conn()
rpc(s7, {"type": "spawn", "spawn": {"name": "nope", "template": None, "params": {},
        "cmd": ["sleep", "5"], "cwd": chat_cwd, "env": None, "image": None,
        "interface": "chat", "rows": 24, "cols": 80}})
err = next(lines(s7))
assert err["type"] == "error" and "does not offer" in err["message"], err
s7.close()
s7 = conn()
rpc(s7, {"type": "spawn", "spawn": {"name": "hy", "template": "chatty", "params": {},
        "cmd": None, "cwd": chat_cwd, "env": None, "image": None,
        "interface": "hybrid", "rows": 24, "cols": 80}})
err = next(lines(s7))
assert err["type"] == "error" and "hybrid" in err["message"], err
s7.close()
print("interface axis ok: terminal spawn has no chat view; chat needs a mirror; no hybrid")
s = conn(); rpc(s, {"type": "kill", "session": "term-only"}); next(lines(s)); s.close()
shutil.rmtree(chat_tdir, ignore_errors=True)
shutil.rmtree(chat_cwd, ignore_errors=True)

# 6. watch: lifecycle events for a short-lived session, plus hooks
wch = conn()
rpc(wch, {"type": "watch"})
assert next(lines(wch))["type"] == "ok"
s = conn()
rpc(s, spawn_req("net3", ["bash", "-lc", "echo FINAL_MARKER"]))
assert next(lines(s))["type"] == "spawned"
kinds = []
for msg in lines(wch, timeout=5):
    if msg["type"] == "event" and msg["event"]["info"]["name"] == "net3":
        kinds.append(msg["event"]["kind"])
        if kinds == ["created", "exited"]:
            break
assert kinds == ["created", "exited"], kinds
ev_exited = wait_exited("net3")
print("watch ok: created + exited events")

# 7. postmortem attach: retained final screen in both modes
a = conn()
rpc(a, {"type": "attach", "session": "net3", "mode": "frames"})
got = list(lines(a, timeout=3))
assert got[0]["type"] == "frame" and got[0]["frame"]["kind"] == "snapshot", got[:1]
assert any("FINAL_MARKER" in rowtext(r) for r in got[0]["frame"]["lines"]), "final frame lost"
assert got[1]["type"] == "exited", got[1]
a.close()
a = conn()
rpc(a, {"type": "attach", "session": "net3", "mode": "bytes"})
got = list(lines(a, timeout=3))
assert got[0]["type"] == "bytes" and b"FINAL_MARKER" in base64.b64decode(got[0]["data"]), got[:1]
assert got[1]["type"] == "exited", got[1]
print("postmortem attach ok: final screen retained in both modes")
a.close()

# 8. hooks fired with session env vars
hooks_log = os.path.join(STATE, "hooks.log")
deadline = time.time() + 5
entries = ""
while time.time() < deadline:
    entries = open(hooks_log).read() if os.path.exists(hooks_log) else ""
    if "created net3" in entries and "exited net3:0" in entries:
        break
    time.sleep(0.1)
assert "created net3" in entries, entries
assert "exited net3:0" in entries, entries
print("hooks ok:", ", ".join(l for l in entries.splitlines() if "net3" in l))

# cleanup the long-lived sessions
for name in ("net1", "net2"):
    s = conn(); rpc(s, {"type": "kill", "session": name}); next(lines(s)); s.close()

print("ALL NET/INTEROP TESTS PASSED (ws, bytes attach, retention, watch, hooks)")
