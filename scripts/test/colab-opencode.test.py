import hashlib
import http.server
import json
import os
from pathlib import Path
import runpy
import secrets
import subprocess
import sys
import tempfile
import threading
import traceback
import unittest
from unittest.mock import MagicMock, patch

SCRIPT = Path(__file__).resolve().parents[1] / "colab-opencode.py"
APP = runpy.run_path(str(SCRIPT))
DIGEST = "d" * 64


class BaselineTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.token = secrets.token_hex(32).encode()
        self.pid = str(os.getpid())
        self.url = "http://127.0.0.1:11434"
        self.inventory = self.root / "inventory"
        self.rows("127.0.0.1:11434", self.pid)
        fake_ss = self.root / "ss"
        fake_ss.write_text('#!/bin/sh\ncat "' + str(self.inventory) + '"\n')
        fake_ss.chmod(0o700)
        self.env = {"PATH": str(self.root) + ":" + os.defpath,
                    "HOME": str(self.root)}
        self.runner = self.root / "kaoiro"
        self.runner.write_text("#!" + sys.executable + """
import hashlib, os, pathlib, sys
assert len(sys.argv) == 3 and sys.argv[1] == "runner"
with open(os.devnull, "rb+") as null:
    assert all(os.path.sameopenfile(fd, null.fileno()) for fd in (0, 1, 2))
token = os.environ["KAOIRO_RUNNER_TOKEN"].encode()
assert "OTHER_SECRET" not in os.environ
pathlib.Path(sys.argv[2]).with_suffix(".ran").write_text(
    hashlib.sha256(token).hexdigest())
""")
        self.runner.chmod(0o700)
        self.config = self.root / "test.json"
        self.config.write_text("{}")
        self.ran = self.config.with_suffix(".ran")
        node_sha = hashlib.sha256(Path(sys.executable).read_bytes()).hexdigest()
        self.argv = [self.url, self.pid, sys.executable,
                     node_sha,
                     str(self.runner),
                     hashlib.sha256(self.runner.read_bytes()).hexdigest(),
                     str(self.config), hashlib.sha256(b"{}").hexdigest()]

    def rows(self, address, owner):
        self.inventory.write_text(f'LISTEN 0 16 {address} *:* '
                                  f'users:(("test",pid={owner},fd=4))\n')

    def invoke(self, *args, token=b"", ok=True):
        result = subprocess.run([sys.executable, str(SCRIPT), *args],
                                input=token, capture_output=True, env=self.env)
        self.assertNotIn(self.token, result.stdout)
        self.assertNotIn(self.token, result.stderr)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        return result.stdout

    def test_digest(self):
        self.invoke("prepare", str(self.config), self.argv[-1])
        self.invoke("prepare", str(self.config), DIGEST, ok=False)
        for index in (3, 5, 7):
            args = self.argv.copy()
            args[index] = DIGEST
            self.invoke("start", "--token-stdin", *args,
                        token=self.token, ok=False)
            self.assertFalse(self.ran.exists())

    def test_launch(self):
        with patch.dict(os.environ, self.env, clear=True):
            child = APP["launch"](SCRIPT, self.argv, lambda: self.token)
            self.assertEqual(child.wait(timeout=5), 0)
        self.assertEqual(self.ran.read_text(),
                         hashlib.sha256(self.token).hexdigest())

    def test_handoff_failure(self):
        child = MagicMock()
        child.stdin.write.side_effect = OSError(self.token)

        def failed_read():
            raise ValueError(self.token)

        with patch.dict(os.environ, self.env, clear=True), patch.object(
            subprocess, "Popen", return_value=child
        ) as popen:
            for read in (failed_read, lambda: self.token):
                try:
                    APP["launch"](SCRIPT, self.argv, read)
                except APP["Refusal"] as error:
                    self.assertEqual(str(error), "runner handoff failed")
                    self.assertIsNone(error.__context__)
                    self.assertIsNone(error.__cause__)
                    for frame, _ in traceback.walk_tb(error.__traceback__):
                        if frame.f_code is APP["launch"].__code__:
                            private = {"token", "read_secret", "child"}
                            self.assertTrue(private.isdisjoint(frame.f_locals))
                else:
                    self.fail("expected handoff refusal")
            self.assertEqual(popen.call_count, 1)
            for name in ("stdout", "stderr"):
                self.assertEqual(popen.call_args.kwargs.get(name),
                                 subprocess.DEVNULL)
            child.terminate.assert_called_once()
            child.wait.assert_called_once()

    def test_secret_boundary(self):
        control = subprocess.run([sys.executable, "-c",
                                  "import os,sys; s=sys.stdin.buffer.read(); "
                                  "os.write(1,s); os.write(2,s)"],
                                 input=self.token,
                                 capture_output=True, check=True)
        self.assertIn(self.token, control.stdout)
        self.assertIn(self.token, control.stderr)
        invalid = [b"", b"invalid", self.token + b"\nX", self.token + b"x" * 99]
        for bad in invalid:
            self.invoke("start", "--token-stdin", *self.argv,
                        token=bad, ok=False)
            self.assertFalse(self.ran.exists())
        self.env["OTHER_SECRET"] = "synthetic"
        self.invoke("start", "--token-stdin", *self.argv, token=self.token)
        self.assertTrue(self.ran.exists())

    def test_ambient(self):
        for name in APP["CREDENTIALS"]:
            with self.subTest(name=name):
                self.env[name] = ""
                self.invoke("prepare", str(self.config), self.argv[-1],
                            ok=False)
                self.invoke("start", "--token-stdin", *self.argv,
                            token=self.token, ok=False)
                self.assertFalse(self.ran.exists())
                del self.env[name]

    def test_listeners(self):
        self.invoke("listen", self.url, self.pid)
        for url in ("http://localhost:11434", "http://0.0.0.0:11434",
                    self.url + "/path", "http://x@127.0.0.1:11434"):
            self.invoke("listen", url, self.pid, ok=False)
        valid = self.inventory.read_text()
        self.rows("[::1]:11434", self.pid)
        with self.inventory.open("a") as file:
            file.write(valid)
        for url in (self.url, "http://[::1]:11434"):
            self.invoke("listen", url, self.pid)
        self.inventory.write_text("")
        self.invoke("listen", self.url, self.pid, ok=False)
        for address, pid in (("*:11434", self.pid), ("[::]:11434", self.pid),
                             ("127.0.0.1:11434", "1"), ("*:7", self.pid)):
            self.rows(address, pid)
            with self.inventory.open("a") as file:
                file.write(valid)
            self.invoke("start", "--token-stdin", *self.argv,
                        token=self.token, ok=False)
            self.assertFalse(self.ran.exists())

    def test_private_upload(self):
        path = self.root / "upload"
        with patch.dict(os.environ, self.env, clear=True):
            for value, ok in ((self.token, True), (b"x" * 70, False)):
                path.write_bytes(value)
                if ok:
                    child = APP["launch"](SCRIPT, self.argv,
                                          lambda: APP["read_upload"](path))
                    self.assertEqual(child.wait(timeout=5), 0)
                else:
                    with self.assertRaises(APP["Refusal"]):
                        APP["launch"](SCRIPT, self.argv,
                                      lambda: APP["read_upload"](path))
                self.assertFalse(path.exists())
        path.symlink_to(self.config)
        with self.assertRaises(OSError):
            APP["read_upload"](path)
        self.assertFalse(path.is_symlink())
        os.link(self.config, path)
        with self.assertRaises(APP["Refusal"]):
            APP["read_upload"](path)
        os.mkfifo(path)
        with self.assertRaises(APP["Refusal"]):
            APP["read_upload"](path)
        path.write_bytes(b"marker")
        self.root.chmod(0o755)
        with self.assertRaises(APP["Refusal"]):
            APP["read_upload"](path)
        self.assertFalse(path.exists())

    def test_tool_loop(self):
        state = {"bad": "", "calls": []}

        class Api(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send(self, data):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                model = {"name": "test", "digest": DIGEST}
                self.send(json.dumps({"models": [model]}).encode())

            def do_POST(self):
                size = int(self.headers["Content-Length"])
                req = json.loads(self.rfile.read(size))
                state["calls"].append(req)
                if req["stream"]:
                    chunk = {"done": False, "message": {"content": "hi"}}
                    data = json.dumps(chunk).encode() + b"\n"
                    if state["bad"] == "stream":
                        data = b""
                    self.send(data + b'{"done":true}\n')
                    return
                if req["messages"][-1]["role"] == "tool":
                    msg = {"content": "" if state["bad"] == "receipt"
                           else req["messages"][-1]["content"]}
                else:
                    key = 1 if state["bad"] == "args" else "sample"
                    msg = {"role": "assistant", "tool_calls": [{"function": {
                        "name": "lookup", "arguments": {"key": key}}}]}
                self.send(json.dumps({"message": msg}).encode())

        with http.server.HTTPServer(("127.0.0.1", 0), Api) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                port = server.server_port
                self.rows(f"127.0.0.1:{port}", self.pid)
                for case, count in (("", 3), ("digest", 0), ("stream", 1),
                                    ("args", 2), ("receipt", 3)):
                    state.update(bad=case, calls=[])
                    digest = "f" * 64 if case == "digest" else DIGEST
                    out = self.invoke("baseline", f"http://127.0.0.1:{port}",
                                      self.pid, "test", digest, ok=not case)
                    self.assertEqual(len(state["calls"]), count)
                    if not case:
                        self.assertIn(b"lookup_calls=1", out)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
