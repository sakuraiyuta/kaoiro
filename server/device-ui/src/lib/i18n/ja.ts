import { deviceApproval } from "./ja/deviceApproval";
import { time } from "./ja/time";

export const ja = {
  deviceApproval,
  time,
  app: {
    loginServerUnreachable: "サーバに接続できませんでした。",
    logoutConfirm: "ログアウトしますか?",
    authErrorProvider: "認証プロバイダでのログインに失敗しました。",
    authErrorNotAllowed:
      "このアカウントはアクセスを許可されていません。管理者に確認してください。",
    authErrorInvalidState:
      "認証セッションの有効期限が切れました。もう一度お試しください。",
    authErrorDefault: "ログインに失敗しました。もう一度お試しください。",
    loginForDevice: "device の login を承認するには、先に login してください。",
    logout: "ログアウト",
  },
  common: {
    close: "閉じる",
    loading: "読み込み中…",
  },
};

export type Messages = typeof ja;
