// Japanese setup wizard text. A key left out here falls back to English.
// The rules at the top of en.mjs apply here too.
const guide =
  "https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/";
const risks = `詳しく (英語):\n${guide}standalone-trial.md#risks`;
const details = id => `詳しく (英語):\n${guide}trial-engines/${id}.md`;

// See en.mjs. `account` is the other way to use the engine.
const keys = {
  antigravity: { name: "Antigravity", maker: "Google", key: "Gemini API キー",
    url: "https://aistudio.google.com/docs/api-key" },
  codex: { name: "Codex", maker: "OpenAI", key: "OpenAI API キー",
    account: "ChatGPT のプラン", url: "https://platform.openai.com/api-keys" },
  grok: { name: "Grok", maker: "SpaceXSI", key: "xAI API キー",
    account: "Grok のアカウント", url: "https://console.x.ai/" },
  muse: { name: "Muse Code", maker: "Meta", key: "Meta API キー",
    account: "Meta アカウント", url: "https://dev.meta.ai/" },
};
const terms = (maker, text, url) => `2 には、${maker} の次の利用条件があります。
${text}
個人的な用途なら、kaoiro は 1 をおすすめします。
詳しくは公式サイトの利用規約に関するページを
参照してください。(英語)
${url}`;
const method = (account, note, key, conditions) => `## 使い方を選んでください。
  1. ${account}
     (${note})
  2. ${key}
     ({{使った分だけ、キーの持ち主に料金がかかります}})

${conditions}

2 を選んだ場合は、保存したキーが無ければ、ダウンロードの
後に入力していただきます。`;
const museJudgeUse = judge => `自動判定に${judge ? "任せる" : "任せない"}`;
const fix = id => "同じことが続く場合の直し方 (英語):\n" +
  `${guide}trial-engines/${id}.md#if-setup-cannot-check-what-is-saved`;

