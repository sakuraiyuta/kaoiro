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
  Title 'M3 text on a console'
  $entry = New-Case 'text kaoiro-trial-windows.cmd' $false
  foreach ($lang in 'ja', 'en') {
    $out = "$root\screen-$lang.txt"
    $process = Start-Process 'powershell.exe' -PassThru -ArgumentList (
      "-NoProfile -ExecutionPolicy Bypass -File `"$here\screen.ps1`" " +
      "-Entry `"$entry`" -Lang $lang -Out `"$out`"")
    [void]$process.Handle
    if (-not $process.WaitForExit(60000)) { $process.Kill() }
    Write-Host "-- $lang"
    if ([System.IO.File]::Exists($out)) {
      [System.IO.File]::ReadAllLines($out) | ForEach-Object {
        Write-Host "   $(Get-Plain $_)" }
    } else { Write-Host '   not measured: no screen was saved' }
  }
}

function Test-M2 {
  Title 'M2 receiver in place of the browser'
  $log = "$root\received.txt"
  $exe = "$root\receiver.exe"
  Add-Type -OutputType ConsoleApplication -OutputAssembly $exe -TypeDefinition (
    'using System; using System.IO; class R { static void Main() { ' +
    'File.AppendAllText(@"' + $log + '", Environment.CommandLine + "\n"); } }')
  $choice = 'HKCU:\Software\Microsoft\Windows\Shell\Associations\' +
    'UrlAssociations\http\UserChoice'
  $classes = @('http')
  if (Test-Path $choice) { $classes += (Get-ItemProperty $choice).ProgId }
  Write-Host "   classes for http: $($classes -join ', ')"
  foreach ($class in $classes) {
    $key = "HKCU:\Software\Classes\$class\shell\open\command"
    [void](New-Item $key -Force)
    Set-ItemProperty $key '(default)' "`"$exe`" `"%1`""
  }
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

  Title 'M2 what the event logs keep'
  foreach ($name in 'Windows PowerShell',
    'Microsoft-Windows-PowerShell/Operational') {
    $events = @(Get-WinEvent -LogName $name -MaxEvents 4000 `
        -ErrorAction SilentlyContinue)
    $control = @($events | Where-Object { $_.Message -like "*CONTROL_$code*" })
    $plain = @($events | Where-Object { $_.Message -like "*ticket=$code*" })
    $stdin = @($events | Where-Object { $_.Message -like '*In.ReadLine*' })
    Write-Host ("   {0}: {1} events, address as an argument {2}, address " +
      "through stdin {3}, command that reads stdin {4}" -f $name,
      $events.Count, $control.Count, $plain.Count, $stdin.Count)
    if ($control.Count) {
      Write-Host "   event ids with the argument: $(($control |
        ForEach-Object { $_.Id } | Sort-Object -Unique) -join ', ')"
    }
  }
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

switch ($Part) {
  'm5' { Test-M5 }
  'setup' { Test-Setup }
  'm3' { Test-M3 }
  'm2' { Test-M2 }
  'm4' { Test-M4 }
  'm1' { Test-M1 }
  default { throw "unknown part $Part" }
}
