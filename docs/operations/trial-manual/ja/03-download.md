---
status: implemented
last_updated: 2026-12-21
---

# 3. お試し版を手に入れる

[← 前: 2. Docker を用意する](02-docker.md) ·
[目次](README.md) ·
[次: 4. 起動する →](04-start.md)

準備 (1、2) → **手に入れる (3)** → 始める (4、5、6) →
使う (7、8) → 止める・消す (9、10)

このページでは、お試し版をダウンロードして、壊れていないかを確かめます。

## いまいる場所

![お試し版の地図。いま触るのは「ターミナル」。](../../../images/trial-manual/map/ja-terminal.svg)

いま触るのは **ターミナル** です。ブラウザーと Docker の箱は、まだ使いません。
ダウンロードするアドレスは変わらず、いつも一番新しいお試し版が手に入ります。
コマンドは、書き換えずにそのまま貼り付けてください。版の番号を調べる必要は
ありません。

## 1. ダウンロードする

次のコマンドは、ホームフォルダ (自分のユーザー名が付いたフォルダ) の中に
`kaoiro-trial` というフォルダを作って、その中に入ります。前にダウンロードした
ファイルがあれば消してから、お試し版をダウンロードします。

```sh
mkdir -p ~/kaoiro-trial && cd ~/kaoiro-trial &&
rm -f kaoiro-trial.tar.gz kaoiro-trial.tar.gz.sha256 &&
curl -fLO https://github.com/sakuraiyuta/kaoiro/releases/latest/download/kaoiro-trial.tar.gz &&
curl -fLO https://github.com/sakuraiyuta/kaoiro/releases/latest/download/kaoiro-trial.tar.gz.sha256
```

1 つずつ、進み具合の表示が出ます。次のコマンドを打てる状態に戻り、
エラーが出ていなければ成功です。

## 2. 壊れていないかを確かめて、中身を取り出す

先に確かめて、合っているときだけ、中身を取り出します。

Mac の場合:

```sh
shasum -a 256 -c kaoiro-trial.tar.gz.sha256 && tar -xzf kaoiro-trial.tar.gz
```

Linux の場合:

```sh
sha256sum -c kaoiro-trial.tar.gz.sha256 && tar -xzf kaoiro-trial.tar.gz
```

最後に `OK` と出れば成功です (写真の 1)。出ないときは、1 からやり直してください。
写真は Linux の例です。

![ターミナルの例。確かめるコマンドの下に、ファイルの名前と OK が出ている。OK に 1 の印が付いている。](../../../images/trial-manual/terminal/checksum.png)

## できたかを確かめる

次のコマンドは、フォルダの中にあるファイルの名前を表示します。

```sh
ls
```

`kaoiro-trial` と `compose.yaml` があれば、できています。

このフォルダは、止めるときや消すときにも使います。いつも `~/kaoiro-trial` です。
2 つのファイルは、名前を変えず、同じフォルダに置いたままにしてください。
ターミナルは、閉じずに次のページへ進みます。

## うまくいかないとき

- `OK` が出ないときは、1 からやり直してください。
- `404` と出るときは、このアドレスがまだ使えません。少し待ってから、1 から
  やり直してください。直らないときは、[知らせてください](troubleshooting.md#知らせる)。

---

[← 前: 2. Docker を用意する](02-docker.md) ·
[目次](README.md) ·
[次: 4. 起動する →](04-start.md)
