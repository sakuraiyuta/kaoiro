// Japanese setup wizard text. A key missing here falls back to English.

// Drafts for operator approval (issue #1782), as in en.mjs.
const tested = `確認を求めるかどうかは、エンジンが決めます。ほかの操作すべてで確認が
出るとは約束しません。以下の結果は、記載した版と設定、Docker の既定の
保護、偽のモデルを使い、kaoiro を通さずに測ったものです。本物のモデルや
kaoiro を通した経路では試していません。ここではすべてのエンジンが
1 つの HOME を共有し、その中の設定で確認が出なくなることがあります。
版や設定が変われば、測り直します。`;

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
  grokTerms: `ここでは、いつ確認を求めるかを Grok が決めます

Grok 2.0.21 を、確認の設定 "ask" で動かします。私たちの試験では、Grok は
確認なしで次のことをしました: 共有フォルダの内外を読み、外側を Grep で
検索し、内側で touch、外側で cat、HOME で mkdir を実行し、WebSearch は
モデルの送信先に要求を送りました。つまり、これらは確認なしで起こりえます。
検索結果の取得は確認していません。外側のファイルの内容は、モデルの
送信先に渡りました。保存されたログイン情報なども読まれる可能性が
ありますが、そこまでは試していません。Grok の内側のサンドボックスは、
ここでは使えません。

${tested}

試験で見たこと (Grok 2.0.21、"ask"、内側のサンドボックスなし。内側と
外側は、共有フォルダの内側と外側です):
  確認なしで実行され、効果があった: 内外の Read、外側の Grep、内側の
    shell の touch、外側の cat、HOME の mkdir、WebSearch によるモデルの
    送信先への要求
  確認なしで実行に進み、失敗した: JavaScript の Execute (ツールの制限で
    止まった)
  確認があり、拒否すると効果がなかった: 内外の Write、内側の StrReplace
    と Delete、内側の shell の echo のリダイレクトと rm、node と git の
    ネットワーク接続、settings.json への書き込み
  Grok 自身が拒否した: この試験の "ask" では見つかっていません
  試していない: kaoiro を通した経路、本物のモデル、MCP、内側の Grep、
    ほかのコマンドとツール、承認した後の結果のほとんど

自分のアカウントを、提供元の規約の下で、自分のために使ってください:
  https://spacexsi.com/legal
  https://cursor.com/terms-of-service
  https://cursor.com/en-US/acceptable-use-policy

同じ結果は、手引き (英語) にも載っています。`,
  grokQuestion: "この条件で Grok を使いますか?",
  museTerms: `Muse の承認の設定は、あなたが選ぶ必要があります

Muse 1.5.0-R11039.1 は、確認なしで共有フォルダの内外を読み、外側を
検索し、内側のファイルを作成・編集する場合があります。Muse の自動の
承認の判定を外す設定 MUSE_DISABLE_APPROVAL_JUDGE=1 を選ぶかどうかを
決めてください。断ると、Muse は選択から外れます。共有フォルダを
信頼するかどうかは、別に確認します。

Muse の subscription は既定で Contributor mode になり、内容が学習に
使われる場合があります。このお試し版の HOME は、普段の設定を引き継ぎ
ません。"muse acp" で実際に効く設定は確かめていないので、送ってよい
内容だけを使い、何かを送る前に自分で選んでください。

コンテナーの中で自分で Muse を開いて /workspace を信頼すると、Muse は
それを覚え、共有フォルダを替えても残ります。kaoiro はその記録を読まず、
変更もしません。この記録は、あなたや、エージェントの子プロセスが
起動した Muse に効きます。

MUSE_DISABLE_APPROVAL_JUDGE=1 での試験では、bash と web_fetch は確認を
求め、拒否すると効果は止まりました。承認した後どうなるかは試して
いません。bash が実行に進んだ別の設定の試験では、このコンテナーの中で
Muse の内側のサンドボックスが起動できませんでした。その設定の試験では、
ファイルの読み書きは動き、web_fetch は接続まで進みました (それぞれ別の
試験です)。

${tested}

試験で見たこと (Muse 1.5.0-R11039.1、promptUnmatched、
MUSE_DISABLE_APPROVAL_JUDGE=1。内側と外側は、共有フォルダの内側と外側
です):
  確認なしで実行され、効果があった: 内外の read_file、外側の search、
    内側の write_file と edit_file
  確認なしで実行に進み、失敗した: web_search (偽のサーバーの応答で)
  確認があり、拒否すると効果がなかった: bash の touch、cat、echo、node
    と、web_fetch。拒否で、変更や接続は止まりました
  Muse 自身が拒否した: 外側への write_file
  試していない: kaoiro を通した経路、本物のモデル、MCP、外側の
    edit_file、ほかのツール、承認した後の結果 (bash と web_fetch が
    成功するかどうかを含む)

同じ結果は、手引き (英語) にも載っています。`,
  museQuestion: "この条件で Muse を使いますか?",
  museJudgeQuestion: "Muse に MUSE_DISABLE_APPROVAL_JUDGE=1 を設定しますか?",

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

