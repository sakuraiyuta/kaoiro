// The questions of setup (issue #1868). Ctrl-C and the end of the input stop
// setup at every one of them.
import { createInterface } from "node:readline/promises";
import { t } from "./i18n.mjs";
import { question, say, show } from "./screen.mjs";

export function interrupted() {
  say("\n" + t("interrupted"));
  process.exit(130);
}

// `read` returns the answer of a line, or undefined, after saying why, to ask
// again. The interface is closed after each answer so that a child owns the
// terminal. `intro` is shown once the interface has the terminal: before that,
// the terminal itself would echo a key.
async function ask(text, read, intro) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.once("close", interrupted);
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
  });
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
  }, text);
}