export const ja = {
  // Between the names of engines.
  separator: "、",
  noticeHeading: "共通の注意",
  noticePage: `どのエンジンを使う場合にも当てはまる注意です。

## エージェントができること
  - 共有フォルダのファイルを読み、変更し、削除する
  - お試し版に保存した{{ログイン情報、鍵、設定を読み、
    変更する}} (ほかのエンジンの分も含む)
  - コマンドを実行する
  - インターネット、同じネットワークの機器、この
    コンピューターのサービスに接続する

## あらかじめ知っておいてほしいこと
  - エージェントは、{{確認なしで操作を進める}}ことがあります。
  - 作業に必要と判断した情報を、{{外部へ送る}}ことがあります。
    kaoiro が送信を促すことはありません。
  - AI の答えは、誤っていることがあります。
  - 送った内容が AI の学習に使われるかどうかは、各社との
    契約と設定によって異なります。
  - 各エンジン (あなたが使う各社のサービスやツール) には、
    あなた自身が契約した内容と料金が適用されます。

使っても問題ないアカウントと情報だけを使ってください。
${risks}

同意しない場合、setup はここで終わります。`,
  noticeQuestion: "同意して進みますか?",
  consentDeclined: `同意しなかったので、setup を止めました。エージェントは
起動できません。気が変わったら、kaoiro をもう一度起動して
ください。`,

  enginesHeading: "エンジンを選ぶ",
  enginesPage: `使うエンジンを選びます。次の表は、お試し版の中で動かす、
各社のプログラムの一覧です。

  Claude Code   Anthropic   Claude の有料プラン、または
                            Console アカウント (従量課金)
  Codex         OpenAI      Codex CLI を使える ChatGPT の
                            プラン、または OpenAI API キー
                            (従量課金)
  Antigravity   Google      個人の Google アカウント、または
                            Gemini API キー (従量課金。
                            無料枠は未確認)
  Grok          SpaceXSI    Grok のアカウント、または
                            xAI API キー (従量課金)
  Muse Code     Meta        Meta アカウントと Muse Code の
                            契約、または Meta API キー
                            (従量課金)

kaoiro は、どの提供元とも提携しておらず、公認も受けて
いません。

使いたいものだけで構いません。1 つでも始められます。
これから 1 つずつ、そのエンジンだけの注意をお見せし、
使うかどうかを伺います。

ログインと API キーは、お試し版の中だけに保存します。
ふだんお使いのエンジンの設定とログインは、読まず、変更も
しません。`,
  engineUnavailable: "この版のお試し版では使えません",
  engineHeading: (name, maker) => `${name} (${maker})`,
  engineQuestion: name => `${name} を使いますか?`,
  engineUsed: name => `${name} を使います。`,
  engineSkipped: name => `${name} は使いません。`,
  noEngineYet: `エンジンが 1 つも選ばれていません。1 つは選んでください。
エンジンを選ぶ所に戻ります。(やめる場合は Ctrl-C)`,

  claudePage: `  - 共有フォルダに Claude Code の設定があると、次のことが
    起こる場合があります。
      設定にある鍵や接続先が、{{ログインより優先される}}
      設定に書かれたコマンドが、{{確認なしで実行される}}
    新しいフォルダでない場合は、先に .claude/ と .mcp.json
    を確かめてください。
  - どのアカウントでログインし、誰に料金がかかるかを、
    kaoiro は確かめません。

${risks}

y と答えた場合は、次にログインの方法についてお伺いします。`,
  claudeMethod: `## ログインの方法を選んでください。
  1. Claude のプラン (Pro、Max など)
  2. Console アカウント (使った分だけ料金がかかります)

${terms("Anthropic", `  - 商用規約 (Commercial Terms) では、{{消費者としての
    利用は対象外}}です。`,
    "https://www.anthropic.com/legal/commercial-terms")}`,
  chooseNumber: "番号を入力してください",

  codexPage: `  - 技術的な理由により、お試し版では Codex のサンドボックス
    機能ではなく、Docker で動ける範囲を限っています。
    共有フォルダの外のファイルは、お試し版に渡していません。
  - 共有フォルダに Codex の設定があると、設定に書かれた
    コマンドが、{{確認なしで実行される}}場合があります。
    新しいフォルダでない場合は、先に .codex/ を確かめて
    ください。

${details("codex")}

y と答えた場合は、次に ChatGPT のプランと API キーの
どちらを使うかをお伺いします。`,
  codexMethod: method("ChatGPT のプラン",
    "ご自身のプランの枠と料金に従います。ログインの前に、\n" +
    "     ChatGPT の設定を 1 つ変えていただきます", keys.codex.key,
    terms("OpenAI", `  - API に適用される契約 (Services Agreement) は、
    {{事業者と開発者}}向けです。`,
    "https://openai.com/policies/services-agreement/")),

  antigravityPage: `  - 技術的な理由により、お試し版では Antigravity の
    サンドボックス機能ではなく、Docker で動ける範囲を
    限っています。
    共有フォルダの外のファイルは、お試し版に渡していません。
  - 個人向けプランは、契約したご本人だけが使えます。
  - 無料枠の Gemini API キーでは、返事が来ることをまだ
    確かめられていません。

${details("antigravity")}

y と答えた場合は、次に Google アカウントと API キーの
どちらを使うかをお伺いします。`,
  antigravityMethod: `## 使い方を選んでください。
  1. 個人の Google アカウント
     (ご自身のプランの枠と料金に従います)
  2. Gemini API キー
     (キーの持ち主に{{料金がかかることがあります}})

2 には、Google の次の利用条件があります。
  - {{業務や職業の目的}}のための物です。消費者としての利用は
    対象外です。
  - 無料のサービス (無料枠) には、取り扱いに注意が要る
    情報、秘密の情報、個人情報を{{送らないでください}}。
  - この API を使うアプリを、欧州経済領域 (EEA)、
    スイス、英国の利用者に提供する場合は、有料の
    サービスを使う必要があります。
有料になるのは、課金が有効な Google Cloud プロジェクトの
キーを使う場合だけです。詳しくは公式サイトの利用規約に
関するページを参照してください。(英語)
https://aistudio.google.com/docs/terms#use-restrictions
https://aistudio.google.com/docs/terms#unpaid-services

2 を選んだ場合は、ダウンロードの後にキーを入力して
いただきます。`,

  grokPage: `  - 技術的な理由により、お試し版では Grok のサンドボックス
    機能ではなく、Docker で動ける範囲を限っています。
    共有フォルダの外のファイルは、お試し版に渡していません。
  - ログインのとき、Grok と Cursor のどちらのアカウントを
    使うかを聞かれることがあります。両者は契約と料金が
    異なる場合があります。{{最初に選ばれているのは Cursor
    です。}}Grok の契約で使う場合は、「Sign in with Grok」を
    選んでください。
  - モデルの一覧に、他社のモデルが出ることがあります。
    選ぶと、プランの枠ではなく、{{前払いの残高が使われる}}
    ことがあります。迷ったら「既定」のままにしてください。

${details("grok")}

y と答えた場合は、次に Grok のアカウントと API キーの
どちらを使うかをお伺いします。`,
  grokMethod: method("Grok のアカウント",
    "ご自身のプランの枠と料金に従います", keys.grok.key,
    terms("SpaceXSI", `  - 企業向けの規約 (Enterprise Terms) では、利用は
    {{契約者の事業の目的}}に限られます。`,
    "https://spacexsi.com/legal/terms-of-service-enterprise")),

  musePage: `  - 共有フォルダを信頼し、中のルールとスキルを読み込みます。
    新しいフォルダでない場合は、先に中身を確かめてください。
  - シェルのコマンドは、試した範囲では、許可しても
    動きませんでした。

${details("muse")}

y と答えた場合は、次のことをお伺いします。
  1. Meta アカウントと API キーの、どちらを使うか
  2. 送った内容を、Meta の AI の学習に使わせるか
     (Meta アカウントを選んだ場合だけ)
  3. 操作の許可を、Meta の自動判定に任せるか`,
  museMethod: method("Meta アカウント",
    "ご自身の Muse Code の契約の枠と料金に従います", keys.muse.key,
    terms("Meta", `  - {{商用の利用を想定した}}サービスです。ただし、Meta が
    個人や消費者の利用のために明示して提供する場合
    (消費者向けの契約など) を除きます。`,
    "https://dev.meta.ai/legal/terms-of-service")),
  museTraining: `## 送った内容を、Meta の AI の学習に使わせますか?
(Muse Code の Contributor mode)

  1. 使わせない
  2. {{使わせる}} (利用枠が増えます)

2 を選んだら、Meta の利用条件により、次の情報は
{{送らないでください}}。
  - 取り扱いに注意が要る情報、個人情報
  - 秘密にしたい、または秘密にする必要がある情報やコード
ファイルや前の会話も、エージェントが送る内容に入れると
対象になります。
上の情報が送られるかもしれない場合は、1 を選んでください。
詳しくは公式サイトの利用規約に関するページを
参照してください。(第 6.2 項、英語)
https://dev.meta.ai/legal/terms-of-service

詳しい説明 (Meta の公式ページ、英語):
https://dev.meta.ai/docs/muse-code/subscriptions#contributor-mode`,
  museJudge: `## 操作の許可を、Meta の自動判定に任せますか?

  1. 任せる (確認が少なくなります。{{あなたに聞かずに、
     許可や拒否が決まる}}ことがあります)
  2. 任せない (確認が続けて何度も出ることがあります)

1 を選ぶと、何が許可されるかは事前に分からず、許可された
操作は後から断れません。
2 を選んでも、確認なしで進む読み書きは残ります。`,
  trustUnavailable: name => `${name} が信頼するフォルダを確かめられないので、
kaoiro は ${name} を使いません。`,

  yesNoOnly: "y か n を、半角で入力してください。",
  numberOnly: count => `1 から ${count} の番号を入力してください。`,

  reviewHeading: "内容の確認とダウンロード",
  reviewIntro: "お選びの内容を確認してください。",
  notUsed: "使わない",
  claudePlan: "Claude のプランでログイン",
  claudeConsole: "Console アカウントでログイン",
  codexUse: "ChatGPT のプランでログイン",
  codexKey: keys.codex.key,
  antigravityAccount: "Google アカウントでログイン",
  antigravityKey: "Gemini API キー",
  grokUse: "Grok アカウントでログイン",
  grokKey: keys.grok.key,
  museAccount: "Meta アカウントでログイン",
  museKey: keys.muse.key,
  museJudgeUse,
  museUse: (training, judge) =>
    `学習に${training ? "使わせる" : "使わせない"}、${museJudgeUse(judge)}`,
  reviewPage: `使うエンジンを、各社の配布元からダウンロードします。
数分かかることがあります。エンジン 1 つにつき、0.3 から
1.1 GB ほどの空き容量が要ります。既にある物は、もう一度
ダウンロードしません。

ダウンロードの後、使うエンジンごとに、ログインか API キーの
入力をお願いします。

n と答えた場合は、エンジンを選ぶ所からやり直せます。`,
  reviewQuestion: "この内容で進みますか?",
  reviewBack: `エンジンを選ぶ所に戻ります。前の答えは消したので、
もう一度 1 つずつお答えください。`,
  downloadStarted: "ダウンロードしています。そのままお待ちください。",
  downloadFailed: `ダウンロードが終わりませんでした。上のエラーはダウンロードの
ものです。インターネットの接続を確かめてください。`,
  retry: "もう一度試しますか?",
  stopped: `setup を止めました。続けるには、kaoiro をもう一度起動して
ください。`,
  interrupted: `setup を途中で止めました。ほかのエンジンの済んだログインは
残っています。続けるには、kaoiro をもう一度起動して
ください。`,

  signInHeading: name => `${name} にログイン`,
  signInBody: name => `ここからは、公式の ${name} のプログラムが案内します。
kaoiro は、その表示も、あなたの入力も読みません。`,
  stepsHeading: "## この後の手順",
  claudeSteps: `  1. 画面に出るアドレスを、ブラウザーで開きます。
  2. 案内に沿ってログインします。
  3. ブラウザーにコードが出たら、コピーしてこの画面に
     貼り付け、Enter を押します。
  4. ここに戻ったら、そのログインを使うかをお伺いします。`,
  codexSteps: `  1. ChatGPT のセキュリティ設定で、デバイスコードでの
     ログインを有効にします。会社や学校のアカウントでは、
     管理者の設定が要ることがあります。
  2. 画面に出るアドレスを、ブラウザーで開いてログイン
     します。
  3. 画面に出るコードを、ブラウザーに入力します。
  4. ここに戻ったら、そのログインを使うかをお伺いします。`,
  antigravitySteps: `  1. 画面に出るアドレスを、ブラウザーで開きます。
  2. 自分の Google アカウントでログインします。
  3. ブラウザーにコードが出たら、コピーしてこの画面に
     貼り付け、Enter を押します。
  4. プランを聞かれたら、自分のプランを選びます。`,
  grokSteps: `  1. 「Choose a sign-in method」と出たら、下向きの矢印キーで
     「Sign in with Grok」を選び、Enter を押します。
     {{最初に選ばれているのは Cursor です。}}
  2. 画面に出るアドレスを、ブラウザーで開いてログイン
     します。
     ページに Cursor の名前が出ることがありますが、そのまま
     進めて構いません。
  3. ここに戻ったら、そのログインを使うかをお伺いします。
     選び間違えた場合は、n と答えるとやり直せます。`,
  museSteps: `  1. 画面に、アドレスとコードが出ます。
  2. アドレスをブラウザーで開き、同じコードが出ていることを
     確かめて、ログインします。
  3. ここに戻ったら、そのログインを使うかをお伺いします。`,
  signInStart: `Enter を押すと始まります。
(やめる場合は Ctrl-C。ほかの済んだログインは残ります)`,
  signedIn: name => `${name} にログインしています。`,
  useSignIn: "このログインを使いますか?",
  signInAgain: `Enter を押すと、ログインをもう一度始めます。
(やめる場合は Ctrl-C。ほかの済んだログインは残ります)`,
  signInFailed: "ログインを確かめられませんでした。",
  claudePlanShort: "Claude のプラン",
  claudeConsoleShort: "Console アカウント",
  claudeOtherShort: "ほかの方法",
  claudeChange: (now, wanted) => `今は、${now}でログインしています。
お選びの方法 (${wanted}) で使うには、
{{今のログインを消して}}、ログインし直す必要があります。

n と答えた場合は、今のログインを残して、setup を止めます。`,
  claudeRemove: "今のログインを消しますか?",

  change: (id, now, byKey) => `今、次の物が保存されています。
${[...(["account", "expired", "both"].includes(now)
    ? [`  ${keys[id].account}のログイン`] : []),
  ...(["key", "broken", "both"].includes(now) ? ["  " + keys[id].key] : [])]
    .join("\n")}

お選びの方法 (${byKey ? keys[id].key : keys[id].account}) に替えるには、{{今の物を
先に削除します}}。新しい設定を途中で止めても、削除した物は
戻りません。

n と答えた場合は、今の物を残して、setup を止めます。`,
  changeQuestion: "今の物を削除して替えますか?",
  codexAgain: `ログインをやり直すと、今のログインは{{始めた時に消えます。
途中で止めても戻りません}}。

n と答えた場合は、今のログインを残して、setup を止めます。`,
  codexAgainQuestion: "ログインをやり直しますか?",
  signInReplaces: "ログインできた時に、今のログインは新しいものに替わります。",
  fix,
  unsure: id => `${keys[id].name} に保存されているものを、確かめられませんでした。
setup を止めました。

インターネットの接続を確かめて、kaoiro をもう一度起動して
ください。
${fix(id)}`,

  keyHeading: (id = "antigravity") => `${keys[id].name} の ${keys[id].key}`,
  keyPage: (id = "antigravity", replaces = false) =>
    `キーを持っていない場合は、${keys[id].maker} の公式ページで作れます。
${keys[id].url}

  1. キーを貼り付けて、Enter を押します。
  2. 続けて y と Enter を押すと、保存します。${replaces ? `
     {{${keys[id].name} の今のキーは、その時に消えます。}}` : ""}

入力した文字は、y も含めて、画面に表示されません。

キーは、お試し版の中だけに保存します。お試し版の
エージェントは、保存したキーを読むことができます。
setup では、キーが使えるかどうかは確認しません。

(やめる場合は Ctrl-C。キーは保存されません)`,
  keyPrompt: (id = "antigravity") => keys[id].key + ":",
  keyConfirm: "保存するには y を入力して Enter を押してください:",
  keyInvalid: `このキーは保存していません。空白だけか、NUL 文字を含むか、
4096 バイトを超えているか、次の行が y ではありませんでした。`,
  keyRetryHidden: `もう一度キーを入力するには y、止めるには n を入力して
Enter を押してください。入力した字は表示されません。`,
  keyNotSaved: `キーを保存しなかったので、setup を止めました。
続けるには kaoiro をもう一度起動してください。`,
  keySaved: (id = "antigravity") =>
    `${keys[id].name} の ${keys[id].key}が保存されています。`,
  keyKeep: "保存したキーを使い続けますか?",
  keyReplace: "新しいキーに置き換えますか?",
  keyRemove: "保存したキーを削除しますか?",
  keyRemoved: (id = "antigravity") =>
    `保存したキーを削除しました。${keys[id].maker} でキーは取り消されず、
バックアップなどの写しも消えません。${keys[id].name} を設定する
には kaoiro をもう一度起動してください。`,
  keyRemovedAccount: `保存したキーを削除しました。Google でキーは取り消されず、
バックアップなどの写しも消えません。Antigravity は、引き続き
Google アカウントでログインします。`,
  keyRemovedUnused: `保存したキーを削除しました。Google でキーは取り消されず、
バックアップなどの写しも消えません。`,
  keyUnchanged: `保存したキーは変えず、setup を止めました。
続けるには kaoiro をもう一度起動してください。`,
  keyKept: "保存したキーは変えていません。",
  keyReplaced: "新しいキーを保存しました。",
  keyReplacedAccount: `新しいキーを保存しました。今は Google アカウントでログイン
する設定なので、このキーは使われません。`,
  keyReplacedUnused: `新しいキーを保存しました。今は Antigravity のキーを使う設定
ではないので、このキーは使われません。`,
  keyNone: `Antigravity の Gemini API キーは保存されていません。
setup で追加してください。`,
  keySaveFailed: (id = "antigravity") => id === "antigravity"
    ? `キーを保存できませんでした。前に保存したキーは変わって
いません。setup を止めました。`
    : `キーを保存できませんでした。setup を止めました。
続けるには、kaoiro をもう一度起動してください。
${fix(id)}`,
  keyUnsafe: path => `次の file は、このユーザーの非公開の file ではないので、
kaoiro は使わず、変えていません:
  ${path}
確かめるか削除してから、kaoiro をもう一度起動してください。`,
  keyLeftover: path => `中断した変更の一時的なキーの file が残っています:
  ${path}
キーが入っていることがあるので、ご自身で削除してください。`,

  doneHeading: "setup が終わりました",
  // Many names do not fit on the line of the label.
  donePage: (names, many) => `使えるエンジン:${many ? "\n  " : " "}${names}

これからお試し版を起動し、ブラウザーでお試し版の画面
(kaoiro://agents) を開きます。開かない場合は、
このターミナルに出るリンクを {{3 分以内}}に開いてください。
リンクは、{{ほかの人に教えないで}}ください。

## 最初に試すこと
  1. 「エージェントを起動」を選びます。
  2. お好みのペルソナと、使うエンジンを選んで、
     「起動」を押します。
     ペルソナは、エージェントの見た目と話し方です。
  3. 起動したエージェントを選んで、
     「フォルダの中に何が見えるか教えて」と送ります。
  4. 許可を求められたら、「許可に答える」を押します。
     内容を読んで「今回だけ許可」か「許可しない」を
     選びます。

## 慣れてきたら、こんなこともできます
  2 人以上のエージェントを起動して、相談や分担をさせる。
  Claude Code と Codex のように、別の会社の AI どうしでも
  やり取りできます。
  1 人をまとめ役に決めて、仕事の割り振りと
  結果の取りまとめを任せる。あなたは、まとめ役とだけ
  やり取りすれば済みます。
  机を作って、仕事やチームごとにエージェントを分ける。
  やり取りは、同じ机のエージェントどうしだけで行われます。
https://sakuraiyuta.github.io/kaoiro/ja/features.html#collaboration

使い方、止め方、設定の変え方、消し方:
https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/trial-manual/ja/README.md

それでは、kaoiro をお楽しみください。`,

  // Before a start fetches an engine again, and from the fetch itself.
  downloading: names => `${names} を、
それぞれの配布元から取得します。
ダウンロードには数分かかることがあります。エンジンごとに
0.3 から 1.1 GB ほどのディスク容量が要ります。既にあるものは
再利用します。`,
  antigravityUpdated: `Antigravity のプログラムが、setup でダウンロードしたもの
から変わっています。Antigravity が自分で更新することが
あります。このまま使います。`,
};
