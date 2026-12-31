"""steps.py <folder>: write the step files of the consoles."""
import json, pathlib, sys
out = pathlib.Path(sys.argv[1])
ENTRY = '/c ""%USERPROFILE%\\kaoiro-trial\\kaoiro-trial-windows.cmd"{}"'
ANY = "Pressanykeytocontinue"
TERMINATE = "Terminatebatchjob(Y/N)?"
PAGE = {"ja": 932, "en": 437}
TEXT = {
    "ja": {"folder": "共有フォルダ[/home/", "notice": "同意して進みますか?",
           "engines": "お試し版のengineを準備できませんでした。",
           "runner": "お試し版のrunnerが登録されませんでした。",
           "question": "続けるにはremoveと入力してください:",
           "cancelled": "何も消していません。お試し版を消すときは、同じコマンドを",
           "terminal": "何も消していません。先に質問をするので、",
           "done": "お試し版の削除が終わりました。",
           "linux": "KAOIRO_LANG=ja sh ./kaoiro-trial\r"},
    "en": {"folder": "Sharedfolder[/home/", "notice": "Doyouacceptandcontinue?",
           "engines": "Couldnotpreparethetrialengines.",
           "runner": "Trialrunnerdidnotregister.",
           "question": 'Type"remove"tocontinue:',
           "cancelled": "Nothingwasremoved.Toremovethetrial,",
           "terminal": "Nothingwasremoved.Runthiscommandinaterminal,",
           "done": "Theremovalofthetrialiscomplete.",
           "linux": "sh ./kaoiro-trial\r"}}


def s(name, wait=None, type=None, **more):
    step = {"name": name}
    if wait: step["wait"] = wait
    if type is not None: step["type"] = type
    return {**step, **more}


def save(name, child, arguments, steps, abort=(), page=932):
    plan = {"child": child, "arguments": arguments, "codepage": page,
            "abort": list(abort), "steps": steps}
    (out / (name + ".json")).write_text(
        json.dumps(plan, ensure_ascii=False, indent=1) + "\n")


def entry(name, steps, lang="ja", argument="", abort=()):
    save(name, "cmd.exe", ENTRY.format(" " + argument if argument else ""),
         steps, abort, PAGE[lang])


PROMPT = "kaoiro-trial>"


def shell(name, lang, steps, folder="cd ~/kaoiro-trial", child="powershell"):
    save(name, child + ".exe", "-NoLogo -NoProfile",
         [s("open", "%USERPROFILE%>", folder + "\r", limit=60),
          *steps,
          s("leave", PROMPT, "exit\r"), s("end", exit=True, limit=30)],
         page=PAGE[lang])


def stop(name, snap=None):
    """Ctrl-C, and the question that cmd.exe may ask about its batch file."""
    more = {"snap": snap} if snap else {}
    return [s(name, control="C"),
            s(name + ", cmd asks", TERMINATE, soft=True, limit=6),
            s(name + ", yes", type="y\r", when="found"),
            s(name + ", prompt", PROMPT, limit=60, **more)]


# A setup with one engine and a made-up key. Nothing leaves the containers
# from the moment before the key is typed.
steps = [s("folder", TEXT["ja"]["folder"], "\r", limit=90),
         s("notice", TEXT["ja"]["notice"], "y\r", limit=600)]
for engine in "ClaudeCode", "Codex", "Antigravity", "Grok", "MuseCode":
    use = engine == "Grok"
    steps.append(s(engine, engine + "を使いますか?", "y\r" if use else "\r"))
    if use: steps.append(s("method", "番号を入力してください", "2\r"))
steps += [s("review", "この内容で進みますか?", "\r"),
          s("key", "xAIAPIキー:", "made-up-0123456789abcdef\r", limit=900,
            run="wsl.exe -u root -e sh %SCRIPTS%/net.sh %TRIAL% all"),
          s("save", "保存するにはyを入力して", "y\r"),
          s("window", "使い終わったら、Enterを押してください。", limit=300,
            snap="started", touch="setup-on"),
          s("leave", waitfile="setup-off", limit=1500, type="\r"),
          s("end", exit=True, limit=60)]
entry("setup", steps, abort=[ANY])

REMOVE = ".\\kaoiro-trial-windows.cmd remove\r"


