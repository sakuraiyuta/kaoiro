# run.ps1 <part>: a throwaway distribution and the published trial, driven
# through the Windows entry in a console. Only made-up keys are used.
param([string]$Part)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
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

$env:SCRIPTS = $scripts; $env:TRIAL = $trial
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
Start-Process 'http://127.0.0.1:4000/?control=1'
Start-Sleep 5
Need 'control: the receiver gets an address' ([IO.File]::Exists($got))

# A script of this folder, as the user of the distribution.
function Invoke-Script([string[]]$arguments) {
  $rest = @($arguments | Select-Object -Skip 1)
  Invoke-Wsl (@('-e', 'sh', "$scripts/$($arguments[0])") + $rest)
  Need ($arguments -join ' ') ($code -eq 0)
}
function Invoke-Cache([string[]]$arguments) {
  Invoke-Script (@('cache.sh', $trial) + $arguments) }
function Invoke-Get {
  # curl.exe shows its progress on the standard error.
  $ErrorActionPreference = 'Continue'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (
    "$here\blocks\get.ps1") 2>&1 | ForEach-Object { Say "get: $_" } }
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
# Start the trial and wait until its window asks to stay open.
function Start-Trial([string]$steps, [int]$limit) {
  [IO.File]::Delete($got)
  $process = Open-Window $steps
  $until = $clock.Elapsed.TotalSeconds + $limit
  $flag = "$flags\$steps-on"
  while (-not [IO.File]::Exists($flag) -and -not $process.HasExited -and
    $clock.Elapsed.TotalSeconds -lt $until) { Start-Sleep 1 }
  $good = [IO.File]::Exists($flag)
  Need "$steps, started" $good
  if (-not $good) {
    Close-Window $steps $process 5
    Invoke-Wsl @('-e', 'docker', 'ps', '-a')
    Say "FAILED $($failed.Count): $($failed -join '; ')"
    exit 1
  }
  $link = ''
  if ([IO.File]::Exists($got)) {
    $link = [regex]::Match([IO.File]::ReadAllText($got),
      'http://127\.0\.0\.1:4000/\?launch_ticket=[\w-]{43}').Value }
  $answer = & curl.exe -sS -L -o NUL -c "$env:RUNNER_TEMP\jar.txt" -w (
    '%{http_code} after %{num_redirects} redirect') $link
  Need "$steps, the browser's link works ($answer)" ($answer -like '200 *')
  $process
}
function Invoke-Entry([string]$argument) {
  $ErrorActionPreference = 'Continue'
  $null | & cmd.exe /c "`"$folder\kaoiro-trial-windows.cmd`" $argument" 2>&1 |
    ForEach-Object { Say "   $_" }
  $script:code = $LASTEXITCODE
  Need "$argument ends with 0 ($code)" ($code -eq 0)
}
function Stop-Trial([string]$steps, $process) {
  Invoke-Entry 'stop'
  Close-Window $steps $process 90
}
function Remove-Trial {
  Close-Window 'remove' (Open-Window 'remove') 420
  Invoke-Wsl @('-e', 'sh', '-c',
    'docker ps -aq; docker volume ls -q; docker image ls -aq; ls -A ~/.kaoiro-trial')
}
# The distribution stops about 15 seconds after its last session. This one
# keeps it, except where a step needs it to stop.
$keep = Start-Process $wsl -PassThru -WindowStyle Hidden -ArgumentList (
  '-e sleep 7200')

if ($Part -eq 'net') {
  Invoke-Wsl @('-e', 'docker', 'network', 'create', 'kaoiro-trial_default')
  foreach ($mode in 'all', 'api', 'open', 'count') { Invoke-Net $mode }
}
if ($Part -in 'wsl', 'drive') {
  $name = '共有 フォルダ'
  if ($Part -eq 'wsl') {
    $env:FOLDER = "/home/tester/$name"; $env:TYPED = "~/$name"
    $view = "\\wsl.localhost\Ubuntu-24.04\home\tester\$name"
    Invoke-Script 'folder.sh', 'make', $env:FOLDER
  } else {
    $view = "$env:USERPROFILE\Documents\$name"
    $env:FOLDER = Get-Wsl $view; $env:TYPED = $env:FOLDER
    [void](New-Item -ItemType Directory $view)
  }
  $window = Start-Trial 'folder' 1500
  Invoke-Net 'count'
  Invoke-Script 'folder.sh', 'look', $env:FOLDER
  $list = [string[]]@(Get-ChildItem -LiteralPath $view | ForEach-Object Name)
  [Array]::Sort($list, [StringComparer]::Ordinal)
  $names = $list -join '|'
  Need "Windows sees the same names ($names)" (
    $names -ceq '作った 箱|手元 の文.txt')
  $text = [IO.File]::ReadAllText("$view\作った 箱\中の ガ文.txt")
  Need 'Windows reads what the container wrote' ($text -match '^\d+\n$')
  [IO.File]::WriteAllText("$view\窓 の ガ文.txt", "from Windows`n")
  Invoke-Script 'folder.sh', 'windows', $env:FOLDER
  Stop-Trial 'folder' $window
  # Started again after a stop.
  $window = Start-Trial 'again' 300
  Invoke-Script 'folder.sh', 'look', $env:FOLDER
  # The window is closed without a stop, and the distribution ends.
  Close-Window 'again' $window 90
  Stop-Process -Id $keep.Id
  $env:WSL_UTF8 = '1'; $waited = 0
  while ((& $wsl --list --running --quiet 2>&1 | Out-String) -match 'Ubuntu' -and
    $waited -lt 180) { Start-Sleep 5; $waited += 5 }
  Remove-Item Env:WSL_UTF8
  Need "the distribution stopped by itself (after $waited s)" ($waited -lt 180)
  $window = Start-Trial 'closed' 300
  Invoke-Script 'folder.sh', 'look', $env:FOLDER
  Stop-Trial 'closed' $window
  Close-Window 'choose' (Open-Window 'choose') 900
  Remove-Trial
  Invoke-Script 'folder.sh', 'kept', $env:FOLDER
  Need 'the folder stays in Windows' (Test-Path -LiteralPath $view)
}
if ($Part -eq 'cache') {
  $window = Start-Trial 'cache' 1500
  Invoke-Net 'count'
  Invoke-Net 'api'
  Invoke-Cache 'list', 'first'
  Invoke-Cache 'versions'
  Stop-Trial 'cache' $window
  $window = Start-Trial 'control' 300
  Invoke-Cache 'list', 'control'
  Invoke-Cache 'compare', 'first', 'control', 'codex=kept', 'grok=kept'
  Stop-Trial 'control' $window
  # Grok is missing and the download fails. The next start gets it.
  Invoke-Cache 'drop', 'grok'
  Invoke-Net 'all'
  Close-Window 'offline' (Open-Window 'offline') 900
  Invoke-Cache 'list', 'offline'
  Invoke-Cache 'compare', 'control', 'offline', 'codex=kept', 'grok=none'
  Invoke-Net 'api'
  $window = Start-Trial 'grok' 1200
  Invoke-Cache 'list', 'grok'
  Invoke-Cache 'compare', 'control', 'grok', 'codex=kept', 'grok=new'
  Stop-Trial 'grok' $window
  Invoke-Cache 'drop', 'codex'
  $window = Start-Trial 'codex' 1200
  Invoke-Cache 'list', 'codex'
  Invoke-Cache 'compare', 'grok', 'codex', 'codex=new', 'grok=kept'
  Stop-Trial 'codex' $window
  Invoke-Cache 'empty'
  $window = Start-Trial 'both' 1200
  Invoke-Cache 'list', 'both'
  Invoke-Cache 'compare', 'codex', 'both', 'codex=new', 'grok=new'
  Stop-Trial 'both' $window
  Invoke-Cache 'volume'
  $window = Start-Trial 'volume' 1200
  Invoke-Cache 'list', 'volume'
  Invoke-Cache 'compare', 'both', 'volume', 'codex=new', 'grok=new'
  Invoke-Cache 'versions'
  Invoke-Net 'count'
  Stop-Trial 'volume' $window
  Remove-Trial
}
if ($Part -eq 'update') {
  # The published copy calls itself older. Nothing else in it differs.
  $launcher = "$folder\kaoiro-trial"
  $text = [IO.File]::ReadAllText($launcher)
  $found = [regex]::Match($text, "(?m)^release='([^']+)'$").Groups[1].Value
  $older = '2026.12.30.0'
  [IO.File]::WriteAllText($launcher, $text.Replace(
    "release='$found'", "release='$older'"))
  Say "release $found, called $older"
  $window = Start-Trial 'cache' 1500
  Invoke-Net 'count'
  Invoke-Net 'api'
  Invoke-Cache 'list', 'before'
  Invoke-Wsl @('-e', 'sh', '-c', 'cat ~/.kaoiro-trial/release')
  # The guide's commands, first with the window open and then without it.
  Invoke-Get
  $same = [IO.File]::ReadAllText($launcher).Contains("release='$found'")
  Say "seen: with the window open, the new launcher is there: $same"
  Close-Window 'cache' $window 90
  Invoke-Get
  Need 'the new launcher is there' (
    [IO.File]::ReadAllText($launcher).Contains("release='$found'"))
  $window = Start-Trial 'update' 1500
  Invoke-Wsl @('-e', 'sh', '-c', 'cat ~/.kaoiro-trial/release')
  Invoke-Cache 'list', 'after'
  Invoke-Cache 'compare', 'before', 'after', 'codex=new', 'grok=new'
  Invoke-Cache 'versions'
  Stop-Trial 'update' $window
  $window = Start-Trial 'again' 300
  Stop-Trial 'again' $window
  Remove-Trial
}
if ($Part -eq 'old') {
  # The release before this one, from a terminal of the distribution.
  Invoke-Wsl @('--cd', '~', '-e', 'sh', '-ec', ('u=https://github.com/' +
    'sakuraiyuta/kaoiro/releases/download/trial-v2026.12.18.1; ' +
    'f=kaoiro-trial-2026.12.18.1.tar.gz; mkdir kaoiro-trial; ' +
    'cd kaoiro-trial; curl -fsSLO $u/$f -O $u/$f.sha256; ' +
    'sha256sum -c $f.sha256; tar -xzf $f; ls'))
  Need 'the earlier release' ($code -eq 0)
  Close-Window 'old' (Open-Window 'old') 1200
  Invoke-Wsl @('-e', 'sh', '-c',
    'cat ~/.kaoiro-trial/release; docker ps -a; docker volume ls')
  $window = Start-Trial 'new' 1500
  Invoke-Net 'count'
  Invoke-Net 'api'
  Invoke-Wsl @('-e', 'sh', '-c', 'cat ~/.kaoiro-trial/release')
  Invoke-Cache 'list', 'new'
  Invoke-Cache 'versions'
  Stop-Trial 'new' $window
  $window = Start-Trial 'again' 300
  Stop-Trial 'again' $window
  Remove-Trial
}
if ($Part -eq 'remove') {
  # The launcher of the change, with the three fields of the published copy.
  $published = [IO.File]::ReadAllText("$folder\kaoiro-trial")
  $text = [IO.File]::ReadAllText("$here\launcher.txt")
  foreach ($field in @('release', 'TRIAL_VERSION'),
    @('KAOIRO_SERVER_IMAGE', 'TRIAL_SERVER_IMAGE'),
    @('KAOIRO_RUNNER_IMAGE', 'TRIAL_RUNNER_IMAGE')) {
    $value = [regex]::Match($published,
      "(?m)^$($field[0])='([^']+)'$").Groups[1].Value
    $text = $text.Replace("@$($field[1])@", $value)
  }
  Need 'the fields are filled in' (-not $text.Contains('@TRIAL_'))
  [IO.File]::WriteAllText("$folder\kaoiro-trial", $text)
  function Close-Remove([string]$steps, [int]$wanted) {
    Close-Window $steps (Open-Window $steps) 420
    $text = [IO.File]::ReadAllText("$out\$steps.log")
    Need "$steps ends with $wanted" (
      $text.Contains("the child ended with $wanted`n"))
  }
  function Show-Trial {
    Invoke-Wsl @('-e', 'sh', '-c', ('docker ps -aq | wc -l; ' +
      'docker volume ls -q | wc -l; docker image ls -aq | wc -l; ' +
      'ls -A ~/.kaoiro-trial ~/kaoiro-workspace')) }
  function Invoke-Piped([string]$language) {
    $ErrorActionPreference = 'Continue'
    $env:KAOIRO_LANG = $language
    $lines = & cmd.exe /c "`"$folder\kaoiro-trial-windows.cmd`" remove < NUL" 2>&1
    $script:code = $LASTEXITCODE
    Remove-Item Env:KAOIRO_LANG
    $lines | ForEach-Object { Say "   $_" }
    Need "$language, no terminal, ends with 78 ($code)" ($code -eq 78)
  }
  Close-Window 'decline' (Open-Window 'decline') 900
  Show-Trial
  Close-Remove 'early' 78
  Close-Remove 'word' 78
  Invoke-Piped 'ja'
  Invoke-Piped 'en'
  Show-Trial
  Close-Remove 'done' 0
  Show-Trial
}
Say "FAILED $($failed.Count): $($failed -join '; ')"
exit [int]($failed.Count -gt 0)
