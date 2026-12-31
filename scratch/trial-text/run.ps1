# run.ps1 <env|engines|runner|asleep|remove>: a throwaway distribution and the
# published images, with the launcher of a commit, driven through the Windows
# entry in a console. Only a made-up key is used.
param([string]$Part)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$here = $PSScriptRoot
$repo = (Resolve-Path "$here\..\..").Path
$product = "$repo\product\standalone"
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
function Exit-Run {
  Say "FAILED $($failed.Count): $($failed -join '; ')"
  exit [int]($failed.Count -gt 0)
}
# The entry takes its language from here.
function Set-Language([string]$name) {
  Set-ItemProperty 'HKCU:\Control Panel\International' LocaleName $name }

Invoke-Wsl @('--install', 'Ubuntu-24.04', '--no-launch')
Set-Language 'ja-JP'

if ($Part -eq 'env') {
  # The entry of the commit, with a script in place of the launcher that shows
  # what arrived. `earlier` has the entry of the published copy.
  $probe = "$env:USERPROFILE\probe"; $earlier = "$env:USERPROFILE\earlier"
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (
    "$here\blocks\get.ps1") | ForEach-Object { Say "get: $_" }
  foreach ($folder in $probe, $earlier) {
    [void](New-Item -ItemType Directory $folder)
    Copy-Item "$here\probe.sh" "$folder\kaoiro-trial"
  }
  Copy-Item "$product\kaoiro-trial-windows.cmd" $probe
  Copy-Item "$env:USERPROFILE\kaoiro-trial\kaoiro-trial-windows.cmd" $earlier
  function Invoke-Probe([string]$label, [hashtable]$set, [string]$line,
    [string[]]$wanted) {
    $ErrorActionPreference = 'Continue'
    Say "== $label"
    foreach ($name in $set.Keys) { Set-Item "Env:$name" $set[$name] }
    $lines = @(& cmd.exe /c $line 2>&1 | ForEach-Object {
      ([string]$_).TrimEnd() })
    foreach ($name in $set.Keys) { Remove-Item "Env:$name" }
    $lines | ForEach-Object { Say "   $_" }
    [IO.File]::AppendAllText("$out\env.txt",
      "== $label`n$($lines -join "`n")`n")
    foreach ($text in $wanted) {
      Need "${label}: $text" ($lines -ccontains $text) }
  }
  $yes = 'KAOIRO_TRIAL_WINDOWS=<1>'; $no = 'KAOIRO_TRIAL_WINDOWS is not set'
  $new = "`"$probe\kaoiro-trial-windows.cmd`" stop"
  $old = "`"$earlier\kaoiro-trial-windows.cmd`" stop"
  $bare = "wsl.exe --cd `"$probe`" -e sh ./kaoiro-trial stop"
  $terminal = @{ WSLENV = 'WT_SESSION:WT_PROFILE_ID:'
    WT_SESSION = '0f0e0d0c-0000-4000-8000-0a0b0c0d0e0f'
    WT_PROFILE_ID = '{61c54bbd-c2c6-5271-96e7-009a87ff44bf}' }
  $given = @("WT_SESSION=<$($terminal.WT_SESSION)>",
    "WT_PROFILE_ID=<$($terminal.WT_PROFILE_ID)>")
  $own = @{ WSLENV = 'MY_TEXT/u:MY_PATH/p:MY_LIST/l'
    MY_TEXT = 'the value: a & b'; MY_PATH = 'C:\Windows'
    MY_LIST = 'C:\Windows;C:\Users' }
  $kept = 'MY_TEXT=<the value: a & b>', 'MY_PATH=</mnt/c/Windows>',
    'MY_LIST=</mnt/c/Windows:/mnt/c/Users>'
  if (Test-Path Env:WSLENV) { Remove-Item Env:WSLENV }
  Invoke-Probe 'no WSLENV' @{} $new ($yes, 'KAOIRO_LANG=<ja-JP>',
    'MY_TEXT is not set')
  Invoke-Probe 'WSLENV of Windows Terminal' $terminal $new (
    @($yes, 'KAOIRO_LANG=<ja-JP>') + $given)
  Invoke-Probe 'own WSLENV with paths' $own $new (
    @($yes, 'KAOIRO_LANG=<ja-JP>') + $kept)
  Invoke-Probe 'language set by the user' @{ WSLENV = 'KAOIRO_LANG/u'
    KAOIRO_LANG = 'en' } $new ($yes, 'KAOIRO_LANG=<en>')
  # Controls: without the entry, and with the entry before the change.
  Invoke-Probe 'control, no entry' $own $bare (@($no) + $kept)
  Invoke-Probe 'control, earlier entry' $own $old (
    @($no, 'KAOIRO_LANG=<ja-JP>') + $kept)
  # In one Command Prompt: after the entry, a start from WSL and the variable.
  Invoke-Probe 'after the entry' $own (
    "`"$new & echo --after & $bare & set WSLENV & set KAOIRO_TRIAL`"") (
    @($no, 'WSLENV=MY_TEXT/u:MY_PATH/p:MY_LIST/l',
      'Environment variable KAOIRO_TRIAL not defined') + $kept)
  # Without `stop` the entry goes on to its window step.
  Invoke-Probe 'no argument' @{} "`"$probe\kaoiro-trial-windows.cmd`"" @($yes)
  Exit-Run
}

Invoke-Wsl @('-u', 'root', '-e', 'sh',
  ((Get-Wsl $repo) + '/scratch/trial-repair/install.sh'))
Need 'the distribution has Docker' ($code -eq 0)
Invoke-Wsl @('--shutdown')
Invoke-Wsl @('--version')
Invoke-Wsl @('-e', 'docker', 'version', '--format', '{{.Server.Version}}')
$scripts = (Get-Wsl $repo) + '/scratch/trial-text'
$folder = "$env:USERPROFILE\kaoiro-trial"
$trial = Get-Wsl $folder
$env:SCRIPTS = $scripts; $env:TRIAL = $trial
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (
  "$here\blocks\get.ps1") | ForEach-Object { Say "get: $_" }

# The three files of the commit, and in the launcher the three fields of the
# published copy.
$published = [IO.File]::ReadAllText("$folder\kaoiro-trial")
$text = [IO.File]::ReadAllText("$product\kaoiro-trial")
foreach ($field in @('release', 'TRIAL_VERSION'),
  @('KAOIRO_SERVER_IMAGE', 'TRIAL_SERVER_IMAGE'),
  @('KAOIRO_RUNNER_IMAGE', 'TRIAL_RUNNER_IMAGE')) {
  $value = [regex]::Match($published,
    "(?m)^$($field[0])='([^']+)'$").Groups[1].Value
  $text = $text.Replace("@$($field[1])@", $value)
}
[IO.File]::WriteAllText("$folder\kaoiro-trial", $text)
foreach ($file in 'kaoiro-trial-windows.cmd', 'compose.yaml') {
  Copy-Item "$product\$file" $folder -Force }
foreach ($file in 'kaoiro-trial', 'kaoiro-trial-windows.cmd', 'compose.yaml') {
  Say "sha256 $((Get-FileHash "$folder\$file").Hash.ToLower()) $file" }
& git diff --no-index --no-color -U0 "$product\kaoiro-trial" (
  "$folder\kaoiro-trial") | ForEach-Object { Say "diff: $_" }

# A receiver in place of the browser.
$got = "$env:RUNNER_TEMP\received.txt"; $exe = "$env:RUNNER_TEMP\receiver.exe"
Add-Type -OutputType ConsoleApplication -OutputAssembly $exe -TypeDefinition (
  'using System; using System.IO; class R { static void Main() { ' +
  'File.AppendAllText(@"' + $got + '", Environment.CommandLine + "\n"); } }')
$choice = 'HKCU:\Software\Microsoft\Windows\Shell\Associations\' +
  'UrlAssociations\http\UserChoice'
$classes = @('http')
if (Test-Path $choice) { $classes += (Get-ItemProperty $choice).ProgId }
foreach ($class in $classes) {
  $key = "HKCU:\Software\Classes\$class\shell\open\command"
  [void](New-Item $key -Force)
  Set-ItemProperty $key '(default)' "`"$exe`" `"%1`""
}

