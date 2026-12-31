---
status: implemented
last_updated: 2026-12-31
---

# 1. アカウントを用意する

[目次](README.md) ·
[次: 2. Docker を用意する →](02-docker.md)

**準備 (1、2)** → 手に入れる (3) → 始める (4、5、6) →
使う (7、8) → 止める・消す (9、10)

このページでは、使うエンジンを決めて、そのアカウントを用意します。

## いまいる場所

![お試し版の地図。いま触るのは「ブラウザー」。そこで、インターネットの先にある AI の会社の設定を確かめる。](../../../images/trial-manual/map/ja-account.svg)

いま触るのは **ブラウザー** です。ふだん使っているもので構いません。
そこで、点線の枠 (AI の会社) のアカウントを確かめます。
お試し版は、まだ動いていません。

## 1. エンジンを決める

エンジンは、エージェントを動かす、もとのソフト (プログラム) です。
次の 5 つから選びます。1 つだけでも始められます。

| エンジン | 提供する会社 | 要るもの |
| --- | --- | --- |
| Claude Code | Anthropic | Claude の Pro、Max、Ultra、Team、Enterprise のどれかのプラン。または、使った分だけ払う Claude Console のアカウント |
| Codex | OpenAI | ChatGPT の Plus、Pro、Business、Enterprise、Education のどれかのプラン。または OpenAI API キー |
| Antigravity | Google | 個人の Google アカウント。または Gemini API キー |
| Grok | SpaceXSI | Grok のアカウント。または xAI API キー |
| Muse Code | Meta | Meta アカウントと、Muse Code の契約。または Meta API キー |

API キー (ソフトから AI を使うための専用の鍵のような文字列) が何か分からないときは、
プランかアカウントの方を選んでください。個人的な用途のときも、こちらをおすすめします。
キーと Claude Console のアカウントの利用条件は、主に事業や業務での利用に向けたもの
だからです。
キーを使うときは、[利用条件、料金、キーの作り方](engines.md#api-キー) を先に読んでください。

送った内容の扱い (AI の学習に使われるかなど) は、[エンジンや契約で違います](engines.md)。

すでに契約しているものがあれば、それを選ぶのが早道です。
ほかのエンジンは、[後から追加できます](09-stop-and-start.md#フォルダやエンジンを選び直す)。

Claude Code は、無料プランでは使えません。
Claude Console が何か分からないときは、プランの方を選んでください。
ChatGPT の Free と Go では、Codex はデスクトップアプリで使うものと案内されています。
お試し版が使う Codex の CLI (文字の画面で使う形) は、上の表のプランに含まれます。

## 2. アカウントとプランを確かめる

選んだエンジンの会社のページを開き、ログインします。
上の表の「要るもの」がそろっているかを確かめてください。

- Claude Code: [Claude のプラン (英語)](https://claude.com/pricing)、
  [使うための条件](https://code.claude.com/docs/ja/setup)
- Codex: [ChatGPT のプラン](https://chatgpt.com/pricing)、
  [Codex を含むプランの表 (英語)](https://learn.chatgpt.com/docs/pricing)
- Antigravity: [プランの説明 (英語)](https://antigravity.google/docs/plans)
- Grok: [Grok のプラン (英語)](https://docs.grok.com/x-subscription/pricing)
- Muse Code: [契約の説明 (英語)](https://dev.meta.ai/docs/muse-code/subscriptions)

料金やプランの内容は変わることがあります。
新しく契約するときは、先に公式のページで確かめてください。

## 3. Codex を使う人だけがすること

API キーを使う人は、ここですることはありません。ChatGPT のプランを使う人は、
ChatGPT のセキュリティの設定で、デバイスコード (device code、画面に出た短い文字の並びを
ブラウザーに入力してログインする仕組み) でのログインを有効にします。
後でログインするときに使います。
設定の場所は、[公式の説明 (英語)](https://learn.chatgpt.com/docs/auth) にあります。
会社や学校のアカウントでは、管理者の許可が必要です。

Codex を使わない人は、何もしなくて構いません。

## できたかを確かめる

- 選んだエンジンの会社のページに、自分のアカウントでログインできた。
- 上の表の「要るもの」がそろっていた。
- Codex を ChatGPT のプランで使う人は、デバイスコードでのログインを有効にした。

## うまくいかないとき

- デバイスコードの設定が見つからないときは、会社や学校のアカウントではないかを
  確かめ、そうであれば管理者に設定を頼んでください。
- 条件をもっと詳しく知りたいときは、[エンジンと認証](engines.md) を見てください。

---

[目次](README.md) ·
[次: 2. Docker を用意する →](02-docker.md)
