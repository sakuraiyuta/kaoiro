# issue 1638 の Docker Desktop の試験。
# 使い方: powershell -ExecutionPolicy Bypass -File m6-test.ps1
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$user = 'kaoiro-m6'
$distro = 'Ubuntu-24.04'
$work = "$env:USERPROFILE\kaoiro-m6-work"
$config = "$env:USERPROFILE\.wslconfig"
$desktop = "$env:LOCALAPPDATA\Programs\DockerDesktop"
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
# wsl.exe writes UTF-16 for its own texts unless this is set.
$env:WSL_UTF8 = '1'

$script:changed = $false
function Stop-Here([string]$text) {
  Write-Host "`n止めました: $text" -ForegroundColor Yellow
  if ($script:changed) { Write-Host 'ここまでに作った物は、そのまま残しています。' }
  else { Write-Host '何も変えていません。' }
  Write-Host 'この画面の文を、担当者に知らせてください。'
  exit 1
}
function Confirm-User {
  $me = New-Object System.Security.Principal.WindowsPrincipal(
    [System.Security.Principal.WindowsIdentity]::GetCurrent())
  if ($env:USERNAME -ne $user) {
    Stop-Here "試験用の利用者 $user ではありません。"
  }
  if ($me.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Stop-Here '管理者として動いています。普通の PowerShell で動かしてください。'
  }
}
function Confirm-Go {
  if ((Read-Host '進めるなら y、やめるなら Enter') -ne 'y') {
    Write-Host 'やめました。何も変えていません。'
    exit 0
  }
  $script:changed = $true
}
# Run a program without input. Return its exit code and its text.
function Invoke-Program([string]$file, [string]$arguments, [int]$seconds = 60) {
  $info = New-Object System.Diagnostics.ProcessStartInfo $file, $arguments
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $info.StandardOutputEncoding = $utf8
  $info.StandardErrorEncoding = $utf8
  try { $process = [System.Diagnostics.Process]::Start($info) } catch {
    return New-Object PSObject -Property @{ Code = 'not started'; Text = $_.Exception.Message }
  }
  $process.StandardInput.Close()
  $out = $process.StandardOutput.ReadToEndAsync()
  $err = $process.StandardError.ReadToEndAsync()
  $code = 'timeout'
  if ($process.WaitForExit($seconds * 1000)) { $code = $process.ExitCode }
  else { $process.Kill() }
  [void]$out.Wait(5000)
  [void]$err.Wait(5000)
  $text = ''
  foreach ($task in $out, $err) { if ($task.IsCompleted) { $text += $task.Result } }
  New-Object PSObject -Property @{ Code = $code; Text = $text.Trim() }
}
function Get-Distros {
  $list = Invoke-Program 'wsl.exe' '--list --quiet'
  if ($list.Code -ne 0) { return @() }
  @($list.Text -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}
$trial = "$env:USERPROFILE\kaoiro-trial"
$result = "$env:PUBLIC\kaoiro-m6\m6-result.txt"
$entry = "$trial\kaoiro-trial-windows.cmd"
function Get-Inside([string]$path) {
  '/mnt/' + $path.Substring(0, 1).ToLower() + $path.Substring(2).Replace('\', '/')
}
$trialInside = Get-Inside $trial

function Add-Result([string]$text) {
  # The result goes to other people: no name of the machine, no launch link.
  $text = $text -replace 'launch_ticket=[\w-]+', 'launch_ticket=<hidden>'
  $text = $text -replace [regex]::Escape($env:COMPUTERNAME), '<host>'
  [System.IO.File]::AppendAllText($result, $text + "`r`n", $utf8)
}
function Step([string]$text) {
  Write-Host "`n=== $text" -ForegroundColor Cyan
  Add-Result "`r`n=== $text"
}
function Add-Run([string]$label, $run) {
  Write-Host "  $label (exit $($run.Code))"
  Add-Result "-- $label`r`nexit=$($run.Code)`r`n$($run.Text)"
}
function Invoke-Part([string]$arguments, [int]$seconds = 120, [string]$as = '') {
  $run = Invoke-Program 'wsl.exe' "-d $distro $as --cd `"$work`" -e sh ./m6.sh $arguments" $seconds
  Add-Run "m6.sh $arguments" $run
  $run
}
function Invoke-Launcher([string]$label, [string]$answer, [string]$stop, [string]$action) {
  # drive.py knows the English questions.
  $env:KAOIRO_LANG = 'en'
  $env:WSLENV = 'KAOIRO_LANG/u'
  $run = Invoke-Program 'wsl.exe' ("-d $distro --cd `"$trial`" -e python3 " +
    "$(Get-Inside $work)/drive.py `"$answer`" `"$stop`" $action") 700
  foreach ($name in 'KAOIRO_LANG', 'WSLENV') { [Environment]::SetEnvironmentVariable($name, $null) }
  Add-Run "起動役 ${action}: $label" $run
  $run
}
function Ask([string]$text) {
  $answer = ''
  while ($answer -notmatch '^[yn]') { $answer = Read-Host "  [確認] $text  (y / n。気づいたことは後ろに書けます)" }
  Add-Result "目での確認: $text`r`n  答え: $answer"
}
function Wait-You([string]$text) {
  [void](Read-Host "  [お願い] $text  済んだら Enter")
}
function Show-Health([string]$label) {
  $answer = 'つながらない'
  try {
    $answer = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 http://127.0.0.1:4000/api/health).StatusCode
  } catch { $answer = "つながらない ($($_.Exception.GetType().Name))" }
  Write-Host "  ${label}: 127.0.0.1:4000 = $answer"
  Add-Result "${label}: health=$answer"
}
function Show-Listen {
  $rows = @(Get-NetTCPConnection -State Listen -LocalPort 4000 -ErrorAction SilentlyContinue |
      ForEach-Object { $_.LocalAddress } | Sort-Object -Unique)
  Add-Result "4000 番で待っているアドレス: $($rows -join ', ')"
  $own = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object {
      $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' })
  $number = 0
  foreach ($address in $own) {
    $number++
    $client = New-Object System.Net.Sockets.TcpClient
    $open = $false
    try { $open = $client.ConnectAsync($address.IPAddress, 4000).Wait(3000) } catch { $open = $false }
    $client.Close()
    Add-Result "この機械の別のアドレス $number から開く: $open"
  }
  Write-Host "  待っているアドレス: $($rows -join ', ')、別のアドレス $number 個も試しました"
}
function Wait-Docker {
  for ($i = 0; $i -lt 60; $i++) {
    $run = Invoke-Program 'wsl.exe' "-d $distro -e docker version --format {{.Server.Version}}" 30
    if ($run.Code -eq 0) { return }
    Start-Sleep -Seconds 3
  }
  Stop-Here 'Docker が動き始めません。'
}
function Test-Folder([string]$label, [string]$inside, [string]$windows) {
  $info = New-Object System.Diagnostics.ProcessStartInfo 'wsl.exe',
    "-d $distro --cd `"$work`" -e sh ./m6.sh watch `"$trialInside`" `"$inside`""
  $info.UseShellExecute = $false
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $process = [System.Diagnostics.Process]::Start($info)
  $text = $process.StandardOutput.ReadToEndAsync()
  $problem = $process.StandardError.ReadToEndAsync()
  $seen = $false
  for ($i = 0; $i -lt 50 -and -not $seen; $i++) {
    Start-Sleep -Milliseconds 500
    $seen = [System.IO.File]::Exists("$windows\ready")
  }
  if ($seen) {
    Start-Sleep -Seconds 2
    [System.IO.File]::WriteAllText("$windows\windows", 'from Windows')
  }
  if (-not $process.WaitForExit(60000)) { $process.Kill() }
  Add-Result ("-- ${label}: container が書いた file が Windows から見える: $seen`r`n" +
    "Windows が書いた file の通知: $($text.Result.Trim()) $($problem.Result.Trim())")
  Write-Host "  ${label}: $($text.Result.Trim())"
  foreach ($name in 'ready', 'windows') { [System.IO.File]::Delete("$windows\$name") }
  [void](Invoke-Part "owner `"$trialInside`" `"$inside`"")
}
function Test-Start([string]$label) {
  # The launcher without a terminal: it only shows why it stops.
  $run = Invoke-Program 'cmd.exe' "/c `"`"$entry`" < NUL`"" 120
  Add-Run $label $run
  Write-Host "  出た文: $($run.Text)"
}

# Only for the rehearsal on a throwaway runner: Docker Engine stands in for
# Docker Desktop, and nobody is there to answer.
$user = $env:USERNAME
function Confirm-User { Write-Host 'rehearsal: any user' }
function Confirm-Go { Write-Host 'rehearsal: y'; $script:changed = $true }
function Ask([string]$text) {
  Start-Sleep -Seconds 20
  Add-Result "rehearsal, not asked: $text"
}
function Wait-You([string]$text) {
  Write-Host "  rehearsal: $text"
  $action = ''
  if ($text -match 'Quit Docker Desktop') { $action = 'stop' }
  if ($text -match 'Engine running') { $action = 'start' }
  if ($action) {
    $run = Invoke-Program 'wsl.exe' "-d $distro -u root -e systemctl $action docker.socket docker.service" 90
    Write-Host "  rehearsal: $action Docker exit=$($run.Code) $($run.Text)"
  }
  if ($text -match '右上の x') {
    $windows = @(Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object {
        "$($_.CommandLine)" -like '*kaoiro-trial-windows.cmd*' })
    Write-Host "  rehearsal: $($windows.Count) window"
    foreach ($window in $windows) { & taskkill.exe /PID $window.ProcessId /T /F }
  }
}
Confirm-User
if (@(Get-Distros) -notcontains $distro) { Stop-Here "$distro がありません。先に m6-setup.ps1 を動かしてください。" }
$engine = Invoke-Program 'wsl.exe' "-d $distro -e docker version --format {{.Server.Version}}" 60
if ($engine.Code -ne 0) {
  Stop-Here "$distro から Docker を使えません。Docker Desktop が動いていて、WSL integration で $distro が入っているかを見てください。`n$($engine.Text)"
}
Write-Host @"
Docker Desktop でお試し版を動かす試験です ($user の中だけ)。
すること
  - お試し版の file を $trial に置き、始めて、止めて、最後に消す
  - 途中で、Docker Desktop の設定を 2 回変えてもらう (手順は画面に出ます。最後に元へ戻します)
  - この利用者の WSL を 1 回だけ止めて、network の設定を試す
しないこと: AI の会社へのサインイン (作り物の鍵を使うので、エージェントは返事をしません)
残る物: 結果の file だけ
  $result
時間の目安: 30〜40 分
途中でやめても、m6-setup.ps1 に -Remove を付けて動かせば、元に戻せます。
"@
Confirm-Go
[void][System.IO.Directory]::CreateDirectory($work)
[void][System.IO.Directory]::CreateDirectory((Split-Path -Parent $result))
$files = @{
  'm6.sh' = @'
IyEvYmluL3NoCiMgVGhlIHBhcnRzIG9mIHRoZSBEb2NrZXIgRGVza3RvcCB0ZXN0IHRoYXQgcnVuIGluIHRoZSBkaXN0cmlidXRp
b24uCnNldCAtZXUKdj0yMDI2LjEyLjE4LjEKd29yaz0kKHB3ZCkKaW1hZ2UoKSB7IHNlZCAtbiAicy9eS0FPSVJPX1JVTk5FUl9J
TUFHRT0nXCguKlwpJ1wkL1wxL3AiICIkMS9rYW9pcm8tdHJpYWwiOyB9CmNhc2UgJDEgaW4KICB1c2VyKQogICAgaWQgdGVzdGVy
ID4vZGV2L251bGwgMj4mMSB8fCB1c2VyYWRkIC1tIC11IDEwMDAgLXMgL2Jpbi9iYXNoIHRlc3RlcgogICAgZ3JlcCAtcSAnXmRl
ZmF1bHQ9dGVzdGVyJCcgL2V0Yy93c2wuY29uZiAyPi9kZXYvbnVsbCB8fAogICAgICBwcmludGYgJ1xuW3VzZXJdXG5kZWZhdWx0
PXRlc3RlclxuJyA+PiAvZXRjL3dzbC5jb25mCiAgICBjYXQgL2V0Yy93c2wuY29uZiA7OwogIGJ1bmRsZSkKICAgICMgVGhlIGxh
dW5jaGVyIHVuZGVyIHRlc3QsIHdpdGggdGhlIGltYWdlcyBvZiB0aGUgcHVibGlzaGVkIHZlcnNpb24uCiAgICBvbGQ9JChta3Rl
bXAgLWQpCiAgICBjZCAiJG9sZCIKICAgIGN1cmwgLWZzU0xPICJodHRwczovL2dpdGh1Yi5jb20vc2FrdXJhaXl1dGEva2FvaXJv
L3JlbGVhc2VzL2Rvd25sb2FkL3RyaWFsLXYkdi9rYW9pcm8tdHJpYWwtJHYudGFyLmd6IgogICAgZWNobyAiNjI5NGQ1YjEyNjky
YjZiMjE1MTkzYjlkODhlMjVlMTM4MjEyZTRkOGNjNWZiOTYwM2JjODA2NzhlOWZkYTQ2MiAga2FvaXJvLXRyaWFsLSR2LnRhci5n
eiIgfAogICAgICBzaGEyNTZzdW0gLWMgLS1zdHJpY3QgLQogICAgdGFyIC14emYgImthb2lyby10cmlhbC0kdi50YXIuZ3oiCiAg
ICB2YWx1ZSgpIHsgc2VkIC1uICJzL14kMT0nXCguKlwpJ1wkL1wxL3AiIGthb2lyby10cmlhbDsgfQogICAgbWtkaXIgLXAgIiQy
IgogICAgc2VkIC1lICJzfEBUUklBTF9WRVJTSU9OQHwkdnwiIFwKICAgICAgLWUgInN8QFRSSUFMX1NFUlZFUl9JTUFHRUB8JCh2
YWx1ZSBLQU9JUk9fU0VSVkVSX0lNQUdFKXwiIFwKICAgICAgLWUgInN8QFRSSUFMX1JVTk5FUl9JTUFHRUB8JCh2YWx1ZSBLQU9J
Uk9fUlVOTkVSX0lNQUdFKXwiIFwKICAgICAgIiR3b3JrL2thb2lyby10cmlhbCIgPiAiJDIva2FvaXJvLXRyaWFsIgogICAgISBn
cmVwIC1xICdAVFJJQUxfJyAiJDIva2FvaXJvLXRyaWFsIgogICAgY3AgIiR3b3JrL2thb2lyby10cmlhbC13aW5kb3dzLmNtZCIg
IiQyLyIKICAgICMgQSBtYWRlLXVwIGtleSBhbmQgYW4gYWRkcmVzcyB0aGF0IGFuc3dlcnMgbm90aGluZyBzdGFuZCBpbiBmb3Ig
YQogICAgIyBzaWduLWluLCBzbyB0aGF0IHRoZSBzZXR1cCBlbmRzIHdpdGhvdXQgYW4gYWNjb3VudC4KICAgIGF3ayAneyBwcmlu
dCB9IC9eICAgICAgS0FPSVJPX1RSSUFMX0hPU1RfRk9MREVSOi8gewogICAgICBwcmludCAiICAgICAgQU5USFJPUElDX0FQSV9L
RVk6IG1hZGUtdXAtbm90LWEtc2VjcmV0IgogICAgICBwcmludCAiICAgICAgQU5USFJPUElDX0JBU0VfVVJMOiBodHRwOi8vMTI3
LjAuMC4xOjkiCiAgICAgIHByaW50ICIgICAgICBDTEFVREVfQ09ERV9ESVNBQkxFX05PTkVTU0VOVElBTF9UUkFGRklDOiBcIjFc
IiIgfScgXAogICAgICAiJHdvcmsvY29tcG9zZS55YW1sIiA+ICIkMi9jb21wb3NlLnlhbWwiCiAgICB0ZXN0ICIkKGdyZXAgLWMg
bWFkZS11cC1ub3QtYS1zZWNyZXQgIiQyL2NvbXBvc2UueWFtbCIpIiAtZXEgMgogICAgY2QgIiR3b3JrIiAmJiBzaGEyNTZzdW0g
a2FvaXJvLXRyaWFsIGNvbXBvc2UueWFtbCBrYW9pcm8tdHJpYWwtd2luZG93cy5jbWQgOzsKICBzaGltKQogICAgIyBUaGUgcHVi
bGlzaGVkIHJ1bm5lciBpbWFnZSBoYXMgbm8gImVuZ2luZXMiIHN0ZXAgeWV0LiBTa2lwIG9ubHkgdGhhdC4KICAgIGNhdCA+IC91
c3IvbG9jYWwvYmluL2RvY2tlciA8PCdTSElNJwojIS9iaW4vc2gKZm9yIGxhc3Q7IGRvIDo7IGRvbmUKWyAiJGxhc3QiICE9IGVu
Z2luZXMgXSB8fCBleGl0IDAKZXhlYyAvdXNyL2Jpbi9kb2NrZXIgIiRAIgpTSElNCiAgICBjaG1vZCA3NTUgL3Vzci9sb2NhbC9i
aW4vZG9ja2VyIDs7CiAgdW5zaGltKSBybSAtZiAvdXNyL2xvY2FsL2Jpbi9kb2NrZXI7IGxzIC1sIC91c3IvbG9jYWwvYmluIDs7
CiAgZW5naW5lKQogICAgZG9ja2VyIGNvbnRleHQgaW5zcGVjdCAtLWZvcm1hdCAne3suTmFtZX19IHt7LkVuZHBvaW50cy5kb2Nr
ZXIuSG9zdH19JwogICAgZG9ja2VyIHZlcnNpb24gLS1mb3JtYXQgJ2VuZ2luZSB7ey5TZXJ2ZXIuVmVyc2lvbn19IGNsaWVudCB7
ey5DbGllbnQuVmVyc2lvbn19JwogICAgZG9ja2VyIGluZm8gLS1mb3JtYXQgJ3N0b3JlIHt7LkRyaXZlcn19LCB7ey5PcGVyYXRp
bmdTeXN0ZW19fScKICAgIGRvY2tlciBjb21wb3NlIHZlcnNpb24KICAgIGxzIC1sTCAvdXNyL2Jpbi9kb2NrZXIgL3Zhci9ydW4v
ZG9ja2VyLnNvY2sgOzsKICB3YXRjaCkKICAgICMgRG9lcyBhIHByb2dyYW0gaW4gYSBjb250YWluZXIgbm90aWNlIGEgZmlsZSB0
aGF0IFdpbmRvd3Mgd3JpdGVzPwogICAgZG9ja2VyIHJ1biAtLXJtIC12ICIkMzovdyIgLS1lbnRyeXBvaW50IG5vZGUgIiQoaW1h
Z2UgIiQyIikiIC1lICcKICAgICAgY29uc3QgZnMgPSByZXF1aXJlKCJmcyIpLCBzdGFydCA9IERhdGUubm93KCk7CiAgICAgIGZz
LndyaXRlRmlsZVN5bmMoIi93L3JlYWR5IiwgIiIpOwogICAgICBjb25zdCBlbmQgPSB0ZXh0ID0+IHsgY29uc29sZS5sb2codGV4
dCArIChmcy5leGlzdHNTeW5jKCIvdy93aW5kb3dzIikgPwogICAgICAgICIsIHRoZSBmaWxlIGlzIHRoZXJlIiA6ICIsIG5vIGZp
bGUiKSk7IHByb2Nlc3MuZXhpdCgwKTsgfTsKICAgICAgZnMud2F0Y2goIi93IiwgKGtpbmQsIG5hbWUpID0+IHsgaWYgKG5hbWUg
PT09ICJ3aW5kb3dzIikKICAgICAgICBlbmQoIm5vdGljZWQgYWZ0ZXIgIiArIChEYXRlLm5vdygpIC0gc3RhcnQpICsgIiBtcyIp
OyB9KTsKICAgICAgc2V0VGltZW91dCgoKSA9PiBlbmQoIm5vdCBub3RpY2VkIGluIDIwIHMiKSwgMjAwMDApOycgOzsKICBvd25l
cikKICAgIGRvY2tlciBydW4gLS1ybSAtdSAxMDAwOjEwMDAgLXYgIiQzOi93IiAtLWVudHJ5cG9pbnQgc2ggIiQoaW1hZ2UgIiQy
IikiIFwKICAgICAgLWMgJ2VjaG8gZnJvbS1jb250YWluZXIgPiAvdy9jb250YWluZXInCiAgICBzdGF0IC1jICcldTolZyAlYSAl
bicgIiQzL2NvbnRhaW5lciIKICAgIHJtICIkMy9jb250YWluZXIiIDs7CiAgbGVmdCkKICAgIGRvY2tlciBwcyAtYSAtLWZvcm1h
dCAnY29udGFpbmVyIHt7Lk5hbWVzfX0nCiAgICBkb2NrZXIgdm9sdW1lIGxzIC0tZm9ybWF0ICd2b2x1bWUge3suTmFtZX19Jwog
ICAgZG9ja2VyIG5ldHdvcmsgbHMgLS1mb3JtYXQgJ25ldHdvcmsge3suTmFtZX19JyB8IGdyZXAga2FvaXJvIHx8IDoKICAgIGRv
Y2tlciBpbWFnZSBscyAtYSAtLWZvcm1hdCAnaW1hZ2Uge3suUmVwb3NpdG9yeX19JyB8IGdyZXAga2FvaXJvIHx8IDoKICAgIGxz
IC1BIH4vLmthb2lyby10cmlhbAogICAgZWNobyAnZW5kIG9mIHRoZSBsaXN0JyA7Owplc2FjCg==
'@
  'drive.py' = @'
IiIiUnVuIHRoZSBsYXVuY2hlciBvbiBhIHRlcm1pbmFsIGFuZCBhbnN3ZXIgaXRzIHF1ZXN0aW9ucy4KCnVzYWdlOiBkcml2ZS5w
eSA8Zm9sZGVyIGFuc3dlcj4gPHRleHQgdG8gc3RvcCBhdCwgb3IgLT4gW2xhdW5jaGVyIGFyZ3VtZW50XSIiIgppbXBvcnQgb3MK
aW1wb3J0IHB0eQppbXBvcnQgcmUKaW1wb3J0IHNlbGVjdAppbXBvcnQgc2lnbmFsCmltcG9ydCBzeXMKaW1wb3J0IHRpbWUKCmZv
bGRlciwgc3RvcCwgKmFyZ3VtZW50cyA9IHN5cy5hcmd2WzE6XQpwaWQsIGZkID0gcHR5LmZvcmsoKQppZiBwaWQgPT0gMDoKICAg
IG9zLmV4ZWN2cCgic2giLCBbInNoIiwgIi4va2FvaXJvLXRyaWFsIiwgKmFyZ3VtZW50c10pClJVTEVTID0gWyhyIlNoYXJlZCBm
b2xkZXIgXFtbXlxdXSpcXTogIiwgZm9sZGVyKSwgKHIiVXNlIENvZGV4XD8gXFtZL25cXSAiLCAibiIpLAogICAgICAgICAociJz
aWduLWluIG5vd1w/IFxbWS9uXF0gIiwgIm4iKSwgKHInVHlwZSAicmVtb3ZlIiB0byBjb250aW51ZTogJywgInJlbW92ZSIpLAog
ICAgICAgICAociJcW3kvTlxdICIsICJ5IiksIChyIlxbWS9uXF0gIiwgInkiKV0Kc2Vlbiwgc2hvd24sIHN0YXJ0ID0gIiIsICIi
LCB0aW1lLnRpbWUoKQp3aGlsZSB0aW1lLnRpbWUoKSAtIHN0YXJ0IDwgNDIwOgogICAgaWYgbm90IHNlbGVjdC5zZWxlY3QoW2Zk
XSwgW10sIFtdLCAxKVswXToKICAgICAgICBjb250aW51ZQogICAgdHJ5OgogICAgICAgIGRhdGEgPSBvcy5yZWFkKGZkLCA2NTUz
NikKICAgIGV4Y2VwdCBPU0Vycm9yOgogICAgICAgIGJyZWFrCiAgICBpZiBub3QgZGF0YToKICAgICAgICBicmVhawogICAgc2Vl
biArPSBkYXRhLmRlY29kZShlcnJvcnM9InJlcGxhY2UiKQogICAgc2hvd24gKz0gZGF0YS5kZWNvZGUoZXJyb3JzPSJyZXBsYWNl
IikKICAgIGlmIHN0b3AgIT0gIi0iIGFuZCBzdG9wIGluIHNob3duOgogICAgICAgIG9zLmtpbGwocGlkLCBzaWduYWwuU0lHSU5U
KQogICAgICAgIHN0b3AgPSAiLSIKICAgICAgICBSVUxFUy5jbGVhcigpCiAgICAgICAgcHJpbnQoInN0b3BwZWQgYXQgdGhlIHRl
eHQiKQogICAgICAgIGNvbnRpbnVlCiAgICBmb3VuZCA9IFsobS5zdGFydCgpLCBtLCBhbnN3ZXIpIGZvciBydWxlLCBhbnN3ZXIg
aW4gUlVMRVMKICAgICAgICAgICAgIGlmIChtIDo9IHJlLnNlYXJjaChydWxlLCBzZWVuKSldCiAgICBpZiBmb3VuZDoKICAgICAg
ICBfLCBtYXRjaCwgYW5zd2VyID0gbWluKGZvdW5kLCBrZXk9bGFtYmRhIGl0ZW06IGl0ZW1bMF0pCiAgICAgICAgcXVlc3Rpb24g
PSBzZWVuWzptYXRjaC5lbmQoKV0uc3BsaXRsaW5lcygpWy0xXQogICAgICAgIHByaW50KGYiYXNrZWQ6IHtxdWVzdGlvblstNzA6
XSFyfSBhbnN3ZXJlZDoge2Fuc3dlciFyfSIsIGZsdXNoPVRydWUpCiAgICAgICAgc2VlbiA9IHNlZW5bbWF0Y2guZW5kKCk6XQog
ICAgICAgIG9zLndyaXRlKGZkLCBhbnN3ZXIuZW5jb2RlKCkgKyBiIlxuIikKZWxzZToKICAgIHByaW50KCJ0b29rIHRvbyBsb25n
LCBlbmRlZCBoZXJlIikKICAgIG9zLmtpbGwocGlkLCBzaWduYWwuU0lHVEVSTSkKc3RhdHVzID0gb3Mud2FpdHN0YXR1c190b19l
eGl0Y29kZShvcy53YWl0cGlkKHBpZCwgMClbMV0pCnNob3duID0gcmUuc3ViKHIiXHgxYlxbWzAtOTs/XSpbQS1aYS16XSIsICIi
LCBzaG93bikucmVwbGFjZSgiXHIiLCAiIikKc2hvd24gPSByZS5zdWIociJsYXVuY2hfdGlja2V0PVtcdy1dKyIsICJsYXVuY2hf
dGlja2V0PTxoaWRkZW4+Iiwgc2hvd24pCnByaW50KGYiZXhpdD17c3RhdHVzfSBhZnRlciB7dGltZS50aW1lKCkgLSBzdGFydDou
MWZ9IHMsIGxhc3QgbGluZXM6IikKcHJpbnQoIlxuIi5qb2luKCIgIHwgIiArIGxpbmUgZm9yIGxpbmUgaW4gc2hvd24uc3RyaXAo
KS5zcGxpdGxpbmVzKClbLTQ6XSkpCg==
'@
  'kaoiro-trial' = @'
IyEvYmluL3NoCiMgVGhlIHRyaWFsIHB1Ymxpc2hlciBzdWJzdGl0dXRlcyB0aGVzZSB0aHJlZSBmaWVsZHMgaW4gdGhlIHJlbGVh
c2UgY29weS4Kc2V0ICt4CnNldCAtZXUKcmVsZWFzZT0nQFRSSUFMX1ZFUlNJT05AJwpLQU9JUk9fU0VSVkVSX0lNQUdFPSdAVFJJ
QUxfU0VSVkVSX0lNQUdFQCcKS0FPSVJPX1JVTk5FUl9JTUFHRT0nQFRSSUFMX1JVTk5FUl9JTUFHRUAnCnByb2plY3Q9a2FvaXJv
LXRyaWFsCmxhYmVsPW9yZy5rYW9pcm8uc3RhbmRhbG9uZQp1bWFzayAwNzcKIyBDaG9vc2UgdGhlIGxhbmd1YWdlIGJlZm9yZSBM
Q19BTEw9QyBoaWRlcyB0aGUgdXNlcidzIGxvY2FsZS4KbGFuZz1lbgpjYXNlICR7S0FPSVJPX0xBTkctfSBpbgogIGphKikgbGFu
Zz1qYSA7OwogID8qKSA7OwogICopCiAgICBmb3IgbG9jYWxlIGluICIke0xDX0FMTC19IiAiJHtMQ19NRVNTQUdFUy19IiAiJHtM
QU5HLX0iOyBkbwogICAgICBbIC1uICIkbG9jYWxlIiBdIHx8IGNvbnRpbnVlCiAgICAgIGNhc2UgJGxvY2FsZSBpbiBqYSopIGxh
bmc9amEgOzsgZXNhYwogICAgICBicmVhawogICAgZG9uZSA7Owplc2FjCmV4cG9ydCBMQ19BTEw9QwoKIyBNZXNzYWdlIGNhdGFs
b2dzLiBWYWx1ZXMgYXJlIHByaW50ZWQgYXMgYnl0ZXMsIHNvIFVURi04IHRleHQgc3Vydml2ZXMKIyBMQ19BTEw9Qy4gT25seSB0
aGUga2V5cyBwYXNzZWQgdG8gbXNnZiBhcmUgcHJpbnRmIGZvcm1hdHMsIGFuZCB0aGVpciBvbmUKIyBjb252ZXJzaW9uIGlzICVz
OyBldmVyeSBvdGhlciB2YWx1ZSBpcyBwcmludGVkIGFzIGEgJXMgYXJndW1lbnQuIEEgdmFsdWUKIyBuZXZlciBjb250YWlucyBh
IGJhY2tzbGFzaC4gVGhlIGxhdW5jaGVyIHRlc3QgY2hlY2tzIHRoZXNlIHJ1bGVzLgptc2dfZW4oKSB7CiAgY2FzZSAkMSBpbgog
ICAgbG9ja19idXN5KSBwcmludGYgJyVzJyAnQW5vdGhlciB0cmlhbCBvcGVyYXRpb24gbWF5IGJlIGFjdGl2ZS4gV2FpdCBhbmQg
cmV0cnkuJyA7OwogICAgbG9ja19wZXJzaXN0KSBwcmludGYgJyVzJyAnSWYgaXQgcGVyc2lzdHMgYWZ0ZXIgYWxsIHRyaWFsIGxh
dW5jaGVycyBoYXZlIHN0b3BwZWQsIHJlbW92ZSAlcy4nIDs7CiAgICB1c2FnZSkgcHJpbnRmICclcycgJ1VzYWdlOiBzaCBrYW9p
cm8tdHJpYWwgW3NldHVwfHN0b3B8cmVtb3ZlXScgOzsKICAgIHJlbGVhc2VfYnVuZGxlKSBwcmludGYgJyVzJyAnVXNlIGEgc3Rh
bmRhbG9uZSB0cmlhbCByZWxlYXNlIGJ1bmRsZS4nIDs7CiAgICBpbWFnZV9uYW1lcykgcHJpbnRmICclcycgJ1RyaWFsIGltYWdl
IG5hbWVzIG11c3QgZGlmZmVyLicgOzsKICAgIGtlZXBfY29tcG9zZSkgcHJpbnRmICclcycgJ0tlZXAgY29tcG9zZS55YW1sIGJl
c2lkZSBrYW9pcm8tdHJpYWwuJyA7OwogICAgc3RhdGVfc3ltbGluaykgcHJpbnRmICclcycgJ1RoZSB0cmlhbCBzdGF0ZSBkaXJl
Y3RvcnkgaXMgYSBzeW1ib2xpYyBsaW5rLicgOzsKICAgIHN0YXRlX293bmVyKSBwcmludGYgJyVzJyAnVGhlIHRyaWFsIHN0YXRl
IGRpcmVjdG9yeSBtdXN0IGJlbG9uZyB0byB5b3VyIHVzZXIuJyA7OwogICAgaW50ZXJydXB0ZWQpIHByaW50ZiAnJXMnICdUcmlh
bCBpbnRlcnJ1cHRlZC4gUnVuIHRoZSBzYW1lIGNvbW1hbmQgdG8gcmV0cnkuJyA7OwogICAgcmVjbGFpbV9jaGVjaykgcHJpbnRm
ICclcycgJ0NoZWNrIHRoYXQgYWxsIHRyaWFsIGxhdW5jaGVycyBoYXZlIHN0b3BwZWQuJyA7OwogICAgbG9ja19yZWNsYWltKSBw
cmludGYgJyVzJyAnSWYgcmVjb3Zlcnkgd2FzIGFiYW5kb25lZCwgcmVtb3ZlICVzIGFuZCByZXRyeS4nIDs7CiAgICBkb2NrZXJf
Y29uZmlnKSBwcmludGYgJyVzJyAnU2V0IERPQ0tFUl9DT05GSUcgdG8gYW4gYWJzb2x1dGUgZGlyZWN0b3J5IHBhdGguJyA7Owog
ICAgZG9ja2VyX2VuZHBvaW50KSBwcmludGYgJyVzJyAnQ2Fubm90IGRldGVybWluZSB0aGUgRG9ja2VyIGVuZHBvaW50LicgOzsK
ICAgIGRvY2tlcl9sb2NhbCkgcHJpbnRmICclcycgJ1RoaXMgdHJpYWwgbmVlZHMgRG9ja2VyIG9uIHRoaXMgY29tcHV0ZXIuJyA7
OwogICAgZG9ja2VyX3VucmVhY2hhYmxlKSBwcmludGYgJyVzJyAnQ2Fubm90IHJlYWNoIERvY2tlci4gU3RhcnQgRG9ja2VyIGFu
ZCByZXRyeS4nIDs7CiAgICBkb2NrZXJfdmVyc2lvbikgcHJpbnRmICclcycgJ0Nhbm5vdCBkZXRlcm1pbmUgYSBzdXBwb3J0ZWQg
RG9ja2VyIEVuZ2luZSB2ZXJzaW9uLicgOzsKICAgIGRvY2tlcl8yOCkgcHJpbnRmICclcycgJ0RvY2tlciBFbmdpbmUgMjguMC4w
IG9yIGxhdGVyIGlzIHJlcXVpcmVkLicgOzsKICAgIGNvbXBvc2VfcmVxdWlyZWQpIHByaW50ZiAnJXMnICdEb2NrZXIgQ29tcG9z
ZSBpcyByZXF1aXJlZC4nIDs7CiAgICBjb21wb3NlX3dhaXQpIHByaW50ZiAnJXMnICdVcGRhdGUgRG9ja2VyIENvbXBvc2UgdG8g
YSB2ZXJzaW9uIHRoYXQgc3VwcG9ydHMgdXAgLS13YWl0LicgOzsKICAgIG5vbl9yb290KSBwcmludGYgJyVzJyAnUnVuIHRoZSB0
cmlhbCBhcyB5b3VyIG93biBub24tcm9vdCB1c2VyLicgOzsKICAgIGRvY2tlcl9mYWlsZWQpIHByaW50ZiAnJXMnICdEb2NrZXIg
b3BlcmF0aW9uIGZhaWxlZC4gQ2hlY2sgRG9ja2VyIGFuZCByZXRyeS4nIDs7CiAgICBmb3JlaWduX3Jlc291cmNlKSBwcmludGYg
JyVzJyAnQW4gZXhpc3RpbmcgQ29tcG9zZSByZXNvdXJjZSBpcyBvdXRzaWRlIHRoaXMgdHJpYWwuJyA7OwogICAgZm9yZWlnbl92
b2x1bWUpIHByaW50ZiAnJXMnICdBbiBleGlzdGluZyBDb21wb3NlIHZvbHVtZSBpcyBvdXRzaWRlIHRoaXMgdHJpYWwuJyA7Owog
ICAgZm9yZWlnbl9uZXR3b3JrKSBwcmludGYgJyVzJyAnQW4gZXhpc3RpbmcgbmV0d29yayBpcyBvdXRzaWRlIHRoaXMgdHJpYWwu
JyA7OwogICAgcmVtb3ZlX3dhcm5pbmcpIHByaW50ZiAnJXMnICdSZW1vdmluZyB0aGVzZSByZXNvdXJjZXMgYWxzbyBkZWxldGVz
IHNhdmVkIHNpZ24taW5zLicgOzsKICAgIHJlbW92ZV9jb25maXJtKSBwcmludGYgJyVzJyAnVHlwZSAicmVtb3ZlIiB0byBjb250
aW51ZTonIDs7CiAgICBsZWZ0b3ZlcnMpIHByaW50ZiAnJXMnICdTb21lIHRyaWFsIHJlc291cmNlcyByZW1haW4uIFJldmlldyB0
aGUgbGlzdCBhbmQgcmV0cnkgcmVtb3ZlLicgOzsKICAgIHByaXZhdGVfcGF0aF91bnJlc29sdmVkKSBwcmludGYgJyVzJyAnQ2Fu
bm90IHJlc29sdmUgYSBwcml2YXRlIHBhdGggZm9yIHRoZSBzaGFyZWQgZm9sZGVyIGNoZWNrLicgOzsKICAgIHNhdmVkX2ZvbGRl
cl91bm9wZW5hYmxlKSBwcmludGYgJyVzJyAnQ2Fubm90IG9wZW4gdGhlIHNhdmVkIHNoYXJlZCBmb2xkZXIuIFJ1biBzZXR1cCB0
byBjaG9vc2UgaXQgYWdhaW4uJyA7OwogICAgc2F2ZWRfZm9sZGVyX21vdmVkKSBwcmludGYgJyVzJyAnVGhlIHNhdmVkIHNoYXJl
ZCBmb2xkZXIgbm93IHBvaW50cyBlbHNld2hlcmUuIFJ1biBzZXR1cCB0byBjaG9vc2UgYWdhaW4uJyA7OwogICAgc2F2ZWRfZm9s
ZGVyX3ByaXZhdGUpIHByaW50ZiAnJXMnICdUaGUgc2F2ZWQgZm9sZGVyIG92ZXJsYXBzIGEgcHJpdmF0ZSBwYXRoLiBSdW4gc2V0
dXAgdG8gY2hvb3NlIGFub3RoZXIuJyA7OwogICAgZm9sZGVyX3Rlcm1pbmFsKSBwcmludGYgJyVzJyAnQ2hvb3NlIHRoZSBzaGFy
ZWQgZm9sZGVyIGZyb20gYSB0ZXJtaW5hbC4nIDs7CiAgICBzaGFyZWRfZm9sZGVyX3Byb21wdCkgcHJpbnRmICclcycgJ1NoYXJl
ZCBmb2xkZXIgWyVzXTogJyA7OwogICAgZm9sZGVyX2NvbnRyb2xfY2hhcikgcHJpbnRmICclcycgJ1RoZSBzaGFyZWQgZm9sZGVy
IG5hbWUgY29udGFpbnMgYSBjb250cm9sIGNoYXJhY3Rlci4nIDs7CiAgICBmb2xkZXJfbWlzc2luZykgcHJpbnRmICclcycgJ0No
b29zZSBhbiBleGlzdGluZyBzaGFyZWQgZm9sZGVyLicgOzsKICAgIGZvbGRlcl9wcml2YXRlKSBwcmludGYgJyVzJyAnQ2hvb3Nl
IGEgZGVkaWNhdGVkIGZvbGRlciBvdXRzaWRlIHRoZSB0cmlhbCBhbmQgcHJpdmF0ZSBzZXR0aW5ncy4nIDs7CiAgICBmb2xkZXJf
b3duZXIpIHByaW50ZiAnJXMnICdDaG9vc2UgYSBzaGFyZWQgZm9sZGVyIG93bmVkIGFuZCB3cml0YWJsZSBieSB5b3VyIHVzZXIu
JyA7OwogICAgZm9sZGVyX2luc3BlY3QpIHByaW50ZiAnJXMnICdDYW5ub3QgaW5zcGVjdCB0aGUgc2hhcmVkIGZvbGRlci4nIDs7
CiAgICBmb2xkZXJfYWdlbnRzX3dhcm5pbmcpIHByaW50ZiAnJXMnICdBZ2VudHMgY2FuIHJlYWQgYW5kIGNoYW5nZSBmaWxlcyBp
biB0aGlzIGZvbGRlci4nIDs7CiAgICBmb2xkZXJfc2V0dGluZ3Nfd2FybmluZykgcHJpbnRmICclcycgJ1NldHRpbmdzIGluIC5j
bGF1ZGUvLCAuY29kZXgvIG9yIC5tY3AuanNvbiBjYW4gcnVuIGNvbW1hbmRzIHdpdGhvdXQgY29uZmlybWF0aW9uIHdoZW4gYW4g
YWdlbnQgb3BlbnMgdGhlIGZvbGRlci4nIDs7CiAgICBmb2xkZXJfY29uZmlybSkgcHJpbnRmICclcycgJ1VzZSB0aGlzIGZvbGRl
cj8gW3kvTl0nIDs7CiAgICB2ZXJzaW9uX3Rlcm1pbmFsKSBwcmludGYgJyVzJyAnQ29uZmlybSB0aGUgdmVyc2lvbiBjaGFuZ2Ug
ZnJvbSBhIHRlcm1pbmFsLicgOzsKICAgIHZlcnNpb25fY2hhbmdlKSBwcmludGYgJyVzJyAnU3RhcnQgJXMgb3ZlciAlcz8nIDs7
CiAgICB1bmtub3duX3ZlcnNpb24pIHByaW50ZiAnJXMnICdhbiB1bmtub3duIHZlcnNpb24nIDs7CiAgICB2ZXJzaW9uX29sZGVy
KSBwcmludGYgJyVzJyAnT2xkZXIgdmVyc2lvbnMgbWF5IG5vdCBvcGVuIG5ld2VyIGRhdGEuJyA7OwogICAgdmVyc2lvbl9jb25m
aXJtKSBwcmludGYgJyVzJyAnQ29udGludWU/IFt5L05dJyA7OwogICAgY2FjaGVfZm9yZWlnbikgcHJpbnRmICclcycgJ1RoZSBl
bmdpbmUgY2FjaGUgaXMgb3V0c2lkZSB0aGlzIHRyaWFsLicgOzsKICAgIGZvbGRlcl9wcm9iZSkgcHJpbnRmICclcycgJ0Nob29z
ZSBhIGZvbGRlciB3cml0YWJsZSBieSB5b3VyIHVzZXIgYW5kIERvY2tlci4nIDs7CiAgICBzZXR1cF9zdGF0ZSkgcHJpbnRmICcl
cycgJ1NldHVwIHN0YXRlIHVuYXZhaWxhYmxlLiBDaGVjayB0aGUgc2V0dXAgZGlhZ25vc3RpYy4nIDs7CiAgICBzZXJ2ZXJfc3Rh
cnQpIHByaW50ZiAnJXMnICdTZXJ2ZXIgc3RhcnQgZmFpbGVkLiBGcmVlIHBvcnQgNDAwMCBpZiBpdCBpcyBpbiB1c2UuJyA7Owog
ICAgcG9ydF92ZXJpZnkpIHByaW50ZiAnJXMnICdDYW5ub3QgdmVyaWZ5IHRoZSB0cmlhbCBwb3J0LiBSZXRyeSB0aGUgbGF1bmNo
LicgOzsKICAgIHNldHVwX3Rlcm1pbmFsKSBwcmludGYgJyVzJyAnUnVuIHNldHVwIGZyb20gYSB0ZXJtaW5hbC4nIDs7CiAgICBw
YWlyaW5nKSBwcmludGYgJyVzJyAnQ2Fubm90IHBhaXIgdGhlIHRyaWFsIHJ1bm5lci4gUnVuIHRoZSBzYW1lIGNvbW1hbmQgdG8g
cmV0cnkuJyA7OwogICAgcnVubmVyX3VucmVnaXN0ZXJlZCkgcHJpbnRmICclcycgJ1RyaWFsIHJ1bm5lciBkaWQgbm90IHJlZ2lz
dGVyLicgOzsKICAgIHJ1bm5lcl9sb2dfaGludCkgcHJpbnRmICclcycgJ0NoZWNrIHRoZSBydW5uZXIgbG9nIHdpdGg6JyA7Owog
ICAgcnVubmVyX3JldmlldykgcHJpbnRmICclcycgJ1J1biBzaCAuL2thb2lyby10cmlhbCBzZXR1cCB0byByZXZpZXcgdGhlIHRy
aWFsIHNldHRpbmdzLicgOzsKICAgIGVuZ2luZXNfZmFpbGVkKSBwcmludGYgJyVzJyAnQ291bGQgbm90IHByZXBhcmUgdGhlIHRy
aWFsIGVuZ2luZXMuIFJlYWQgdGhlIGVycm9yIGFib3ZlLgpJZiBhIGRvd25sb2FkIGZhaWxlZCwgY2hlY2sgdGhlIG5ldHdvcmsg
YW5kIHJldHJ5LgpJZiB0aGUgZXJyb3Igc2F5cyB0byByZXBlYXQgc2V0dXAsIG9yIHlvdSB3YW50IHRvIGRyb3AgYW4gZW5naW5l
IHRoYXQgY2Fubm90CmJlIGRvd25sb2FkZWQsIHJ1biBzaCAuL2thb2lyby10cmlhbCBzZXR1cC4KSWYgdGhlIHNhdmVkIHNldHRp
bmdzIGFyZSBpbnZhbGlkLCBydW4gc2ggLi9rYW9pcm8tdHJpYWwgcmVtb3ZlLCB0aGVuIHN0YXJ0CmFnYWluLiBSZW1vdmFsIGRl
bGV0ZXMgc2F2ZWQgc2lnbi1pbnMuJyA7OwogICAgdGlja2V0X2lzc3VlKSBwcmludGYgJyVzJyAnQ2Fubm90IGlzc3VlIGEgZGFz
aGJvYXJkIGxpbmsuIFJ1biB0aGUgdHJpYWwgYWdhaW4uJyA7OwogICAgdGlja2V0X2ludmFsaWQpIHByaW50ZiAnJXMnICdUaGUg
c2VydmVyIHJldHVybmVkIGFuIGludmFsaWQgZGFzaGJvYXJkIGxpbmsuJyA7OwogICAgb3Blbl90ZXJtaW5hbCkgcHJpbnRmICcl
cycgJ09wZW4gdGhlIHRyaWFsIGZyb20gYSB0ZXJtaW5hbCBvbiB0aGlzIGNvbXB1dGVyLicgOzsKICAgIG9wZW5fbGluaykgcHJp
bnRmICclcycgJ09wZW4gdGhpcyBsaW5rIG9uIHRoaXMgY29tcHV0ZXIgd2l0aGluIDYwIHNlY29uZHM6JyA7OwogICAga2VlcF93
aW5kb3cpIHByaW50ZiAnJXMnICdLZWVwIHRoaXMgd2luZG93IG9wZW4gd2hpbGUgeW91IHVzZSB0aGUgdHJpYWwuClRoZSB0cmlh
bCBtYXkgc3RvcCB3aGVuIHlvdSBjbG9zZSBpdC4KV2hlbiB5b3UgYXJlIGRvbmUsIHByZXNzIEVudGVyLicgOzsKICAgIHN0ZXBz
X25vdGUpIHByaW50ZiAnJXMnICdUaGUgc3RlcCB0b3RhbCBhc3N1bWVzIHlvdSB1c2UgZXZlcnkgZW5naW5lOyBmZXdlciBlbmdp
bmVzIG1lYW4gZmV3ZXIgc3RlcHMuJyA7OwogICAgc2V0dXBfYWxyZWFkeSkgcHJpbnRmICclcycgJ1NldHVwIGlzIGFscmVhZHkg
Y29tcGxldGUuJyA7OwogICAgc3RhcnRfaGVhZGluZykgcHJpbnRmICclcycgJ1N0YXJ0aW5nIGthb2lybycgOzsKICAgICopIHJl
dHVybiAxIDs7CiAgZXNhYwp9Cm1zZ19qYSgpIHsKICBjYXNlICQxIGluCiAgICBsb2NrX2J1c3kpIHByaW50ZiAnJXMnICfliKXj
ga7jgYroqabjgZfniYjjga7mk43kvZzjgYzli5XjgYTjgabjgYTjgovlj6/og73mgKfjgYzjgYLjgorjgb7jgZnjgIIK5bCR44GX
5b6F44Gj44Gm44GL44KJ44KE44KK55u044GX44Gm44GP44Gg44GV44GE44CCJyA7OwogICAgbG9ja19wZXJzaXN0KSBwcmludGYg
JyVzJyAn44GK6Kmm44GX54mI44Gu6LW35YuV5b2544GM44GZ44G544Gm5q2i44G+44Gj44Gm44KC57aa44GP5aC05ZCI44Gv44CB
CiVzIOOCkuWJiumZpOOBl+OBpuOBj+OBoOOBleOBhOOAgicgOzsKICAgIHVzYWdlKSBwcmludGYgJyVzJyAn5L2/44GE5pa5OiBz
aCBrYW9pcm8tdHJpYWwgW3NldHVwfHN0b3B8cmVtb3ZlXScgOzsKICAgIHJlbGVhc2VfYnVuZGxlKSBwcmludGYgJyVzJyAn44GK
6Kmm44GX54mI44Gu6YWN5biD54mpIChyZWxlYXNlIGJ1bmRsZSkg44KS5L2/44Gj44Gm44GP44Gg44GV44GE44CCJyA7OwogICAg
aW1hZ2VfbmFtZXMpIHByaW50ZiAnJXMnICfjgYroqabjgZfniYjjga4gaW1hZ2Ug44Gu5ZCN5YmN44Gv44CB44Gd44KM44Ge44KM
5Yil44Gr44GZ44KL5b+F6KaB44GM44GC44KK44G+44GZ44CCJyA7OwogICAga2VlcF9jb21wb3NlKSBwcmludGYgJyVzJyAnY29t
cG9zZS55YW1sIOOCkiBrYW9pcm8tdHJpYWwg44Go5ZCM44GY44OV44Kp44Or44OA44Gr572u44GE44Gm44GP44Gg44GV44GE44CC
JyA7OwogICAgc3RhdGVfc3ltbGluaykgcHJpbnRmICclcycgJ+OBiuippuOBl+eJiOOBrueKtuaFi+ODleOCqeODq+ODgOOBjOOA
geOCt+ODs+ODnOODquODg+OCr+ODquODs+OCr+OBq+OBquOBo+OBpuOBhOOBvuOBmeOAgicgOzsKICAgIHN0YXRlX293bmVyKSBw
cmludGYgJyVzJyAn44GK6Kmm44GX54mI44Gu54q25oWL44OV44Kp44Or44OA44Gv44CB44GC44Gq44Gf44Gu44Om44O844K244O8
44Gu5omA5pyJ44Gr44GX44Gm44GP44Gg44GV44GE44CCJyA7OwogICAgaW50ZXJydXB0ZWQpIHByaW50ZiAnJXMnICfjgYroqabj
gZfniYjjgpLkuK3mlq3jgZfjgb7jgZfjgZ/jgILlkIzjgZjjgrPjg57jg7Pjg4njgafjgoTjgornm7TjgZvjgb7jgZnjgIInIDs7
CiAgICByZWNsYWltX2NoZWNrKSBwcmludGYgJyVzJyAn44GK6Kmm44GX54mI44Gu6LW35YuV5b2544GM44GZ44G544Gm5q2i44G+
44Gj44Gm44GE44KL44GT44Go44KS56K644GL44KB44Gm44GP44Gg44GV44GE44CCJyA7OwogICAgbG9ja19yZWNsYWltKSBwcmlu
dGYgJyVzJyAn5b6p5pen44KS6YCU5Lit44Gn44KE44KB44Gf5aC05ZCI44Gv44CBJXMg44KS5YmK6Zmk44GX44Gm44GL44KJCuOC
hOOCiuebtOOBl+OBpuOBj+OBoOOBleOBhOOAgicgOzsKICAgIGRvY2tlcl9jb25maWcpIHByaW50ZiAnJXMnICdET0NLRVJfQ09O
RklHIOOBq+OBr+OAgeODleOCqeODq+ODgOOBrue1tuWvvuODkeOCueOCkuioreWumuOBl+OBpuOBj+OBoOOBleOBhOOAgicgOzsK
ICAgIGRvY2tlcl9lbmRwb2ludCkgcHJpbnRmICclcycgJ0RvY2tlciDjga7mjqXntprlhYjjgpLliKTlrprjgafjgY3jgb7jgZvj
gpPjgIInIDs7CiAgICBkb2NrZXJfbG9jYWwpIHByaW50ZiAnJXMnICfjgZPjga7jgYroqabjgZfniYjjgavjga/jgIHjgZPjga7j
grPjg7Pjg5Tjg6Xjg7zjgr/jg7zkuIrjga4gRG9ja2VyIOOBjOW/heimgeOBp+OBmeOAgicgOzsKICAgIGRvY2tlcl91bnJlYWNo
YWJsZSkgcHJpbnRmICclcycgJ0RvY2tlciDjgavmjqXntprjgafjgY3jgb7jgZvjgpPjgIJEb2NrZXIg44KS6LW35YuV44GX44Gm
44GL44KJ44KE44KK55u044GX44Gm44GP44Gg44GV44GE44CCJyA7OwogICAgZG9ja2VyX3ZlcnNpb24pIHByaW50ZiAnJXMnICfl
r77lv5zjgZfjgabjgYTjgosgRG9ja2VyIEVuZ2luZSDjga7niYjjgpLliKTlrprjgafjgY3jgb7jgZvjgpPjgIInIDs7CiAgICBk
b2NrZXJfMjgpIHByaW50ZiAnJXMnICdEb2NrZXIgRW5naW5lIDI4LjAuMCDku6XpmY3jgYzlv4XopoHjgafjgZnjgIInIDs7CiAg
ICBjb21wb3NlX3JlcXVpcmVkKSBwcmludGYgJyVzJyAnRG9ja2VyIENvbXBvc2Ug44GM5b+F6KaB44Gn44GZ44CCJyA7OwogICAg
Y29tcG9zZV93YWl0KSBwcmludGYgJyVzJyAnRG9ja2VyIENvbXBvc2Ug44KS44CBdXAgLS13YWl0IOOBq+WvvuW/nOOBl+OBn+eJ
iOOBq+abtOaWsOOBl+OBpuOBj+OBoOOBleOBhOOAgicgOzsKICAgIG5vbl9yb290KSBwcmludGYgJyVzJyAncm9vdCDjgafjga/j
garjgY/jgIHjgYLjgarjgZ/oh6rouqvjga7jg6bjg7zjgrbjg7zjgafjgYroqabjgZfniYjjgpLli5XjgYvjgZfjgabjgY/jgaDj
gZXjgYTjgIInIDs7CiAgICBkb2NrZXJfZmFpbGVkKSBwcmludGYgJyVzJyAnRG9ja2VyIOOBruaTjeS9nOOBq+WkseaVl+OBl+OB
vuOBl+OBn+OAgkRvY2tlciDjgpLnorrjgYvjgoHjgabjgYvjgonjgoTjgornm7TjgZfjgabjgY/jgaDjgZXjgYTjgIInIDs7CiAg
ICBmb3JlaWduX3Jlc291cmNlKSBwcmludGYgJyVzJyAn44GT44Gu44GK6Kmm44GX54mI44Gu44KC44Gu44Gn44Gv44Gq44GEIENv
bXBvc2Ug44Gu6LOH5rqQ44GM44CB5pei44Gr44GC44KK44G+44GZ44CCJyA7OwogICAgZm9yZWlnbl92b2x1bWUpIHByaW50ZiAn
JXMnICfjgZPjga7jgYroqabjgZfniYjjga7jgoLjga7jgafjga/jgarjgYQgQ29tcG9zZSDjga4gdm9sdW1lIOOBjOOAgeaXouOB
q+OBguOCiuOBvuOBmeOAgicgOzsKICAgIGZvcmVpZ25fbmV0d29yaykgcHJpbnRmICclcycgJ+OBk+OBruOBiuippuOBl+eJiOOB
ruOCguOBruOBp+OBr+OBquOBhCBuZXR3b3JrIOOBjOOAgeaXouOBq+OBguOCiuOBvuOBmeOAgicgOzsKICAgIHJlbW92ZV93YXJu
aW5nKSBwcmludGYgJyVzJyAn44GT44KM44KJ44KS5YmK6Zmk44GZ44KL44Go44CB5L+d5a2Y44GX44Gf44Ot44Kw44Kk44Oz44KC
5raI44GI44G+44GZ44CCJyA7OwogICAgcmVtb3ZlX2NvbmZpcm0pIHByaW50ZiAnJXMnICfntprjgZHjgovjgavjga8gcmVtb3Zl
IOOBqOWFpeWKm+OBl+OBpuOBj+OBoOOBleOBhDonIDs7CiAgICBsZWZ0b3ZlcnMpIHByaW50ZiAnJXMnICfjgYroqabjgZfniYjj
ga7os4fmupDjgYzkuIDpg6jmrovjgaPjgabjgYTjgb7jgZnjgILkuIDopqfjgpLnorrjgYvjgoHjgabjgIEK44KC44GG5LiA5bqm
IHJlbW92ZSDjgpLlrp/ooYzjgZfjgabjgY/jgaDjgZXjgYTjgIInIDs7CiAgICBwcml2YXRlX3BhdGhfdW5yZXNvbHZlZCkgcHJp
bnRmICclcycgJ+WFseacieODleOCqeODq+ODgOOBrueiuuiqjeOBp+OAgemdnuWFrOmWi+OBruODkeOCueOCkuino+axuuOBp+OB
jeOBvuOBm+OCk+OAgicgOzsKICAgIHNhdmVkX2ZvbGRlcl91bm9wZW5hYmxlKSBwcmludGYgJyVzJyAn5L+d5a2Y44GX44Gf5YWx
5pyJ44OV44Kp44Or44OA44KS6ZaL44GR44G+44Gb44KT44CCc2V0dXAg44KS5a6f6KGM44GX44Gm6YG444Gz55u044GX44Gm44GP
44Gg44GV44GE44CCJyA7OwogICAgc2F2ZWRfZm9sZGVyX21vdmVkKSBwcmludGYgJyVzJyAn5L+d5a2Y44GX44Gf5YWx5pyJ44OV
44Kp44Or44OA44GM44CB5Yil44Gu5aC05omA44KS5oyH44GX44Gm44GE44G+44GZ44CCCnNldHVwIOOCkuWun+ihjOOBl+OBpumB
uOOBs+ebtOOBl+OBpuOBj+OBoOOBleOBhOOAgicgOzsKICAgIHNhdmVkX2ZvbGRlcl9wcml2YXRlKSBwcmludGYgJyVzJyAn5L+d
5a2Y44GX44Gf44OV44Kp44Or44OA44GM44CB6Z2e5YWs6ZaL44Gu44OR44K544Go6YeN44Gq44Gj44Gm44GE44G+44GZ44CCCnNl
dHVwIOOCkuWun+ihjOOBl+OBpuOAgeWIpeOBruODleOCqeODq+ODgOOCkumBuOOCk+OBp+OBj+OBoOOBleOBhOOAgicgOzsKICAg
IGZvbGRlcl90ZXJtaW5hbCkgcHJpbnRmICclcycgJ+WFseacieODleOCqeODq+ODgOOBr+OAgeerr+acq+OBi+OCiemBuOOCk+OB
p+OBj+OBoOOBleOBhOOAgicgOzsKICAgIHNoYXJlZF9mb2xkZXJfcHJvbXB0KSBwcmludGYgJyVzJyAn5YWx5pyJ44OV44Kp44Or
44OAIFslc106ICcgOzsKICAgIGZvbGRlcl9jb250cm9sX2NoYXIpIHByaW50ZiAnJXMnICflhbHmnInjg5Xjgqnjg6vjg4Djga7l
kI3liY3jgavjgIHliLblvqHmloflrZfjgYzlkKvjgb7jgozjgabjgYTjgb7jgZnjgIInIDs7CiAgICBmb2xkZXJfbWlzc2luZykg
cHJpbnRmICclcycgJ+aXouOBq+OBguOCi+ODleOCqeODq+ODgOOCkuOAgeWFseacieODleOCqeODq+ODgOOBq+mBuOOCk+OBp+OB
j+OBoOOBleOBhOOAgicgOzsKICAgIGZvbGRlcl9wcml2YXRlKSBwcmludGYgJyVzJyAn44GK6Kmm44GX54mI44Go6Z2e5YWs6ZaL
44Gu6Kit5a6a44Gu5aSW44Gr44GC44KL44CB5bCC55So44Gu44OV44Kp44Or44OA44KS6YG444KT44Gn44GP44Gg44GV44GE44CC
JyA7OwogICAgZm9sZGVyX293bmVyKSBwcmludGYgJyVzJyAn44GC44Gq44Gf44Gu44Om44O844K244O844GM5omA5pyJ44GX44CB
5pu444GN6L6844KB44KL5YWx5pyJ44OV44Kp44Or44OA44KS6YG444KT44Gn44GP44Gg44GV44GE44CCJyA7OwogICAgZm9sZGVy
X2luc3BlY3QpIHByaW50ZiAnJXMnICflhbHmnInjg5Xjgqnjg6vjg4Djga7kuK3jgpLnorrjgYvjgoHjgonjgozjgb7jgZvjgpPj
gIInIDs7CiAgICBmb2xkZXJfYWdlbnRzX3dhcm5pbmcpIHByaW50ZiAnJXMnICfjgqjjg7zjgrjjgqfjg7Pjg4jjga/jgIHjgZPj
ga7jg5Xjgqnjg6vjg4Djga7jg5XjgqHjgqTjg6vjgpLoqq3jgb/lj5bjgorjgIHlpInmm7TjgafjgY3jgb7jgZnjgIInIDs7CiAg
ICBmb2xkZXJfc2V0dGluZ3Nfd2FybmluZykgcHJpbnRmICclcycgJy5jbGF1ZGUv44CBLmNvZGV4L+OAgS5tY3AuanNvbiDjga7o
qK3lrprjga/jgIHjgqjjg7zjgrjjgqfjg7Pjg4jjgYzjg5Xjgqnjg6vjg4DjgpIK6ZaL44GE44Gf5pmC54K544Gn44CB56K66KqN
44Gq44GX44Gr44Kz44Oe44Oz44OJ44KS5a6f6KGM44Gn44GN44G+44GZ44CCJyA7OwogICAgZm9sZGVyX2NvbmZpcm0pIHByaW50
ZiAnJXMnICfjgZPjga7jg5Xjgqnjg6vjg4DjgpLkvb/jgYTjgb7jgZnjgYs/IFt5L05dJyA7OwogICAgdmVyc2lvbl90ZXJtaW5h
bCkgcHJpbnRmICclcycgJ+eJiOOBruWkieabtOOBr+OAgeerr+acq+OBi+OCieeiuuiqjeOBl+OBpuOBj+OBoOOBleOBhOOAgicg
OzsKICAgIHZlcnNpb25fY2hhbmdlKSBwcmludGYgJyVzJyAnJXMg44KS6LW35YuV44GX44G+44GZICjjgZPjgozjgb7jgafjga7n
iYg6ICVzKeOAgicgOzsKICAgIHVua25vd25fdmVyc2lvbikgcHJpbnRmICclcycgJ+S4jeaYjicgOzsKICAgIHZlcnNpb25fb2xk
ZXIpIHByaW50ZiAnJXMnICflj6TjgYTniYjjgafjga/jgIHmlrDjgZfjgYTniYjjga7jg4fjg7zjgr/jgpLplovjgZHjgarjgYTj
gZPjgajjgYzjgYLjgorjgb7jgZnjgIInIDs7CiAgICB2ZXJzaW9uX2NvbmZpcm0pIHByaW50ZiAnJXMnICfntprjgZHjgb7jgZnj
gYs/IFt5L05dJyA7OwogICAgY2FjaGVfZm9yZWlnbikgcHJpbnRmICclcycgJ2VuZ2luZSDjga7jgq3jg6Pjg4Pjgrfjg6XjgYzj
gIHjgZPjga7jgYroqabjgZfniYjjga7jgoLjga7jgafjga/jgYLjgorjgb7jgZvjgpPjgIInIDs7CiAgICBmb2xkZXJfcHJvYmUp
IHByaW50ZiAnJXMnICfjgYLjgarjgZ/jga7jg6bjg7zjgrbjg7zjgaggRG9ja2VyIOOBruS4oeaWueOBjOabuOOBjei+vOOCgeOC
i+ODleOCqeODq+ODgOOCkumBuOOCk+OBp+OBj+OBoOOBleOBhOOAgicgOzsKICAgIHNldHVwX3N0YXRlKSBwcmludGYgJyVzJyAn
c2V0dXAg44Gu54q25oWL44KS56K644GL44KB44KJ44KM44G+44Gb44KT44CCc2V0dXAg44Gu6Ki65pat44KS56K644GL44KB44Gm
44GP44Gg44GV44GE44CCJyA7OwogICAgc2VydmVyX3N0YXJ0KSBwcmludGYgJyVzJyAnc2VydmVyIOOBrui1t+WLleOBq+WkseaV
l+OBl+OBvuOBl+OBn+OAguODneODvOODiCA0MDAwIOOBjOS9v+OCj+OCjOOBpuOBhOOCjOOBsOepuuOBkeOBpuOBj+OBoOOBleOB
hOOAgicgOzsKICAgIHBvcnRfdmVyaWZ5KSBwcmludGYgJyVzJyAn44GK6Kmm44GX54mI44Gu44Od44O844OI44KS56K644GL44KB
44KJ44KM44G+44Gb44KT44CC44KC44GG5LiA5bqm6LW35YuV44GX44Gm44GP44Gg44GV44GE44CCJyA7OwogICAgc2V0dXBfdGVy
bWluYWwpIHByaW50ZiAnJXMnICdzZXR1cCDjga/nq6/mnKvjgYvjgonlrp/ooYzjgZfjgabjgY/jgaDjgZXjgYTjgIInIDs7CiAg
ICBwYWlyaW5nKSBwcmludGYgJyVzJyAn44GK6Kmm44GX54mI44GuIHJ1bm5lciDjgajjgaTjgarjgZLjgb7jgZvjgpPjgILlkIzj
gZjjgrPjg57jg7Pjg4njgafjgoTjgornm7TjgZfjgabjgY/jgaDjgZXjgYTjgIInIDs7CiAgICBydW5uZXJfdW5yZWdpc3RlcmVk
KSBwcmludGYgJyVzJyAn44GK6Kmm44GX54mI44GuIHJ1bm5lciDjgYznmbvpjLLjgZXjgozjgb7jgZvjgpPjgafjgZfjgZ/jgIIn
IDs7CiAgICBydW5uZXJfbG9nX2hpbnQpIHByaW50ZiAnJXMnICdydW5uZXIg44Gu44Ot44Kw44Gv44CB5qyh44Gu44Kz44Oe44Oz
44OJ44Gn56K644GL44KB44KJ44KM44G+44GZOicgOzsKICAgIHJ1bm5lcl9yZXZpZXcpIHByaW50ZiAnJXMnICdzaCAuL2thb2ly
by10cmlhbCBzZXR1cCDjgpLlrp/ooYzjgZfjgabjgIHjgYroqabjgZfniYjjga7oqK3lrprjgpLopovnm7TjgZfjgabjgY/jgaDj
gZXjgYTjgIInIDs7CiAgICBlbmdpbmVzX2ZhaWxlZCkgcHJpbnRmICclcycgJ+OBiuippuOBl+eJiOOBriBlbmdpbmUg44KS5rqW
5YKZ44Gn44GN44G+44Gb44KT44Gn44GX44Gf44CC5LiK44Gu44Ko44Op44O844KS6Kqt44KT44Gn44GP44Gg44GV44GE44CCCuOD
gOOCpuODs+ODreODvOODieOBq+WkseaVl+OBl+OBn+WgtOWQiOOBr+OAgeODjeODg+ODiOODr+ODvOOCr+OCkueiuuOBi+OCgeOB
puOChOOCiuebtOOBl+OBpuOBj+OBoOOBleOBhOOAggrjgqjjg6njg7zjgYwgc2V0dXAg44Gu44KE44KK55u044GX44KS5rGC44KB
44Gm44GE44KL5aC05ZCI44KE44CB5Y+W5b6X44Gn44GN44Gq44GEIGVuZ2luZSDjgpIK5aSW44GX44Gf44GE5aC05ZCI44Gv44CB
c2ggLi9rYW9pcm8tdHJpYWwgc2V0dXAg44KS5a6f6KGM44GX44Gm44GP44Gg44GV44GE44CCCuS/neWtmOOBl+OBn+ioreWumuOB
jOato+OBl+OBj+OBquOBhOWgtOWQiOOBr+OAgXNoIC4va2FvaXJvLXRyaWFsIHJlbW92ZSDjgpLlrp/ooYzjgZfjgabjgYvjgokK
44KE44KK55u044GX44Gm44GP44Gg44GV44GE44CC5YmK6Zmk44GZ44KL44Go44CB5L+d5a2Y44GX44Gf44Ot44Kw44Kk44Oz44KC
5raI44GI44G+44GZ44CCJyA7OwogICAgdGlja2V0X2lzc3VlKSBwcmludGYgJyVzJyAn44OA44OD44K344Ol44Oc44O844OJ44Gu
44Oq44Oz44Kv44KS55m66KGM44Gn44GN44G+44Gb44KT44CC44KC44GG5LiA5bqm6LW35YuV44GX44Gm44GP44Gg44GV44GE44CC
JyA7OwogICAgdGlja2V0X2ludmFsaWQpIHByaW50ZiAnJXMnICdzZXJ2ZXIg44GM44CB5q2j44GX44GP44Gq44GE44OA44OD44K3
44Ol44Oc44O844OJ44Gu44Oq44Oz44Kv44KS6L+U44GX44G+44GX44Gf44CCJyA7OwogICAgb3Blbl90ZXJtaW5hbCkgcHJpbnRm
ICclcycgJ+OBk+OBruOCs+ODs+ODlOODpeODvOOCv+ODvOOBruerr+acq+OBi+OCieOAgeOBiuippuOBl+eJiOOCkumWi+OBhOOB
puOBj+OBoOOBleOBhOOAgicgOzsKICAgIG9wZW5fbGluaykgcHJpbnRmICclcycgJ+OBk+OBruOCs+ODs+ODlOODpeODvOOCv+OD
vOOBp+OAgTYwIOenkuS7peWGheOBq+OBk+OBruODquODs+OCr+OCkumWi+OBhOOBpuOBj+OBoOOBleOBhDonIDs7CiAgICBrZWVw
X3dpbmRvdykgcHJpbnRmICclcycgJ+OBiuippuOBl+eJiOOCkuS9v+OBhumWk+OBr+OAgeOBk+OBrueqk+OCkumWi+OBhOOBn+OB
vuOBvuOBq+OBl+OBpuOBj+OBoOOBleOBhOOAggrplonjgZjjgovjgajjgIHjgYroqabjgZfniYjjgYzmraLjgb7jgovjgZPjgajj
gYzjgYLjgorjgb7jgZnjgIIK5L2/44GE57WC44KP44Gj44Gf44KJ44CBRW50ZXIg44KS5oq844GX44Gm44GP44Gg44GV44GE44CC
JyA7OwogICAgc3RlcHNfbm90ZSkgcHJpbnRmICclcycgJ+e3j+aVsOOBr+OAgeOBmeOBueOBpuOBruOCqOODs+OCuOODs+OCkuS9
v+OBhuWgtOWQiOOBruaVsOOBp+OAgeS9v+OCj+OBquOBhOWIhuOBoOOBkeautemajuOCgua4m+OCiuOBvuOBmeOAgicgOzsKICAg
IHNldHVwX2FscmVhZHkpIHByaW50ZiAnJXMnICdzZXR1cCDjga/muIjjgpPjgafjgYTjgb7jgZnjgIInIDs7CiAgICBzdGFydF9o
ZWFkaW5nKSBwcmludGYgJyVzJyAna2FvaXJvIOOCkui1t+WLleOBl+OBvuOBmScgOzsKICAgICopIHJldHVybiAxIDs7CiAgZXNh
Ywp9CiMgQSBrZXkgbWlzc2luZyBmcm9tIHRoZSBjaG9zZW4gbGFuZ3VhZ2UgZmFsbHMgYmFjayB0byBFbmdsaXNoLgptc2coKSB7
IHsgWyAiJGxhbmciID0gamEgXSAmJiBtc2dfamEgIiQxIjsgfSB8fCBtc2dfZW4gIiQxIjsgfQojIEZvcm1hdCBrZXlzIG9ubHku
IFRoZWlyIG9uZSBjb252ZXJzaW9uIGlzICVzOyB2YWx1ZXMgc3RheSBhcmd1bWVudHMuCm1zZ2YoKSB7CiAga2V5PSQxCiAgc2hp
ZnQKICAjIHNoZWxsY2hlY2sgZGlzYWJsZT1TQzIwNTkKICBwcmludGYgIiQobXNnICIka2V5IikiICIkQCIKfQoKZmFpbCgpIHsg
cHJpbnRmICclc1xuJyAiJDIiID4mMjsgZXhpdCAiJDEiOyB9CnJldHJ5KCkgewogIHByaW50ZiAnJXNcbicgIiQobXNnIGxvY2tf
YnVzeSkiID4mMgogIGZhaWwgNzUgIiQobXNnZiBsb2NrX3BlcnNpc3QgIiRsb2NrIikiCn0KY29uZmlybSgpIHsKICBwcmludGYg
JyVzICcgIiQxIiA+JjIKICBJRlM9IHJlYWQgLXIgYW5zd2VyIDwmMyAmJiBbICIkYW5zd2VyIiA9ICIkMiIgXQp9CnBoeXNpY2Fs
KCkgKENEUEFUSD07IGNkIC1QICIkMSIgJiYgcHdkIC1QKQpjb250YWlucygpIHsKICBwYXJlbnQ9JDIKICB3aGlsZSBbICIke3Bh
cmVudCMvfSIgIT0gIiRwYXJlbnQiIF07IGRvCiAgICAjIHNoZWxsY2hlY2sgZGlzYWJsZT1TQzMwMTMKICAgIFsgIiQxIiAtZWYg
IiRwYXJlbnQiIF0gJiYgcmV0dXJuIDAKICAgIFsgIiRwYXJlbnQiICE9IC8gXSB8fCByZXR1cm4gMQogICAgcGFyZW50PSR7cGFy
ZW50JS8qfQogICAgcGFyZW50PSR7cGFyZW50Oi0vfQogIGRvbmUKICByZXR1cm4gMQp9CnZhbGlkX2ltYWdlKCkgewogIGNhc2Ug
JDEgaW4KICAgIGRvY2tlci5pby8qfGRvY2tlci5pbzoqfGluZGV4LmRvY2tlci5pby8qfGluZGV4LmRvY2tlci5pbzoqKSByZXR1
cm4gMSA7OwogICAgKlshYS16MC05Ll86L0AtXSopIHJldHVybiAxIDs7CiAgZXNhYwogIHJlZ2lzdHJ5PScoW2EtejAtOS1dK1wu
KStbYS16MC05LV0rKDpbMC05XSspPycKICBjb21wb25lbnQ9J1thLXowLTldKygoWy5fXXxfX3wtKylbYS16MC05XSspKicKICBw
cmludGYgJyVzXG4nICIkMSIgfCBMQ19BTEw9QyBncmVwIC1FcSBcCiAgICAiXiR7cmVnaXN0cnl9LyR7Y29tcG9uZW50fS8ke2Nv
bXBvbmVudH1Ac2hhMjU2OlthLWYwLTldezY0fSQiCn0KClsgIiQjIiAtbGUgMSBdIHx8IGZhaWwgNjQgIiQobXNnIHVzYWdlKSIK
Y2FzZSAkezEtfSBpbgogICcnKSBhY3Rpb249c3RhcnQgOzsKICBzZXR1cHxzdG9wfHJlbW92ZSkgYWN0aW9uPSQxIDs7CiAgIyBP
bmx5IGZvciB0aGUgV2luZG93cyBlbnRyeSwgd2hpY2ggY2FsbHMgdGhpcyBhZnRlciBhIHN0YXJ0LiBXU0wgc3RvcHMgdGhlCiAg
IyBkaXN0cmlidXRpb24sIGFuZCB0aGUgdHJpYWwgd2l0aCBpdCwgd2hlbiBubyBzZXNzaW9uIGlzIGxlZnQuCiAgd2luZG93KSBw
cmludGYgJyVzXG4nICIkKG1zZyBrZWVwX3dpbmRvdykiID4mMjsgSUZTPSByZWFkIC1yIF8gfHwgOjsgZXhpdCAwIDs7CiAgKikg
ZmFpbCA2NCAiJChtc2cgdXNhZ2UpIiA7Owplc2FjCiMgVGhlIGtlcm5lbHMgb2YgV1NMIGNhcnJ5IG9uZSBvZiB0aGVzZSB3b3Jk
cy4gc3lzdGVtZCBsb29rcyBmb3IgdGhlbSB0b28uCndzbD0KY2FzZSAkKHVuYW1lIC1yIDI+L2Rldi9udWxsIHx8IDopIGluICpb
TW1daWNyb3NvZnQqfCpXU0wqKSB3c2w9eWVzIDs7IGVzYWMKY2FzZSAkcmVsZWFzZSBpbgogICcnfCpbIWEtekEtWjAtOS5+LV0q
KSBmYWlsIDY5ICIkKG1zZyByZWxlYXNlX2J1bmRsZSkiIDs7CmVzYWMKaWYgISB2YWxpZF9pbWFnZSAiJEtBT0lST19TRVJWRVJf
SU1BR0UiIHx8CiAgISB2YWxpZF9pbWFnZSAiJEtBT0lST19SVU5ORVJfSU1BR0UiOyB0aGVuCiAgZmFpbCA2OSAiJChtc2cgcmVs
ZWFzZV9idW5kbGUpIgpmaQpzZXJ2ZXJfcmVwbz0ke0tBT0lST19TRVJWRVJfSU1BR0UlQCp9CnJ1bm5lcl9yZXBvPSR7S0FPSVJP
X1JVTk5FUl9JTUFHRSVAKn0KWyAiJHNlcnZlcl9yZXBvIiAhPSAiJHJ1bm5lcl9yZXBvIiBdIHx8IGZhaWwgNjkgIiQobXNnIGlt
YWdlX25hbWVzKSIKZXhwb3J0IEtBT0lST19TRVJWRVJfSU1BR0UgS0FPSVJPX1JVTk5FUl9JTUFHRQpidW5kbGU9JChwaHlzaWNh
bCAiJChkaXJuYW1lICIkMCIpIikKWyAtZiAiJGJ1bmRsZS9jb21wb3NlLnlhbWwiIF0gfHwKICBmYWlsIDY5ICIkKG1zZyBrZWVw
X2NvbXBvc2UpIgpob21lPSQocGh5c2ljYWwgIiRIT01FIikKc3RhdGU9JGhvbWUvLmthb2lyby10cmlhbApbICEgLUwgIiRzdGF0
ZSIgXSB8fCBmYWlsIDY5ICIkKG1zZyBzdGF0ZV9zeW1saW5rKSIKbWtkaXIgLXAgIiRzdGF0ZSIKaWYgWyAhIC1kICIkc3RhdGUi
IF0gfHwgWyAhIC1PICIkc3RhdGUiIF07IHRoZW4KICBmYWlsIDY5ICIkKG1zZyBzdGF0ZV9vd25lcikiCmZpCmNobW9kIDcwMCAi
JHN0YXRlIgpsb2NrPSRzdGF0ZS9sb2NrCmNsaWVudD0KY2hpbGRfZXJyPTIKY2hlY2tfbG9nPQpwcm9iZT0Kb3duc19yZWNsYWlt
PQpleGVjIDM8JjAKY2xlYW51cF9wcm9iZSgpIHsKICBpZiBbIC1uICIkcHJvYmUiIF07IHRoZW4KICAgIGZvciBmaWxlIGluIGhv
c3QgcnVubmVyOyBkbwogICAgICBpZiBbIC1mICIkcHJvYmUvJGZpbGUiIF07IHRoZW4gdW5saW5rICIkcHJvYmUvJGZpbGUiOyBm
aQogICAgZG9uZQogICAgcm1kaXIgIiRwcm9iZSIgMj4vZGV2L251bGwgfHwgOgogICAgcHJvYmU9CiAgZmkKfQpjbGVhbnVwKCkg
ewogIGlmIFsgLWYgIiRjaGVja19sb2ciIF07IHRoZW4gdW5saW5rICIkY2hlY2tfbG9nIjsgZmkKICBjbGVhbnVwX3Byb2JlCiAg
aWYgWyAiJChyZWFkbGluayAiJGxvY2siIDI+L2Rldi9udWxsIHx8IDopIiA9ICIkJCIgXTsgdGhlbiB1bmxpbmsgIiRsb2NrIjsg
ZmkKICBpZiBbIC1uICIkb3duc19yZWNsYWltIiBdOyB0aGVuIHJtZGlyICIkbG9jay5yZWNsYWltIjsgZmkKfQppbnRlcnJ1cHRl
ZCgpIHsKICBpZiBbIC1uICIkY2xpZW50IiBdOyB0aGVuIGtpbGwgLVRFUk0gIiRjbGllbnQiIDI+L2Rldi9udWxsIHx8IDo7IGZp
CiAgcHJpbnRmICclc1xuJyAiJChtc2cgaW50ZXJydXB0ZWQpIiA+JjIgfHwgOgogIGV4aXQgMTMwCn0KdHJhcCBjbGVhbnVwIEVY
SVQKdHJhcCBpbnRlcnJ1cHRlZCBJTlQgVEVSTSBIVVAKc3RhbGVfbG9jaygpIHsKICBvd25lcj0kKHJlYWRsaW5rICIkbG9jayIg
Mj4vZGV2L251bGwpIHx8IHJldHVybiAxCiAgY2FzZSAkb3duZXIgaW4gJyd8MHwqWyEwLTldKikgcmV0dXJuIDEgOzsgZXNhYwog
IGlmIGNvbW1hbmRfbGluZT0kKHBzIC1vIGNvbW1hbmQ9IC1wICIkb3duZXIiIDI+L2Rldi9udWxsKTsgdGhlbgogICAgY2FzZSAk
Y29tbWFuZF9saW5lIGluICcnfCprYW9pcm8tdHJpYWwqKSByZXR1cm4gMSA7OyBlc2FjCiAgICByZXR1cm4gMAogIGZpCiAgWyAt
eiAiJGNvbW1hbmRfbGluZSIgXSB8fCByZXR1cm4gMQogIGRpYWdub3N0aWM9JChraWxsIC0wICIkb3duZXIiIDI+JjEpICYmIHJl
dHVybiAxCiAgY2FzZSAkZGlhZ25vc3RpYyBpbiAqIk5vIHN1Y2ggcHJvY2VzcyIqKSByZXR1cm4gMCA7OyBlc2FjCiAgcmV0dXJu
IDEKfQppZiAhIGxuIC1zICIkJCIgIiRsb2NrIiAyPi9kZXYvbnVsbDsgdGhlbgogIHN0YWxlX2xvY2sgfHwgcmV0cnkKICBpZiAh
IG1rZGlyICIkbG9jay5yZWNsYWltIiAyPi9kZXYvbnVsbDsgdGhlbgogICAgcHJpbnRmICclc1xuJyAiJChtc2cgcmVjbGFpbV9j
aGVjaykiID4mMgogICAgZmFpbCA3NSAiJChtc2dmIGxvY2tfcmVjbGFpbSAiJGxvY2sucmVjbGFpbSIpIgogIGZpCiAgb3duc19y
ZWNsYWltPXllcwogIGlmIHN0YWxlX2xvY2s7IHRoZW4gdW5saW5rICIkbG9jayI7IGZpCiAgcm1kaXIgIiRsb2NrLnJlY2xhaW0i
CiAgb3duc19yZWNsYWltPQogIGxuIC1zICIkJCIgIiRsb2NrIiAyPi9kZXYvbnVsbCB8fCByZXRyeQpmaQoKdW5zZXQgQ09NUE9T
RV9GSUxFIENPTVBPU0VfUFJPSkVDVF9OQU1FIENPTVBPU0VfUFJPRklMRVMgQ09NUE9TRV9FTlZfRklMRVMgXAogIENPTVBPU0Vf
RElTQUJMRV9FTlZfRklMRSBDT01QT1NFX1BBVEhfU0VQQVJBVE9SIENPTVBPU0VfUkVNT1ZFX09SUEhBTlMgXAogIENPTVBPU0Vf
SUdOT1JFX09SUEhBTlMgQ09NUE9TRV9DT05WRVJUX1dJTkRPV1NfUEFUSFMgQ09NUE9TRV9NRU5VIFwKICBDT01QT1NFX0FOU0kg
Q09NUE9TRV9TVEFUVVNfU1RET1VUIENPTVBPU0VfUFJPR1JFU1MgQ09NUE9TRV9CQUtFIFwKICBDT01QT1NFX1BBUkFMTEVMX0xJ
TUlUIENPTVBPU0VfRVhQRVJJTUVOVEFMIENPTVBPU0VfUFJPVklERVIgQ09NUE9TRV9ZRVMKY2FzZSAke0RPQ0tFUl9DT05GSUct
fSBpbgogICcnfC8qKSA7OwogICopIGZhaWwgNjkgIiQobXNnIGRvY2tlcl9jb25maWcpIiA7Owplc2FjCmlmIFsgLXogIiR7RE9D
S0VSX0NPTlRFWFQtfSIgXSAmJiBbIC1uICIke0RPQ0tFUl9IT1NULX0iIF07IHRoZW4KICBlbmRwb2ludD0kRE9DS0VSX0hPU1QK
ZWxzZQogIGVuZHBvaW50PSQoZG9ja2VyIGNvbnRleHQgaW5zcGVjdCAtLWZvcm1hdCAne3suRW5kcG9pbnRzLmRvY2tlci5Ib3N0
fX0nKSB8fAogICAgZmFpbCA2OSAiJChtc2cgZG9ja2VyX2VuZHBvaW50KSIKZmkKY2FzZSAkZW5kcG9pbnQgaW4KICB1bml4Oi8v
LyopIHNvY2tldD0ke2VuZHBvaW50I3VuaXg6Ly99IDs7CiAgKikgZmFpbCA2OSAiJChtc2cgZG9ja2VyX2xvY2FsKSIgOzsKZXNh
Ywp2ZXJzaW9uPSQoZG9ja2VyIHZlcnNpb24gLS1mb3JtYXQgJ3t7LlNlcnZlci5WZXJzaW9ufX0nKSB8fAogIGZhaWwgNjkgIiQo
bXNnIGRvY2tlcl91bnJlYWNoYWJsZSkiCnByaW50ZiAnJXNcbicgIiR2ZXJzaW9uIiB8IExDX0FMTD1DIGdyZXAgLUVxICdeWzAt
OV17MSw2fVwuWzAtOV0rXC5bMC05XSskJyB8fAogIGZhaWwgNjkgIiQobXNnIGRvY2tlcl92ZXJzaW9uKSIKWyAiJHt2ZXJzaW9u
JSUuKn0iIC1nZSAyOCBdIHx8CiAgZmFpbCA2OSAiJChtc2cgZG9ja2VyXzI4KSIKZG9ja2VyIGNvbXBvc2UgdmVyc2lvbiA+L2Rl
di9udWxsIHx8IGZhaWwgNjkgIiQobXNnIGNvbXBvc2VfcmVxdWlyZWQpIgpkb2NrZXIgY29tcG9zZSB1cCAtLWhlbHAgfCBncmVw
IC1xIC0tICctLXdhaXQgJyB8fAogIGZhaWwgNjkgIiQobXNnIGNvbXBvc2Vfd2FpdCkiCgpLQU9JUk9fVUlEPSQoaWQgLXUpCktB
T0lST19HSUQ9JChpZCAtZykKWyAiJEtBT0lST19VSUQiIC1uZSAwIF0gfHwgZmFpbCA2OSAiJChtc2cgbm9uX3Jvb3QpIgpLQU9J
Uk9fV09SS1NQQUNFPSRob21lL2thb2lyby13b3Jrc3BhY2UKZXhwb3J0IEtBT0lST19VSUQgS0FPSVJPX0dJRCBLQU9JUk9fV09S
S1NQQUNFCgpkYygpIHsKICBzZXQgLS0gY29tcG9zZSAtcCAiJHByb2plY3QiIC0tcHJvamVjdC1kaXJlY3RvcnkgIiRidW5kbGUi
IFwKICAgIC0tZW52LWZpbGUgL2Rldi9udWxsIC1mICIkYnVuZGxlL2NvbXBvc2UueWFtbCIgIiRAIgogIGV4ZWMgNDwmMAogIGRv
Y2tlciAiJEAiIDwmNCA0PCYtIDM8Ji0gMj4mIiRjaGlsZF9lcnIiICYKICBjbGllbnQ9JCEKICByZXN1bHQ9MAogIHdhaXQgIiRj
bGllbnQiIHx8IHJlc3VsdD0kPwogIGNsaWVudD0KICBleGVjIDQ8Ji0KICByZXR1cm4gIiRyZXN1bHQiCn0KY29tcG9zZSgpIHsg
ZGMgIiRAIiA8L2Rldi9udWxsOyB9CmRvd24oKSB7IGNvbXBvc2UgLS1wcm9maWxlIHNldHVwIGRvd24gLS1yZW1vdmUtb3JwaGFu
cyAiJEAiOyB9CmRvY2tlcl9mYWlsZWQoKSB7IGZhaWwgNjkgIiQobXNnIGRvY2tlcl9mYWlsZWQpIjsgfQoKb3ducygpIHsKICBr
aW5kPSQxCiAgaWRlbnRpZmllcj0kMgogIGZpZWxkcz0uTGFiZWxzCiAgWyAiJGtpbmQiICE9IGNvbnRhaW5lciBdIHx8IGZpZWxk
cz0uQ29uZmlnLkxhYmVscwogIGZvcm1hdD0ie3tpbmRleCAkZmllbGRzIFwiJGxhYmVsXCJ9fSIKICBmb3JtYXQ9IiRmb3JtYXQ6
e3tpbmRleCAkZmllbGRzIFwiY29tLmRvY2tlci5jb21wb3NlLnByb2plY3RcIn19IgogIGFjdHVhbD0kKGRvY2tlciAiJGtpbmQi
IGluc3BlY3QgLS1mb3JtYXQgIiRmb3JtYXQiICIkaWRlbnRpZmllciIpIHx8IHJldHVybiAxCiAgWyAiJGFjdHVhbCIgPSAidHJ1
ZTokcHJvamVjdCIgXQp9Cm93bmVkX3Jlc291cmNlcygpIHsKICBmb3IgcmVzb3VyY2UgaW4gY29udGFpbmVyIHZvbHVtZSBuZXR3
b3JrOyBkbwogICAgY2FzZSAkcmVzb3VyY2UgaW4KICAgICAgY29udGFpbmVyKSBzZXQgLS0gLWFxIDs7CiAgICAgICopIHNldCAt
LSAtcSA7OwogICAgZXNhYwogICAgZW50cmllcz0kKGRvY2tlciAiJHJlc291cmNlIiBscyAiJEAiIFwKICAgICAgLS1maWx0ZXIg
ImxhYmVsPWNvbS5kb2NrZXIuY29tcG9zZS5wcm9qZWN0PSRwcm9qZWN0IikgfHwgZG9ja2VyX2ZhaWxlZAogICAgZm9yIGlkIGlu
ICRlbnRyaWVzOyBkbwogICAgICBvd25zICIkcmVzb3VyY2UiICIkaWQiIHx8CiAgICAgICAgZmFpbCA2OSAiJChtc2cgZm9yZWln
bl9yZXNvdXJjZSkiCiAgICBkb25lCiAgZG9uZQogIGZvciBzdWZmaXggaW4gc2VydmVyLXN0YXRlIHJ1bm5lci1zdGF0ZSBlbmdp
bmUtY2FjaGU7IGRvCiAgICBuYW1lPSR7cHJvamVjdH1fJHN1ZmZpeAogICAgYWN0dWFsPSQoZG9ja2VyIHZvbHVtZSBscyAtcSAt
LWZpbHRlciAibmFtZT1eJG5hbWUkIikgfHwgZG9ja2VyX2ZhaWxlZAogICAgaWYgWyAtbiAiJGFjdHVhbCIgXSAmJiAhIG93bnMg
dm9sdW1lICIkYWN0dWFsIjsgdGhlbgogICAgICBmYWlsIDY5ICIkKG1zZyBmb3JlaWduX3ZvbHVtZSkiCiAgICBmaQogIGRvbmUK
ICBuZXR3b3JrPSQoZG9ja2VyIG5ldHdvcmsgbHMgLXEgLS1maWx0ZXIgIm5hbWU9XiR7cHJvamVjdH1fZGVmYXVsdCQiKSB8fAog
ICAgZG9ja2VyX2ZhaWxlZAogIGlmIFsgLW4gIiRuZXR3b3JrIiBdICYmICEgb3ducyBuZXR3b3JrICIkbmV0d29yayI7IHRoZW4K
ICAgIGZhaWwgNjkgIiQobXNnIGZvcmVpZ25fbmV0d29yaykiCiAgZmkKfQppbWFnZXMoKSB7CiAgIyBXaXRob3V0IC1hLCB0aGUg
b3ZlcmxheTIgc3RvcmUgb2Ygc29tZSBFbmdpbmVzIGhpZGVzIGFuIGltYWdlIHRoYXQgaXMKICAjIGtlcHQgb25seSBieSBhIGRp
Z2VzdCwgd2hpY2ggaXMgaG93IHRoZSB0cmlhbCBwdWxscyBpdHMgaW1hZ2VzLgogIHJvd3M9JCgKICAgIGZvciByZXBvc2l0b3J5
IGluICIkc2VydmVyX3JlcG8iICIkcnVubmVyX3JlcG8iOyBkbwogICAgICBkb2NrZXIgaW1hZ2UgbHMgLWEgLS1kaWdlc3RzIFwK
ICAgICAgICAtLWZvcm1hdCAne3suUmVwb3NpdG9yeX19IHt7LlRhZ319IHt7LkRpZ2VzdH19JyBcCiAgICAgICAgIiRyZXBvc2l0
b3J5IiB8fCBleGl0IDEKICAgIGRvbmUKICApIHx8IHJldHVybiAxCiAgcHJpbnRmICclc1xuJyAiJHJvd3MiIHwgYXdrIC12IGE9
IiRzZXJ2ZXJfcmVwbyIgLXYgYj0iJHJ1bm5lcl9yZXBvIiAnCiAgICAkMSAhPSBhICYmICQxICE9IGIgeyBuZXh0IH0KICAgICQz
IH4gL15zaGEyNTY6W2EtZjAtOV0rJC8geyBwcmludCAkMSAiQCIgJDMgfQogICAgJDIgIT0gIjxub25lPiIgeyBwcmludCAkMSAi
OiIgJDIgfQogICcgfCBMQ19BTEw9QyBzb3J0IC11Cn0KcmVtYWluaW5nKCkgewogIGZvciBraW5kIGluIGNvbnRhaW5lciB2b2x1
bWUgbmV0d29yazsgZG8KICAgIGNhc2UgJGtpbmQgaW4KICAgICAgY29udGFpbmVyKSBkb2NrZXIgY29udGFpbmVyIGxzIC1hIC0t
Zm9ybWF0ICd7ey5OYW1lc319JyBcCiAgICAgICAgLS1maWx0ZXIgImxhYmVsPWNvbS5kb2NrZXIuY29tcG9zZS5wcm9qZWN0PSRw
cm9qZWN0IiA7OwogICAgICB2b2x1bWV8bmV0d29yaykgZG9ja2VyICIka2luZCIgbHMgLS1mb3JtYXQgJ3t7Lk5hbWV9fScgXAog
ICAgICAgIC0tZmlsdGVyICJsYWJlbD1jb20uZG9ja2VyLmNvbXBvc2UucHJvamVjdD0kcHJvamVjdCIgOzsKICAgIGVzYWMgfHwg
cmV0dXJuIDEKICBkb25lCiAgaW1hZ2VzCn0KcmVjb3JkKCkgewogIHRlbXBvcmFyeT0kKG1rdGVtcCAiJHN0YXRlLy5yZWNvcmQu
WFhYWFhYWFgiKSB8fCBkb2NrZXJfZmFpbGVkCiAgcHJpbnRmICclc1xuJyAiJDIiID4gIiR0ZW1wb3JhcnkiCiAgbXYgLWYgIiR0
ZW1wb3JhcnkiICIkc3RhdGUvJDEiCn0Kb3duZWRfcmVzb3VyY2VzCmNhc2UgJGFjdGlvbiBpbgogIHN0b3ApIGNvbXBvc2UgLS1w
cm9maWxlIHNldHVwIHN0b3AgfHwgZG9ja2VyX2ZhaWxlZDsgZXhpdCAwIDs7CiAgcmVtb3ZlKQogICAgcmVtYWluaW5nIHx8IGRv
Y2tlcl9mYWlsZWQKICAgIFsgLXQgMyBdIHx8IGV4aXQgNzgKICAgIHByaW50ZiAnJXNcbicgIiQobXNnIHJlbW92ZV93YXJuaW5n
KSIgPiYyCiAgICBjb25maXJtICIkKG1zZyByZW1vdmVfY29uZmlybSkiIHJlbW92ZSB8fCBleGl0IDc4CiAgICBkb3duIC12IC0t
cm1pIGFsbCB8fCBkb2NrZXJfZmFpbGVkCiAgICByZWZzPSQoaW1hZ2VzKSB8fCBkb2NrZXJfZmFpbGVkCiAgICBmb3IgcmVmIGlu
ICRyZWZzOyBkbyBkb2NrZXIgaW1hZ2Ugcm0gLS1uby1wcnVuZSAiJHJlZiIgPC9kZXYvbnVsbCB8fCA6OyBkb25lCiAgICBsZWZ0
b3ZlcnM9JChyZW1haW5pbmcpIHx8IGRvY2tlcl9mYWlsZWQKICAgIGlmIFsgLW4gIiRsZWZ0b3ZlcnMiIF07IHRoZW4KICAgICAg
cHJpbnRmICclc1xuJyAiJGxlZnRvdmVycyIgPiYyCiAgICAgIGZhaWwgNjkgIiQobXNnIGxlZnRvdmVycykiCiAgICBmaQogICAg
Zm9yIGZpbGUgaW4gd29ya3NwYWNlIHJlbGVhc2U7IGRvCiAgICAgIFsgISAtZiAiJHN0YXRlLyRmaWxlIiBdIHx8IHVubGluayAi
JHN0YXRlLyRmaWxlIgogICAgZG9uZQogICAgZXhpdCAwIDs7CmVzYWMKCnByb3RlY3RlZF9wYXRoKCkgKAogIGN1cj0vCiAgcGVu
ZGluZz0kezIjL30KICBob3BzPTAKICB3aGlsZSBbIC1uICIkcGVuZGluZyIgXTsgZG8KICAgIGNvbXBvbmVudD0ke3BlbmRpbmcl
JS8qfQogICAgc3VmZml4PSR7cGVuZGluZyMiJGNvbXBvbmVudCJ9CiAgICBwZW5kaW5nPSR7c3VmZml4Iy99CiAgICBjYXNlICRj
b21wb25lbnQgaW4KICAgICAgJyd8LikgY29udGludWUgOzsKICAgICAgLi4pCiAgICAgICAgWyAtZCAiJGN1ciIgXSAmJiBbIC14
ICIkY3VyIiBdIHx8IHJldHVybiAyCiAgICAgICAgY3VyPSR7Y3VyJS8qfQogICAgICAgIGN1cj0ke2N1cjotL30KICAgICAgICBj
b250aW51ZSA7OwogICAgZXNhYwogICAgcGF0aD0ke2N1ciUvfS8kY29tcG9uZW50CiAgICAjIHNoZWxsY2hlY2sgZGlzYWJsZT1T
QzMwMTMKICAgIFsgIiRwYXRoIiAtZWYgIiQxIiBdICYmIHJldHVybiAwCiAgICBpZiBbIC1MICIkcGF0aCIgXTsgdGhlbgogICAg
ICBbICIkaG9wcyIgLWx0IDQwIF0gfHwgcmV0dXJuIDIKICAgICAgaG9wcz0kKChob3BzICsgMSkpCiAgICAgICMgVGhlIG1hcmtl
ciBwcmVzZXJ2ZXMgYSB0YXJnZXQgd2hvc2UgbmFtZSBlbmRzIHdpdGggYSBuZXdsaW5lLgogICAgICB0YXJnZXQ9JChyZWFkbGlu
ayAiJHBhdGgiICYmIHByaW50ZiAnLicpIHx8IHJldHVybiAyCiAgICAgIHRhcmdldD0ke3RhcmdldCU/P30KICAgICAgY2FzZSAk
dGFyZ2V0IGluCiAgICAgICAgLyopIGN1cj0vOyB0YXJnZXQ9JHt0YXJnZXQjL30gOzsKICAgICAgZXNhYwogICAgICBwZW5kaW5n
PSR0YXJnZXQkc3VmZml4CiAgICBlbHNlCiAgICAgIGN1cj0kcGF0aAogICAgICBpZiBbIC1uICIkc3VmZml4IiBdICYmIFsgLWUg
IiRjdXIiIF07IHRoZW4KICAgICAgICBbIC1kICIkY3VyIiBdICYmIFsgLXggIiRjdXIiIF0gfHwgcmV0dXJuIDIKICAgICAgZmkK
ICAgIGZpCiAgZG9uZQogIFsgLWQgIiRjdXIiIF0gJiYgY29udGFpbnMgIiRjdXIiICIkMSIKKQojIFdoZXRoZXIgV1NMIHNoYXJl
cyB0aGUgZm9sZGVyIGZyb20gV2luZG93cy4gd3NscGF0aCBuYW1lcyB0aGUgZmlsZXMgb2YgdGhlCiMgZGlzdHJpYnV0aW9uIGl0
c2VsZiBcXHdzbC5sb2NhbGhvc3RcLi4uLCBvciBcXHdzbCRcLi4uIGluIG9sZGVyIHZlcnNpb25zLiBBCiMgZm9sZGVyIHRoYXQg
aXQgY2Fubm90IG5hbWUgY291bnRzIGFzIG9uZSBmcm9tIFdpbmRvd3MuCmZyb21fd2luZG93cygpIHsKICBbIC1uICIkd3NsIiBd
IHx8IHJldHVybiAxCiAgYW5zd2VyPSQod3NscGF0aCAtdyAiJDEiIDI+L2Rldi9udWxsKSB8fCByZXR1cm4gMAogICMgc2hlbGxj
aGVjayBkaXNhYmxlPVNDMTAwMwogIGNhc2UgJGFuc3dlciBpbgogICAgJ1xcd3NsLmxvY2FsaG9zdFwnKnwnXFx3c2wkXCcqKSBy
ZXR1cm4gMSA7OwogIGVzYWMKfQojIFRoZSB1c2VyJ3MgV2luZG93cyBwcm9maWxlLiBXaXRob3V0IHRoZSBlbmNvZGluZywgbGV0
dGVycyBvdXRzaWRlIHRoZQojIGNvbnNvbGUncyBjb2RlIHBhZ2Ugd291bGQgYXJyaXZlIGFzIHF1ZXN0aW9uIG1hcmtzLgp3aW5k
b3dzX2hvbWUoKSB7CiAgIyBzaGVsbGNoZWNrIGRpc2FibGU9U0MyMDE2CiAgYXNrPSdbQ29uc29sZV06Ok91dHB1dEVuY29kaW5n
ID0gTmV3LU9iamVjdCBUZXh0LlVURjhFbmNvZGluZyAkZmFsc2U7ICcKICAjIHNoZWxsY2hlY2sgZGlzYWJsZT1TQzIwMTYKICBh
c2s9JGFzaydbQ29uc29sZV06Ok91dC5Xcml0ZSgkZW52OlVTRVJQUk9GSUxFKScKICBhbnN3ZXI9JChwb3dlcnNoZWxsLmV4ZSAt
Tm9Qcm9maWxlIC1Ob25JbnRlcmFjdGl2ZSAtQ29tbWFuZCAiJGFzayIgXAogICAgPC9kZXYvbnVsbCAyPi9kZXYvbnVsbCkgJiYg
WyAtbiAiJGFuc3dlciIgXSB8fCByZXR1cm4gMQogIGFuc3dlcj0kKHdzbHBhdGggLXUgIiRhbnN3ZXIiIDI+L2Rldi9udWxsKSAm
JiBwaHlzaWNhbCAiJGFuc3dlciIgMj4vZGV2L251bGwKfQpwcm90ZWN0ZWRfd29ya3NwYWNlKCkgewogIGNvbnRhaW5zICIkMSIg
IiRob21lIiAmJiByZXR1cm4gMAogICMgVGhlIHdhbGsgZG93biB0byB0aGVzZSB0d28gYWxzbyBtZWV0cyB0aGUgcHJvZmlsZSBh
bmQgYWxsIGFib3ZlIGl0LgogIHdpbmRvd3M9CiAgaWYgZnJvbV93aW5kb3dzICIkMSI7IHRoZW4KICAgIHdpbmRvd3M9JCh3aW5k
b3dzX2hvbWUpIHx8IGZhaWwgNjkgIiQobXNnIHByaXZhdGVfcGF0aF91bnJlc29sdmVkKSIKICBmaQogICMgSG9zdCBJUEMgbG9j
YXRpb25zOiB0aGUgc2Vzc2lvbidzIHJ1bnRpbWUgZGlyZWN0b3J5LCB0aGUgcGVyLXVzZXIgb25lCiAgIyBvdXRzaWRlIG1hY09T
LCBhbmQgdGhlIFgxMSBzb2NrZXQgZGlyZWN0b3J5LiBBbiB1bmtub3duIE9TIGtlZXBzIHRoZQogICMgcGVyLXVzZXIgb25lIHJh
dGhlciB0aGFuIHJlZnVzaW5nIHRvIHN0YXJ0LgogIGNhc2UgJHtYREdfUlVOVElNRV9ESVItfSBpbgogICAgJyd8LyopIDs7CiAg
ICAqKSBmYWlsIDY5ICIkKG1zZyBwcml2YXRlX3BhdGhfdW5yZXNvbHZlZCkiIDs7CiAgZXNhYwogIHVzZXJfcnVudGltZT0vcnVu
L3VzZXIvJEtBT0lST19VSUQKICBbICIkKHVuYW1lIC1zIDI+L2Rldi9udWxsIHx8IDopIiAhPSBEYXJ3aW4gXSB8fCB1c2VyX3J1
bnRpbWU9CiAgZm9yIHByb3RlY3RlZCBpbiAiJHN0YXRlIiAiJGJ1bmRsZS9rYW9pcm8tdHJpYWwiICIkYnVuZGxlL2NvbXBvc2Uu
eWFtbCIgXAogICAgICAiJGhvbWUvLmRvY2tlciIgIiR7RE9DS0VSX0NPTkZJRzotJGhvbWUvLmRvY2tlcn0iICIkaG9tZS8uc3No
IiAiJHNvY2tldCIgXAogICAgICAiJHt3aW5kb3dzOiskd2luZG93cy8uZG9ja2VyfSIgIiR7d2luZG93czorJHdpbmRvd3MvLnNz
aH0iIFwKICAgICAgIiR7WERHX1JVTlRJTUVfRElSLX0iICIkdXNlcl9ydW50aW1lIiAvdG1wLy5YMTEtdW5peAogIGRvCiAgICAj
IEFuIGVtcHR5IHBhdGggd291bGQgcmVzb2x2ZSB0byAvIGFuZCBvdmVybGFwIGV2ZXJ5IGZvbGRlci4KICAgIFsgLW4gIiRwcm90
ZWN0ZWQiIF0gfHwgY29udGludWUKICAgIHJlc3VsdD0wCiAgICBwcm90ZWN0ZWRfcGF0aCAiJDEiICIkcHJvdGVjdGVkIiB8fCBy
ZXN1bHQ9JD8KICAgIGNhc2UgJHJlc3VsdCBpbgogICAgICAwKSByZXR1cm4gMCA7OwogICAgICAxKSA7OwogICAgICAqKSBmYWls
IDY5ICIkKG1zZyBwcml2YXRlX3BhdGhfdW5yZXNvbHZlZCkiIDs7CiAgICBlc2FjCiAgZG9uZQogIHJldHVybiAxCn0KCiMgVGhl
IG51bWJlcmVkIHN0ZXBzIG9mIGEgc2V0dXAgdGhhdCBzdGFydHMgd2l0aCB0aGUgZm9sZGVyIHF1ZXN0aW9uOiB0aGUKIyBmb2xk
ZXIsIHRoZW4gdGhlIHdpemFyZCdzIHN0ZXBzIHdoZW4gZXZlcnkgb2ZmZXJlZCBlbmdpbmUgaXMgY2hvc2VuLiBUaGUKIyBudW1i
ZXIgaXMgcHJpbnRlZCBiZWZvcmUgYW55IGltYWdlIGV4aXN0cywgc28gaXQgaXMgZml4ZWQgaGVyZS4gVGhlIHdpemFyZAojIHRl
c3QgcmVxdWlyZXMgaXQgdG8gZXF1YWwgMSArIHRoZSBsZW5ndGggb2YgdGhlIGxpc3QgaW4KIyBzdGFuZGFsb25lL3J1bm5lci9z
dGVwcy5tanMgKGlzc3VlICMxODA2KS4Kc2V0dXBfc3RlcHM9OApzdGVwc19kb25lPTAKd29ya3NwYWNlX2Zyb21fc3RhdGU9Cmlm
IFsgLWYgIiRzdGF0ZS93b3Jrc3BhY2UiIF07IHRoZW4KICBJRlM9IHJlYWQgLXIgd29ya3NwYWNlX2Zyb21fc3RhdGUgPCAiJHN0
YXRlL3dvcmtzcGFjZSIgfHwgOgpmaQppZiBbICIkYWN0aW9uIiAhPSBzZXR1cCBdICYmIFsgLWQgIiR3b3Jrc3BhY2VfZnJvbV9z
dGF0ZSIgXTsgdGhlbgogIEtBT0lST19XT1JLU1BBQ0U9JChwaHlzaWNhbCAiJHdvcmtzcGFjZV9mcm9tX3N0YXRlIikgfHwKICAg
IGZhaWwgNjkgIiQobXNnIHNhdmVkX2ZvbGRlcl91bm9wZW5hYmxlKSIKICBbICIkS0FPSVJPX1dPUktTUEFDRSIgPSAiJHdvcmtz
cGFjZV9mcm9tX3N0YXRlIiBdIHx8CiAgICBmYWlsIDY5ICIkKG1zZyBzYXZlZF9mb2xkZXJfbW92ZWQpIgogIHByb3RlY3RlZF93
b3Jrc3BhY2UgIiRLQU9JUk9fV09SS1NQQUNFIiAmJgogICAgZmFpbCA2OSAiJChtc2cgc2F2ZWRfZm9sZGVyX3ByaXZhdGUpIgpl
bHNlCiAgWyAtdCAzIF0gfHwgZmFpbCA2OSAiJChtc2cgZm9sZGVyX3Rlcm1pbmFsKSIKICBkZWZhdWx0X3dvcmtzcGFjZT0kS0FP
SVJPX1dPUktTUEFDRQogIGlmIFsgLWQgIiR3b3Jrc3BhY2VfZnJvbV9zdGF0ZSIgXSAmJgogICAgWyAiJChwaHlzaWNhbCAiJHdv
cmtzcGFjZV9mcm9tX3N0YXRlIikiID0gIiR3b3Jrc3BhY2VfZnJvbV9zdGF0ZSIgXTsgdGhlbgogICAgZGVmYXVsdF93b3Jrc3Bh
Y2U9JHdvcmtzcGFjZV9mcm9tX3N0YXRlCiAgZmkKICAjIEEgZm9sZGVyIHF1ZXN0aW9uIGFsd2F5cyBzdGFydHMgdGhlIG51bWJl
cmluZy4KICBwcmludGYgJyVzXG4oMS8lcykgJyAiJChtc2cgc3RlcHNfbm90ZSkiICIkc2V0dXBfc3RlcHMiID4mMgogIHN0ZXBz
X2RvbmU9MQogIG1zZ2Ygc2hhcmVkX2ZvbGRlcl9wcm9tcHQgIiRkZWZhdWx0X3dvcmtzcGFjZSIgPiYyCiAgSUZTPSByZWFkIC1y
IGZvbGRlciA8JjMgfHwgZXhpdCA3OAogIGZvbGRlcj0ke2ZvbGRlcjotJGRlZmF1bHRfd29ya3NwYWNlfQogIGNhc2UgJGZvbGRl
ciBpbgogICAgLyopIDs7CiAgICAnficpIGZvbGRlcj0kaG9tZSA7OwogICAgXH4vKikgZm9sZGVyPSRob21lLyR7Zm9sZGVyIz8/
fSA7OwogICAgKikgZm9sZGVyPSRQV0QvJGZvbGRlciA7OwogIGVzYWMKICBbICIkZm9sZGVyIiA9ICIkKHByaW50ZiAnJXMnICIk
Zm9sZGVyIiB8IExDX0FMTD1DIHRyIC1kICdbOmNudHJsOl0nKSIgXSB8fAogICAgZmFpbCA2NCAiJChtc2cgZm9sZGVyX2NvbnRy
b2xfY2hhcikiCiAgaWYgWyAiJGZvbGRlciIgPSAiJEtBT0lST19XT1JLU1BBQ0UiIF0gJiYgWyAhIC1lICIkZm9sZGVyIiBdICYm
CiAgICBbICEgLUwgIiRmb2xkZXIiIF07IHRoZW4gbWtkaXIgIiRmb2xkZXIiOyBmaQogIEtBT0lST19XT1JLU1BBQ0U9JChwaHlz
aWNhbCAiJGZvbGRlciIpIHx8CiAgICBmYWlsIDY5ICIkKG1zZyBmb2xkZXJfbWlzc2luZykiCiAgcHJvdGVjdGVkX3dvcmtzcGFj
ZSAiJEtBT0lST19XT1JLU1BBQ0UiICYmCiAgICBmYWlsIDY5ICIkKG1zZyBmb2xkZXJfcHJpdmF0ZSkiCiAgaWYgWyAhIC1PICIk
S0FPSVJPX1dPUktTUEFDRSIgXSB8fCBbICEgLXcgIiRLQU9JUk9fV09SS1NQQUNFIiBdIHx8CiAgICBbICEgLXIgIiRLQU9JUk9f
V09SS1NQQUNFIiBdIHx8IFsgISAteCAiJEtBT0lST19XT1JLU1BBQ0UiIF07IHRoZW4KICAgIGZhaWwgNjkgIiQobXNnIGZvbGRl
cl9vd25lcikiCiAgZmkKICBjb250ZW50cz0kKGxzIC1BICIkS0FPSVJPX1dPUktTUEFDRSIpIHx8CiAgICBmYWlsIDY5ICIkKG1z
ZyBmb2xkZXJfaW5zcGVjdCkiCiAgaWYgWyAtbiAiJGNvbnRlbnRzIiBdICYmCiAgICBbICIkS0FPSVJPX1dPUktTUEFDRSIgIT0g
IiR3b3Jrc3BhY2VfZnJvbV9zdGF0ZSIgXTsgdGhlbgogICAgcHJpbnRmICclc1xuJyAiJChtc2cgZm9sZGVyX2FnZW50c193YXJu
aW5nKSIgXAogICAgICAiJChtc2cgZm9sZGVyX3NldHRpbmdzX3dhcm5pbmcpIiA+JjIKICAgIGNvbmZpcm0gIiQobXNnIGZvbGRl
cl9jb25maXJtKSIgeSB8fCBleGl0IDc4CiAgZmkKZmkKCmxhc3Q9JChjYXQgIiRzdGF0ZS9yZWxlYXNlIiAyPi9kZXYvbnVsbCB8
fCA6KQpzZXJ2ZXJfc3RhdGU9JChkb2NrZXIgdm9sdW1lIGxzIC1xIC0tZmlsdGVyICJuYW1lPV4ke3Byb2plY3R9X3NlcnZlci1z
dGF0ZSQiKSB8fAogIGRvY2tlcl9mYWlsZWQKaWYgeyBbIC1uICIkbGFzdCIgXSAmJiBbICIkbGFzdCIgIT0gIiRyZWxlYXNlIiBd
OyB9IHx8CiAgeyBbIC16ICIkbGFzdCIgXSAmJiBbIC1uICIkc2VydmVyX3N0YXRlIiBdOyB9OyB0aGVuCiAgWyAtdCAzIF0gfHwg
ZmFpbCA3OCAiJChtc2cgdmVyc2lvbl90ZXJtaW5hbCkiCiAgcHJldmlvdXM9JHtsYXN0Oi0kKG1zZyB1bmtub3duX3ZlcnNpb24p
fQogIG1zZ2YgdmVyc2lvbl9jaGFuZ2UgIiRyZWxlYXNlIiAiJHByZXZpb3VzIiA+JjIKICBwcmludGYgJ1xuJXNcbicgIiQobXNn
IHZlcnNpb25fb2xkZXIpIiA+JjIKICBjb25maXJtICIkKG1zZyB2ZXJzaW9uX2NvbmZpcm0pIiB5IHx8IGV4aXQgNzgKICBjb21w
b3NlIC0tcHJvZmlsZSBzZXR1cCBwdWxsIHx8IGRvY2tlcl9mYWlsZWQKICBkb3duIHx8IGRvY2tlcl9mYWlsZWQKICBjYWNoZT0k
e3Byb2plY3R9X2VuZ2luZS1jYWNoZQogIGNhY2hlX2V4aXN0cz0kKGRvY2tlciB2b2x1bWUgbHMgLXEgLS1maWx0ZXIgIm5hbWU9
XiRjYWNoZSQiKSB8fCBkb2NrZXJfZmFpbGVkCiAgaWYgWyAtbiAiJGNhY2hlX2V4aXN0cyIgXTsgdGhlbgogICAgb3ducyB2b2x1
bWUgIiRjYWNoZSIgfHwgZmFpbCA2OSAiJChtc2cgY2FjaGVfZm9yZWlnbikiCiAgICBkb2NrZXIgdm9sdW1lIHJtICIkY2FjaGUi
IHx8IGRvY2tlcl9mYWlsZWQKICBmaQpmaQoKaWYgWyAiJEtBT0lST19XT1JLU1BBQ0UiICE9ICIkd29ya3NwYWNlX2Zyb21fc3Rh
dGUiIF07IHRoZW4KICBwcm9iZT0kKG1rdGVtcCAtZCAiJEtBT0lST19XT1JLU1BBQ0UvLmthb2lyby1jaGVjay5YWFhYWFhYWCIp
CiAgbWFya2VyPSR7cHJvYmUjIyovfQogIHByaW50ZiAnaG9zdFxuJyA+ICIkcHJvYmUvaG9zdCIKICAjIFRoZSBtYXJrZXIgYXJn
dW1lbnQgZXhwYW5kcyBpbiB0aGUgcnVubmVyIGNvbnRhaW5lci4KICAjIHNoZWxsY2hlY2sgZGlzYWJsZT1TQzIwMTYKICBpZiBj
b21wb3NlIHJ1biAtLXJtIC0tbm8tZGVwcyAtVCAtLWVudHJ5cG9pbnQgc2ggcnVubmVyIC1lYyAnCiAgICAgIHRlc3QgIiQoY2F0
ICIvd29ya3NwYWNlLyQxL2hvc3QiKSIgPSBob3N0CiAgICAgIHByaW50ZiAiY29udGFpbmVyXG4iID4+ICIvd29ya3NwYWNlLyQx
L2hvc3QiCiAgICAgIHByaW50ZiAicnVubmVyXG4iID4gIi93b3Jrc3BhY2UvJDEvcnVubmVyIgogICAgJyBwcm9iZSAiJG1hcmtl
ciIgJiYKICAgIFsgIiQoY2F0ICIkcHJvYmUvaG9zdCIpIiA9ICIkKHByaW50ZiAnaG9zdFxuY29udGFpbmVyJykiIF0gJiYKICAg
IFsgLU8gIiRwcm9iZS9ydW5uZXIiIF0gJiYgcHJpbnRmICdob3N0XG4nID4+ICIkcHJvYmUvcnVubmVyIjsgdGhlbgogICAgcHJv
YmVfb2s9eWVzCiAgZWxzZQogICAgcHJvYmVfb2s9CiAgZmkKICBjbGVhbnVwX3Byb2JlCiAgWyAtbiAiJHByb2JlX29rIiBdIHx8
CiAgICBmYWlsIDY5ICIkKG1zZyBmb2xkZXJfcHJvYmUpIgogIHJlY29yZCB3b3Jrc3BhY2UgIiRLQU9JUk9fV09SS1NQQUNFIgpm
aQoKb3JwaGFucz0kKGRvY2tlciBjb250YWluZXIgbHMgLWFxIFwKICAtLWZpbHRlciAibGFiZWw9Y29tLmRvY2tlci5jb21wb3Nl
LnByb2plY3Q9JHByb2plY3QiIFwKICAtLWZpbHRlciAnbGFiZWw9Y29tLmRvY2tlci5jb21wb3NlLnNlcnZpY2U9c2V0dXAnKSB8
fCBkb2NrZXJfZmFpbGVkCmlmIFsgLW4gIiRvcnBoYW5zIiBdOyB0aGVuIGRvd24gfHwgZG9ja2VyX2ZhaWxlZDsgZmkKc2V0dXBf
ZmFpbGVkKCkgewogIGZhaWwgNjkgIiQobXNnIHNldHVwX3N0YXRlKSIKfQpzZXR1cF9zdGF0dXM9MAojIFVubGluayB0aGUgZGlh
Z25vc3RpYyBhcyBzb29uIGFzIGJvdGggZGVzY3JpcHRvcnMgYXJlIG9wZW4uCmNoZWNrX2xvZz0kKG1rdGVtcCAiJHN0YXRlLy5j
aGVjay5YWFhYWFhYWCIpIHx8IHNldHVwX2ZhaWxlZApleGVjIDU8IiRjaGVja19sb2ciCmV4ZWMgNj4iJGNoZWNrX2xvZyIKdW5s
aW5rICIkY2hlY2tfbG9nIgpjaGVja19sb2c9CiMgQSBzdWJzaGVsbCB3b3VsZCBoaWRlIHRoZSBjbGllbnQgUElEIGZyb20gdGhl
IHRyYXAuIFJlZGlyZWN0IG9ubHkgRG9ja2VyCiMgc28gdGhlIHRyYXAgY2FuIHN0aWxsIHJlcG9ydCBhbiBpbnRlcnJ1cHRpb24g
d2hpbGUgY29tcG9zZSB3YWl0cy4KY2hpbGRfZXJyPTYKY29tcG9zZSBydW4gLS1ybSAtLW5vLWRlcHMgLVQgc2V0dXAgY2hlY2sg
fHwgc2V0dXBfc3RhdHVzPSQ/CmNoaWxkX2Vycj0yCmlmIFsgIiRzZXR1cF9zdGF0dXMiIC1uZSA3OCBdOyB0aGVuIGNhdCA8JjUg
PiYyOyBmaQpleGVjIDU8Ji0gNj4mLQpjYXNlICRzZXR1cF9zdGF0dXMgaW4KICAwKSA7OwogIDc4KSBhY3Rpb249c2V0dXAgOzsK
ICAqKSBzZXR1cF9mYWlsZWQgOzsKZXNhYwojIFRoZSBmb2xkZXIgd2FzIG51bWJlcmVkIGJ1dCBzZXR1cCBpcyBjb21wbGV0ZSwg
c28gbm8gd2l6YXJkIGZvbGxvd3MuIFdoYXQgaXMKIyBsZWZ0IGlzIHRoZSBzdGFydCwgd2hpY2ggdGhlIHdpemFyZCB3b3VsZCBo
YXZlIGNvdW50ZWQgYXMgaXRzIGxhc3Qgc3RlcC4KaWYgWyAiJHN0ZXBzX2RvbmUiID0gMSBdICYmIFsgIiRhY3Rpb24iICE9IHNl
dHVwIF07IHRoZW4KICBwcmludGYgJyVzXG4oMi8yKSAlc1xuJyAiJChtc2cgc2V0dXBfYWxyZWFkeSkiICIkKG1zZyBzdGFydF9o
ZWFkaW5nKSIgPiYyCmZpCmlmIFsgIiRhY3Rpb24iID0gc2V0dXAgXSAmJiBbIC16ICIkb3JwaGFucyIgXTsgdGhlbiBkb3duIHx8
IGRvY2tlcl9mYWlsZWQ7IGZpCgpzdGFydF9zZXJ2ZXIoKSB7CiAgY29tcG9zZSB1cCAtZCAtLXdhaXQgLS13YWl0LXRpbWVvdXQg
NDUgc2VydmVyIHx8CiAgICBmYWlsIDY5ICIkKG1zZyBzZXJ2ZXJfc3RhcnQpIgp9CnB1Ymxpc2hlZF9wb3J0KCkgewogIFsgIiQo
Y29tcG9zZSBwb3J0IHNlcnZlciA0MDAwKSIgPSAnMTI3LjAuMC4xOjQwMDAnIF0KfQpyZWNvcmQgcmVsZWFzZSAiJHJlbGVhc2Ui
CnN0YXJ0X3NlcnZlcgppZiAhIHB1Ymxpc2hlZF9wb3J0OyB0aGVuCiAgZG93biB8fCBkb2NrZXJfZmFpbGVkCiAgc3RhcnRfc2Vy
dmVyCiAgcHVibGlzaGVkX3BvcnQgfHwgZmFpbCA2OSAiJChtc2cgcG9ydF92ZXJpZnkpIgpmaQoKaWYgWyAiJGFjdGlvbiIgPSBz
ZXR1cCBdOyB0aGVuCiAgWyAtdCAzIF0gfHwgZmFpbCA2OSAiJChtc2cgc2V0dXBfdGVybWluYWwpIgogICMgUGFpcmluZyB3YWl0
cyBmb3IgY2xpZW50cyB0aGF0IGlnbm9yZSBIVVA7IHRoZSBuZXh0IGxhdW5jaCBjbGVhbnMgdXAuCiAgcGFpcmluZz0kKAogICAg
ewogICAgICB7IHNlbnQ9MAogICAgICAgIGNvbXBvc2UgZXhlYyAtVCBzZXJ2ZXIgL2FwcC9iaW4vc3RhbmRhbG9uZS1zZXJ2ZXIg
cnVubmVyLWlkZW50aXR5IFwKICAgICAgICAgIDI+L2Rldi9udWxsIDU+Ji0gfHwgc2VudD0kPwogICAgICAgIHByaW50ZiAnc2Vu
ZGVyPSVzXG4nICIkc2VudCIgPiY1OyB9IHwKICAgICAgICB7IHJlY2VpdmVkPTAKICAgICAgICAgIGRjIHJ1biAtLXJtIC0tbm8t
ZGVwcyAtVCBzZXR1cCBwcm92aXNpb24gPi9kZXYvbnVsbCAyPiYxIDU+Ji0gfHwKICAgICAgICAgICAgcmVjZWl2ZWQ9JD8KICAg
ICAgICAgIHByaW50ZiAncmVjZWl2ZXI9JXNcbicgIiRyZWNlaXZlZCIgPiY1OyB9CiAgICB9IDU+JjEKICApCiAgaWYgISBwcmlu
dGYgJyVzXG4nICIkcGFpcmluZyIgfCBncmVwIC1xeCAnc2VuZGVyPTAnIHx8CiAgICAhIHByaW50ZiAnJXNcbicgIiRwYWlyaW5n
IiB8IGdyZXAgLXF4ICdyZWNlaXZlcj0wJzsgdGhlbgogICAgZmFpbCA2OSAiJChtc2cgcGFpcmluZykiCiAgZmkKICBkYyBydW4g
LS1ybSAtLW5vLWRlcHMgLWUgIktBT0lST19MQU5HPSRsYW5nIiBcCiAgICAtZSAiS0FPSVJPX1NURVBTX0RPTkU9JHN0ZXBzX2Rv
bmUiIHNldHVwIHdpemFyZCA8JjMgfHwKICAgIGV4aXQgIiQ/IgpmaQoKcnVubmVyX3VucmVnaXN0ZXJlZCgpIHsKICBwcmludGYg
JyVzXG4nICIkKG1zZyBydW5uZXJfdW5yZWdpc3RlcmVkKSIgPiYyCiAgaWYgWyAtbiAiJDEiIF07IHRoZW4KICAgIG5hbWU9JChk
b2NrZXIgY29udGFpbmVyIGluc3BlY3QgLS1mb3JtYXQgJ3t7Lk5hbWV9fScgIiQxIiAyPi9kZXYvbnVsbCkgfHwKICAgICAgbmFt
ZT0KICAgIG5hbWU9JHtuYW1lIy99CiAgICBjYXNlICRuYW1lIGluCiAgICAgICcnfFshYS16QS1aMC05XSp8KlshYS16QS1aMC05
Xy4tXSopIDs7CiAgICAgICopCiAgICAgICAgcHJpbnRmICclc1xuJyAiJChtc2cgcnVubmVyX2xvZ19oaW50KSIgPiYyCiAgICAg
ICAgcHJpbnRmICcgIGRvY2tlciBsb2dzICVzXG4nICIkbmFtZSIgPiYyIDs7CiAgICBlc2FjCiAgZmkKICBmYWlsIDY5ICIkKG1z
ZyBydW5uZXJfcmV2aWV3KSIKfQoKcnVubmluZz0kKGNvbXBvc2UgcHMgLS1zdGF0dXMgcnVubmluZyAtcSBydW5uZXIpIHx8IGRv
Y2tlcl9mYWlsZWQKaWYgWyAteiAiJHJ1bm5pbmciIF07IHRoZW4KICAjIEEgc3RhcnQgdGhhdCBmZXRjaGVzIGFuIGVuZ2luZSBh
Z2FpbiBzYXlzIHNvIGluIHRoZSB1c2VyJ3MgbGFuZ3VhZ2UuCiAgY29tcG9zZSBydW4gLS1ybSAtLW5vLWRlcHMgLVQgLWUgIktB
T0lST19MQU5HPSRsYW5nIiBzZXR1cCBlbmdpbmVzIHx8CiAgICBmYWlsIDY5ICIkKG1zZyBlbmdpbmVzX2ZhaWxlZCkiCiAgY29t
cG9zZSB1cCAtZCAtLW5vLWRlcHMgcnVubmVyIHx8IGRvY2tlcl9mYWlsZWQKICBydW5uZXI9JChjb21wb3NlIHBzIC0tYWxsIC1x
IHJ1bm5lcikgfHwgZG9ja2VyX2ZhaWxlZAogIFsgLW4gIiRydW5uZXIiIF0gfHwgcnVubmVyX3VucmVnaXN0ZXJlZCAiJHJ1bm5l
ciIKICBzaW5jZT0kKGRvY2tlciBjb250YWluZXIgaW5zcGVjdCAtLWZvcm1hdCAne3suU3RhdGUuU3RhcnRlZEF0fX0nICIkcnVu
bmVyIikgfHwKICAgIHJ1bm5lcl91bnJlZ2lzdGVyZWQgIiRydW5uZXIiCiAgYXR0ZW1wdHM9MzAKICB1bnRpbCBkb2NrZXIgbG9n
cyAtLXNpbmNlICIkc2luY2UiICIkcnVubmVyIiAyPiYxIHwKICAgIExDX0FMTD1DIGdyZXAgLUVxICdecnVubmVyOiAocmUtKT9y
ZWdpc3RlcmVkIGhvc3Q9dHJpYWwtW2EtZjAtOV17MTZ9JCc7IGRvCiAgICBbICIkYXR0ZW1wdHMiIC1ndCAwIF0gfHwgcnVubmVy
X3VucmVnaXN0ZXJlZCAiJHJ1bm5lciIKICAgIGF0dGVtcHRzPSQoKGF0dGVtcHRzIC0gMSkpCiAgICBzbGVlcCAxCiAgZG9uZQpm
aQoKcmVzcG9uc2U9JChjb21wb3NlIGV4ZWMgLVQgc2VydmVyIC9hcHAvYmluL2thb2lyb19zZXJ2ZXIgZXZhbCBcCiAgJ0thb2ly
b1NlcnZlci5MYXVuY2hUaWNrZXQucHJpbnQhKCknIDI+L2Rldi9udWxsICYmIHByaW50ZiAnLicpIHx8CiAgZmFpbCA2OSAiJCht
c2cgdGlja2V0X2lzc3VlKSIKbmV3bGluZT0nCicKY29kZT0ke3Jlc3BvbnNlJSIkbmV3bGluZS4ifQppZiBbICIkeyNjb2RlfSIg
LW5lIDQzIF0gfHwgWyAiJHJlc3BvbnNlIiAhPSAiJGNvZGUkbmV3bGluZS4iIF07IHRoZW4KICBmYWlsIDY5ICIkKG1zZyB0aWNr
ZXRfaW52YWxpZCkiCmZpCmNhc2UgJGNvZGUgaW4KICAqWyFBLVphLXowLTlfLV0qKSBmYWlsIDY5ICIkKG1zZyB0aWNrZXRfaW52
YWxpZCkiIDs7CmVzYWMKdXJsPSJodHRwOi8vMTI3LjAuMC4xOjQwMDAvP2xhdW5jaF90aWNrZXQ9JGNvZGUiCmNhc2UgJCh1bmFt
ZSAtcykgaW4gRGFyd2luKSBvcGVuZXI9b3BlbiA7OyAqKSBvcGVuZXI9eGRnLW9wZW4gOzsgZXNhYwppZiBbIC1uICIkd3NsIiBd
ICYmIFsgLXogIiR7QlJPV1NFUi19IiBdICYmCiAgY29tbWFuZCAtdiBwb3dlcnNoZWxsLmV4ZSA+L2Rldi9udWxsIDI+JjE7IHRo
ZW4KICAjIE9wZW4gdGhlIGJyb3dzZXIgb2YgV2luZG93cy4gVGhlIGxpbmsgZ29lcyB0aHJvdWdoIHN0YW5kYXJkIGlucHV0IGJl
Y2F1c2UKICAjIHRoZSBXaW5kb3dzIGV2ZW50IGxvZyBrZWVwcyB0aGUgYXJndW1lbnRzIG9mIFBvd2VyU2hlbGwuCiAgY2xlYW51
cAogIGlmIHByaW50ZiAnJXNcbicgIiR1cmwiIHwgcG93ZXJzaGVsbC5leGUgLU5vUHJvZmlsZSAtTm9uSW50ZXJhY3RpdmUgXAog
ICAgLUNvbW1hbmQgJ1N0YXJ0LVByb2Nlc3MgKFtDb25zb2xlXTo6SW4uUmVhZExpbmUoKSknID4vZGV2L251bGwgMj4mMQogIHRo
ZW4gZXhpdCAwOyBmaQplbGlmIGNvbW1hbmQgLXYgIiRvcGVuZXIiID4vZGV2L251bGwgMj4mMTsgdGhlbgogICh0cmFwICcnIEhV
UDsgZXhlYyAiJG9wZW5lciIgIiR1cmwiKSA8L2Rldi9udWxsID4vZGV2L251bGwgMj4mMSAzPCYtICYKICBicm93c2VyPSQhCiAg
Y2xlYW51cAogIHNsZWVwIDIKICBpZiBraWxsIC0wICIkYnJvd3NlciIgMj4vZGV2L251bGwgfHwgd2FpdCAiJGJyb3dzZXIiOyB0
aGVuIGV4aXQgMDsgZmkKZWxzZQogIGNsZWFudXAKZmkKWyAtdCAzIF0gfHwgZmFpbCA2OSAiJChtc2cgb3Blbl90ZXJtaW5hbCki
CnByaW50ZiAnJXNcbiVzXG4nICIkKG1zZyBvcGVuX2xpbmspIiAiJHVybCIgPi9kZXYvdHR5Cg==
'@
  'compose.yaml' = @'
bmFtZToga2FvaXJvLXRyaWFsCngtdHJpYWwtbGFiZWxzOiAmdHJpYWwtbGFiZWxzCiAgb3JnLmthb2lyby5zdGFuZGFsb25lOiAi
dHJ1ZSIKc2VydmljZXM6CiAgc2VydmVyOgogICAgbGFiZWxzOiAqdHJpYWwtbGFiZWxzCiAgICBpbWFnZTogIiR7S0FPSVJPX1NF
UlZFUl9JTUFHRTo/U2V0IEtBT0lST19TRVJWRVJfSU1BR0V9IgogICAgcG9ydHM6IFsiMTI3LjAuMC4xOjQwMDA6NDAwMCJdCiAg
ICBoZWFsdGhjaGVjazoKICAgICAgdGVzdDoKICAgICAgICAtIENNRAogICAgICAgIC0gYmFzaAogICAgICAgIC0gLWVjCiAgICAg
ICAgLSA+CiAgICAgICAgICBleGVjIDM8Pi9kZXYvdGNwLzEyNy4wLjAuMS80MDAwOwogICAgICAgICAgcHJpbnRmICclc1xyXG4n
ICdHRVQgL2FwaS9oZWFsdGggSFRUUC8xLjEnICdIb3N0OiBsb2NhbGhvc3QnCiAgICAgICAgICAnQ29ubmVjdGlvbjogY2xvc2Un
ICcnID4mMzsKICAgICAgICAgIElGUz0gcmVhZCAtciBzdGF0dXMgPCYzOwogICAgICAgICAgW1sgIiQkc3RhdHVzIiA9PSAnSFRU
UC8xLjEgMjAwICcqIF1dCiAgICAgIGludGVydmFsOiAxcwogICAgICB0aW1lb3V0OiAzcwogICAgICByZXRyaWVzOiAzNQogICAg
ZW52aXJvbm1lbnQ6CiAgICAgIEtBT0lST19QTEFJTl9IVFRQOiAidHJ1ZSIKICAgICAgS0FPSVJPX1NUQU5EQUxPTkU6ICJ0cnVl
IgogICAgICBQSFhfSE9TVDogbG9jYWxob3N0CiAgICAgIFBPUlQ6ICI0MDAwIgogICAgICBSRUxFQVNFX0RJU1RSSUJVVElPTjog
bm9uZQogICAgICBLQU9JUk9fU0VTU0lPTl9QT0lOVEVSU19QQVRIOiAvdmFyL2xpYi9rYW9pcm8vc2Vzc2lvbl9wb2ludGVycy5k
ZXRzCiAgICAgIEtBT0lST19BR0VOVF9ESVJFQ1RPUllfUEFUSDogL3Zhci9saWIva2FvaXJvL2FnZW50X2RpcmVjdG9yeS5kZXRz
CiAgICAgIEtBT0lST19QRVJNSVNTSU9OX01PREVTX1BBVEg6IC92YXIvbGliL2thb2lyby9wZXJtaXNzaW9uX21vZGVzLmRldHMK
ICAgICAgS0FPSVJPX1BFUk1JU1NJT05fU0VUVElOR1NfUEFUSDogL3Zhci9saWIva2FvaXJvL3Blcm1pc3Npb25fc2V0dGluZ3Mu
ZGV0cwogICAgICBLQU9JUk9fREVMSVZFUllfUE9MSUNJRVNfUEFUSDogL3Zhci9saWIva2FvaXJvL2RlbGl2ZXJ5X3BvbGljaWVz
LmRldHMKICAgICAgS0FPSVJPX0NMRUFSX1dBVEVSTUFSS1NfUEFUSDogL3Zhci9saWIva2FvaXJvL2NsZWFyX3dhdGVybWFya3Mu
ZGV0cwogICAgICBLQU9JUk9fU0VTU0lPTl9TVEFSVFNfUEFUSDogL3Zhci9saWIva2FvaXJvL3Nlc3Npb25fc3RhcnRzLmRldHMK
ICAgICAgS0FPSVJPX0lOR1JFU1NfT1JERVJfUEFUSDogL3Zhci9saWIva2FvaXJvL2luZ3Jlc3Nfb3JkZXIuZGV0cwogICAgICBL
QU9JUk9fREVMSVZFUllfU1RBVEVTX1BBVEg6IC92YXIvbGliL2thb2lyby9kZWxpdmVyeV9zdGF0ZXMuZGV0cwogICAgICBLQU9J
Uk9fV09SS19TVE9SRV9QQVRIOiAvdmFyL2xpYi9rYW9pcm8vd29ya19zdG9yZS5kZXRzCiAgICAgIEtBT0lST19VU0VSU19QQVRI
OiAvdmFyL2xpYi9rYW9pcm8vdXNlcnMuZGV0cwogICAgICBLQU9JUk9fVE9LRU5fREVOWUxJU1RfUEFUSDogL3Zhci9saWIva2Fv
aXJvL3Rva2VuX2RlbnlsaXN0LmRldHMKICAgICAgS0FPSVJPX1NFU1NJT05fTElGRUNZQ0xFX0VWRU5UU19QQVRIOiAvdmFyL2xp
Yi9rYW9pcm8vc2Vzc2lvbl9saWZlY3ljbGVfZXZlbnRzLmRldHMKICAgICAgS0FPSVJPX0FHRU5UX1NUQVRVU19MSU5FU19QQVRI
OiAvdmFyL2xpYi9rYW9pcm8vYWdlbnRfc3RhdHVzX2xpbmVzLmRldHMKICAgICAgS0FPSVJPX1JPT01TX1BBVEg6IC92YXIvbGli
L2thb2lyby9yb29tcy5kZXRzCiAgICAgIEtBT0lST19QRVJTT05BX0NBQ0hFX0RJUjogL3Zhci9saWIva2FvaXJvL3BlcnNvbmEt
Y2FjaGUKICAgIHZvbHVtZXM6CiAgICAgIC0gc2VydmVyLXN0YXRlOi92YXIvbGliL2thb2lybwoKICBzZXR1cDoKICAgIGxhYmVs
czogKnRyaWFsLWxhYmVscwogICAgcHJvZmlsZXM6IFtzZXR1cF0KICAgIGltYWdlOiAiJHtLQU9JUk9fUlVOTkVSX0lNQUdFOj9T
ZXQgS0FPSVJPX1JVTk5FUl9JTUFHRX0iCiAgICB1c2VyOiAiJHtLQU9JUk9fVUlEOj9TZXQgS0FPSVJPX1VJRH06JHtLQU9JUk9f
R0lEOj9TZXQgS0FPSVJPX0dJRH0iCiAgICBpbml0OiB0cnVlCiAgICBjb21tYW5kOiBbInByb3Zpc2lvbiJdCiAgICAjIFdvcmtz
cGFjZSB0cnVzdCBpcyByZWNvcmRlZCBhbmQgY2hlY2tlZCBmb3IgdGhpcyBleGFjdCBwYXRoIHN0cmluZy4KICAgIGVudmlyb25t
ZW50OgogICAgICBLQU9JUk9fVFJJQUxfSE9TVF9GT0xERVI6ICIke0tBT0lST19XT1JLU1BBQ0U6P1NldCBLQU9JUk9fV09SS1NQ
QUNFfSIKICAgIGxvZ2dpbmc6CiAgICAgIGRyaXZlcjogbm9uZQogICAgdm9sdW1lczoKICAgICAgLSBydW5uZXItc3RhdGU6L3N0
YXRlCiAgICAgIC0gZW5naW5lLWNhY2hlOi9vcHQva2FvaXJvL2VuZ2luZXMKCiAgcnVubmVyOgogICAgbGFiZWxzOiAqdHJpYWwt
bGFiZWxzCiAgICBpbWFnZTogIiR7S0FPSVJPX1JVTk5FUl9JTUFHRTo/U2V0IEtBT0lST19SVU5ORVJfSU1BR0V9IgogICAgdXNl
cjogIiR7S0FPSVJPX1VJRDo/U2V0IEtBT0lST19VSUR9OiR7S0FPSVJPX0dJRDo/U2V0IEtBT0lST19HSUR9IgogICAgaW5pdDog
dHJ1ZQogICAgZGVwZW5kc19vbjogW3NlcnZlcl0KICAgIGVudmlyb25tZW50OgogICAgICBLQU9JUk9fVFJJQUxfSE9TVF9GT0xE
RVI6ICIke0tBT0lST19XT1JLU1BBQ0U6P1NldCBLQU9JUk9fV09SS1NQQUNFfSIKICAgIHZvbHVtZXM6CiAgICAgIC0gcnVubmVy
LXN0YXRlOi9zdGF0ZQogICAgICAtIGVuZ2luZS1jYWNoZTovb3B0L2thb2lyby9lbmdpbmVzCiAgICAgIC0gdHlwZTogYmluZAog
ICAgICAgIHNvdXJjZTogIiR7S0FPSVJPX1dPUktTUEFDRTo/U2V0IEtBT0lST19XT1JLU1BBQ0V9IgogICAgICAgIHRhcmdldDog
L3dvcmtzcGFjZQogICAgICAgIGJpbmQ6CiAgICAgICAgICBjcmVhdGVfaG9zdF9wYXRoOiBmYWxzZQoKdm9sdW1lczoKICBzZXJ2
ZXItc3RhdGU6CiAgICBsYWJlbHM6ICp0cmlhbC1sYWJlbHMKICBydW5uZXItc3RhdGU6CiAgICBsYWJlbHM6ICp0cmlhbC1sYWJl
bHMKICBlbmdpbmUtY2FjaGU6CiAgICBsYWJlbHM6ICp0cmlhbC1sYWJlbHMKbmV0d29ya3M6CiAgZGVmYXVsdDoKICAgIGxhYmVs
czogKnRyaWFsLWxhYmVscwo=
'@
  'kaoiro-trial-windows.cmd' = @'
QGVjaG8gb2ZmDQpyZW0gU3RhcnQgdGhlIHRyaWFsIGluIHRoZSBkZWZhdWx0IFdTTCBkaXN0cmlidXRpb24uIFdvcmtzIGZyb20g
YSBkb3VibGUNCnJlbSBjbGljaywgQ29tbWFuZCBQcm9tcHQgYW5kIFBvd2VyU2hlbGwuIEtlZXAgdGhpcyBmaWxlIGluIEFTQ0lJ
IHdpdGggQ1JMRg0KcmVtIGxpbmUgZW5kczogY21kLmV4ZSBsb3NlcyBpdHMgcGxhY2UgaW4gYSBmaWxlIHdpdGggSmFwYW5lc2Ug
dGV4dC4NCnNldGxvY2FsDQppZiBub3QgZGVmaW5lZCBLQU9JUk9fTEFORyBmb3IgL2YgInRva2Vucz0zIiAlJWwgaW4gKCdyZWcg
cXVlcnkgIkhLQ1VcQ29udHJvbCBQYW5lbFxJbnRlcm5hdGlvbmFsIiAvdiBMb2NhbGVOYW1lIDJePm51bCcpIGRvIHNldCAiS0FP
SVJPX0xBTkc9JSVsIg0KaWYgbm90IGV4aXN0ICIlfmRwMGthb2lyby10cmlhbCIgZ290byBleHRyYWN0DQpzZXQgIldTTEVOVj1L
QU9JUk9fTEFORy91OiVXU0xFTlYlIg0Kd3NsLmV4ZSAtLWNkICIlfmRwMC4iIC1lIHRlc3QgLWYga2FvaXJvLXRyaWFsDQpzZXQg
ImNvZGU9JWVycm9ybGV2ZWwlIg0KaWYgbm90ICIlY29kZSUiPT0iMCIgZ290byB3c2wNCndzbC5leGUgLS1jZCAiJX5kcDAuIiAt
ZSBzaCAuL2thb2lyby10cmlhbCAlKg0Kc2V0ICJjb2RlPSVlcnJvcmxldmVsJSINCmlmICIlY29kZSUiPT0iMCIgaWYgIiV+MSI9
PSIiIGdvdG8gd2luZG93DQppZiAiJWNvZGUlIj09IjAiIGlmICIlfjEiPT0ic2V0dXAiIGdvdG8gd2luZG93DQppZiBub3QgIiV+
MSI9PSIiIGV4aXQgL2IgJWNvZGUlDQpnb3RvIHN0b3ANCg0KOndpbmRvdw0KcmVtIEtlZXAgdGhpcyBvbiBvbmUgbGluZS4gQW4g
dXBkYXRlIG1heSByZXBsYWNlIHRoaXMgZmlsZSB3aGlsZSBpdCB3YWl0cywNCnJlbSBhbmQgY21kLmV4ZSByZWFkcyB0aGUgbmV4
dCBsaW5lIG9ubHkgd2hlbiBpdCBuZWVkcyBpdC4NCndzbC5leGUgLS1jZCAiJX5kcDAuIiAtZSBzaCAuL2thb2lyby10cmlhbCB3
aW5kb3cgfHwgcGF1c2UgJiBleGl0IC9iIDANCg0KOmV4dHJhY3QNCnNldCAiY29kZT02OSINCmVjaG8gRXh0cmFjdCB0aGUgd2hv
bGUgZG93bmxvYWRlZCBhcmNoaXZlIGZpcnN0Lg0KZWNobyBUaGVuIG9wZW4gdGhpcyBmaWxlIGluIHRoZSBleHRyYWN0ZWQgZm9s
ZGVyLg0KZ290byBzdG9wDQoNCjp3c2wNCmVjaG8gVGhlIHRyaWFsIGNvdWxkIG5vdCBzdGFydCBpbiBXU0wuDQplY2hvIENoZWNr
IHRoZSBtZXNzYWdlIGFib3ZlIGFuZCB0aGUgV2luZG93cyBzZWN0aW9uIG9mIHRoZSBndWlkZToNCmVjaG8gaHR0cHM6Ly9naXRo
dWIuY29tL3Nha3VyYWl5dXRhL2thb2lyby9ibG9iL2RldmVsb3AvZG9jcy9vcGVyYXRpb25zL3N0YW5kYWxvbmUtdHJpYWwubWQj
d2luZG93cy1hbmQtd3NsDQoNCjpzdG9wDQpwYXVzZQ0KZXhpdCAvYiAlY29kZSUNCg==
'@
}
foreach ($name in $files.Keys) {
  [System.IO.File]::WriteAllBytes("$work\$name",
    [Convert]::FromBase64String($files[$name]))
}
[System.IO.File]::WriteAllText($result, "issue 1638 M6 の結果 $(Get-Date -Format s)`r`n", $utf8)
Add-Result (Invoke-Program 'wsl.exe' '--version').Text

Step '1. Docker の接続先と版'
if ((Invoke-Part 'engine').Code -ne 0) { Stop-Here 'Docker の接続先を読めません。' }
if ((Invoke-Part "bundle `"$trialInside`"").Code -ne 0) { Stop-Here 'お試し版の file を用意できません。' }
if ((Invoke-Part 'shim' 60 '-u root').Code -ne 0) { Stop-Here '中継を置けません。' }

Step '5. Windows の自分のフォルダを断る'
$profileInside = Get-Inside $env:USERPROFILE
foreach ($folder in $profileInside, '/mnt/c/Users', '/mnt/c', $trialInside) {
  $run = Invoke-Launcher $folder $folder 'Do you accept' 'setup'
  Write-Host "    断った: $($run.Text -match 'exit=69')"
}

Step '2. setup と起動'
Write-Host '  しばらく待つと、ブラウザーが開きます。閉じずに見ていてください。'
[void](Invoke-Launcher '最後まで' '~/kaoiro-workspace' '-' 'setup')
Show-Health '起動の後'

Step '3. 開いているアドレス'
Show-Listen
Show-Health 'アドレスを読んだ直後'
Ask 'ブラウザーにダッシュボードが出て、右上に connected とありますか'

Step '4. 共有フォルダ'
$home1 = "\\wsl.localhost\$distro\home\tester\m6-share"
$home2 = "$env:USERPROFILE\Documents\m6 share"
foreach ($folder in $home1, $home2) { [void][System.IO.Directory]::CreateDirectory($folder) }
Test-Folder 'WSL の中' '/home/tester/m6-share' $home1
Test-Folder 'C: の下' (Get-Inside $home2) $home2

Step '6. 窓を閉じた後'
[void](Invoke-Launcher '止める' 'none' '-' 'stop')
Start-Process $entry
Write-Host '  新しい窓が開きました。'
Ask 'その窓に「お試し版を使う間は、この窓を開いたままにしてください。」と 3 行出て、待っていますか'
Ask 'ブラウザーにダッシュボードが開きましたか'
Wait-You 'その窓を、右上の x で閉じてください。ほかに Ubuntu の窓があれば、それも閉じてください。'
Start-Sleep -Seconds 60
Add-Run '60 秒後に動いている distribution' (Invoke-Program 'wsl.exe' '--list --running --quiet')
Show-Health '窓を閉じて 60 秒後'
$docker = Get-ChildItem "$desktop\resources\bin\docker.exe" -ErrorAction SilentlyContinue
$docker = if ($docker) { $docker.FullName } else { 'docker.exe' }
Add-Run '動いている container' (Invoke-Program $docker 'ps --format "{{.Names}} {{.Status}}"')
Add-Run '共有フォルダへ書く' (Invoke-Program $docker (
    'exec kaoiro-trial-runner-1 sh -c "echo later > /workspace/after-close; ls -la /workspace"'))
$late = "\\wsl.localhost\$distro\home\tester\kaoiro-workspace\after-close"
Add-Result "その file が WSL の側から見える: $([System.IO.File]::Exists($late))"
Ask 'ダッシュボードは、まだ右上が connected のままですか'

# From here to step 9 the launcher must meet the docker command as a user has it.
[void](Invoke-Part 'unshim' 60 '-u root')
Step '10. Docker Desktop を止めたとき'
Wait-You 'タスクバーの Docker の印から「Quit Docker Desktop」を選び、終わるまで待ってください。'
Test-Start 'Docker Desktop が止まっているとき'
Wait-You 'Docker Desktop をもう一度開き、「Engine running」になるまで待ってください。'
Wait-Docker

Step '7. 統合を切ったとき'
Wait-You "Settings の Resources、WSL integration で、$distro を切り、「Apply」を押してください。既定の distribution も使う、という印があれば、それも外してください。"
Test-Start '統合が無いとき'
Add-Run 'そのときの docker' (Invoke-Program 'wsl.exe' "-d $distro -e docker version" 30)
Wait-You '切った物を元に戻し、「Apply」を押してください。'
Wait-Docker

Step '8. 既定が Docker Desktop の内部用の Linux のとき'
if (@(Get-Distros) -contains 'docker-desktop') {
  Add-Run '既定を替える' (Invoke-Program 'wsl.exe' '--set-default docker-desktop')
  try { Test-Start '既定が docker-desktop のとき' }
  finally { Add-Run '既定を戻す' (Invoke-Program 'wsl.exe' "--set-default $distro") }
} else { Add-Result '測れない: docker-desktop という distribution が無い' }

Step '9. mirrored の network'
$before = [System.IO.File]::ReadAllText($config)
Wait-You 'タスクバーの Docker の印から「Quit Docker Desktop」を選び、終わるまで待ってください。'
[System.IO.File]::WriteAllText($config, $before + "networkingMode=mirrored`n", $utf8)
Add-Run 'この利用者の WSL を止める' (Invoke-Program 'wsl.exe' '--shutdown' 120)
Wait-You 'Docker Desktop をもう一度開き、「Engine running」になるまで待ってください。'
Wait-Docker
if ((Invoke-Part 'shim' 60 '-u root').Code -ne 0) { Stop-Here '中継を置けません。' }
[void](Invoke-Part 'engine')
Add-Run 'network の形' (Invoke-Program 'wsl.exe' "-d $distro -e wslinfo --networking-mode")
[void](Invoke-Launcher 'mirrored で起動' 'none' '-' '')
Show-Health 'mirrored'
Show-Listen
Show-Health 'アドレスを読んだ直後'
Ask 'ブラウザーにダッシュボードが出て、右上に connected とありますか'

Step '11. 消す'
[void](Invoke-Launcher '消す' 'none' '-' 'remove')
[void](Invoke-Part 'left')
Wait-You 'タスクバーの Docker の印から「Quit Docker Desktop」を選び、終わるまで待ってください。'
[System.IO.File]::WriteAllText($config, $before, $utf8)
Add-Run 'この利用者の WSL を止める' (Invoke-Program 'wsl.exe' '--shutdown' 120)
[System.IO.Directory]::Delete($home2, $true)
Write-Host @"

試験は終わりです。結果は次の file にあります。終わったことを、担当者に知らせてください。
  $result
次は、m6-setup.ps1 に -Remove を付けて動かし、入れた物を取り除いてください。
"@
