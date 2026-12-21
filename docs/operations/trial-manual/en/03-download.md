---
status: implemented
last_updated: 2026-12-21
---

# 3. Download the trial

[← Previous: 2. Prepare Docker](02-docker.md) ·
[Contents](README.md) ·
[Next: 4. Start the trial →](04-start.md)

Prepare (1, 2) → **Download (3)** → Start (4, 5, 6) →
Use (7, 8) → Stop and remove (9, 10)

On this page you download the trial and check that the download is not damaged.

## Where you are

![Map of the trial. You work in the terminal and the browser.](../../../images/trial-manual/map/en-download.svg)

You work in the **browser** and the **terminal**. You look up the version in the
browser and download the trial in the terminal. You do not use the Docker box
yet.

## 1. Look up the version

Open the [releases page](https://github.com/sakuraiyuta/kaoiro/releases) in your
browser and find the newest entry whose name starts with `trial-v`. What follows
`trial-v` is the version (`2026.12.18.1` for `trial-v2026.12.18.1`).

## 2. Tell the terminal the version

Paste this command into the terminal. Before you press Enter, replace
`<version>` with the version. Keep the `'` at both ends.

```sh
version='<version>'
```

It worked if nothing is shown.

## 3. Download it

These commands make a new folder in your home folder, the one with your user
name, and download the trial into it. Paste them as they are.

```sh
url=https://github.com/sakuraiyuta/kaoiro/releases/download/trial-v$version
mkdir ~/kaoiro-trial-$version && cd ~/kaoiro-trial-$version
curl -fLO $url/kaoiro-trial-$version.tar.gz
curl -fLO $url/kaoiro-trial-$version.tar.gz.sha256
```

## 4. Check the download

On a Mac:

```sh
shasum -a 256 -c kaoiro-trial-$version.tar.gz.sha256
```

On Linux:

```sh
sha256sum -c kaoiro-trial-$version.tar.gz.sha256
```

The answer should end in `OK` (1 in the picture). The picture shows Linux.

![An example in the terminal. Below the command, the name of the file is followed by OK, which is marked 1.](../../../images/trial-manual/terminal/checksum.png)

## 5. Unpack it

```sh
tar -xzf kaoiro-trial-$version.tar.gz
```

It worked if nothing is shown.

## Check that it worked

This command shows the names of the files in the folder.

```sh
ls
```

You are done if you see `kaoiro-trial` and `compose.yaml`.

You also need this folder to stop or remove the trial. Keep the two files
together and do not rename them. Leave the terminal open and go on to the next
page.

## If something goes wrong

- If you do not see `OK`, run the two lines of step 3 that start with `curl`
  again.
- If you see `404`, the version is wrong. Do steps 1 and 2 again, then step 3.
- If you see `File exists`, you already have a folder for this version. Run
  `cd ~/kaoiro-trial-$version`, then the two `curl` lines. If two files whose names
  end in `.tar.gz` and `.tar.gz.sha256` were left where you were before, you can
  delete them.

---

[← Previous: 2. Prepare Docker](02-docker.md) ·
[Contents](README.md) ·
[Next: 4. Start the trial →](04-start.md)
