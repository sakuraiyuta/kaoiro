& {
  $r = & {
    [Environment]::OSVersion.VersionString
    wsl -e uname -r
    wsl -e wslinfo --networking-mode
    wsl -e df -h /
    wsl -e docker version
    wsl -e docker ps -a
    wsl -e docker volume ls
    wsl -e docker network ls
    wsl -e docker image ls -a
  }
  $r | Set-Clipboard
  'COPIED'
}
