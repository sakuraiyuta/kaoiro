---
status: implemented
last_updated: 2026-12-30
---

# 3. Download the trial

[← Previous: 2. Prepare Docker](02-docker.md) ·
[Contents](README.md) ·
[Next: 4. Start the trial →](04-start.md)

Prepare (1, 2) → **Download (3)** → Start (4, 5, 6) →
Use (7, 8) → Stop and remove (9, 10)

On this page you download the trial and check that the download is not damaged.

## Where you are

![Map of the trial. You work in the terminal.](../../../images/trial-manual/map/en-terminal.svg)

You work in the **terminal**. You do not use the browser or the Docker box yet.
The address you download from never changes, and it always gives you the newest
trial. Paste the commands as they are. You do not have to look up a version.

On Windows, do the part [On Windows](#on-windows) instead of steps 1 and 2.

## 1. Download it

These commands make a folder named `kaoiro-trial` in your home folder, the one
with your user name, and go into it. They delete the files of an earlier
download, if there are any, and download the trial.

```sh
mkdir -p ~/kaoiro-trial && cd ~/kaoiro-trial &&
rm -f kaoiro-trial.tar.gz kaoiro-trial.tar.gz.sha256 &&
curl -fLO https://github.com/sakuraiyuta/kaoiro/releases/latest/download/kaoiro-trial.tar.gz &&
curl -fLO https://github.com/sakuraiyuta/kaoiro/releases/latest/download/kaoiro-trial.tar.gz.sha256
```

A progress bar is shown for each file. It worked if you can type the next
command and no error is shown.

## 2. Check the download and unpack it

The check comes first. The trial is unpacked only if the check passes.

On a Mac:

```sh
shasum -a 256 -c kaoiro-trial.tar.gz.sha256 && tar -xzf kaoiro-trial.tar.gz
```

On Linux:

```sh
sha256sum -c kaoiro-trial.tar.gz.sha256 && tar -xzf kaoiro-trial.tar.gz
```

It worked if the answer ends in `OK` (1 in the picture). If it does not, start
again from step 1. The picture shows Linux.

![An example in the terminal. Below the command, the name of the file is followed by OK, which is marked 1.](../../../images/trial-manual/terminal/checksum.png)

## On Windows

These commands do steps 1 and 2 together. They make a folder named
`kaoiro-trial` in the folder with your user name, download the trial, and unpack
it if it is not damaged. Copy the whole box, paste it into PowerShell at once
and press Enter. If a warning says that you are about to paste several lines,
check that they are the ones from the box and choose **Paste anyway**.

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

It worked if the last line is `OK`. If you see `NG`, paste the same commands
again.

## Check that it worked

This command shows the names of the files in the folder.

```sh
ls
```

You are done if you see `kaoiro-trial`, `compose.yaml` and
`kaoiro-trial-windows.cmd`. The last one is for Windows.

You also need this folder to stop or remove the trial. It is always
`~/kaoiro-trial`. Keep the files together and do not rename them. Leave the
terminal open and go on to the next page.

## If something goes wrong

- If you do not see `OK`, start again from step 1.
- If you see `404`, the address is not available. Wait a little and start again
  from step 1. If it does not help, [tell us](troubleshooting.md#tell-us).

---

[← Previous: 2. Prepare Docker](02-docker.md) ·
[Contents](README.md) ·
[Next: 4. Start the trial →](04-start.md)
