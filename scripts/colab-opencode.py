"""Attended Colab baseline. Use only trusted paths in an ephemeral account."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
from urllib.parse import urlsplit

CREDENTIALS = ("KAOIRO_RUNNER_TOKEN", "KAOIRO_RUNNER_TOKENS",
               "KAOIRO_LAUNCHER_RUNNER_TOKENS")
LOOKUP = {"type": "function", "function": {
    "name": "lookup", "description": "Return the receipt for a sample key.",
    "parameters": {"type": "object", "properties": {"key": {"type": "string"}},
                   "required": ["key"], "additionalProperties": False}}}


class Refusal(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Refusal(message)


def clean_environment():
    require(not any(k in os.environ for k in CREDENTIALS), "ambient credential")


def verify(path, expected):
    with open(path, "rb") as stream:
        digest = hashlib.sha256()
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    require(digest.hexdigest() == expected, "artifact digest mismatch")


def listeners(url, pid):
    endpoint = urlsplit(url)
    require(re.fullmatch(r"http://(127\.0\.0\.1|\[::1\]):[0-9]+", url)
            and endpoint.port and pid > 0, "invalid loopback endpoint or PID")
    rows = subprocess.check_output(["ss", "-H", "-lntp"], text=True,
                                   stderr=subprocess.DEVNULL)
    found = False
    for line in rows.splitlines():
        local = line.split()[3]
        address, port = local.rsplit(":", 1)
        owners = set(re.findall(r"pid=(\d+),", line))
        if port == str(endpoint.port) or str(pid) in owners:
            require(address in ("127.0.0.1", "[::1]") and owners == {str(pid)},
                    "unexpected listener or owner")
            if (port == str(endpoint.port) and
                    address.strip("[]") == endpoint.hostname):
                found = True
    require(found, "expected listener missing")
    return endpoint


def read_upload(path):
    """Consume a single-use CLI upload inside its fresh private directory."""
    path = Path(path)
    parent = os.open(path.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        meta = os.fstat(parent)
        require(meta.st_uid == os.getuid(), "unsafe staging directory")
        linked = True
        try:
            require(stat.S_IMODE(meta.st_mode) == 0o700,
                    "unsafe staging directory")
            fd = os.open(path.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW,
                         dir_fd=parent)
            with os.fdopen(fd, "rb", buffering=0) as source:
                meta = os.fstat(fd)
                require(stat.S_ISREG(meta.st_mode)
                        and meta.st_uid == os.getuid()
                        and meta.st_nlink == 1, "unsafe staging file")
                os.fchmod(fd, 0o600)
                os.unlink(path.name, dir_fd=parent)
                linked = False
                return source.read(66)
        finally:
            if linked:
                try:
                    os.unlink(path.name, dir_fd=parent)
                except FileNotFoundError:
                    pass
    finally:
        os.close(parent)


def launch(script, arguments, read_secret):
    """Return the owned runner handle to the attended kernel."""
    token = None
    child = None
    try:
        clean_environment()
        token = read_secret()
        require(isinstance(token, bytes)
                and re.fullmatch(b"[0-9a-f]{64}\n?", token),
                "invalid credential")
        child = subprocess.Popen([sys.executable, str(script), "start",
                                  "--token-stdin", *map(str, arguments)],
                                 stdin=subprocess.PIPE,
                                 stdout=subprocess.DEVNULL,
                                 stderr=subprocess.DEVNULL)
        try:
            with child.stdin:
                child.stdin.write(token)
        except BaseException:
            stop(child)
            raise
        return child
    except BaseException:
        # The kernel can retain an exception's context and frame locals.
        pass
    finally:
        del token, read_secret, child
    raise Refusal("runner handoff failed")


def stop(child):
    """Stop only a subprocess retained by the controller."""
    child.terminate()
    try:
        child.wait(timeout=10)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def ollama(endpoint, route, payload=None, stream=False):
    conn = http.client.HTTPConnection(endpoint.hostname, endpoint.port,
                                      timeout=120)
    try:
        conn.request("POST" if payload else "GET", "/api/" + route,
                     json.dumps(payload) if payload else None,
                     {"Content-Type": "application/json"})
        reply = conn.getresponse()
        require(reply.status == 200, "Ollama request failed")
        if stream:
            chunks = 0
            for _ in range(4096):
                line = reply.readline(1 << 17)
                require(line and line.endswith(b"\n"), "incomplete stream")
                event = json.loads(line)
                if event.get("done") is True:
                    require(chunks > 0, "missing incremental content")
                    return chunks
                require(event.get("done") is False, "invalid stream event")
                if event["message"]["content"]:
                    chunks += 1
            raise Refusal("stream limit exceeded")
        body = reply.read((1 << 20) + 1)
        require(len(body) <= 1 << 20, "response limit exceeded")
        return json.loads(body)
    finally:
        conn.close()


def baseline(endpoint, model, digest):
    models = ollama(endpoint, "tags")["models"]
    require(any(m["name"] == model and m["digest"] == digest for m in models)
            and re.fullmatch("[0-9a-f]{64}", digest), "unexpected model digest")
    request = {"model": model, "options": {"num_ctx": 8192, "temperature": 0},
               "messages": [{"role": "user", "content": "Write one sentence."}]}
    chunks = ollama(endpoint, "chat", {**request, "stream": True}, stream=True)
    prompt = "Call lookup with key sample and repeat its receipt."
    request.update(stream=False, tools=[LOOKUP],
                   messages=[{"role": "user", "content": prompt}])
    assistant = ollama(endpoint, "chat", request)["message"]
    calls = assistant.get("tool_calls", [])
    require(len(calls) == 1 and calls[0]["function"]["name"] == "lookup"
            and calls[0]["function"]["arguments"] == {"key": "sample"},
            "invalid lookup")
    receipt = secrets.token_hex(16)
    tool = {"role": "tool", "tool_name": "lookup", "content": receipt}
    request["messages"].extend([assistant, tool])
    answer = ollama(endpoint, "chat", request)["message"]
    require(not answer.get("tool_calls") and receipt in answer["content"],
            "missing final receipt")
    print(f"stream_chunks={chunks} lookup_calls=1 receipt_confirmed=1")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    stages = parser.add_subparsers(dest="stage", required=True)
    prepare = stages.add_parser("prepare")
    prepare.add_argument("artifact", type=Path)
    prepare.add_argument("sha256")
    for stage in ("listen", "baseline", "start"):
        sub = stages.add_parser(stage)
        sub.add_argument("url")
        sub.add_argument("pid", type=int)
        if stage == "baseline":
            sub.add_argument("model")
            sub.add_argument("digest")
        if stage == "start":
            sub.add_argument("--token-stdin", action="store_true",
                             required=True)
            for name in ("node", "runner", "config"):
                sub.add_argument(name, type=Path)
                sub.add_argument(name + "_sha256")
    args = parser.parse_args()
    clean_environment()
    if args.stage == "prepare":
        verify(args.artifact, args.sha256)
        return
    endpoint = listeners(args.url, args.pid)
    if args.stage == "baseline":
        baseline(endpoint, args.model, args.digest)
    if args.stage == "start":
        node = args.node.resolve(strict=True)
        runner = args.runner.resolve(strict=True)
        config = args.config.resolve(strict=True)
        verify(node, args.node_sha256)
        verify(runner, args.runner_sha256)
        verify(config, args.config_sha256)
        token = sys.stdin.buffer.read(66)
        require(re.fullmatch(b"[0-9a-f]{64}\n?", token), "invalid credential")
        env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG")
               if k in os.environ}
        env[CREDENTIALS[0]] = token.rstrip().decode("ascii")
        with open(os.devnull, "rb+") as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        os.execve(node, [str(node), str(runner), "runner", str(config)], env)


if __name__ == "__main__":
    try:
        main()
    except Refusal as error:
        sys.exit(str(error))
    except (OSError, ValueError, KeyError, IndexError, TypeError,
            http.client.HTTPException, subprocess.SubprocessError):
        sys.exit("stage failed")
