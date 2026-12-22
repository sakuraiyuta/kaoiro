# Measurements for issue 1638 on a throwaway Windows runner. ASCII only.
param([string]$Part)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$root = 'C:\probe'
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
$distro = 'Ubuntu-24.04'
$japanese = -join ([char[]](0x65E5, 0x672C, 0x8A9E, 0x20, 0x30D5, 0x30A9,
    0x30EB, 0x30C0))
$utf8 = New-Object System.Text.UTF8Encoding $false

function Title([string]$text) { Write-Host "`n=== $text" }
function Get-Hex([byte[]]$bytes, [int]$limit = 480) {
  $part = $bytes
  if ($bytes.Length -gt $limit) { $part = $bytes[0..($limit - 1)] }
  $hex = ($part | ForEach-Object { $_.ToString('x2') }) -join ''
  if ($bytes.Length -gt $limit) { $hex += "... ($($bytes.Length) bytes)" }
  $hex
}
# Non-ASCII letters as \uXXXX, so that the log cannot change them.
function Get-Plain([string]$text) {
  -join ($text.ToCharArray() | ForEach-Object {
      if ([int]$_ -lt 127) { $_ } else { '\u{0:x4}' -f [int]$_ } })
}
# Keep the raw bytes and the exit code. $stdin: 'closed', 'open' or text.
function Start-Raw([string]$file, [string]$arguments, [string]$stdin = 'closed',
  [int]$seconds = 60, [hashtable]$variables = @{}) {
  $info = New-Object System.Diagnostics.ProcessStartInfo $file, $arguments
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  foreach ($name in $variables.Keys) {
    $info.EnvironmentVariables[$name] = $variables[$name]
  }
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  $process = [System.Diagnostics.Process]::Start($info)
  $out = New-Object System.IO.MemoryStream
  $err = New-Object System.IO.MemoryStream
  $outTask = $process.StandardOutput.BaseStream.CopyToAsync($out)
  $errTask = $process.StandardError.BaseStream.CopyToAsync($err)
  if ($stdin -eq 'closed') { $process.StandardInput.Close() }
  $done = $process.WaitForExit($seconds * 1000)
  $code = 'still running'
  if ($done) { $code = $process.ExitCode } else { $process.Kill() }
  [void]$outTask.Wait(5000)
  [void]$errTask.Wait(5000)
  New-Object PSObject -Property @{
    Code = $code; Ms = $watch.ElapsedMilliseconds
    Out = $out.ToArray(); Err = $err.ToArray()
  }
}
function Show([string]$label, $result, $encoding = $utf8) {
  Write-Host "-- $label"
  Write-Host "   exit=$($result.Code) ms=$($result.Ms)"
  foreach ($name in 'Out', 'Err') {
    $bytes = $result.$name
    if ($bytes.Length -eq 0) { continue }
    Write-Host "   $name hex: $(Get-Hex $bytes)"
    foreach ($line in ($encoding.GetString($bytes) -split "`r?`n")) {
      if ($line.Trim()) { Write-Host "   $name text: $(Get-Plain $line)" }
    }
  }
}
function Show-Wsl([string]$arguments, [string]$stdin = 'closed') {
  Show "wsl.exe $arguments (stdin $stdin)" `
    (Start-Raw $wsl $arguments $stdin 90) ([System.Text.Encoding]::Unicode)
}
# Run a script of this folder in the distribution and pass its output on.
function Invoke-Inside([string]$arguments, [hashtable]$variables = @{},
  [int]$seconds = 600) {
  $result = Start-Raw $wsl "--cd `"$here\.`" -e sh $arguments" 'closed' `
    $seconds $variables
  Write-Host "-- in WSL: sh $(Get-Plain $arguments)"
  Write-Host "   exit=$($result.Code) ms=$($result.Ms)"
  foreach ($line in ($utf8.GetString($result.Out) -split "`n")) {
    if ($line.Trim()) { Write-Host "   $(Get-Plain $line.TrimEnd())" }
  }
  $text = $utf8.GetString($result.Err)
  if ($text.Trim()) { Write-Host "   stderr: $(Get-Plain $text.Trim())" }
  $result
}
function New-Case([string]$name, [bool]$launcher = $true,
  [string]$entry = 'kaoiro-trial-windows.cmd') {
  $folder = Join-Path $root $name
  [void][System.IO.Directory]::CreateDirectory($folder)
  $target = Join-Path $folder 'kaoiro-trial-windows.cmd'
  [System.IO.File]::Copy((Join-Path $here $entry), $target, $true)
  $fake = Join-Path $folder 'kaoiro-trial'
  if ($launcher) {
    [System.IO.File]::Copy((Join-Path $here 'fake-launcher'), $fake, $true)
  }
  $target
}
function Show-Record([string]$entry) {
  $folder = Split-Path -Parent $entry
  $record = Join-Path $folder 'record.txt'
  if (-not [System.IO.File]::Exists($record)) {
    Write-Host '   the launcher did not run'
    return
  }
  $lines = [System.IO.File]::ReadAllLines($record)
  $wanted = '/mnt/c' + $folder.Substring(2).Replace('\', '/')
  $same = $lines[0] -eq ('cwd=' + (Get-Hex $utf8.GetBytes($wanted) 9999))
  Write-Host "   folder as expected: $same"
  $lines[1..($lines.Length - 1)] | ForEach-Object {
    Write-Host "   $(Get-Plain $_)" }
  [System.IO.File]::Delete($record)
}
function Show-Health {
  $answer = 'no answer'
  try {
    $answer = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 `
        http://127.0.0.1:4000/api/health).StatusCode
  } catch { $answer = "no answer ($($_.Exception.GetType().Name))" }
  Write-Host "   health from Windows: $answer"
}
function Get-Running {
  $list = Start-Raw $wsl '--list --running --quiet'
  $names = [System.Text.Encoding]::Unicode.GetString($list.Out) -split "`r?`n"
  @($names | ForEach-Object { $_.Trim() }) -contains $distro
}
function Wait-Stopped([string]$label, [int]$seconds = 150) {
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  while ($watch.Elapsed.TotalSeconds -lt $seconds) {
    if (-not (Get-Running)) {
      Write-Host ("   {0}: stopped after {1:n0} s" -f $label,
        $watch.Elapsed.TotalSeconds)
      return
    }
    Start-Sleep -Seconds 2
  }
  Write-Host "   ${label}: still running after $seconds s"
}

function Test-M5 {
  Title 'M5 no distribution'
  foreach ($arguments in '--version', '--status', '--list --verbose',
    '--list --quiet') { Show-Wsl $arguments }
  $entry = New-Case 'plain'
  foreach ($stdin in 'closed', 'open') {
    Show-Wsl "--cd `"$root\plain\.`" -e test -f kaoiro-trial" $stdin
  }
  Write-Host '-- the same call in a console window of its own'
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-Process $wsl -PassThru `
    -ArgumentList "--cd `"$root\plain\.`" -e test -f kaoiro-trial"
  [void]$process.Handle
  if ($process.WaitForExit(90000)) {
    Write-Host "   exit=$($process.ExitCode) ms=$($watch.ElapsedMilliseconds)"
  } else {
    Write-Host '   still running after 90 s, so it waits for a key'
    $process.Kill()
  }
  foreach ($lang in 'ja', 'en') {
    Show "entry without a distribution, $lang" (Start-Raw 'cmd.exe' `
        "/c `"`"$entry`" < NUL`"" 'closed' 120 @{ KAOIRO_LANG = $lang })
  }
}

function Test-Setup {
  Title 'Install the distribution'
  $result = Start-Raw $wsl "--install $distro --no-launch" 'closed' 900
  Write-Host "   install exit=$($result.Code) ms=$($result.Ms)"
  if ($result.Code -ne 0) {
    Show 'install' $result ([System.Text.Encoding]::Unicode)
    $result = Start-Raw $wsl "--install $distro --no-launch --web-download" `
      'closed' 900
    Show 'install again' $result ([System.Text.Encoding]::Unicode)
  }
  $setup = Start-Raw $wsl "-u root --cd `"$here\.`" -e sh ./setup.sh" `
    'closed' 900
  Show 'setup.sh' $setup
  if ($setup.Code -ne 0) { throw 'setup failed' }
  [void](Start-Raw $wsl "--terminate $distro")
  Show-Wsl '--list --verbose'
  $who = Start-Raw $wsl '-e sh -c "id; uname -r; echo LANG=[$LANG]"'
  Show 'default user' $who
}

function Test-M3 {
  Title 'M3 folders and ways to start'
  $names = @('plain', 'with space', $japanese, 'a&b', '100%done', '%PATH%',
    'caret^x', 'bang!', 'paren(1)')
  foreach ($name in $names) {
    $entry = New-Case $name
    Write-Host "-- $(Get-Plain $name)"
    $process = Start-Process $entry -ArgumentList 'stop' -PassThru
    [void]$process.Handle
    if ($process.WaitForExit(60000)) {
      Write-Host "   opened like a double click: exit=$($process.ExitCode)"
    } else {
      Write-Host '   opened like a double click: still running after 60 s'
      $process.Kill()
    }
    Show-Record $entry
    $command = "& '$entry' stop; exit `$LASTEXITCODE"
    $encoded = [Convert]::ToBase64String(
      [System.Text.Encoding]::Unicode.GetBytes($command))
    $result = Start-Raw 'powershell.exe' ('-NoProfile -ExecutionPolicy ' +
      "Restricted -EncodedCommand $encoded")
    Write-Host "   PowerShell, policy Restricted: exit=$($result.Code)"
    Show-Record $entry
  }
  Title 'M3 environment'
  $entry = New-Case 'plain'
  $run = "/c `"`"$entry`" setup`""
  Show 'WSLENV set before' (Start-Raw 'cmd.exe' $run 'closed' 60 @{
      WSLENV = 'FOO/u'; FOO = 'bar' })
  Show-Record $entry
  Show 'KAOIRO_LANG set before' (Start-Raw 'cmd.exe' $run 'closed' 60 @{
      KAOIRO_LANG = 'ja' })
  Show-Record $entry
  $key = 'HKCU:\Control Panel\International'
  $before = (Get-ItemProperty $key).LocaleName
  Set-ItemProperty $key LocaleName 'ja-JP'
  Show "LocaleName ja-JP (was $before)" (Start-Raw 'cmd.exe' $run)
  Show-Record $entry
  Set-ItemProperty $key LocaleName $before
  Show 'no argument' (Start-Raw 'cmd.exe' "/c `"$entry`"")
  Show-Record $entry

  Title 'M3 text, redirected'
  foreach ($file in 'kaoiro-trial-windows.cmd', 'lf.cmd') {
    $entry = New-Case "text $file" $false $file
    foreach ($lang in 'ja', 'en') {
      Show "$file, $lang, from code page 932" (Start-Raw 'cmd.exe' (
          "/c `"chcp 932 >nul & call `"$entry`" < NUL & chcp`"") 'closed' 60 @{
          KAOIRO_LANG = $lang })
    }
  }
  Test-Screen
}

