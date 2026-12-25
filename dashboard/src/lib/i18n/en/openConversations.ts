import type { Messages } from "../ja";
import { plural } from "./plural";

export const openConversations = {
  title: ({ n }) => `Open conversations (${n})`,
  figures: ({ turns, tokens, since }) =>
    `${plural(turns, "turn", "turns")} · about ${plural(tokens, "token", "tokens")} · since ${since}`,
  incomplete: "Some conversations cannot be shown",
  partnersLabel: "In conversation with:",
  nameSeparator: ", ",
  morePartners: ({ n }) => `+${n}`,
} satisfies Messages["openConversations"];
