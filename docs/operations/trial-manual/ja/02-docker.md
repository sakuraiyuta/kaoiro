---
status: implemented
last_updated: 2026-12-30
---

# 2. Docker を用意する

[← 前: 1. アカウントを用意する](01-account.md) ·
[目次](README.md) ·
[次: 3. お試し版を手に入れる →](03-download.md)

**準備 (1、2)** → 手に入れる (3) → 始める (4、5、6) →
使う (7、8) → 止める・消す (9、10)

このページでは、命令を打つ画面 (ターミナル) を開き、お試し版を動かす土台の
Docker (ドッカー) を入れます。

## いまいる場所

![お試し版の地図。いま触るのは「ターミナル」。そこから、Docker の箱が使えるかを確かめる。](../../../images/trial-manual/map/ja-docker.svg)

いま触るのは **ターミナル** です。そこから、点線の枠 (Docker の箱) が
使えるようになったかを確かめます。箱の中のお試し版は、まだありません。

## 先に確かめること

- インターネットにつながっている。
- コンピューターに空き容量がある。エンジン 1 つなら 3 GB、5 つ全部なら 6 GB あれば始められます
  ([エンジンごとの容量](engines.md#エンジンの一覧))。
  Docker をこれから入れるなら、その分の空き容量も必要です。

## 1. ターミナルを開く

ターミナルは、文字で命令を打ち込む画面です。この命令を、コマンドと呼びます。

- Mac: 画面上のメニューバーの虫眼鏡マーク (Spotlight) をクリックします。出た入力欄に
  「ターミナル」と打ち、候補の「ターミナル」を選んで開きます
  ([Apple の説明](https://support.apple.com/ja-jp/guide/terminal/apd5265185d-f365-44cb-8b09-71a064a42125/mac))。
- Linux: アプリの一覧から「端末」か「Terminal」を開きます。
- Windows: 画面下のスタートメニュー (Windows のマーク) を開き、「PowerShell」と入力して、
  出てきた「Windows PowerShell」を選びます。

このマニュアルのコマンドは、枠に入れてあります。使い方は、いつも同じです。

1. 枠の中身をコピーする。
2. ターミナルに貼り付ける。Mac なら Command + V、
   Linux では多くの場合 Ctrl + Shift + V、Windows なら Ctrl + V です。
3. Enter キーを押す。

「A + B」は、A のキーを押したまま B のキーを押す操作です (Command キーはスペースキーの
近く、Ctrl キーはキーボードの左下にあります)。

## 2. Docker を入れる

Docker は、プログラムをコンピューターのほかの部分から分けた「箱」の中で動かす
道具です。お試し版は、この箱の中で動きます。
すでに入っている人は、
[「3. Docker が使えるかを確かめる」](#3-docker-が使えるかを確かめる) へ進んでください。

### Mac の場合

Docker Desktop を使います。画面つきの説明は、公式のページにあります。

1. [公式のページ (英語)](https://docs.docker.com/desktop/setup/install/mac-install/)
   から、Apple シリコン (Apple silicon) 用をダウンロードする。
2. ダウンロードしたファイルを開き、Docker のアイコンを Applications フォルダ
   (日本語では「アプリケーション」) へ、クリックしたまま引きずって (ドラッグして) 移す。
3. Applications フォルダの Docker を開き、画面の案内に従う。

個人、教育、小さな会社での利用は無料です。従業員が 250 人以上か、
年間の売上が 1,000 万ドル以上の会社や、官公庁で使うなら、有料の契約が要ります
([公式の条件 (英語)](https://docs.docker.com/subscription-billing/desktop-license/))。

### Linux の場合

Docker Engine を使います。

1. [公式のページ (英語)](https://docs.docker.com/engine/install/) で、
   自分の Linux の種類を選び、その手順で入れる。
2. [入れた後の手順 (英語)](https://docs.docker.com/engine/install/linux-postinstall/)
   で、`sudo` (管理者として動かす指定) を付けずに `docker` を使えるようにする。

2 の設定をすると、あなたのアカウントは管理者と同じ権限を持ちます。
自分専用のコンピューターなら進めて構いませんが、ほかの人も共有して使うなら行わないでください。

### Windows の場合

Windows の中で Linux を動かす WSL という仕組みのバージョン 2 (WSL 2) と、その中で動く
Docker Engine を使います。

1. [公式のページ](https://learn.microsoft.com/ja-jp/windows/wsl/install) の手順で、
   WSL と Ubuntu (Linux の一種) を入れる。途中で、再起動と、Ubuntu で使うユーザー名と
   パスワードの設定を求められます。
2. スタートメニューから Ubuntu を開く。この画面が、Linux のターミナルです。
3. その画面で、上の「Linux の場合」の 1 と 2 を行う。Linux の種類は Ubuntu です。

1 で新しく入れた人は、はじめから WSL 2 です。前から WSL を使っている人は、2 に進む前に、
PowerShell で `wsl -l -v` を動かしてください。Ubuntu の行の最後の数字 (VERSION) が
`2` なら、そのまま進めます。`1` なら、`wsl --set-version Ubuntu 2` で切り替えます。
コマンドの中の `Ubuntu` の部分は、先ほどの一覧に出た名前に置き換えてください。
時間がかかることや、失敗することがあるので、
Ubuntu の中の大事なファイルを、先にバックアップしてください
([公式の説明](https://learn.microsoft.com/ja-jp/windows/wsl/basic-commands#set-wsl-version-to-1-or-2))。

3 の代わりに、Docker Desktop
([公式のページ (英語)](https://docs.docker.com/desktop/setup/install/windows-install/))
を使うこともできます。両方を入れるのは避けてください。

- Docker Desktop の設定画面にある `WSL integration` (WSL との連携) で、Ubuntu を有効にします。
- WSL のネットワークの設定は、はじめのまま変えないでください。`mirrored` という設定に
  すると、お試し版を起動できても、ダッシュボードが開きませんでした。Windows からダッシュボードに
  接続できないときは、お試し版がその旨を表示して、ブラウザーを開きません (この表示が出ることは、
  試験用の Windows で確かめました。Docker Desktop では、まだ確かめていません)。
  その設定を使いたい人は、Docker Engine を選んでください。
- 無料で使える条件は、「Mac の場合」に書いたものと同じです。

Windows では、どちらの方法でも、始める、止める、消すところまで確かめました。
使ったのは、版 (バージョン) `2026.12.22.1` の起動用のファイルと、`trial-v2026.12.18.1` の
プログラム (Claude Code だけ) の組み合わせです。

版 `2026.12.30.2` では、Docker Engine を使い、ふだん使っている Windows 1 台で、
ダウンロードから消すところまで確かめました。ネットワークの設定は `mirrored` です。
5 つのエンジンすべてに実際のアカウントでログインし、どのエンジンのエージェントからも返事が来ました。
ネットワークの設定がはじめのままのときは、試験用の Windows 1 台で、試験のために作った、
実際には使えない API キーを使い、始めることと消すことを確かめました。

Windows では、Docker Desktop を使ったログインと、実際の API キー、Claude Console の
アカウントを、まだ確かめていません。

## 3. Docker が使えるかを確かめる

Windows の人は、PowerShell ではなく、Ubuntu の画面で行います。
次のコマンドは、Docker の状態を表示するだけで、何も変えません。
枠の中の 2 行をまとめてコピーし、ターミナルに貼り付けて Enter キーを押してください。

```sh
docker version --format '{{.Server.Version}}'
docker compose up --help | grep -- '--wait '
```

![ターミナルの例。1 つ目のコマンドの下に 29.10.2 と出て、1 の印が付いている。2 つ目のコマンドの下に --wait で始まる行が出て、2 の印が付いている。](../../../images/trial-manual/terminal/docker-check.png)

## できたかを確かめる

次の 2 つが出れば、準備完了です。

- 最初の数字が `28` 以上の番号 (写真の 1)
- `--wait` で始まる行 (写真の 2)

## うまくいかないとき

- 番号が `28` より小さいか、`--wait` の行が出ないときは、
  上の公式のページの手順で、Docker を最新の版に更新してください。
- 番号が出ないときは、Docker が起動しているかを確かめてください。
  Mac なら、Applications フォルダの Docker を開きます。Windows で Docker Desktop を
  使うなら、スタートメニューから開き、設定の `WSL integration` で、Ubuntu の連携が
  有効になっているかも確かめます。
- Linux で `permission denied` (権限がないというエラー) と出るときは、「Linux の場合」の
  2 を確かめ、パソコンから一度ログアウトして入り直してから、もう一度試してください。

---

[← 前: 1. アカウントを用意する](01-account.md) ·
[目次](README.md) ·
[次: 3. お試し版を手に入れる →](03-download.md)