function Test-Screen {
  Title 'M3 text on a console that starts with code page 932'
  $cases = @(@('works', 'ja', '0', $true), @('works', 'en', '0', $true),
    @('fails', 'ja', '7', $true), @('not extracted', 'ja', '0', $false))
  $number = 0
  foreach ($case in $cases) {
    $number++
    $entry = New-Case "screen $number" $case[3]
    $out = "$root\screen-$number.txt"
    $errors = "$root\screen-$number.err"
    $process = Start-Process 'cmd.exe' -PassThru -ArgumentList (
      "/c `"powershell.exe -NoProfile -ExecutionPolicy Bypass -File " +
      "`"$here\screen.ps1`" -Entry `"$entry`" -Lang $($case[1]) " +
      "-Exit $($case[2]) -Out `"$out`" 2> `"$errors`"`"")
    [void]$process.Handle
    if (-not $process.WaitForExit(90000)) {
      $process.Kill(); $process.WaitForExit() }
    Write-Host "-- $($case[0]), $($case[1])"
    [System.IO.File]::ReadAllLines($errors) | ForEach-Object {
      Write-Host "   stderr: $(Get-Plain $_)" }
    if ([System.IO.File]::Exists($out)) {
      [System.IO.File]::ReadAllLines($out) | ForEach-Object {
        Write-Host "   $(Get-Plain $_)" }
    } else { Write-Host '   not measured: no screen was saved' }
    Show-Record $entry
  }
}

function Set-Receiver {
  $script:log = "$root\received.txt"
  $exe = "$root\receiver.exe"
  Add-Type -OutputType ConsoleApplication -OutputAssembly $exe -TypeDefinition (
    'using System; using System.IO; class R { static void Main() { ' +
    'File.AppendAllText(@"' + $log + '", Environment.CommandLine + "\n"); } }')
  $choice = 'HKCU:\Software\Microsoft\Windows\Shell\Associations\' +
    'UrlAssociations\http\UserChoice'
  $script:classes = @('http')
  if (Test-Path $choice) { $script:classes += (Get-ItemProperty $choice).ProgId }
  Write-Host "   classes for http: $($classes -join ', ')"
  foreach ($class in $classes) {
    $key = "HKCU:\Software\Classes\$class\shell\open\command"
    [void](New-Item $key -Force)
    Set-ItemProperty $key '(default)' "`"$exe`" `"%1`""
  }
}
function Test-M2 {
  Title 'M2 receiver in place of the browser'
  Set-Receiver
  function Show-Received {
    Start-Sleep -Seconds 3
    if ([System.IO.File]::Exists($log)) {
      [System.IO.File]::ReadAllLines($log) | ForEach-Object {
        Write-Host "   received: $(Get-Plain $_)" }
      [System.IO.File]::Delete($log)
      $script:arrived = $true
    } else { Write-Host '   received: nothing' }
  }
  $script:arrived = $false
  $began = Get-Date
  Start-Process 'http://127.0.0.1:4000/?control=1'
  Write-Host '-- control: started from Windows'
  Show-Received
  # Without the receiver the next steps would open a real browser.
  if (-not $script:arrived) { throw 'not measured: the receiver was not used' }
  $code = 'Aa0-_Bb1-_Cc2-_Dd3-_Ee4-_Ff5-_Gg6-_Hh7-_Ii8'
  Write-Host "   length of the made-up code: $($code.Length)"
  [void](Invoke-Inside "./open.sh $code first")
  Show-Received
  [void](Invoke-Inside "./open.sh $code failures")
  Show-Received

  Write-Host '-- the program for http is missing'
  foreach ($class in $classes) {
    Set-ItemProperty "HKCU:\Software\Classes\$class\shell\open\command" `
      '(default)' "`"$root\missing.exe`" `"%1`""
  }
  [void](Invoke-Inside "./open.sh $code first")
  Show-Received

  Title 'M2 what the event logs keep'
  $read = 0
  $unread = @()
  foreach ($log in @(Get-WinEvent -ListLog * -ErrorAction SilentlyContinue |
        Where-Object { $_.RecordCount -gt 0 })) {
    $name = $log.LogName
    try {
      $events = @(Get-WinEvent -Oldest -ErrorAction Stop -FilterHashtable @{
          LogName = $name; StartTime = $began })
    } catch {
      if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { $read++ }
      else { $unread += $name }
      continue
    }
    $read++
    $texts = @($events | ForEach-Object {
        New-Object PSObject -Property @{ Id = $_.Id; Text = $_.ToXml() } })
    $control = @($texts | Where-Object { $_.Text -like "*CONTROL_$code*" })
    $plain = @($texts | Where-Object { $_.Text -like "*ticket=$code*" })
    $stdin = @($texts | Where-Object { $_.Text -like '*In.ReadLine*' })
    if ($control.Count + $plain.Count + $stdin.Count) {
      Write-Host "   ${name}: $($events.Count) events"
      Write-Host "     address as an argument: $($control.Count) ($((
        $control | ForEach-Object { $_.Id } | Sort-Object -Unique) -join ', '))"
      Write-Host "     address through stdin: $($plain.Count) ($((
        $plain | ForEach-Object { $_.Id } | Sort-Object -Unique) -join ', '))"
      Write-Host "     command that reads stdin: $($stdin.Count)"
    }
  }
  Write-Host "   logs read: $read; not readable: $($unread -join ', ')"
}

