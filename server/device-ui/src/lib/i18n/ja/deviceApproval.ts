export const deviceApproval = {
  unknownCode:
    "このコードは見つかりません。端末に表示されたコードと、入力した内容を確かめてください。",
  expired:
    "このコードは期限が切れています。端末でログインをやり直し、新しいコードを取得してください。",
  rateLimited: (p: { seconds: number }) =>
    `試行回数が多すぎます。${p.seconds} 秒ほど待ってから、もう一度入力してください。`,
  identityChanged: "ログイン中のアカウントが変わりました。もう一度コードを確認してください。",
  alreadyDecided: "このコードは、すでに承認または拒否されています。",
  unauthorized: "ログインの期限が切れました。もう一度ログインしてください。",
  oauthSessionRequired:
    "共有トークンのログインでは承認できません。下のサービスでログインし直してください。",
  unavailable: "このサーバーでは、端末のログインの承認を使えません。",
  generic: "処理に失敗しました。入力をやり直してください。",
  retry: "再試行",
  logoutFailed: "ログアウトを確認できません。もう一度お試しください。",
  scrubFailed: "アドレスからコードを消せません。タブを閉じてください。",
  title: "端末のログインの承認",
  enterCode: "端末に表示されたコードを入力",
  checking: "確認中…",
  check: "確認",
  selfReported: "(相手の申告のままです。信頼の根拠にはなりません)",
  codeLabel: "コード",
  clientLabel: "クライアント",
  roleLabel: "権限",
  issued: "発行",
  remaining: "残り",
  identityToApprove: "承認するアカウント",
  connectsAs: "端末は、このアカウントと権限で接続します。",
  verifyWarning:
    "端末に表示されたコードと同じか確かめてください。"
    + "自分が今始めたログインでなければ、拒否してください。",
  approve: "承認",
  deny: "拒否",
  approved:
    "承認しました。端末は数秒で接続します。このタブは閉じて構いません。",
  denied: "拒否しました。端末にも伝わります。このタブは閉じて構いません。",
  enterAnotherCode: "別のコードを入力",
  backToStart: "最初の画面に戻る",
  loginWith: (p: { provider: string }) => `${p.provider} でログイン`,
  enterAgain: "入力し直す",
  remainingSeconds: (p: { seconds: number }) => `${p.seconds} 秒`,
  remainingMinutes: (p: { minutes: number; seconds: number }) =>
    `${p.minutes} 分 ${p.seconds} 秒`,
};