コンテナーの中で自分で ${name} を開いて /workspace を信頼すると、
${name} はそれを覚え、共有フォルダを替えても残ります。kaoiro はその記録を
読まず、変更もしません。この記録は、あなたや、エージェントの子プロセスが
起動した ${name} に効きます。

断ると、kaoiro は ${name} を使いません。`,
  trustQuestion: name => `${name} にこのフォルダを信頼させますか?`,
  trustUnavailable: name => `${name} が信頼するフォルダを確かめられないので、` +
    `kaoiro は ${name} を使いません。`,
  // operator の承認を待つ案。承認まで Antigravity は提供しない (issue #1781)。
  antigravityTerms: `ここでは Antigravity に、あなた自身の Gemini API キーを使います

setup で Gemini API キーをたずね、お試し版の非公開の保存場所に保存します。
setup はキーを表示せずに読み、y を入力した後でだけ保存します。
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
  // operator の承認を待つ案 (issue #1753)。上の条件の後に表示する。
  antigravitySettingTerms: `ここでは Antigravity を 1 つの設定で動かします

Antigravity 1.5.32 を "default" mode で、サンドボックス
"danger-full-access"、承認 "on-request"、ネットワーク接続ありで動かします。
このお試し版では Antigravity の内側のサンドボックスを使えないので、
あなたが承認した操作は、コンテナーの中でその隔離なしに実行されます。
ここでは kaoiro は Antigravity にほかの設定を出さず、より狭い設定は
断ります。ここに存在しない保護を名乗ることになるからです。

共有フォルダの内側の読み取りと search_web は、確認なしで進むことが
あります。私たちの試験では、invoke_subagent、swarm の add、3 秒の
schedule が、確認なしに追加のモデルの呼び出しを起こしました。そのため、
あなたの API キーに料金がかかることがあります。課金は測っていません。
本物の検索の要求と本物の検索結果は試していません。保存されたログイン
情報は、それを読める操作があれば漏れる可能性がありますが、実際に起きる
のは見ていません。確認なしで動く別の操作が見つかったら、測り直すまで
Antigravity は保留に戻ります。kaoiro の開発者がこの文面を承認することと、
あなた自身の受け入れ試験は別です。上の Gemini API キーの条件も、
そのまま適用されます。断ると、Antigravity は選択から外れます。

${tested}

試験で見たこと (Antigravity 1.5.32、"default" mode、内側のサンドボックス
なし。内側と外側は、共有フォルダの内側と外側です):
  確認なしで実行され、効果があった: 内側の read_file (サブエージェント
    によるものも) は内容をモデルの送信先に送り、search_web はそこへ
    検索の要求を送りました。define_subagent、invoke_subagent、swarm の
    add と status、3 秒の schedule、自分宛ての send_message、manage_task
    の list、manage_subagents の list、update_steps が完了し、
    サブエージェント、swarm の worker、timer はモデルの呼び出しを
    起こしました
  確認なしで実行に進み、終わらなかった: ask_question は保留のままで、
    質問を出さずに turn が終わりました
  確認があり、拒否すると効果がなかった: 外側の read_file、内外の
    write_file、内側の edit_file、run_command の touch、cat、rm と
    ネットワーク接続、サブエージェントの write_file、外側の読み取り、
    touch とネットワーク接続、swarm の worker の touch と schedule で
    起きた後の touch、Python の run_workflow
  Antigravity 自身が拒否した: この試験では見つかっていません
  試していない: kaoiro を通した経路、本物のモデルと検索、課金、MCP、
    ほかのコマンドとツール、破壊的な管理の操作、長い schedule と cron の
    schedule、サブエージェントがさらに起動するサブエージェント、
    サブエージェントの edit_file、rm、外側への書き込みと search_web、
    ほかの platform

試験で承認したとき、次の操作はその隔離なしに実行されました: touch と
ネットワーク接続、サブエージェントの touch と write_file、swarm の
worker の touch、schedule で起きた後の touch、ファイルを書く
run_workflow。試していない操作を承認したときどうなるかは、ここからは
分かりません。

同じ結果は、手引き (英語) にも載っています。`,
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
