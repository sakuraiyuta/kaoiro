// Japanese setup wizard text. A key missing here falls back to English.
//
// The consent header, texts and questions are not here yet: their Japanese
// wording needs the operator's approval first, and until then the wizard
// shows the approved English ones. The wizard test fails if any of them
// appears here before the Japanese screen comparison is added.

export const ja = {
  intro: count => `kaoiro お試し版の setup

始める前に、${count} つの危険を読んで同意してください。
Ctrl-C でいつでも止められます。その場合、次回はここから setup を始め直し、
済んだログインは残ります。`,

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
  manualTerms: `Claude Code はあなた自身が管理します

kaoiro は、どのアカウントが使われるか、誰が支払うか、要求がどこへ送られるかを
確かめません。共有フォルダ内の Claude の設定にある鍵やアドレスは、
このログインより優先されることがあります。新しいフォルダでない場合は、
先にその設定を確かめてください。`,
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
