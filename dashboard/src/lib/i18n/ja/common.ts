// Wording shared by screens whose role is the same. Text that happens to match
// but has a different role belongs to its own area (docs/contributing/
// dashboard-strings.md).
export const common = {
  compacting: "圧縮中",
  permissionModeNote:
    "permission mode は、操作をそのまま実行するか、確認するか、拒否するかの基準です。" +
    "許可した操作の書込先を OS で制限する設定ではありません。",
  permissionModes: {
    default: "編集と多くのコマンドは確認してから",
    acceptEdits: "作業ディレクトリ内の編集は確認なし",
    plan: "計画用。編集は承認まで原則止まる",
    dontAsk: "確認が必要な操作は、確認せずに拒否",
    auto: "分類器が判定し、危険とみなした操作を止める",
    bypassPermissions: "ほぼすべてを確認なしで実行 (危険)",
  },
  permissionDanger: "(危険)",
  close: "閉じる",
  cancel: "キャンセル",
  loading: "読み込み中…",
  noHistory: "履歴はありません",
  historyFetchFailed: (p: { reason: string }) =>
    `履歴を取得できません (${p.reason})`,
};
