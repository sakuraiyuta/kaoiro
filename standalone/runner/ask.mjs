// The questions of setup (issue #1868). Ctrl-C and the end of the input stop
// setup at every one of them.
import { closeSync, constants, openSync, readSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { t } from "./i18n.mjs";
import { question, say, show } from "./screen.mjs";

export function interrupted() {
  say("\n" + t("interrupted"));
  process.exit(130);
}

// Drop what was typed before a question, also a line without its Enter, so
// that only a key pressed after the text counts. The terminal is in raw mode
// here, so every byte is readable, and a Ctrl-C among them still stops setup.
// The second descriptor is non-blocking; the terminal's own one stays as it is.
function discardTyped() {
  const fd = openSync("/dev/tty", constants.O_RDONLY | constants.O_NONBLOCK);
  const bytes = Buffer.alloc(4096);
  try {
    while (readSync(fd, bytes) > 0) if (bytes.includes(3)) interrupted();
  } catch (error) {
    if (error.code !== "EAGAIN") throw error;
  }
  closeSync(fd);
}

// Drop it also before a prompt that is not one of these questions. Afterwards
// the terminal is as it was.
export function forgetTyped() {
  process.stdin.setRawMode(true);
  discardTyped();
  process.stdin.setRawMode(false);
}

// `read` returns the answer of a line, or undefined, after saying why, to ask
// again. The interface is closed after each answer so that a child owns the
// terminal. `intro` is shown once the interface has the terminal: before that,
// the terminal itself would echo a key.
async function ask(text, read, { intro, fresh } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.once("close", interrupted);
  if (fresh) discardTyped();
  if (intro) show(intro);
  for (;;) {
    const answer = read((await rl.question(text)).trim());
    if (answer === undefined) continue;
    rl.off("close", interrupted);
    rl.close();
    return answer;
  }
}

// Only the listed words count. A consent needs a typed y, never another word.
export function confirm(text, fallback) {
  const hint = fallback ? "[Y/n]" : "[y/N]";
  return ask(question(`${text} ${hint}`) + " ", line => {
    const word = line.toLowerCase();
    if (word === "") return fallback;
    if (word === "y" || word === "yes") return true;
    if (word === "n" || word === "no") return false;
    say(t("yesNoOnly"));
    return undefined;
  }, { fresh: !fallback });
}

// One of `count` numbered choices. Enter takes the first. Full-width digits
// count, because a Japanese input method types them.
export function choose(count) {
  return ask(question(`${t("chooseNumber")} [1]:`) + " ", line => {
    if (line === "") return 1;
    const digit = line.replace(/^[１-９]$/, wide =>
      String.fromCharCode(wide.charCodeAt(0) - 0xfee0));
    if (/^[1-9]$/.test(digit) && Number(digit) <= count) return Number(digit);
    say(t("numberOnly", count));
    return undefined;
  });
}

// Only an empty line goes on, so that an "n" never starts a sign-in.
export function enter(text) {
  return ask("", line => {
    if (line === "") return true;
    show(text);
    return undefined;
  }, { intro: text });
}
