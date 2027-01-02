---
status: implemented
last_updated: 2027-01-03
---

# 困ったとき

[← 目次へ戻る](README.md)

画面に出た文や、起きていることを、表から探してください。

| 画面の表示や症状 | すること |
| --- | --- |
| `Docker に接続できません。` | Docker を起動して、もう一度試す。Linux では、`sudo` なしで `docker` を使えるかも [確かめる](02-docker.md#linux-の場合) |
| `Docker の接続先を判定できません。` | Docker を起動して、もう一度試す。Windows で Docker Desktop を使うなら、[WSL integration](02-docker.md#windows-の場合) で Ubuntu の連携が有効になっているかも確かめる |
| `No such file` や「そのようなファイルやディレクトリはありません」 | お試し版の [フォルダへ移って](09-stop-and-start.md#お試し版のフォルダへ移る) から、もう一度試す |
| `お試し版を用意できませんでした。` | その上に Docker からのメッセージが出ていれば内容を確認し、インターネット接続も確かめたうえで、同じコマンドをもう一度動かす |
| `server の起動に失敗しました。` | 4000 番のポート (通信の入り口) を、ほかのソフト (プログラム) が使っているかもしれません。それを止めて、もう一度試す。分からなければ、コンピューターを再起動してから試す |
| `お試し版を中断しました。` | 同じコマンドをもう一度動かす |
| ダウンロードが終わらない。または 3 ページの確かめの最後が `OK` にならない | インターネットの接続を確かめて、[3 ページの 1](03-download.md#1-ダウンロードする) をもう一度行う |
| Codex にログインできない | [デバイスコードでのログイン](01-account.md#3-codex-を使う人だけがすること) が有効かを確かめる。有効なら、別のブラウザーで同じアドレスを開く |
| ログインのページが白いまま進まない | ページを再読み込み (更新) する (F5 キー。Mac では Command + R) |
| `Choose a sign-in method` と出る | 矢印キーで `Sign in with Grok` を選び、Enter キーを押す ([Grok のログイン](06-sign-in.md#4-grok-にログインする)) |
| 違うアカウントや方法でログインした | `このログインを使いますか?` に半角で `n` と打って Enter キーを押し、やり直す |
| kaoiro://agents でログインを求められる | ターミナルで、[始めるコマンド](09-stop-and-start.md#始める画面を開き直す) をもう一度動かす |
| 始め直したら、エージェントがいない | 画面の上の **未接続のエージェントをまとめて復元** (1 人なら名前の横の **復元**) で [呼び戻す](09-stop-and-start.md#前のエージェントを呼び戻す) |
| エージェントの返事が来ない | 会話を閉じて、画面に「対応待ち」が出ていないかを見る。出ていれば、[許可](08-first-conversation.md#3-許可に答える) を待っているか、エラーで止まっている。出ていなければ、相手のエージェントが [メッセージの中で確認していないか](08-first-conversation.md#うまくいかないとき) を見る |
| 答える前に質問が閉じた | Antigravity、Grok、Muse Code は [数分しか待ちません](08-first-conversation.md#質問されたとき)。答えをメッセージで送る |
| Antigravity が「送信中」のまま数分動かない | Google が混み合っているのかもしれません。待たずに **現在の作業を停止** を選んで構いません。時間を置いて、もう一度送る |
| Antigravity の返事に `Error 503` と出た | Google が混み合っているときに出ます。時間を置いて、もう一度送る |
| `Antigravity のプログラムが、setup でダウンロードしたものから変わっています。` | Antigravity が自動で新しい版 (バージョン) に更新されたときにも出ます。お試し版は、いまあるものをそのまま使います |
| `antigravity_hooks_refused:timeout` | Google アカウントのログインが切れたのかもしれません。[setup をやり直して](09-stop-and-start.md#フォルダやエンジンを選び直す)、もう一度ログインする |
| Muse Code の返事に `API error 402: Billing verification failed` と出る | Meta で支払い方法を登録してから、もう一度送る ([Muse Code のキー (英語)](../../trial-engines/muse.md#sign-in-or-api-key)) |
| Windows で `The trial could not start in WSL.` (WSL でお試し版を始められませんでした) と出る | その上に出ているメッセージを読み、[WSL と Docker の用意](02-docker.md#windows-の場合) を確かめる |
| Windows で `Extract the whole downloaded archive first.` (先に、ダウンロードしたファイルをすべて展開してください) と出る | すべて展開してから、展開したフォルダの中の `kaoiro-trial-windows` を開く |
| Windows で、しばらくするとお試し版につながらなくなる | [お試し版を始めたウィンドウを開いたままにして](09-stop-and-start.md#windows-の場合)、もう一度始める |
| Windows で `お試し版は起動しましたが、Windows から接続できません。` と出る | 先に [止める](09-stop-and-start.md#止める) (Windows では [`.\kaoiro-trial-windows.cmd stop`](09-stop-and-start.md#windows-の場合))。その後、[WSL のネットワークの設定](02-docker.md#windows-の場合) をはじめに戻すか、Ubuntu の中の Docker Engine を使う |
| Windows で、お試し版の画面が開かない | Windows の設定で既定のブラウザーを選び、もう一度始める。ブラウザーが開いてもつながらず、Docker Desktop を使っているなら、[WSL のネットワークの設定](02-docker.md#windows-の場合) を確かめる |
| 日本語が読めない文字になる | `KAOIRO_LANG=en sh ./kaoiro-trial` で、英語の表示にする |

## 表に無いとき

ここに無い表示や、画面とこのマニュアルが合わないときは、
[英語の手引き](../../standalone-trial.md) を見てください。細かい条件や例外まで書いてあり、
[表示の一覧](../../standalone-trial.md#if-something-goes-wrong) もあります。

## 知らせる

それでも直らないときは、
[GitHub の issue](https://github.com/sakuraiyuta/kaoiro/issues) で知らせてください。
だれでも読める場所なので、パスワードや鍵、個人情報は書かないでください。
安全に関わる問題は、issue ではなく
[SECURITY.md (英語)](../../../../SECURITY.md#reporting-a-vulnerability) の方法で知らせてください。

---

[← 目次へ戻る](README.md)
