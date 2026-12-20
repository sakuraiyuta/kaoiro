// Japanese setup wizard text. A key missing here falls back to English.

export const ja = {
  intro: count => `kaoiro お試し版の setup

始める前に、${count} つの危険を読んで同意してください。
Ctrl-C でいつでも止められます。その場合、次回はここから setup を始め直し、
済んだログインは残ります。`,

  // The operator approved the preamble (Q381).
  preamble: `kaoiro がすること、しないこと

kaoiro は、自分のデータをこのコンピューターにだけ置きます。
あなたについての情報を kaoiro の開発者には送らず、kaoiro 自身が
このコンピューターの外へ接続するのは、次の取得だけです。動かすために、
お試し版は image を GitHub のコンテナーレジストリーから、エンジンを
npm registry から取得します。ふつうのダウンロードと同じく、取得先には
あなたのネットワークのアドレスが見えますが、それ以外にあなたについての
情報は送りません。

Claude Code と Codex は、それぞれの提供元 (Anthropic と OpenAI) の
プログラムです。ログインのときも、エージェントが作業するときも、
エンジンは自分で提供元と通信します。エンジンに渡した情報の扱いと保護は、
そのエンジンと提供元が担います。

kaoiro は、エンジンの承認の確認をダッシュボードに表示します。そのことと、
この後の同意で示すお試し版の設定 (Codex をコマンドのサンドボックスなしで
動かすなど) を除き、kaoiro はエンジン自身の機能や保護を外したり
置き換えたりしません。`,

  // The operator approved these Japanese texts, the header and the
  // questions. Change them only with a new approval; the wizard test
  // compares the screen with the approved bytes.
  consentHeader: (index, count, title) => `${index}/${count}: ${title}`,
  consentSharedTitle: "このお試し版では、エージェントどうしがすべてを共有します",
  consentSharedText: `すべてのエージェントは同じユーザーとして動き、コマンドを実行できます。
どのエージェントも、次のものを読み取り、変更できます:
  - このコンピューター上の、共有フォルダ内のファイル
  - すべてのエージェントのログイン情報、鍵、設定、会話
  - kaoiro 自身の runner のファイル (アクセストークンを含む)
  - ほかのエージェントが実行するプログラム

共有フォルダ内の設定は、エージェントがフォルダを開いた時点で、
あなたに確認せずにコマンドを起動できます。一度でも悪い変更が
入ったら、その後の確認があなたを守るとは考えないでください。

今日エージェントが加えた変更は、あとで追加するログイン情報や鍵にも
影響することがあります。まっさらな状態から始めるには、このお試し版を
削除し、空のフォルダで新しく設定し直してください。

これらの危険の詳しい説明 (英語): https://github.com/sakuraiyuta/kaoiro/blob/` +
    "develop/docs/operations/standalone-trial.md#risks",
  consentNetworkTitle: "エージェントはあなたのネットワークを使えます",
  consentNetworkText: `エージェントは、インターネット、ローカルネットワーク上のほかの機器、
このコンピューターで動いているサービスに接続できます。kaoiro は
これを制限しません。エージェントは、読み取れるものを何でも外部へ
送れてしまいます。`,
  consentQuestion: "同意しますか?",
  codexTerms: `ここでは Codex を、Codex 自身のコマンドのサンドボックスなしで動かします

kaoiro は Docker の既定の保護を残しています。私たちの試験では、その下で
Codex のコマンドのサンドボックスが起動しなかったため、このお試し版では
Codex をそのサンドボックスなしで動かします。Codex が実行するコマンドは、
共有フォルダと、このお試し版のエージェント用の保存領域 (保存済みの
ログイン情報や設定を含む) のファイルを読み取り、変更し、削除でき、
ネットワークも使えます。

kaoiro は新しい Codex のエージェントを、承認の設定 "untrusted" で起動
します。いつ確認を求めるかは Codex が決め、私たちの試験では確認なしで
実行された操作もありました。kaoiro は、そのエージェントの現在のターンの
確認を表示できます。kaoiro が表示した確認を拒否しても、止まるのは
その 1 件だけです。

ダッシュボードでエージェントに "never" を選ぶと、kaoiro は Codex に
確認を求めないよう伝えます。その場合もサンドボックスはありません。
この選択は、そのエージェントを復元しても残ります。

確認なしで実行された操作の例は、手引き (英語) に載っています。`,
  codexQuestion: "この条件で Codex を使いますか?",

  consentDeclined: `同意しなかったので、setup を止めました。エージェントは起動できません。
気が変わったら、kaoiro をもう一度起動してください。`,
  enginesHeading: "エンジン",
  engineAvailable: "使えます",
  engineUnavailable: "この版のお試し版では使えません",
  useEngine: name => `${name} を使いますか?`,
  noEngine: "エンジンが選ばれなかったので、setup を止めました。" +
    "選ぶには、kaoiro をもう一度起動してください。",
  downloading: names => `npm registry から ${names} を取得します。
初回のダウンロードには数分かかることがあります。エンジンごとに 300 から 450 MB の
ディスク容量が要ります。既にあるものは再利用します。`,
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
  trustTerms: (name, folder) => `${name} は共有フォルダを信頼します

kaoiro は、次のフォルダに限って、${name} がそのフォルダを信頼する形で
起動します:
  ${folder}
このとき ${name} は、フォルダに保存されたルールとスキルを読み込み、
kaoiro のものを含むツールを有効にします。kaoiro は、フォルダの中身を
今も後も確かめません。別のフォルダを選ぶと、setup がもう一度聞きます。

断ると、kaoiro は ${name} を使いません。`,
  trustQuestion: name => `${name} にこのフォルダを信頼させますか?`,
  trustUnavailable: name => `${name} が信頼するフォルダを確かめられないので、` +
    `kaoiro は ${name} を使いません。`,
  // operator の承認を待つ案。承認まで Antigravity は提供しない (issue #1781)。
  antigravityTerms: `ここでは Antigravity に、あなた自身の Gemini API キーを使います

setup で Gemini API キーをたずね、お試し版の非公開の保存場所に保存します。
Antigravity が使った分は、キーに設定された上限の範囲で、Google から
キーの持ち主に請求されます。kaoiro は Google にキーを確かめないので、
使えないキーでも setup は完了します。

お試し版のどのエージェントも、保存したキーを読めます。Antigravity は、
自分が起動するコマンド、フック、MCP サーバーにもキーを渡します。
それらの出力やモデルからキーが漏れることがあります。利用の上限を設定した、
取り消せるキーを使ってください。

Antigravity は、お試し版のエンジンの保存場所で自分を更新することがあります。
そのため、動く版が setup で取得した版と違うことがあります。

setup でキーを削除しても、保存した file を消すだけです。キーは取り消されず、
バックアップなどの写しも消えません。`,
  antigravityQuestion: "この条件で Antigravity を使いますか?",
  keyHeading: "Antigravity の Gemini API キー",
  keyBody: `キーを貼り付けるか入力して Enter を押してください。入力中は何も表示されません。
kaoiro はキーを、お試し版の非公開の保存場所にだけ保存します。`,
  keyPrompt: "Gemini API キー: ",
  keyInvalid: "このキーは使えません。空か、2 行以上か、4096 バイトを" +
    "超えています。保存していません。",
  keyNotSaved: "キーを保存しなかったので、setup を止めました。" +
    "続けるには kaoiro をもう一度起動してください。",
  keySaved: "Antigravity の Gemini API キーが保存されています。",
  keyKeep: "保存したキーを使い続けますか?",
  keyReplace: "新しいキーに置き換えますか?",
  keyRemove: "保存したキーを削除しますか?",
  keyRemoved: `保存したキーを削除しました。Google でキーは取り消されず、バックアップなどの
写しも消えません。Antigravity を設定するには kaoiro をもう一度起動してください。`,
  keyUnchanged: "保存したキーは変えず、setup を止めました。" +
    "続けるには kaoiro をもう一度起動してください。",
  keyKept: "保存したキーは変えていません。",
  keyReplaced: "新しいキーを保存しました。",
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

  complete: names => `setup が終わりました。使えるエンジン: ${names}。

ダッシュボードが開いたら、2 つのエージェントで最初のやり取りを試してください:
  1. "+ 起動" (英語の表示では "+ Launch") を選び、One という名前の
     エージェントを起動します。
  2. 2 つ目のエージェントを、Two という名前で起動します。
  3. One に「Two にフォルダの中に何が見えるか聞いて、教えて」と伝えます。
  4. 表示される確認を承認します。`,
};
