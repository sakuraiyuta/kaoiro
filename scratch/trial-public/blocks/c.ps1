& {
  cd ~\kaoiro-trial
  .\kaoiro-trial-windows.cmd remove
  $r = & {
    "remove $LASTEXITCODE"
    wsl --cd '~' -e ls -lA kaoiro-workspace
    wsl -e docker ps -a
    wsl -e docker volume ls
    wsl -e docker network ls
    wsl -e docker image ls -a
  }
  $r | Set-Clipboard
  'COPIED'
}
