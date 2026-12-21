"""Run the commands of get.ps1 against a made-up server.

Uses powershell.exe, curl.exe and tar.exe on Windows, and PowerShell 7 with
curl and tar under those names elsewhere."""
import hashlib, http.server, io, os, pathlib, re, subprocess, sys, tarfile, tempfile, threading

WINDOWS = os.name == "nt"

NAME = "kaoiro-trial.tar.gz"

def archive(word):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz") as tar:
        for name in ("kaoiro-trial", "compose.yaml", "kaoiro-trial-windows.cmd"):
            body = f"{word} {name}\n".encode() * 50
            info = tarfile.TarInfo(name); info.size = len(body)
            tar.addfile(info, io.BytesIO(body))
    return data.getvalue()

OLD, NEW = archive("old"), archive("new")
def line(data): return f"{hashlib.sha256(data).hexdigest()}  {NAME}\n".encode()

# case: (archive answer, checksum answer, version on the server, expected)
CASES = {
    "first download": (200, 200, NEW, "OK"),
    "update over an old version": (200, 200, NEW, "OK"),
    "same version again": (200, 200, OLD, "OK"),
    "only the archive fails, same version": (404, 200, OLD, "NG"),
    "only the archive fails, new version": (404, 200, NEW, "NG"),
    "only the checksum fails": (200, 404, NEW, "NG"),
    "both fail": (404, 404, NEW, "NG"),
    "archive cut on the way": ("cut", 200, NEW, "NG"),
    "archive damaged": ("damaged", 200, NEW, "NG"),
    "folder cannot be made": (200, 200, NEW, "NG"),
    "checksum fits but it is no archive": (200, 200, b"no archive" * 50, "NG"),
}
state = {}
asked = []
class Server(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        asked.append(self.path)
        first = not self.path.endswith(".sha256")
        answer, data = state["answers"][0 if first else 1], state["data"]
        body = data if first else line(data)
        if answer == 404:
            self.send_error(404); return
        if answer == "damaged": body = body[:-20] + b"x" * 20
        self.send_response(200)
        self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body[:100] if answer == "cut" else body)

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server)
threading.Thread(target=server.serve_forever, daemon=True).start()
source = pathlib.Path(sys.argv[1]).read_text()
text = re.sub(r"https://github\.com/\S+/download/", f"http://127.0.0.1:{server.server_port}/", source)
assert text != source
if not WINDOWS:
    text = "function mkdir { New-Item -ItemType Directory @args }\n" + text
wrong = 0

def run(script, start, home, tools, redirect):
    """Return what the commands wrote. Without redirect, standard error goes
    to the console or the log, as it does for a reader of the guide."""
    if WINDOWS:
        command = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script)]
        env = {"USERPROFILE": str(home), "HOMEDRIVE": home.drive, "HOMEPATH": str(home)[len(home.drive):]}
    else:
        command = ["pwsh", "-NoProfile", "-File", str(script)]
        env = {"HOME": str(home), "PATH": f"{tools}:{os.environ['PATH']}"}
    return subprocess.run(command, cwd=start, env=os.environ | env, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE if redirect else None).stdout

for name, (a, c, data, want) in CASES.items():
  for redirect in (True, False):
    state.update(answers=(a, c), data=data); asked.clear()
    with tempfile.TemporaryDirectory(prefix="sakura1638-get.") as root:
        root = pathlib.Path(root).resolve(); home = root / "home"; start = root / "start"; tools = root / "bin"
        for d in (home, start, tools): d.mkdir()
        if not WINDOWS:
            for tool in ("curl", "tar"):
                (tools / f"{tool}.exe").symlink_to(f"/usr/bin/{tool}")
        folder = home / "kaoiro-trial"
        if name == "folder cannot be made": folder.write_text("a file")
        elif name != "first download":
            folder.mkdir()
            (folder / NAME).write_bytes(OLD); (folder / f"{NAME}.sha256").write_bytes(line(OLD))
            with tarfile.open(folder / NAME) as tar: tar.extractall(folder, filter="data")
        script = root / "run.ps1"; script.write_text(text)
        got = "OK" if "OK" in run(script, start, home, tools, redirect).split() else "NG"
        launcher = folder / "kaoiro-trial"
        now = launcher.read_text().split()[0] if folder.is_dir() and launcher.exists() else "none"
        expected = {"OK": "new" if data is NEW else "old", "NG": "none" if name == "folder cannot be made" else "old"}[want]
        stray = sorted(p.name for p in start.iterdir())
        ok = got == want and now == expected and not stray
        if name == "folder cannot be made": ok = ok and not asked
        wrong += not ok
        print(f"{'ok ' if ok else 'BAD'} {name}, stderr {'kept' if redirect else 'shown'}: {got}, unpacked files are {now}, "
              f"{len(asked)} requests{', stray ' + str(stray) if stray else ''}", flush=True)
print(f"{2 * len(CASES)} runs, {wrong} wrong")
sys.exit(bool(wrong))
