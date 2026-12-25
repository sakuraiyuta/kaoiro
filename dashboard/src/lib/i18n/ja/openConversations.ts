export const openConversations = {
  title: (p: { n: number }) => `開いている会話 (${p.n}件)`,
  figures: (p: { turns: number; tokens: number; since: string }) =>
    `${p.turns} turn・約 ${p.tokens} token・${p.since} から`,
  incomplete: "一部の会話を表示できません",
  partnersLabel: "会話の相手:",
  nameSeparator: "、",
  morePartners: (p: { n: number }) => `ほか ${p.n}`,
};
