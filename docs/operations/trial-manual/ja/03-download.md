---
status: draft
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

![お試し版の地図。いま触るのは「ターミナル」と「ブラウザー」。](../../../images/trial-manual/map/ja-download.svg)

いま触るのは **ブラウザー** と **ターミナル** です。
ブラウザーで版の番号を調べ、ターミナルでダウンロードします。
Docker の箱は、まだ使いません。

## 1. 版の番号を調べる

ブラウザーで [公開ページ](https://github.com/sakuraiyuta/kaoiro/releases) を開き、
名前が `trial-v` で始まるもののうち、一番新しいものを探します。
`trial-v` の後ろが版の番号です (`trial-v2026.12.18.1` なら `2026.12.18.1`)。

<!-- screenshot-pending: 03-releases -->
> (ここに写真が入ります: 公開ページ。版の番号の所に印)

## 2. 版の番号を、ターミナルに覚えさせる

次のコマンドを、ターミナルに貼り付けます。Enter を押す前に、
`<version>` を版の番号に書き換えてください。両端の `'` は残します。

```sh
version='<version>'
```

何も表示されなければ成功です。

## 3. ダウンロードする

ホームフォルダ (自分のユーザー名が付いたフォルダ) の中に新しいフォルダを作り、
そこへダウンロードします。このコマンドは、書き換えずにそのまま貼り付けてください。

```sh
url=https://github.com/sakuraiyuta/kaoiro/releases/download/trial-v$version
mkdir ~/kaoiro-trial-$version && cd ~/kaoiro-trial-$version
curl -fLO $url/kaoiro-trial-$version.tar.gz
curl -fLO $url/kaoiro-trial-$version.tar.gz.sha256
```

## 4. 壊れていないかを確かめる

Mac の場合:

```sh
shasum -a 256 -c kaoiro-trial-$version.tar.gz.sha256
```

Linux の場合:

```sh
sha256sum -c kaoiro-trial-$version.tar.gz.sha256
```

最後に `OK` と出れば大丈夫です。

<!-- screenshot-pending: 03-checksum -->
> (ここに写真が入ります: 確かめるコマンドと、最後に出る OK)

## 5. 中身を取り出す

```sh
tar -xzf kaoiro-trial-$version.tar.gz
```

何も表示されなければ成功です。

## できたかを確かめる

次のコマンドは、フォルダの中にあるファイルの名前を表示します。

```sh
ls
```

`kaoiro-trial` と `compose.yaml` があれば、できています。

このフォルダは、止めるときや消すときにも使います。
2 つのファイルは、名前を変えず、同じフォルダに置いたままにしてください。
ターミナルは、閉じずに次のページへ進みます。

## うまくいかないとき

- `OK` が出ないときは、3 の `curl` で始まる 2 行を、もう一度動かしてください。
- `404` と出るときは、版の番号が違っています。1 と 2 をやり直してから、3 へ進みます。
- `File exists` や「ファイルが存在します」と出るときは、同じ版のフォルダがもうあります。
  `cd ~/kaoiro-trial-$version` を動かしてから、`curl` の 2 行へ進んでください。
  元の場所に、名前が `.tar.gz` と `.tar.gz.sha256` で終わる 2 つのファイルが
  できていたら、それは消して構いません。

---

[← 前: 2. Docker を用意する](02-docker.md) ·
[目次](README.md) ·
[次: 4. 起動する →](04-start.md)
