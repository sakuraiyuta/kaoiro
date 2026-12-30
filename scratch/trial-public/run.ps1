# run.ps1 <main|blocked>: a throwaway distribution and the published trial,
# driven like a reader does, in two consoles. Only a made-up key is used.
param([string]$Part)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$repo = (Resolve-Path "$here\..\..").Path
$out = "$repo\out"; $flags = "$env:RUNNER_TEMP\flags"
foreach ($folder in $out, $flags) {
  [void](New-Item -ItemType Directory -Force $folder) }
$wsl = "$env:SystemRoot\System32\wsl.exe"
$clock = [Diagnostics.Stopwatch]::StartNew()
$failed = @()
function Say([string]$text) {
  Write-Host ('{0,6:n0} {1}' -f $clock.Elapsed.TotalSeconds, $text) }
function Invoke-Wsl([string[]]$arguments) {
  $ErrorActionPreference = 'Continue'
  $null | & $wsl @arguments 2>&1 | ForEach-Object {
    Say ([string]$_).Replace("`0", '').TrimEnd() }
  $script:code = $LASTEXITCODE
  Say "-- exit $code"
}
function Need([string]$label, [bool]$good) {
  $word = 'ok  '
  if (-not $good) { $word = 'FAIL'; $script:failed += $label }
  Say "$word $label"
}
# A console of its own, with the driver and its child in it. The launcher asks
# on the standard error, so that stays in the console too.
function Open-Window([string]$steps) {
  $line = "/c `"powershell.exe -NoProfile -ExecutionPolicy Bypass -File " +
    "`"$here\window.ps1`" -Steps `"$here\steps\$steps.json`" " +
    "-Out `"$out`" -Flags `"$flags`"`""
  $process = Start-Process cmd.exe -PassThru -ArgumentList $line
  [void]$process.Handle
  $process
}
function Close-Window([string]$steps, $process, [int]$limit) {
  if (-not $process.WaitForExit($limit * 1000)) {
    Say "$steps did not end"
    & taskkill.exe /pid $process.Id /t /f | Out-Null
  }
  $log = "$out\$steps.log"
  $text = ''
  if ([IO.File]::Exists($log)) { $text = [IO.File]::ReadAllText($log) }
  $text -split "`n" | Where-Object { $_ } | ForEach-Object { Say "   $_" }
  Need "$steps, every step" $text.Contains('ALL-STEPS')
}
function Wait-Flag([string]$flag, $process, [int]$limit) {
  $until = $clock.Elapsed.TotalSeconds + $limit
  while (-not [IO.File]::Exists("$flags\$flag")) {
    if ($process.HasExited -or $clock.Elapsed.TotalSeconds -gt $until) {
      return $false }
    Start-Sleep 1
  }
  return $true
}

Set-Content "$env:USERPROFILE\.wslconfig" "[wsl2]`nlocalhostForwarding=$(
  ($Part -ne 'blocked').ToString().ToLower())" -Encoding ascii
$env:WSL_UTF8 = '1'
Invoke-Wsl @('--install', 'Ubuntu-24.04', '--no-launch')
$mount = '/mnt/' + $repo.Substring(0, 1).ToLower() +
  $repo.Substring(2).Replace('\', '/')
Invoke-Wsl @('-u', 'root', '-e', 'sh', "$mount/scratch/trial-repair/install.sh")
Need 'the distribution has Docker' ($code -eq 0)
Invoke-Wsl @('--shutdown')
Invoke-Wsl @('-e', 'docker', 'version', '--format', '{{.Server.Version}}')
Invoke-Wsl @('-e', 'wslinfo', '--networking-mode')
Remove-Item Env:WSL_UTF8
# What a Japanese computer has. The entry takes its language from here.
Set-ItemProperty 'HKCU:\Control Panel\International' LocaleName 'ja-JP'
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
if (-not [IO.File]::Exists($got)) { exit 1 }
[IO.File]::Delete($got)

$folder = "$env:USERPROFILE\kaoiro-trial"
if ($Part -eq 'blocked') {
  $shell = Open-Window 'shell-blocked'
  Close-Window 'shell-blocked' $shell 300
  if ($failed.Count) { exit 1 }
  $entry = Open-Window 'entry-blocked'
  Close-Window 'entry-blocked' $entry 1500
  Start-Sleep 3
  Need 'no browser opened' (-not [IO.File]::Exists($got))
} else {
  $shell = Open-Window 'shell'
  $done = Wait-Flag 'b-done' $shell 420
  Need 'blocks A and B' $done
  if (-not $done) { Close-Window 'shell' $shell 60; exit 1 }
  foreach ($file in Get-ChildItem $folder) {
    $mark = Get-Item $file.FullName -Stream Zone.Identifier -ErrorAction (
      'SilentlyContinue')
    Say "   $($file.Name) $($file.Length), mark of the web: $([bool]$mark)"
  }
  $entry = Open-Window 'entry-five'
  Close-Window 'entry-five' $entry 1500
  if ($failed.Count) { exit 1 }
  $entry = Open-Window 'entry-key'
  $ready = Wait-Flag 'ready' $entry 1200
  Need 'the window asks to stay open' $ready
  if ($ready) {
    $link = ''
    if ([IO.File]::Exists($got)) {
      $link = [regex]::Match([IO.File]::ReadAllText($got),
        'http://127\.0\.0\.1:4000/\?launch_ticket=[\w-]{43}').Value }
    Need 'the browser got the link' ($link -ne '')
    $jar = "$env:RUNNER_TEMP\jar.txt"
    $answer = & curl.exe -sS -L -o NUL -c $jar -w (
      '%{http_code} after %{num_redirects} redirect') $link
    Need "the link works from Windows ($answer)" ($answer -like '200 *')
    [IO.File]::WriteAllText("$flags\started", '')
  }
  Close-Window 'shell' $shell 420
  Close-Window 'entry-key' $entry 120
  $env:WSL_UTF8 = '1'
  Invoke-Wsl @('-e', 'sh', '-c',
    'docker ps -aq; docker volume ls -q; docker image ls -aq; ls -A ~/.kaoiro-trial ~/kaoiro-workspace')
}
Say "FAILED $($failed.Count): $($failed -join '; ')"
exit [int]($failed.Count -gt 0)
