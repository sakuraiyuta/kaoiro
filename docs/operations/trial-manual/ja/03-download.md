---
status: implemented
last_updated: 2026-12-30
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
ダウンロード先のアドレス (URL) は変わらず、いつも一番新しいお試し版が手に入ります。
コマンドは、書き換えずにそのまま貼り付けてください。版 (バージョン) の番号を調べる必要は
ありません。

Windows の人は、1 と 2 の代わりに、[Windows の場合](#windows-の場合) を行います。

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

ファイルごとに、進み具合の表示が出ます。次のコマンドを打てる状態
(`$` や `%` などの記号で終わる行が出て、その後ろに文字を打てる状態) になり、
エラーが出ていなければ成功です。

## 2. 壊れていないかを確かめて、中身を取り出す

先にファイルが壊れていないかを確かめ、問題がないときだけ、中身を取り出します。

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

## Windows の場合

次のコマンドは、1 と 2 をまとめて行います。ホームフォルダ (自分のユーザー名が付いたフォルダ) の中に
`kaoiro-trial` というフォルダを作り、お試し版をダウンロードして、壊れていなければ
中身を取り出します。枠の中を全部コピーして、PowerShell に一度に貼り付けます。
貼り付けたら Enter キーを押してください。

貼り付けたときに、「複数の行を含むテキストを貼り付けようとしています」という警告が
出ることがあります。枠の中のコマンドであることを確かめて、**強制的に貼り付け** を選びます。

```powershell
& {
  $ErrorActionPreference = 'Stop'
  $f = 'kaoiro-trial.tar.gz'
  $u = 'https://github.com/sakuraiyuta/kaoiro/releases/latest/download/' + $f
  mkdir ~\kaoiro-trial -Force > $null
  cd ~\kaoiro-trial
  $f, "$f.sha256" | ? { Test-Path $_ } | del
  curl.exe --fail-early -fL -O $u -O "$u.sha256"
  if ($LASTEXITCODE) { throw 'NG' }
  if ((Get-FileHash $f).Hash -ne (-split (gc "$f.sha256"))[0]) { throw 'NG' }
  tar.exe -xzf $f
  if ($LASTEXITCODE) { throw 'NG' }
  'OK'
}
```

最後に `OK` と出れば成功です。`NG` と出たら、同じコマンドをもう一度貼り付けてください。

## できたかを確かめる

次のコマンドをターミナルに貼り付けて Enter キーを押すと、
フォルダの中にあるファイルの名前が表示されます。

```sh
ls
```

`kaoiro-trial` と `compose.yaml` と `kaoiro-trial-windows.cmd` があれば、できています。
最後の 1 つは、Windows で使うファイルです。

このフォルダは、止めるときや消すときにも使います。いつも `~/kaoiro-trial`
(`~` はホームフォルダのこと) です。
3 つのファイルは、名前を変えず、同じフォルダに置いたままにしてください。
ターミナルは、閉じずに次のページへ進みます。

## うまくいかないとき

- `OK` が出ないときは、1 からやり直してください。
- `404` と出るときは、ダウンロード先のアドレスがまだ使えない状態です。少し待ってから、
  1 からやり直してください。直らないときは、[知らせてください](troubleshooting.md#知らせる)。

---

[← 前: 2. Docker を用意する](02-docker.md) ·
[目次](README.md) ·
[次: 4. 起動する →](04-start.md)