function Test-M4 {
  Title 'M4 private folders'
  foreach ($folder in "$env:USERPROFILE\.ssh\keys", "$env:USERPROFILE\.docker",
    "$env:USERPROFILE\Documents\kaoiro ws", 'C:\links',
    'C:\relocated\profiles\me\AppData\Local', "$root\plain") {
    [void][System.IO.Directory]::CreateDirectory($folder)
  }
  & cmd.exe /c "mklink /J C:\links\junction `"$env:USERPROFILE`""
  & cmd.exe /c "mklink /D C:\links\dirlink `"$env:USERPROFILE`""
  [void](Invoke-Inside './guard.sh' @{ WSLENV = 'USERPROFILE/up' })
}

function Test-M1 {
  Title 'M1 start the published trial'
  [void](Start-Raw $wsl "--terminate $distro")
  $first = Invoke-Inside './m1.sh start'
  if ($first.Code -ne 0) { throw 'the trial did not start' }
  Show-Health
  Get-NetTCPConnection -State Listen -LocalPort 4000 `
    -ErrorAction SilentlyContinue | ForEach-Object {
      Write-Host "   Windows listens on $($_.LocalAddress) by $(
        (Get-Process -Id $_.OwningProcess).ProcessName)" }

  Title 'M1 a session stays, as the window would'
  $info = New-Object System.Diagnostics.ProcessStartInfo $wsl,
    "--cd `"$here\.`" -e sh ./m1.sh hold"
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $hold = [System.Diagnostics.Process]::Start($info)
  Start-Sleep -Seconds 100
  Write-Host "   running after 100 s: $(Get-Running)"
  Show-Health

  Title 'M1 the session ends suddenly'
  $hold.Kill()
  Wait-Stopped 'after the last session'
  Show-Health

  Title 'M1 the next start'
  [void](Invoke-Inside './m1.sh again')
  Wait-Stopped 'after the launcher ended by itself'
}