# A script of this folder, as root or as the user of the distribution.
function Invoke-Script([string]$user, [string[]]$arguments) {
  $rest = @($arguments | Select-Object -Skip 1)
  Invoke-Wsl (@('-u', $user, '-e', 'sh', "$scripts/$($arguments[0])", $trial) +
    $rest)
  Need ($arguments -join ' ') ($code -eq 0)
}
# The driver and its child in a console of their own.
function Open-Window([string]$steps) {
  $line = "/c `"powershell.exe -NoProfile -ExecutionPolicy Bypass -File " +
    "`"$here\window.ps1`" -Steps `"$here\steps\$steps.json`" " +
    "-Out `"$out`" -Flags `"$flags`"`""
  $process = Start-Process cmd.exe -PassThru -ArgumentList $line
  [void]$process.Handle
  $process
}
function Close-Window([string]$steps, $process, [int]$limit) {
  if ([IO.File]::Exists("$flags\$steps-on")) {
    [IO.File]::WriteAllText("$flags\$steps-off", '') }
  if (-not $process.WaitForExit($limit * 1000)) {
    Say "$steps did not end"
    & taskkill.exe /pid $process.Id /t /f | Out-Null
  }
  $log = "$out\$steps.log"; $text = ''
  if ([IO.File]::Exists($log)) { $text = [IO.File]::ReadAllText($log) }
  $text -split "`n" | Where-Object { $_ } | ForEach-Object { Say "   $_" }
  foreach ($file in Get-ChildItem $out -Filter "$steps.*.run.txt") {
    [IO.File]::ReadAllText($file.FullName) -split "`n" |
      Where-Object { $_ } | ForEach-Object { Say "   | $_" } }
  Need "$steps, every step" $text.Contains('ALL-STEPS')
}
function Invoke-Window([string]$steps, [int]$limit) {
  Say "== $steps"
  Close-Window $steps (Open-Window $steps) $limit
}
function Start-Trial {
  $process = Open-Window 'setup'
  $until = $clock.Elapsed.TotalSeconds + 1500
  while (-not [IO.File]::Exists("$flags\setup-on") -and
    -not $process.HasExited -and
    $clock.Elapsed.TotalSeconds -lt $until) { Start-Sleep 1 }
  $good = [IO.File]::Exists("$flags\setup-on")
  Need 'the trial started' $good
  if (-not $good) {
    Close-Window 'setup' $process 5
    Invoke-Wsl @('-e', 'docker', 'ps', '-a')
    Exit-Run
  }
  Close-Window 'setup' $process 60
}
function Read-Shown([string]$steps) {
  # What the message says, taken from the screen as it is.
  $file = "$out\$steps.message.txt"; $text = ''
  if ([IO.File]::Exists($file)) { $text = [IO.File]::ReadAllText($file) }
  $entry = [regex]::Escape('.\kaoiro-trial-windows.cmd')
  $env:SHOWN_CD = [regex]::Match($text, '(?m)^cd [^\s)]+').Value
  $env:SHOWN_SETUP = [regex]::Match($text, "$entry setup").Value
  $env:SHOWN_REMOVE = [regex]::Match($text, "$entry remove").Value
  $env:SHOWN_LOGS = [regex]::Match($text, '(?m)^  (wsl docker logs \S+)$'
    ).Groups[1].Value
  Say ("shown: [$env:SHOWN_CD] [$env:SHOWN_SETUP] [$env:SHOWN_REMOVE] " +
    "[$env:SHOWN_LOGS]")
}
# Japanese like in Windows Terminal, which sets WSLENV, and English without it.
function Enter-Language([string]$language) {
  if ($language -eq 'ja') {
    Set-Language 'ja-JP'
    $env:WSLENV = 'WT_SESSION:WT_PROFILE_ID:'
    $env:WT_SESSION = '0f0e0d0c-0000-4000-8000-0a0b0c0d0e0f'
  } else {
    Set-Language 'en-US'
    foreach ($name in 'WSLENV', 'WT_SESSION') {
      if (Test-Path "Env:$name") { Remove-Item "Env:$name" } }
  }
}
function Show-Trial {
  Invoke-Wsl @('-e', 'sh', '-c', ('docker ps -aq | wc -l; ' +
    'docker volume ls -q | wc -l; docker image ls -aq | wc -l; ' +
    'ls -A ~/.kaoiro-trial; ls -Ad ~/kaoiro-workspace')) }
