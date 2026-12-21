// The numbered steps of one setup (issue #1806). This list is the one
// definition of what the wizard counts. The launcher prints the number of its
// own folder question before any image exists, so it keeps a fixed
// `setup_steps` in kaoiro-trial; the wizard test requires that number to be
// 1 + initialSteps(offered).length.
//
// The list only shrinks. next() takes the first step and keep() drops the
// sign-in of every engine that was not chosen, so the number never goes back
// and the total never grows.

const before = ["risk-shared", "risk-network", "engines", "download"];

// Every offered engine is assumed to be chosen until keep() says otherwise.
export const initialSteps = offered => [
  ...before, ...offered.map(engine => "signin:" + engine.id), "start",
];

// KAOIRO_STEPS_DONE is 1 when the launcher already numbered its folder
// question. Only "0" and "1" count; anything else is 0.
export const stepsDone = (env = process.env) =>
  env.KAOIRO_STEPS_DONE === "1" ? 1 : 0;

export function createSteps(done, offered) {
  let remaining = initialSteps(offered);
  let shown = done;
  return {
    // Take the next step, which must be `id`, and return its label, such as
    // "(2/8)". A mismatch means the wizard and this list disagree.
    next(id) {
      if (remaining[0] !== id) {
        throw new Error(`step ${id} is not next (${remaining[0]})`);
      }
      remaining = remaining.slice(1);
      shown += 1;
      return `(${shown}/${shown + remaining.length})`;
    },
    // Drop the sign-in of each engine that is not in `chosenIds`. Call it once,
    // as soon as the choice is known.
    keep(chosenIds) {
      remaining = remaining.filter(
        id => !id.startsWith("signin:") || chosenIds.includes(id.slice(7)));
    },
  };
}
