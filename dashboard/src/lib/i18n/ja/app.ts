function launchReason(reason: string): string {
  if (reason === "engine_auth_invalid") {
    return `${reason} — antigravity.auth の値が無効です。google-cloud-adc、google-cloud-sign-in、personal-sign-in のいずれかを指定してください。`;
  }
  return reason === "engine_auth_unsupported"
    ? `${reason} — runner の antigravity.auth の宣言と認証用の環境変数を確認してください。`
    : reason;
}

export const app = {
  questions: {
    open: "未回答の質問", history: "答えた質問", room: "質問時の部屋",
    decision: "決めてほしいこと", background: "背景", options: "選択肢",
    none: "選ばない", recommendation: "おすすめ", waiting: "止まっている作業",
    orderOptions: "選択肢 (全部に順番を付ける)",
    placed: (n: number, total: number) => `${total} 件中 ${n} 件に順番`,
    startOver: "最初から", unrecordedOrder: "確定しなかった順番",
    optionNumber: (n: number) => `(選択肢 ${n})`,
    matter: "質問した時の案件",
    matterUnknown: "案件は分かりませんでした",
    showMore: "さらに表示",
    meanwhile: "待つ間の作業", needed: "期日", cost: "変更時の手戻り",
    comment: "回答文", send: "答えを送る", answer: "答え", reason: "取り下げの理由",
    note: "送った答えは変更も取り消しもできません。",
    kept: "預かり中", handed_over: "渡した (届いたか分からない)",
    accepted: "受け取った", impossible: "渡せない",
    withdrawn: "取り下げ済み", closed: "閉鎖済み",
    hint: "会話で agent に「自分の質問を読んで」と伝えると、agent は答えを読めます。",
    unsent: "送らなかった回答文",
    unavailable: "質問の記録を利用できないため、回答できません。",
    sending: "送信中", conflict: "先に別の操作が確定したため、回答できませんでした。",
    unknown: "送信結果が分かりません。更新を待つか、再接続してください。",
    refused: "回答が受け付けられませんでした。", tooLarge: "回答文を短くしてください。",
    waitingReply: "agent の返事待ち", askBack: "聞き返す",
    askText: "聞き返しの文", askSend: "聞き返しを送る",
    operatorAsked: "operator の聞き返し", agentReplied: "agent の返事",
    noReply: "返事はありません。", decideNow: "返事を待たずに決められます。",
    rewritten: "質問が書き直されました。", unsentAsk: "聞き返しの下書き",
    hintAsked: "会話で agent に「自分の質問を読んで」と伝えると、agent は聞き返しを読めます。",
    askLimit: "聞き返しは 3 回までです。",
    askUnsupported: "今は聞き返せません。agent の接続が対応していないか、古い質問の記録が長すぎる可能性があります。書いた文は残っています。",
    askConflict: "先に別の操作が確定したため、聞き返せませんでした。",
    askedAlready: "先に別の聞き返しがありました。書いた文はコピーできます。",
    askTooLarge: "聞き返しの文を短くしてください。",
    askUnavailable: "質問の記録を利用できないため、聞き返せません。",
    askRefused: "聞き返しが受け付けられませんでした。",
  },
  turnEnd: "ターン終了",
  operatorRequest: "操作依頼",
  peerEscalation: "エージェントが判断を求めています",
  actionNeeded: "要対応",
  actionMarkerCount: ({ count }: { count: number }) => `要対応 (${count}件)`,
  actionMarkerAuthor: "このエージェントが記入。",
  actionMarkerClear: "解除",
  actionMarkerClearConfirm: ({ name, reason }: { name: string; reason: string }) =>
    `${name} のこの依頼を解除しますか? 元に戻せません。\n\n${reason}`,
  actionMarkerClearFailed: ({ reason }: { reason: string }) =>
    `依頼の解除を確認できませんでした: ${reason}`,
  actionRequestKind: {
    permission: "許可待ち", question: "回答待ち",
    permission_recovery: "権限の再設定",
  },
  noActionMarkers: "未対応の依頼はありません。",
  actionMarkerClose: "閉じる",
  actionMarkerOffline: "オフライン",
  ceilingNarrow: (p: { axis: string; ceiling: string; current: string }) =>
    `${p.axis} を ${p.ceiling} に狭めてから reset (現在: ${p.current})`,
  ceilingSandboxFixed: (p: { ceiling: string }) =>
    `現在の sandbox は danger-full-access なので network_access は true に固定されています。先に sandbox を ${p.ceiling} に狭めてください。`,
  ceilingNetworkNarrow: (p: { ceiling: string }) =>
    `その後も network_access が上限を超える場合は ${p.ceiling} に狭めてください。`,
  spawnStarted: (p: { label: string }) => `起動しました: ${p.label}`,
  spawnFailed: (p: { label: string; reason: string }) =>
    `起動に失敗: ${p.label} (${launchReason(p.reason)})`,
  terminateFailed: (p: { reason: string }) => `終了できません (${p.reason})`,
  restoreFailed: (p: { reason: string }) => `復帰できません (${launchReason(p.reason)})`,
  terminateHeldConfirm: (p: { name: string }) =>
    `「${p.name}」は切断中です。古いプロセスが残っていれば終了します。` +
    "起動や再接続の途中なら、待てば戻ることがあります。" +
    "進行中の作業と待機中の指示は失われます。終了しますか?",
  restoreHeld: (p: { label: string }) =>
    `「${p.label}」は起動を断られました。古いプロセスが残っているか、` +
    "起動の途中です。戻らない場合は「終了」してから「復帰」してください",
  heldTerminateRequested: (p: { label: string }) =>
    `「${p.label}」の終了を依頼しました。10 秒ほど待ってから「復帰」を押してください`,
  attachRejected: (p: {
    uploadId: string;
    reason: string;
    detail: string | null;
  }) =>
    `添付却下: ${p.uploadId} (${p.reason}${p.detail !== null ? ` — ${p.detail}` : ""})`,
  instructionRejected: (p: { reason: string; detail: string | null }) =>
    `指示却下: ${p.reason}${p.detail !== null ? ` — ${p.detail}` : ""}`,
  sessionResetFailed: (p: {
    mode: string;
    reason: string;
    hint: string | null;
  }) =>
    `session_reset 失敗 (${p.mode}): ${launchReason(p.reason)}${p.hint !== null ? ` — ${p.hint}` : ""}`,
  restoreAllConfirm: (p: { count: number }) =>
    `${p.count} 体のオフラインエージェントを一括復元します。よろしいですか?`,
  deleteAllConfirm: (p: { count: number }) =>
    `${p.count} 体のオフラインエージェントを完全に削除します。` +
    "\n会話の復元情報も削除されます。この操作は取り消せません。よろしいですか?",
  deleteAllFailed: (p: { failed: number }) =>
    `${p.failed} 体を削除できませんでした`,
  loginTokenInvalid: "トークンが無効です。",
  loginSessionEnded: "ログインが終了しました。もう一度ログインしてください。",
  loginServerUnreachable: "サーバに接続できませんでした。",
  logoutConfirm: "ログアウトしますか?",
  authErrorProvider: "認証プロバイダでのログインに失敗しました。",
  authErrorNotAllowed:
    "このアカウントはアクセスを許可されていません。管理者に確認してください。",
  authErrorInvalidState:
    "認証セッションの有効期限が切れました。もう一度お試しください。",
  authErrorDefault: "ログインに失敗しました。もう一度お試しください。",
  loginRelaunch: "ログインするには、kaoiro のランチャーをもう一度実行してください。",
  loginEnterToken: "アクセストークンを入力してください。",
  loginChooseMethod: "ログイン方法を選択してください。",
  loginNoMethod:
    "認証手段が構成されていません。管理者に問い合わせてください。",
  loginForDevice: "device の login を承認するには、先に login してください。",
  tokenPlaceholder: "トークン",
  tokenAria: "アクセストークン",
  loginChecking: "確認中…",
  loginSubmit: "ログイン",
  loginOr: "または",
  loginWithProvider: (p: { provider: string }) => `${p.provider} でログイン`,
  buildInfoAria: "ビルド情報",
  agentListAria: "エージェント一覧",
  settings: "設定",
  launch: "+ 起動",
  logout: "ログアウト",
  snapshotAgentsCapped:
    "一部のエージェントは snapshot の上限により表示されていません。",
  snapshotDeliveryCapped:
    "一部の inter-agent 配送確認は snapshot の上限により表示されていません。",
  snapshotBuildInfoPartial: "ビルド情報の一部を表示できません。",
  snapshotHistoryPartial: "履歴の一部を表示できません。",
  snapshotHostsPartial: "ホスト一覧の一部を表示できません。",
  snapshotDirectoryPartial: "エージェント一覧の一部を表示できません。",
  previousAgentAria: (p: { name: string }) => `前のエージェント ${p.name} へ`,
  previousAgentTitle: (p: { name: string }) => `前: ${p.name}`,
  nextAgentAria: (p: { name: string }) => `次のエージェント ${p.name} へ`,
  nextAgentTitle: (p: { name: string }) => `次: ${p.name}`,
  offlineSummary: (p: { count: number }) => `オフライン(${p.count})`,
  restoreAllTitle: "オフライン全体を一括復元",
  restoreAll: "前回の状態を復元",
  deleteAllTitle: "オフライン全体を台帳ごと削除",
  deleteAll: "すべて削除",
  deletingAll: "削除中…",
  connecting: "接続中…",
};