function Test-Home {
  Title 'Ask Windows for the profile'
  foreach ($folder in "$env:USERPROFILE\.ssh\keys", "$env:USERPROFILE\.docker",
    "$env:USERPROFILE\Documents\kaoiro ws", 'C:\links', 'C:\Users',
    'C:\relocated\profiles\me', "$root\plain", "C:\Users\$japanese",
    'D:\kaoiro-1638\keys', 'D:\profiles\me') {
    [void][System.IO.Directory]::CreateDirectory($folder)
  }
  foreach ($name in 'junction', 'dirlink', 'relative', 'chain') {
    [void][System.IO.Directory]::CreateDirectory("C:\shared\$name\keys")
  }
  foreach ($name in 'junction', 'dirlink', 'relative', 'chain', 'drive',
    'dangling', 'loop') {
    [void][System.IO.Directory]::CreateDirectory("C:\linked\$name")
  }
  foreach ($link in "/J C:\links\junction `"$env:USERPROFILE`"",
    "/D C:\links\dirlink `"$env:USERPROFILE`"",
    '/J C:\linked\junction\.ssh C:\shared\junction\keys',
    '/D C:\linked\dirlink\.ssh C:\shared\dirlink\keys',
    '/D C:\linked\relative\.ssh ..\..\shared\relative\keys',
    '/J C:\hop C:\shared\chain\keys', '/D C:\linked\chain\.ssh C:\hop',
    '/J C:\linked\drive\.ssh D:\kaoiro-1638\keys',
    '/D C:\linked\dangling\.ssh C:\nowhere\x',
    '/D C:\linked\loop\.ssh C:\linked\loop\again',
    '/D C:\linked\loop\again C:\linked\loop\.ssh') {
    & cmd.exe /c "mklink $link" | Out-Null
    if ($LASTEXITCODE) { Write-Host "   mklink $link failed" }
  }
  [void](Invoke-Inside './home.sh ways')
  Title 'A profile with Japanese letters and a space'
  [void](Invoke-Inside './home.sh ways' @{ USERPROFILE = "C:\Users\$japanese" })
  Title 'The checks of the launcher with that profile'
  [void](Invoke-Inside './home.sh checks')
  Title 'When Windows cannot be asked'
  [void](Invoke-Inside './home.sh failures on')
  Show 'turn interop off' (Start-Raw $wsl (
      "-u root --cd `"$here\.`" -e sh ./home.sh interop-off"))
  [void](Start-Raw $wsl "--terminate $distro")
  [void](Invoke-Inside './home.sh failures off')
  Show 'turn interop on' (Start-Raw $wsl (
      "-u root --cd `"$here\.`" -e sh ./home.sh interop-on"))
  [void](Start-Raw $wsl "--terminate $distro")
}

function Test-Locale {
  Title 'Japanese folders under the locale of the launcher'
  foreach ($folder in "C:\Users\$japanese\Documents\kaoiro $japanese",
    "C:\Users\$japanese\.ssh") {
    [void][System.IO.Directory]::CreateDirectory($folder)
  }
  [void](Invoke-Inside './home.sh locale' @{
      USERPROFILE = "C:\Users\$japanese" })
}

# Run the entry with an open input, press Enter after $seconds.
function Show-Window([string]$label, [string]$arguments, [string]$exit,
  [int]$seconds = 6, [bool]$end = $false, [string]$window = '') {
  $entry = New-Case 'plain'
  $info = New-Object System.Diagnostics.ProcessStartInfo 'cmd.exe',
    "/c `"`"$entry`" $arguments`""
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.EnvironmentVariables['WSLENV'] = 'FAKE_EXIT/u:FAKE_WINDOW/u'
  $info.EnvironmentVariables['FAKE_WINDOW'] = $window
  $info.EnvironmentVariables['FAKE_EXIT'] = $exit
  $info.EnvironmentVariables['KAOIRO_LANG'] = 'ja'
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  $process = [System.Diagnostics.Process]::Start($info)
  $out = New-Object System.IO.MemoryStream
  $task = $process.StandardOutput.BaseStream.CopyToAsync($out)
  if ($end) { $process.StandardInput.Close() }
  $early = $process.WaitForExit($seconds * 1000)
  Write-Host "-- $label"
  if ($early) {
    Write-Host "   ended by itself after $($watch.ElapsedMilliseconds) ms"
  } else {
    Write-Host "   waits after $seconds s; distribution running: $(Get-Running)"
    $watch.Restart()
    $process.StandardInput.Write("`r`n")
    $process.StandardInput.Flush()
    if ($process.WaitForExit(20000)) {
      Write-Host "   Enter ended it in $($watch.ElapsedMilliseconds) ms"
    } else {
      Write-Host '   Enter did not end it'
      $process.Kill(); $process.WaitForExit()
    }
  }
  Write-Host "   exit=$($process.ExitCode)"
  [void]$task.Wait(5000)
  foreach ($line in ($utf8.GetString($out.ToArray()) -split "`r?`n")) {
    if ($line.Trim()) { Write-Host "   text: $(Get-Plain $line)" }
  }
  Show-Record $entry
}
function Test-Window {
  Title 'The entry keeps the window and WSL'
  Show-Window 'start, works' '' '0'
  Show-Window 'setup, works' 'setup' '0'
  Show-Window 'start, fails' '' '7'
  Show-Window 'stop, works' 'stop' '0'
  Show-Window 'stop, fails' 'stop' '7'
  Show-Window 'start, works, no input' '' '0' 6 $true
  Show-Window 'start works, window fails' '' '0' 6 $false '64'
  Title 'Longer than the idle limit of WSL'
  [void](Start-Raw $wsl "--terminate $distro")
  Show-Window 'start, works, 70 s' '' '0' 70
  $same = Start-Raw $wsl '-e cut "-d " -f22 /proc/1/stat'
  Show 'instance right after Enter' $same
  Wait-Stopped 'after the window'
}

# The archive of a newer version, whose entry says so when it is read on.
function New-Dist {
  $dist = "$root\dist"
  $new = "$root\new"
  foreach ($folder in $dist, $new) {
    [void][System.IO.Directory]::CreateDirectory($folder)
  }
  [System.IO.File]::WriteAllText("$new\kaoiro-trial",
    "#!/bin/sh`necho 'the NEW launcher ran'`n", $utf8)
  [System.IO.File]::WriteAllText("$new\compose.yaml", "services: {}`n", $utf8)
  [System.IO.File]::WriteAllText("$new\kaoiro-trial-windows.cmd",
    "@echo off`r`n" + ("echo READ ON IN THE NEW FILE`r`n" * 200), $utf8)
  & tar.exe -czf "$dist\kaoiro-trial.tar.gz" -C $new kaoiro-trial compose.yaml `
    kaoiro-trial-windows.cmd
  $hash = (Get-FileHash "$dist\kaoiro-trial.tar.gz").Hash.ToLower()
  [System.IO.File]::WriteAllText("$dist\kaoiro-trial.tar.gz.sha256",
    "$hash  kaoiro-trial.tar.gz`n", $utf8)
}
function Test-Same([string]$one, [string]$two) {
  [System.IO.File]::Exists($two) -and
    (Get-FileHash $one).Hash -eq (Get-FileHash $two).Hash
}
function Test-Replace {
  Title 'A new version replaces the files while the window waits'
  New-Dist
  $number = 0
  foreach ($file in 'separate.cmd', 'kaoiro-trial-windows.cmd') {
    foreach ($way in 'tar.exe', 'copy') {
      $number++
      $entry = New-Case "replace $number" $true $file
      $folder = Split-Path -Parent $entry
      Write-Host "-- $file, $way"
      $info = New-Object System.Diagnostics.ProcessStartInfo 'cmd.exe',
        "/c `"`"$entry`"`""
      $info.UseShellExecute = $false
      $info.RedirectStandardInput = $true
      $info.RedirectStandardOutput = $true
      $info.EnvironmentVariables['WSLENV'] = 'FAKE_EXIT/u'
      $info.EnvironmentVariables['FAKE_EXIT'] = '0'
      $process = [System.Diagnostics.Process]::Start($info)
      $out = New-Object System.IO.MemoryStream
      $task = $process.StandardOutput.BaseStream.CopyToAsync($out)
      Write-Host "   ended early: $($process.WaitForExit(6000))"
      if ($way -eq 'tar.exe') {
        Show 'tar.exe' (Start-Raw 'tar.exe' (
            "-xzf `"$root\dist\kaoiro-trial.tar.gz`" -C `"$folder`""))
      } else {
        foreach ($name in 'kaoiro-trial', 'kaoiro-trial-windows.cmd') {
          try {
            [System.IO.File]::Copy("$root\new\$name", "$folder\$name", $true)
          } catch { Write-Host "   copy ${name}: $($_.Exception.Message)" }
        }
      }
      foreach ($name in 'kaoiro-trial', 'kaoiro-trial-windows.cmd') {
        $same = Test-Same "$root\new\$name" "$folder\$name"
        Write-Host "   $name replaced: $same"
      }
      try {
        [System.IO.Directory]::Move($folder, "$folder moved")
        [System.IO.Directory]::Move("$folder moved", $folder)
        Write-Host '   the folder can be moved while the window waits'
      } catch { Write-Host "   move: $($_.Exception.Message)" }
      $process.StandardInput.Write("`r`n")
      $process.StandardInput.Close()
      if (-not $process.WaitForExit(20000)) {
        Write-Host '   still running after Enter'
        $process.Kill(); $process.WaitForExit()
      }
      [void]$task.Wait(5000)
      $text = $utf8.GetString($out.ToArray())
      $count = ([regex]::Matches($text, 'READ ON IN THE NEW FILE')).Count
      Write-Host "   exit=$($process.ExitCode), lines read on: $count"
    }
  }
}
# The commands that the guide would show, with a local address.
function Test-Get {
  Title 'Get, check and unpack with commands that never change'
  New-Dist
  $block = @'
mkdir ~\kaoiro-trial -Force | cd
$f = 'kaoiro-trial.tar.gz'
$u = 'file:///C:/probe/dist/' + $f
curl.exe -fL -O $u -O "$u.sha256"
if ($LASTEXITCODE -eq 0 -and (Get-FileHash $f).Hash -eq (-split (gc "$f.sha256"))[0]) {
  'OK'; tar.exe -xzf $f } else { 'NG' }
'@
  $folder = "$env:USERPROFILE\kaoiro-trial"
  $names = 'kaoiro-trial', 'kaoiro-trial-windows.cmd'
  foreach ($step in 'first', 'again over an old version', 'no such address',
    'damaged archive') {
    if ($step -ne 'first') {
      foreach ($name in $names) {
        [System.IO.File]::WriteAllText("$folder\$name", 'old', $utf8)
      }
    }
    if ($step -like 'damaged*') {
      [System.IO.File]::AppendAllText("$root\dist\kaoiro-trial.tar.gz", 'x')
    }
    $text = $block
    if ($step -like 'no such*') { $text = $block.Replace('/dist/', '/none/') }
    $encoded = [Convert]::ToBase64String(
      [System.Text.Encoding]::Unicode.GetBytes($text))
    $result = Start-Raw 'powershell.exe' (
      "-NoProfile -ExecutionPolicy Restricted -EncodedCommand $encoded")
    Write-Host "-- $step"
    foreach ($line in ($utf8.GetString($result.Out) -split "`r?`n")) {
      if ($line.Trim()) { Write-Host "   $(Get-Plain $line)" }
    }
    foreach ($name in $names) {
      $same = Test-Same "$root\new\$name" "$folder\$name"
      Write-Host "   $name is the new one: $same"
    }
  }
  Title 'The published archive, from the real address'
  $file = "$root\published.tar.gz"
  $result = Start-Raw 'curl.exe' ("-sSfL -o $file https://github.com/" +
    'sakuraiyuta/kaoiro/releases/download/trial-v2026.12.18.1/' +
    'kaoiro-trial-2026.12.18.1.tar.gz')
  Write-Host "   curl.exe exit=$($result.Code)"
  Write-Host "   $((Get-FileHash $file).Hash.ToLower())"
  $streams = @(Get-Item $file -Stream * | ForEach-Object { $_.Stream })
  Write-Host "   streams: $($streams -join ', ')"
}

# The files that are to land, with the published images.
function Invoke-Launcher([string]$label, [string]$answer, [string]$stop,
  [string]$argument = '') {
  $arguments = "--cd `"$trial\.`" -e python3 $driver `"$answer`" `"$stop`""
  $result = Start-Raw $wsl "$arguments $argument" 'closed' 600 @{
    WSLENV = 'KAOIRO_LANG/u'; KAOIRO_LANG = 'en' }
  Write-Host "-- $label"
  foreach ($line in ($utf8.GetString($result.Out) -split "`n")) {
    if ($line.Trim()) { Write-Host "   $(Get-Plain $line.TrimEnd())" }
  }
  $text = $utf8.GetString($result.Err)
  if ($text.Trim()) { Write-Host "   stderr: $(Get-Plain $text.Trim())" }
}
# Without the receiver the next steps would open a real browser.
function Confirm-Receiver {
  Start-Process 'http://127.0.0.1:4000/?control=1'
  Start-Sleep -Seconds 5
  $log = "$root\received.txt"
  if (-not [System.IO.File]::Exists($log)) {
    throw 'not measured: the receiver was not used'
  }
  [System.IO.File]::Delete($log)
  Write-Host '   control: the receiver got the address'
}
function Show-Link {
  Start-Sleep -Seconds 3
  $log = "$root\received.txt"
  if (-not [System.IO.File]::Exists($log)) {
    Write-Host '   Windows browser: nothing arrived'
    return
  }
  foreach ($line in [System.IO.File]::ReadAllLines($log)) {
    $good = $line -match ' "http://127\.0\.0\.1:4000/\?launch_ticket=[\w-]{43}"$'
    Write-Host "   Windows browser: a link arrived, as expected: $good"
  }
  [System.IO.File]::Delete($log)
}
# How the entry ends with the real launcher. "open" keeps the input open, so a
# wait would last until the limit.
function Test-Endings {
  $entry = "$trial\kaoiro-trial-windows.cmd"
  $quiet = @{ KAOIRO_LANG = 'ja' }
  Title 'The entry without input'
  Show 'start, closed input' (Start-Raw 'cmd.exe' "/c `"`"$entry`"`"" `
      'closed' 200 $quiet)
  Show-Link
  Title 'The entry with an argument never waits'
  foreach ($argument in 'stop', 'setup', 'nonsense') {
    Show "$argument, open input" (Start-Raw 'cmd.exe' `
        "/c `"`"$entry`" $argument`"" 'open' 90 $quiet)
  }
  Title 'The entry alone in a folder'
  $alone = New-Case 'alone' $false 'final\kaoiro-trial-windows.cmd'
  Show 'closed input' (Start-Raw 'cmd.exe' "/c `"`"$alone`"`"" 'closed' 60)
}
function Test-Final {
  $script:trial = "$env:USERPROFILE\kaoiro-trial"
  $script:driver = '/mnt/' + $here.Substring(0, 1).ToLower() +
    $here.Substring(2).Replace('\', '/') + '/final/drive.py'
  $inside = '/mnt/c' + $trial.Substring(2).Replace('\', '/')
  $profileInside = Split-Path -Parent $inside | ForEach-Object {
    $_.Replace('\', '/') }
  Title 'The files under test'
  [void](Invoke-Inside "./final/inside.sh bundle $inside")
  Show 'shim' (Start-Raw $wsl (
      "-u root --cd `"$here\.`" -e sh ./final/inside.sh shim"))
  Set-Receiver
  Confirm-Receiver

  Title 'Folders of Windows that the launcher refuses'
  foreach ($folder in "$profileInside/.ssh", "$profileInside/Documents\kaoiro ws",
    'C:\elsewhere\keys', "$root\plain") {
    [void][System.IO.Directory]::CreateDirectory(
      $folder.Replace('/mnt/c', 'C:').Replace('/', '\'))
  }
  $private = "$env:USERPROFILE\.docker"
  if ([System.IO.Directory]::Exists($private)) {
    [System.IO.Directory]::Move($private, "$private-before")
  }
  & cmd.exe /c "mklink /J `"$private`" C:\elsewhere\keys" | Out-Null
  Write-Host "   .docker is a junction: exit=$LASTEXITCODE"
  foreach ($folder in $profileInside, '/mnt/c/Users', '/mnt/c',
    $profileInside.ToUpper().Replace('/MNT/C', '/mnt/c'),
    "$profileInside/.ssh", '/mnt/c/elsewhere', $inside) {
    Invoke-Launcher "setup with $folder" $folder '-' 'setup'
  }
  Title 'Folders that it accepts'
  foreach ($folder in "$profileInside/Documents/kaoiro ws",
    '/mnt/c/probe/plain') {
    Invoke-Launcher "setup with $folder" $folder 'Do you accept' 'setup'
  }

  Title 'The whole setup without a sign-in'
  Invoke-Launcher 'setup' '~/kaoiro-workspace' '-' 'setup'
  Show-Link
  Show-Health

  Title 'The entry on a console with code page 932, a start that works'
  Show-Screen "$trial\kaoiro-trial-windows.cmd" 'ja' 150 $true
  Show-Link
  Test-Endings
  Title 'The entry when Docker is stopped'
  Show 'stop Docker' (Start-Raw $wsl (
      "-u root --cd `"$here\.`" -e sh ./final/inside.sh docker-off"))
  Show-Screen "$trial\kaoiro-trial-windows.cmd" 'ja' 20 $false
  Show 'start Docker' (Start-Raw $wsl (
      "-u root --cd `"$here\.`" -e sh ./final/inside.sh docker-on"))

  Title 'Removal'
  Invoke-Launcher 'remove' 'none' '-' 'remove'
  [void](Invoke-Inside './final/inside.sh left')
}
function Show-Screen([string]$entry, [string]$lang, [int]$wait, [bool]$stop) {
  $out = "$root\final.txt"
  $errors = "$root\final.err"
  foreach ($file in $out, $errors) { [System.IO.File]::Delete($file) }
  $more = ''
  if ($stop) { $more = '-Stop' }
  $process = Start-Process 'cmd.exe' -PassThru -ArgumentList (
    "/c `"powershell.exe -NoProfile -ExecutionPolicy Bypass -File " +
    "`"$here\screen.ps1`" -Entry `"$entry`" -Lang $lang -Exit 0 " +
    "-Out `"$out`" -Wait $wait $more 2> `"$errors`"`"")
  [void]$process.Handle
  if (-not $process.WaitForExit(($wait + 150) * 1000)) {
    Write-Host '   the console did not end'
    $process.Kill(); $process.WaitForExit()
  }
  foreach ($file in $errors, $out) {
    if (-not [System.IO.File]::Exists($file)) { continue }
    [System.IO.File]::ReadAllLines($file) | ForEach-Object {
      $line = $_ -replace 'launch_ticket=[\w-]+', 'launch_ticket=<hidden>'
      Write-Host "   $(Get-Plain $line)" }
  }
}
# The commands of the guide, on Windows PowerShell 5.1.
function Test-Commands {
  Title 'The entry without a distribution'
  $entry = New-Case 'none' $true 'final\kaoiro-trial-windows.cmd'
  Show 'closed input' (Start-Raw 'cmd.exe' "/c `"`"$entry`"`"" 'closed' 120)
  Title 'The download commands, every case'
  $env:PYTHONIOENCODING = 'utf-8'
  & python -I "$here\final\get-test.py" "$here\final\get.ps1"
  Write-Host "   exit=$LASTEXITCODE"
  Title 'The download commands pasted in a console'
  $out = "$root\paste.txt"
  $errors = "$root\paste.err"
  $process = Start-Process 'cmd.exe' -PassThru -ArgumentList (
    "/c `"powershell.exe -NoProfile -ExecutionPolicy Bypass -File " +
    "`"$here\final\paste.ps1`" -Folder `"$here\final`" -Out `"$out`" " +
    "2> `"$errors`"`"")
  [void]$process.Handle
  if (-not $process.WaitForExit(150000)) {
    Write-Host '   the console did not end'
    $process.Kill(); $process.WaitForExit()
  }
  foreach ($file in $errors, $out) {
    if ([System.IO.File]::Exists($file)) {
      [System.IO.File]::ReadAllLines($file) | ForEach-Object {
        Write-Host "   $(Get-Plain $_)" }
    } else { Write-Host "   not measured: no $(Split-Path -Leaf $file)" }
  }
}

# The firewall rules without an owner that came or went since the last call.
# This machine is thrown away, so they show as they are. A failure here only
# loses these lines.
$script:rules = $null
function Show-Rules([string]$when) {
  try {
    $now = @{}
    Get-NetFirewallRule | Where-Object { -not $_.Owner } |
      ForEach-Object { $now[$_.Name] = $_ }
    Write-Host "   rules without an owner, ${when}: $($now.Count)"
    if ($null -ne $script:rules) {
      $now.Keys | Where-Object { -not $script:rules.ContainsKey($_) } |
        Sort-Object | ForEach-Object {
          $rule = $now[$_]
          $app = $rule | Get-NetFirewallApplicationFilter
          $port = $rule | Get-NetFirewallPortFilter
          Write-Host (Get-Plain ("   + $_ | $($rule.DisplayName) | " +
              "$($rule.DisplayGroup) | $($rule.Direction) $($rule.Action) | " +
              "$($port.Protocol) $($port.LocalPort) | $($app.Program) | " +
              "$($app.Package)"))
        }
      $script:rules.Keys | Where-Object { -not $now.ContainsKey($_) } |
        Sort-Object | ForEach-Object { Write-Host (Get-Plain "   - $_") }
    }
    $script:rules = $now
  } catch { Write-Host "   rules, ${when}: cannot read ($($_.Exception.Message))" }
}

# The two files for the Docker Desktop test, with Docker Engine in its place.
function Test-M6 {
  $m6 = "$here\m6"
  $run = '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'
  Title 'The state before'
  $before = @(& powershell.exe @run "$m6\state-win.ps1")
  Write-Host "   exit=$LASTEXITCODE"
  $before | ForEach-Object { Write-Host "   $_" }
  Show-Rules 'before'
  Title 'The real file refuses another user'
  & powershell.exe @run "$m6\real-setup.ps1"
  Write-Host "   exit=$LASTEXITCODE"
  Write-Host "   made something: $(Test-Path "$env:USERPROFILE\kaoiro-m6-work")"
  Title 'The preparation'
  & powershell.exe @run "$m6\m6-setup.ps1"
  Write-Host "   exit=$LASTEXITCODE"
  if ($LASTEXITCODE) { throw 'the preparation failed' }
  Show-Rules 'after the preparation'
  Show 'Docker Engine' (Start-Raw $wsl (
      "-u root --cd `"$m6\.`" -e sh ./docker.sh") 'closed' 600)
  [void](Start-Raw $wsl "--terminate $distro")
  Set-Receiver
  Confirm-Receiver
  Title 'The test'
  & powershell.exe @run "$m6\m6-test.ps1"
  Write-Host "   exit=$LASTEXITCODE"
  Show-Rules 'after the test'
  Title 'The result file'
  [System.IO.File]::ReadAllLines("$env:PUBLIC\kaoiro-m6\m6-result.txt") |
    ForEach-Object { Write-Host "   $(Get-Plain $_)" }
  Show-Link
  Title 'The removal'
  & powershell.exe @run "$m6\m6-setup.ps1" -Remove
  Write-Host "   exit=$LASTEXITCODE"
  Show-Wsl '--list --quiet'
  foreach ($name in 'kaoiro-m6-work', 'kaoiro-trial', '.wslconfig') {
    Write-Host "   $name is left: $(Test-Path "$env:USERPROFILE\$name")"
  }
  Show-Rules 'after the removal'
  Title 'The state after'
  $after = @(& powershell.exe @run "$m6\state-win.ps1")
  Write-Host "   exit=$LASTEXITCODE"
  $after | ForEach-Object { Write-Host "   $_" }
  $old = @($before -like 'same *')
  $new = @($after -like 'same *')
  Write-Host "   rows to compare: $($old.Count) before, $($new.Count) after"
  $different = @(Compare-Object $old $new)
  Write-Host "   different rows: $($different.Count)"
  $different | ForEach-Object { Write-Host "   $($_.SideIndicator) $($_.InputObject)" }
}

[void][System.IO.Directory]::CreateDirectory($root)
switch ($Part) {
  'fw' { . "$here\fw.ps1"; Test-Firewall }
  'm6' { Test-M6 }
  'final' { Test-Final }
  'commands' { Test-Commands }
  'replace' { Test-Replace }
  'get' { Test-Get }
  'home' { Test-Home }
  'locale' { Test-Locale }
  'screen' { Test-Screen }
  'window' { Test-Window }
  'm5' { Test-M5 }
  'setup' { Test-Setup }
  'm3' { Test-M3 }
  'm2' { Test-M2 }
  'm4' { Test-M4 }
  'm1' { Test-M1 }
  default { throw "unknown part $Part" }
}