def again(name, message, text, *answers, command=REMOVE, limit=60):
    """One `remove` in the open shell, up to the next prompt."""
    return [s(name, PROMPT, command), *answers,
            s(name + ", message", text[message], limit=limit),
            s(name + ", prompt", PROMPT, limit=60, snap=name)]


for lang, text in TEXT.items():
    # The two failures, as after a double-click. The window must wait.
    for part in "engines", "runner":
        entry(f"{part}-{lang}-window",
              [s("message", text[part], limit=300),
               s("pause", ANY, limit=60),
               s("hold", hold=20, snap="message", type="\r"),
               s("end", exit=True, code=69, limit=30)], lang,
              abort=[text["folder"], text["notice"]])
        # The same from a shell of the distribution.
        shell(f"{part}-{lang}-linux", lang,
              [s("wsl", PROMPT, "wsl\r"),
               s("start", "kaoiro-trial$", text["linux"], limit=60),
               s("message", text[part], limit=300),
               s("prompt", "kaoiro-trial$", limit=60, snap="message",
                 type="exit\r")])

    # What the messages say, typed as they say it.
    shown = [s("setup", PROMPT, "%SHOWN_SETUP%\r"),
             s("setup starts", text["folder"], limit=120, snap="setup"),
             *stop("setup, Ctrl-C", "stopped")]
    removal = [s("remove", PROMPT, "%SHOWN_REMOVE%\r"),
               s("question", text["question"], "no\r", limit=120),
               s("cancelled", text["cancelled"], limit=60),
               s("cancelled, prompt", PROMPT, limit=60, snap="cancelled")]
    logs = [s("logs", PROMPT, "%SHOWN_LOGS%\r"),
            s("logs, prompt", PROMPT, limit=60, snap="logs")]
    shell(f"engines-{lang}-typed", lang, [*shown, *removal], "%SHOWN_CD%")
    shell(f"runner-{lang}-typed", lang, [*logs, *shown], "%SHOWN_CD%")
    shell(f"engines-{lang}-seven", lang, shown, "%SHOWN_CD%", "pwsh")

    if lang == "ja":
        # The commands again, each after the distribution has stopped.
        entry("asleep-window",
              [s("message", text["runner"], limit=300),
               s("pause", ANY, limit=60, snap="message",
                 touch="asleep-window-on"),
               s("leave", waitfile="asleep-window-off", limit=900, type="\r"),
               s("end", exit=True, code=69, limit=30)])
        for number in 1, 2, 3:
            shell(f"asleep-logs-{number}", lang, logs, "%SHOWN_CD%")
        shell("asleep-setup", lang, shown, "%SHOWN_CD%")
        removal[0]["type"] = REMOVE
        shell("asleep-remove", lang, removal, "%SHOWN_CD%")
        removal[0]["type"] = "%SHOWN_REMOVE%\r"

    entry(f"decline-{lang}",
          [s("folder", text["folder"], "\r", limit=90),
           s("notice", text["notice"], "n\r", limit=600),
           s("pause", ANY, "\r", limit=60), s("end", exit=True, limit=30)],
          lang)

    def ask(answer): return s("question", text["question"], answer, limit=120)
    # The entry first runs a short command of its own, which takes what is
    # typed. So the early Enter comes 3 seconds later.
    early = s("one Enter too many", "never shown", "\r", soft=True, limit=3)
    shell(f"remove-{lang}", lang, [
        *again("empty", "cancelled", text, ask("\r")),
        *again("word", "cancelled", text, ask("no\r")),
        *again("early", "cancelled", text, early, limit=120),
        s("ctrl", PROMPT, REMOVE), s("question", text["question"], limit=120),
        *stop("ctrl, Ctrl-C", "ctrl"),
        *again("piped", "terminal", text, command="$null | " + REMOVE,
               limit=120),
        *again("nul", "terminal", text, limit=120,
               command='cmd /c "kaoiro-trial-windows.cmd remove < NUL"\r'),
        *again("done", "done", text, ask("remove\r"), limit=240)])
    # Not a documented way: a window that has only this command in it.
    entry(f"direct-{lang}",
          [ask("no\r"), s("cancelled", text["cancelled"], limit=60),
           s("end", exit=True, code=78, limit=30)], lang, "remove")
