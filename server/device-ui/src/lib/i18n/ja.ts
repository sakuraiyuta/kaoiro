import { deviceApproval } from "./ja/deviceApproval";
import { time } from "./ja/time";

export const ja = {
  deviceApproval,
  time,
  app: {
    loginServerUnreachable: "サーバーに接続できませんでした。",
    logoutConfirm: "ログアウトしますか?",
    authErrorProvider: "認証サービスでのログインに失敗しました。",
    authErrorNotAllowed:
      "このアカウントはアクセスを許可されていません。管理者に確認してください。",
    authErrorInvalidState:
      "認証の有効期限が切れました。もう一度お試しください。",
    authErrorDefault: "ログインに失敗しました。もう一度お試しください。",
    loginForDevice: "端末のログインを承認するには、先にログインしてください。",
    logout: "ログアウト",
  },
  common: {
    close: "閉じる",
    loading: "読み込み中…",
  },
};

export type Messages = typeof ja;
