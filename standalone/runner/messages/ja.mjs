// Japanese setup wizard text. A key missing here falls back to English.

// The operator approves the exact bytes of these screens, as in en.mjs.
const develop = "https://github.com/sakuraiyuta/kaoiro/blob/develop/";
const risks = develop + "docs/operations/standalone-trial.md#risks";
const engineDocs = develop + "docs/operations/trial-engines/";

export const ja = {
  intro: count => `kaoiro お試し版の setup

始める前に、${count} つの危険を読んで同意してください。
Ctrl-C でいつでも止められます。その場合、次回はここから setup を始め直し、
済んだログインは残ります。`,

  stepsNote: "総数は、すべてのエンジンを使う場合の数で、" +
    "使わない分だけ段階も減ります。",

  preamble: `このコンピューターで kaoiro を試す

お試し版のエージェントは、共有フォルダと、お試し版に保存された
ログイン情報、鍵、設定を共有します。コマンドを実行し、ネットワークを
使えます。エージェントは、作業に必要と判断したとき、読み取れる情報を
外部サービスへ送ることがあります。kaoiro が送信を促すことはありません。
setup で選択肢を確認し、この環境で使ってもかまわないアカウントと
情報だけを使ってください。

正本 (英語): ${develop}SECURITY.md`,

  consentSharedTitle: "お試し版ではエージェントがアクセスを共有します",
  consentSharedText: `エージェントは同じユーザーとして動き、共有フォルダ、お試し版の
ログイン情報、鍵、設定、runner のファイルを読み取り、変更できます。
コマンドも実行できます。断ると setup は止まります。
詳細: ${risks}`,
  consentNetworkTitle: "エージェントはあなたのネットワークを使えます",
  consentNetworkText: `エージェントはインターネット、ローカルネットワーク上のほかの機器、
このコンピューターのサービスに接続できます。作業に必要と判断したとき、
読み取れる情報を外部サービスへ送ることがあります。kaoiro が送信を促す
ことはありません。断ると setup は止まります。
詳細: ${risks}`,
  consentQuestion: "同意しますか?",
  codexTerms: `このお試し版では Codex のコマンド用サンドボックスを使いません。
確認するかは Codex が決め、確認なしで進む操作もあります。
断ると Codex は選択されません。
詳細: ${engineDocs}codex.md`,
  codexQuestion: "この条件で Codex を使いますか?",
  grokTerms: `お試し版では Grok 自身のサンドボックスは使えません。"ask" 設定で動きます。
確認するかは Grok が決め、確認なしで進む操作もあります。利用は自分の
プランの枠と料金に従います。断ると Grok は選択されません。
詳細: ${engineDocs}grok.md`,
  grokQuestion: "この条件で Grok を使いますか?",
  museTerms: `確認するかは Muse が決め、確認なしで進む操作もあります。お試し版で試した
shell のコマンドは、許可しても実行できませんでした。利用は自分のプランの
枠と料金に従います。断ると Muse は選択されません。
詳細: ${engineDocs}muse.md`,
  museQuestion: "この条件で Muse を使いますか?",
  museJudgeTerms: `提供元の自動判定は、あなたに聞かずに操作を許可・拒否することがあります。
何が許可されるかは事前に分からず、許可された操作は後から断れません。
止めても、確認なしの読み書きは残ります。
どちらでも Muse を使えます。
n または Enter では、自動判定を止めません。`,
  museJudgeQuestion: "自動判定を止めますか?",

  yesNoOnly: "y か n を、半角で入力してください。",
  chooseNumber: "番号を入力してください",
  numberOnly: count => `1 から ${count} の番号を入力してください。`,
  interrupted: `setup を途中で止めました。済んだログインは残っています。
続けるには、kaoiro をもう一度起動してください。`,
  consentDeclined: `同意しなかったので、setup を止めました。エージェントは起動できません。
気が変わったら、kaoiro をもう一度起動してください。`,
  enginesHeading: "エンジン",
  engineAvailable: "使えます",
  engineUnavailable: "この版のお試し版では使えません",
  useEngine: name => `${name} を使いますか?`,
  noEngine: "エンジンが選ばれなかったので、setup を止めました。" +
    "選ぶには、kaoiro をもう一度起動してください。",
  downloadHeading: "エンジンのダウンロード",
  downloading: names => `${names} を、それぞれの配布元から取得します。
ダウンロードには数分かかることがあります。エンジンごとに 0.3 から 1.1 GB ほどの
ディスク容量が要ります。既にあるものは再利用します。`,
  antigravityUpdated:
    `Antigravity のプログラムが、setup でダウンロードしたものから変わっています。
Antigravity が自分で更新することがあります。このまま使います。`,
  downloadFailed: `ダウンロードが終わりませんでした。上のエラーはダウンロードのものです。
インターネットの接続を確かめてください。`,
  retry: "もう一度試しますか?",
  stopped: "setup を止めました。続けるには、kaoiro をもう一度起動してください。",

  signInHeading: name => `${name} にログイン`,
  signInBody: name => `この端末でのログインは、公式の ${name} のプログラムが行います。
kaoiro は、その表示もあなたの入力も読みません。`,
  useSignIn: "このログインを使いますか?",
  openSignIn: name => `${name} のログインを今開きますか?`,
  notSignedIn: name => `${name} にログインしていないので、setup を止めました。` +
    "続けるには、kaoiro をもう一度起動してください。",
  codexSignInHint: `表示されたアドレスをブラウザーで開き、ログインしてコードを入力してください。
先に ChatGPT のセキュリティ設定で、デバイスコードでのログインを有効にする
必要があります。管理者がアカウントを管理している場合は、workspace の権限で
有効にします。`,
  claudeSignInHint: `ブラウザーが開かない場合は、表示されたアドレスを開いてください。
コードが表示された場合は、ここに貼り付けてください。`,
  grokSignInHint: "表示されたアドレスをブラウザーで開き、" +
    "その案内に従ってください。",
  signedIn: name => `${name} にログインしています。`,
  signedOut: name => `${name} にログインしていません。`,
  statusUnknown: name => `${name} にログインしているかどうかを` +
    "確かめられませんでした。",
  signInUnknown: name => `${name} のログインを確かめられなかったので、` +
    "setup を止めました。" +
    "続けるには、kaoiro をもう一度起動してください。",
  museSignInHint: "表示されたページをブラウザーで開き、" +
    "そこに出るコードが一致することを確かめてください。",
  antigravitySignInHint: `表示されたアドレスをブラウザーで開き、その案内に従ってください。
コードを求められたら、ここに入力してください。
進まないときは Ctrl-C で止めてください。`,
  signInFailed: "ログインを確かめられませんでした。",
  signInFailedStop: "ログインを確かめられなかったので、setup を止めました。",
  trustTerms: (name, folder) => `${name} はこの共有フォルダを信頼し、ルールとスキルを読み込みます:
  ${folder}
断ると ${name} は選択されません。
詳細: ${engineDocs}muse.md`,
  trustQuestion: name => `${name} にこのフォルダを信頼させますか?`,
  trustUnavailable: name => `${name} が信頼するフォルダを確かめられないので、` +
    `kaoiro は ${name} を使いません。`,
  antigravityAccountQuestion: "自分の Google アカウントで Antigravity に" +
    "ログインしますか?",
  antigravityKeyQuestion: "代わりに Gemini API キーを使いますか?",
  antigravityAccountTerms: `Antigravity は自分の Google アカウントでログインして使います。
個人向けのプランは、契約した本人だけが使えます。
利用は自分のプランの枠と料金に従います。
お試し版のエージェントは、保存したログイン情報を読めます。
断ると Antigravity は選択されません。
詳細: ${engineDocs}antigravity.md`,
  antigravityTerms: `Antigravity はあなたの Gemini API キーを使い、Google からキーの持ち主に
料金がかかる場合があります。キーの入力は表示されません。入力後の保存の
確認で y を入力すると保存します。お試し版のエージェントは、保存したキーを
読めます。断ると Antigravity は選択されません。
詳細: ${engineDocs}antigravity.md`,
  antigravityQuestion: "この条件で Antigravity を使いますか?",
  // 上の条件の後に表示する。
  antigravitySettingTerms: `Antigravity は "default" mode、"danger-full-access"、承認設定 "on-request"、
ネットワーク接続ありで動きます。確認するかは Antigravity が決め、
確認なしで進む操作もあります。モデルの呼び出しに料金がかかる場合が
あります。断ると Antigravity は選択されません。
詳細: ${engineDocs}antigravity.md`,
  antigravityJudgeQuestion: "この設定で Antigravity を動かしますか?",
  keyHeading: "Antigravity の Gemini API キー",
  keyBody: `キーを貼り付けるか入力して Enter を押してください。入力した字は、
確認の返事も含めて表示されません。続けて y を入力して Enter を押すと保存します。
kaoiro はキーを、お試し版の非公開の保存場所にだけ保存します。`,
  keyPrompt: "Gemini API キー: ",
  keyConfirm: "このキーを保存するには y を入力して Enter を押してください: ",
  keyInvalid: "このキーは保存していません。空白だけか、NUL 文字を含むか、" +
    "4096 バイトを超えているか、次の行が y ではありませんでした。",
  keyRetryHidden: "もう一度キーを入力するには y、止めるには n を入力して " +
    "Enter を押してください。入力した字は表示されません。",
  keyNotSaved: "キーを保存しなかったので、setup を止めました。" +
    "続けるには kaoiro をもう一度起動してください。",
  keySaved: "Antigravity の Gemini API キーが保存されています。",
  keyKeep: "保存したキーを使い続けますか?",
  keyReplace: "新しいキーに置き換えますか?",
  keyRemove: "保存したキーを削除しますか?",
  keyRemoved: `保存したキーを削除しました。Google でキーは取り消されず、バックアップなどの
写しも消えません。Antigravity を設定するには kaoiro をもう一度起動してください。`,
  keyRemovedAccount: `保存したキーを削除しました。Google でキーは取り消されず、バックアップなどの
写しも消えません。Antigravity は、引き続き Google アカウントでログインします。`,
  keyRemovedUnused: `保存したキーを削除しました。Google でキーは取り消されず、バックアップなどの
写しも消えません。`,
  keyUnchanged: "保存したキーは変えず、setup を止めました。" +
    "続けるには kaoiro をもう一度起動してください。",
  keyKept: "保存したキーは変えていません。",
  keyReplaced: "新しいキーを保存しました。",
  keyReplacedAccount: `新しいキーを保存しました。今は Google アカウントでログインする設定なので、
このキーは使われません。`,
  keyReplacedUnused: `新しいキーを保存しました。今は Antigravity のキーを使う設定ではないので、
このキーは使われません。`,
  keyNone: "Antigravity の Gemini API キーは保存されていません。" +
    "setup で追加してください。",
  keySaveFailed: "キーを保存できませんでした。前に保存したキーは" +
    "変わっていません。setup を止めました。",
  keyUnsafe: path => `次の file は、このユーザーの非公開の file ではないので、
kaoiro は使わず、変えていません:
  ${path}
確かめるか削除してから、kaoiro をもう一度起動してください。`,
  keyLeftover: path => `中断した変更の一時的なキーの file が残っています:
  ${path}
キーが入っていることがあるので、ご自身で削除してください。`,
  manualTerms: `Claude Code はあなた自身が管理します

kaoiro は、どのアカウントが使われるか、誰が支払うか、要求がどこへ
送られるかを確かめません。共有フォルダ内の Claude の設定にある鍵や
アドレスは、このログインより優先されることがあります。新しいフォルダで
ない場合は、先にその設定を確かめてください。`,
  manualQuestion: "この条件で Claude Code を使いますか?",
  manualDeclined: "同意しなかったので、setup を止めました。ログインは残ります。",

  startHeading: "kaoiro を起動します",
  complete: names => `setup が終わりました。使えるエンジン: ${names}。

ダッシュボードが開いたら、2 つのエージェントで最初のやり取りを試してください:
  1. "+ 起動" (英語の表示では "+ Launch") を選び、One という名前の
     エージェントを起動します。
  2. 2 つ目のエージェントを、Two という名前で起動します。
  3. One に「Two にフォルダの中に何が見えるか聞いて、教えて」と伝えます。
  4. 表示される確認を承認します。`,
};
