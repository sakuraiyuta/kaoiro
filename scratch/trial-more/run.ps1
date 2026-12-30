# run.ps1 <part>: a throwaway distribution and the published trial, driven
# through the Windows entry in a console. Only made-up keys are used.
param([string]$Part)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$repo = (Resolve-Path "$here\..\..").Path
$out = "$repo\out"; $flags = "$env:RUNNER_TEMP\flags"
foreach ($item in $out, $flags) {
  [void](New-Item -ItemType Directory -Force $item) }
$wsl = "$env:SystemRoot\System32\wsl.exe"
$clock = [Diagnostics.Stopwatch]::StartNew()
$failed = @()
function Say([string]$text) {
  Write-Host ('{0,6:n0} {1}' -f $clock.Elapsed.TotalSeconds, $text) }
function Get-Wsl([string]$path) {
  '/mnt/' + $path.Substring(0, 1).ToLower() +
    $path.Substring(2).Replace('\', '/') }
function Invoke-Wsl([string[]]$arguments) {
  $ErrorActionPreference = 'Continue'
  $env:WSL_UTF8 = '1'
  $null | & $wsl @arguments 2>&1 | ForEach-Object {
    Say ([string]$_).Replace("`0", '').TrimEnd() }
  $script:code = $LASTEXITCODE
  Remove-Item Env:WSL_UTF8
  Say "-- exit $code"
}
function Need([string]$label, [bool]$good) {
  $word = 'ok  '
  if (-not $good) { $word = 'FAIL'; $script:failed += $label }
  Say "$word $label"
}
# A script of this folder, as root or as the user of the distribution.
$scripts = (Get-Wsl $repo) + '/scratch/trial-more'
$folder = "$env:USERPROFILE\kaoiro-trial"
$trial = Get-Wsl $folder
function Invoke-Net([string]$mode) {
  Invoke-Wsl @('-u', 'root', '-e', 'sh', "$scripts/net.sh", $trial, $mode)
  Need "net $mode" ($code -eq 0)
}

Invoke-Wsl @('--install', 'Ubuntu-24.04', '--no-launch')
Invoke-Wsl @('-u', 'root', '-e', 'sh',
  ((Get-Wsl $repo) + '/scratch/trial-repair/install.sh'))
Need 'the distribution has Docker' ($code -eq 0)
Invoke-Wsl @('--shutdown')
Invoke-Wsl @('--version')
Invoke-Wsl @('-e', 'docker', 'version', '--format', '{{.Server.Version}}')
Invoke-Wsl @('-e', 'wslinfo', '--networking-mode')
# What a Japanese computer has. The entry takes its language from here.
Set-ItemProperty 'HKCU:\Control Panel\International' LocaleName 'ja-JP'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (
  "$here\blocks\get.ps1") | ForEach-Object { Say "get: $_" }
Need 'the published trial' (Test-Path "$folder\kaoiro-trial-windows.cmd")

if ($Part -eq 'net') {
  Invoke-Wsl @('-e', 'docker', 'network', 'create', 'kaoiro-trial_default')
  foreach ($mode in 'all', 'api', 'open', 'count') { Invoke-Net $mode }
}
Say "FAILED $($failed.Count): $($failed -join '; ')"
exit [int]($failed.Count -gt 0)
