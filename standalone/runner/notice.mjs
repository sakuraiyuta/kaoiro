// Says which engines a start is about to fetch again, in the user's language.
// The launcher passes KAOIRO_LANG to the `engines` step. The ids come from
// `state.mjs fetching`.
import { engines } from "./engines.mjs";
import { t } from "./i18n.mjs";

const names = process.argv.slice(2)
  .map(id => engines.find(engine => engine.id === id).name);
console.log(t("downloading", names.join(", ")));
