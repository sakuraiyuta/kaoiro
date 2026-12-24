// The numbered steps of one setup (issue #1806). This list is the one
// definition of what the wizard counts. The launcher prints the number of its
// own folder question before any image exists, so it keeps a fixed
// `setup_steps` in kaoiro-trial; the launcher test requires that number to be
// 1 + initialSteps(offered).length.
//
// A number is the place of a step in the list. Going back to the engines shows
// their number again, and the total shrinks once, when the user goes on with a
// choice (issue #1868).

const before = ["notice", "engines", "review"];

// Every offered engine is assumed to be chosen until keep() says otherwise.
export const initialSteps = offered => [
  ...before, ...offered.map(engine => "signin:" + engine.id), "done",
];

// KAOIRO_STEPS_DONE is 1 when the launcher already numbered its folder
// question. Only "0" and "1" count; anything else is 0.
export const stepsDone = (env = process.env) =>
  env.KAOIRO_STEPS_DONE === "1" ? 1 : 0;

export function createSteps(done, offered) {
  let steps = initialSteps(offered);
  return {
    // The label of a step, such as "(2/8)". An unknown one is a mistake.
    label(id) {
      const index = steps.indexOf(id);
      if (index < 0) throw new Error(`no such step: ${id}`);
      return `(${done + index + 1}/${done + steps.length})`;
    },
    // Drop the sign-in of each engine that is not in `chosenIds`.
    keep(chosenIds) {
      steps = steps.filter(
        id => !id.startsWith("signin:") || chosenIds.includes(id.slice(7)));
    },
  };
}
