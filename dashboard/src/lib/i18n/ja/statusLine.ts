export const statusLine = {
  workState: {
    IDLE: "割り当てなし",
    WORKING: "作業中",
    WAITING: "何かを待っている",
    reply: "返事を待っている",
    review: "レビューを待っている",
    CI: "CI を待っている",
    operator: "operator の対応を待っている",
    quota: "利用枠の回復を待っている",
    BLOCKED: "進められない",
    DONE: "結果を返した",
    COORDINATING: "分担を取りまとめ中",
  },
  headOmitted: "(冒頭が長いため省略)",
  moreAvailable: (p: { kb: string }) => `…続きあり (${p.kb} KB)`,
  unset: "未設定",
};