# The distribution stops about 15 seconds after its last session.
$keep = Start-Process $wsl -PassThru -WindowStyle Hidden -ArgumentList (
  '-e sleep 7200')

if ($Part -eq 'engines') {
  Start-Trial
  Invoke-Wsl @('--cd', $folder, '-e', 'sh', './kaoiro-trial', 'stop')
  Need 'stop' ($code -eq 0)
  # Grok is missing and its download fails.
  Invoke-Script 'tester' @('cache.sh', 'drop', 'grok')
  foreach ($language in 'ja', 'en') {
    Enter-Language $language
    Invoke-Window "engines-$language-window" 420
    Read-Shown "engines-$language-window"
    Invoke-Window "engines-$language-typed" 420
    Invoke-Window "engines-$language-seven" 300
    Invoke-Window "engines-$language-linux" 420
  }
}
if ($Part -eq 'runner') {
  Start-Trial
  Invoke-Script 'root' @('runner.sh', 'block')
  foreach ($language in 'ja', 'en') {
    Enter-Language $language
    if ($language -eq 'en') { Invoke-Script 'root' @('runner.sh', 'stop') }
    Invoke-Window "runner-$language-window" 420
    Read-Shown "runner-$language-window"
    Invoke-Window "runner-$language-typed" 420
    Invoke-Script 'root' @('runner.sh', 'stop')
    Invoke-Window "runner-$language-linux" 420
  }
}
function Wait-Stopped {
  $ErrorActionPreference = 'Continue'
  $env:WSL_UTF8 = '1'; $waited = 0
  while ((& $wsl --list --running --quiet 2>&1 | Out-String) -match 'Ubuntu' -and
    $waited -lt 180) { Start-Sleep 5; $waited += 5 }
  Remove-Item Env:WSL_UTF8
  Need "the distribution stopped by itself (after $waited s)" ($waited -lt 180)
}
if ($Part -eq 'asleep') {
  # Like a user's computer: nothing else keeps the distribution. The window
  # with the message is still open when it stops.
  Start-Trial
  Invoke-Script 'root' @('runner.sh', 'block')
  Enter-Language 'ja'
  $window = Open-Window 'asleep-window'
  $until = $clock.Elapsed.TotalSeconds + 300
  while (-not [IO.File]::Exists("$flags\asleep-window-on") -and
    -not $window.HasExited -and
    $clock.Elapsed.TotalSeconds -lt $until) { Start-Sleep 1 }
  Stop-Process -Id $keep.Id
  Say 'the message is there, and nothing else keeps the distribution'
  Wait-Stopped
  Need 'the window is still open' (-not $window.HasExited)
  Close-Window 'asleep-window' $window 60
  Read-Shown 'asleep-window'
  foreach ($steps in 'logs-1', 'logs-2', 'logs-3', 'setup', 'remove') {
    Wait-Stopped
    Invoke-Window "asleep-$steps" 300
  }
}
if ($Part -eq 'remove') {
  foreach ($language in 'ja', 'en') {
    Enter-Language $language
    Invoke-Window "decline-$language" 900
    Show-Trial
    Invoke-Window "direct-$language" 240
    Invoke-Window "remove-$language" 1200
    Show-Trial
  }
}
Exit-Run
