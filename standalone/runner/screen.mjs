// How setup looks in the terminal (issue #1868). The launcher decides about
// color and passes KAOIRO_COLOR=1: the container sees neither the user's
// NO_COLOR nor the user's TERM. kaoiro-trial draws its own pages with the same
// bytes, which the launcher test compares.
const color = process.env.KAOIRO_COLOR === "1";
const paint = (code, text) => color ? `\x1b[${code}m${text}\x1b[0m` : text;

export function say(text) {
  process.stdout.write(text + "\n");
}

// A bar over the whole width: ESC[K fills the rest of the line.
export const heading = text =>
  paint("1;38;5;231;48;5;25", color ? text + "\x1b[K" : text);

export const question = text => paint("1;38;5;16;48;5;153", text);

// The marks of the catalogs: {{...}} is what a reader must not miss, a line
// that starts with "## " is a small heading, and one with https: is a link.
export const page = text => text
  .replace(/\{\{([^}]*)\}\}/g, (_, marked) =>
    marked.replace(/\S.*/g, line => paint("1;38;5;166", line)))
  .replace(/^## (.*)$/gm, (_, title) => paint("1", title))
  .replace(/^https:\S+$/gm, link => paint("4", link));

export const show = text => say(page(text));
