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
function Invoke-Part([string]$arguments, [int]$seconds = 120) {
  $run = Invoke-Program 'wsl.exe' "-d $distro --cd `"$work`" -e sh ./m6.sh $arguments" $seconds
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
a2FvaXJvLXRyaWFsIGNvbXBvc2UueWFtbCBrYW9pcm8tdHJpYWwtd2luZG93cy5jbWQgOzsKICBlbmdpbmUpCiAgICBkb2NrZXIg
Y29udGV4dCBpbnNwZWN0IC0tZm9ybWF0ICd7ey5OYW1lfX0ge3suRW5kcG9pbnRzLmRvY2tlci5Ib3N0fX0nCiAgICBkb2NrZXIg
dmVyc2lvbiAtLWZvcm1hdCAnZW5naW5lIHt7LlNlcnZlci5WZXJzaW9ufX0gY2xpZW50IHt7LkNsaWVudC5WZXJzaW9ufX0nCiAg
ICBkb2NrZXIgaW5mbyAtLWZvcm1hdCAnc3RvcmUge3suRHJpdmVyfX0sIHt7Lk9wZXJhdGluZ1N5c3RlbX19JwogICAgZG9ja2Vy
IGNvbXBvc2UgdmVyc2lvbgogICAgbHMgLWxMIC91c3IvYmluL2RvY2tlciAvdmFyL3J1bi9kb2NrZXIuc29jayA7OwogIHdhdGNo
KQogICAgIyBEb2VzIGEgcHJvZ3JhbSBpbiBhIGNvbnRhaW5lciBub3RpY2UgYSBmaWxlIHRoYXQgV2luZG93cyB3cml0ZXM/CiAg
ICBkb2NrZXIgcnVuIC0tcm0gLXYgIiQzOi93IiAtLWVudHJ5cG9pbnQgbm9kZSAiJChpbWFnZSAiJDIiKSIgLWUgJwogICAgICBj
b25zdCBmcyA9IHJlcXVpcmUoImZzIiksIHN0YXJ0ID0gRGF0ZS5ub3coKTsKICAgICAgZnMud3JpdGVGaWxlU3luYygiL3cvcmVh
ZHkiLCAiIik7CiAgICAgIGNvbnN0IGVuZCA9IHRleHQgPT4geyBjb25zb2xlLmxvZyh0ZXh0ICsgKGZzLmV4aXN0c1N5bmMoIi93
L3dpbmRvd3MiKSA/CiAgICAgICAgIiwgdGhlIGZpbGUgaXMgdGhlcmUiIDogIiwgbm8gZmlsZSIpKTsgcHJvY2Vzcy5leGl0KDAp
OyB9OwogICAgICBmcy53YXRjaCgiL3ciLCAoa2luZCwgbmFtZSkgPT4geyBpZiAobmFtZSA9PT0gIndpbmRvd3MiKQogICAgICAg
IGVuZCgibm90aWNlZCBhZnRlciAiICsgKERhdGUubm93KCkgLSBzdGFydCkgKyAiIG1zIik7IH0pOwogICAgICBzZXRUaW1lb3V0
KCgpID0+IGVuZCgibm90IG5vdGljZWQgaW4gMjAgcyIpLCAyMDAwMCk7JyA7OwogIG93bmVyKQogICAgZG9ja2VyIHJ1biAtLXJt
IC11IDEwMDA6MTAwMCAtdiAiJDM6L3ciIC0tZW50cnlwb2ludCBzaCAiJChpbWFnZSAiJDIiKSIgXAogICAgICAtYyAnZWNobyBm
cm9tLWNvbnRhaW5lciA+IC93L2NvbnRhaW5lcicKICAgIHN0YXQgLWMgJyV1OiVnICVhICVuJyAiJDMvY29udGFpbmVyIgogICAg
cm0gIiQzL2NvbnRhaW5lciIgOzsKICBsZWZ0KQogICAgZG9ja2VyIHBzIC1hIC0tZm9ybWF0ICdjb250YWluZXIge3suTmFtZXN9
fScKICAgIGRvY2tlciB2b2x1bWUgbHMgLS1mb3JtYXQgJ3ZvbHVtZSB7ey5OYW1lfX0nCiAgICBkb2NrZXIgbmV0d29yayBscyAt
LWZvcm1hdCAnbmV0d29yayB7ey5OYW1lfX0nIHwgZ3JlcCBrYW9pcm8gfHwgOgogICAgZG9ja2VyIGltYWdlIGxzIC1hIC0tZm9y
bWF0ICdpbWFnZSB7ey5SZXBvc2l0b3J5fX0nIHwgZ3JlcCBrYW9pcm8gfHwgOgogICAgbHMgLUEgfi8ua2FvaXJvLXRyaWFsCiAg
ICBlY2hvICdlbmQgb2YgdGhlIGxpc3QnIDs7CmVzYWMK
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
b3BlcmF0aW9uIGZhaWxlZC4gQ2hlY2sgRG9ja2VyIGFuZCByZXRyeS4nIDs7CiAgICBpbWFnZV91bmNvbmZpcm1lZCkgcHJpbnRm
ICclcycgJ0NvdWxkIG5vdCBwcmVwYXJlIHRoZSB0cmlhbC4gVGhlIGRvd25sb2FkIG1heSBoYXZlIGZhaWxlZC4gQ2hlY2sgYW55
IG1lc3NhZ2UgZnJvbSBEb2NrZXIgYWJvdmUgYW5kIHRyeSBhZ2Fpbi4nIDs7CiAgICBmb3JlaWduX3Jlc291cmNlKSBwcmludGYg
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
ICBpbWFnZV91bmNvbmZpcm1lZCkgcHJpbnRmICclcycgJ+OBiuippuOBl+eJiOOCkueUqOaEj+OBp+OBjeOBvuOBm+OCk+OBp+OB
l+OBn+OAguODgOOCpuODs+ODreODvOODieOBq+WkseaVl+OBl+OBn+OBruOBi+OCguOBl+OCjOOBvuOBm+OCk+OAguS4iuOBqyBE
b2NrZXIg44Gu5paH44GM5Ye644Gm44GE44KM44Gw56K644GL44KB44Gm44CB44KC44GG5LiA5bqm6Kmm44GX44Gm44GP44Gg44GV
44GE44CCJyA7OwogICAgZm9yZWlnbl9yZXNvdXJjZSkgcHJpbnRmICclcycgJ+OBk+OBruOBiuippuOBl+eJiOOBruOCguOBruOB
p+OBr+OBquOBhCBDb21wb3NlIOOBruizh+a6kOOBjOOAgeaXouOBq+OBguOCiuOBvuOBmeOAgicgOzsKICAgIGZvcmVpZ25fdm9s
dW1lKSBwcmludGYgJyVzJyAn44GT44Gu44GK6Kmm44GX54mI44Gu44KC44Gu44Gn44Gv44Gq44GEIENvbXBvc2Ug44GuIHZvbHVt
ZSDjgYzjgIHml6LjgavjgYLjgorjgb7jgZnjgIInIDs7CiAgICBmb3JlaWduX25ldHdvcmspIHByaW50ZiAnJXMnICfjgZPjga7j
gYroqabjgZfniYjjga7jgoLjga7jgafjga/jgarjgYQgbmV0d29yayDjgYzjgIHml6LjgavjgYLjgorjgb7jgZnjgIInIDs7CiAg
ICByZW1vdmVfd2FybmluZykgcHJpbnRmICclcycgJ+OBk+OCjOOCieOCkuWJiumZpOOBmeOCi+OBqOOAgeS/neWtmOOBl+OBn+OD
reOCsOOCpOODs+OCgua2iOOBiOOBvuOBmeOAgicgOzsKICAgIHJlbW92ZV9jb25maXJtKSBwcmludGYgJyVzJyAn57aa44GR44KL
44Gr44GvIHJlbW92ZSDjgajlhaXlipvjgZfjgabjgY/jgaDjgZXjgYQ6JyA7OwogICAgbGVmdG92ZXJzKSBwcmludGYgJyVzJyAn
44GK6Kmm44GX54mI44Gu6LOH5rqQ44GM5LiA6YOo5q6L44Gj44Gm44GE44G+44GZ44CC5LiA6Kan44KS56K644GL44KB44Gm44CB
CuOCguOBhuS4gOW6piByZW1vdmUg44KS5a6f6KGM44GX44Gm44GP44Gg44GV44GE44CCJyA7OwogICAgcHJpdmF0ZV9wYXRoX3Vu
cmVzb2x2ZWQpIHByaW50ZiAnJXMnICflhbHmnInjg5Xjgqnjg6vjg4Djga7norroqo3jgafjgIHpnZ7lhazplovjga7jg5Hjgrnj
gpLop6PmsbrjgafjgY3jgb7jgZvjgpPjgIInIDs7CiAgICBzYXZlZF9mb2xkZXJfdW5vcGVuYWJsZSkgcHJpbnRmICclcycgJ+S/
neWtmOOBl+OBn+WFseacieODleOCqeODq+ODgOOCkumWi+OBkeOBvuOBm+OCk+OAgnNldHVwIOOCkuWun+ihjOOBl+OBpumBuOOB
s+ebtOOBl+OBpuOBj+OBoOOBleOBhOOAgicgOzsKICAgIHNhdmVkX2ZvbGRlcl9tb3ZlZCkgcHJpbnRmICclcycgJ+S/neWtmOOB
l+OBn+WFseacieODleOCqeODq+ODgOOBjOOAgeWIpeOBruWgtOaJgOOCkuaMh+OBl+OBpuOBhOOBvuOBmeOAggpzZXR1cCDjgpLl
rp/ooYzjgZfjgabpgbjjgbPnm7TjgZfjgabjgY/jgaDjgZXjgYTjgIInIDs7CiAgICBzYXZlZF9mb2xkZXJfcHJpdmF0ZSkgcHJp
bnRmICclcycgJ+S/neWtmOOBl+OBn+ODleOCqeODq+ODgOOBjOOAgemdnuWFrOmWi+OBruODkeOCueOBqOmHjeOBquOBo+OBpuOB
hOOBvuOBmeOAggpzZXR1cCDjgpLlrp/ooYzjgZfjgabjgIHliKXjga7jg5Xjgqnjg6vjg4DjgpLpgbjjgpPjgafjgY/jgaDjgZXj
gYTjgIInIDs7CiAgICBmb2xkZXJfdGVybWluYWwpIHByaW50ZiAnJXMnICflhbHmnInjg5Xjgqnjg6vjg4Djga/jgIHnq6/mnKvj
gYvjgonpgbjjgpPjgafjgY/jgaDjgZXjgYTjgIInIDs7CiAgICBzaGFyZWRfZm9sZGVyX3Byb21wdCkgcHJpbnRmICclcycgJ+WF
seacieODleOCqeODq+ODgCBbJXNdOiAnIDs7CiAgICBmb2xkZXJfY29udHJvbF9jaGFyKSBwcmludGYgJyVzJyAn5YWx5pyJ44OV
44Kp44Or44OA44Gu5ZCN5YmN44Gr44CB5Yi25b6h5paH5a2X44GM5ZCr44G+44KM44Gm44GE44G+44GZ44CCJyA7OwogICAgZm9s
ZGVyX21pc3NpbmcpIHByaW50ZiAnJXMnICfml6LjgavjgYLjgovjg5Xjgqnjg6vjg4DjgpLjgIHlhbHmnInjg5Xjgqnjg6vjg4Dj
gavpgbjjgpPjgafjgY/jgaDjgZXjgYTjgIInIDs7CiAgICBmb2xkZXJfcHJpdmF0ZSkgcHJpbnRmICclcycgJ+OBiuippuOBl+eJ
iOOBqOmdnuWFrOmWi+OBruioreWumuOBruWkluOBq+OBguOCi+OAgeWwgueUqOOBruODleOCqeODq+ODgOOCkumBuOOCk+OBp+OB
j+OBoOOBleOBhOOAgicgOzsKICAgIGZvbGRlcl9vd25lcikgcHJpbnRmICclcycgJ+OBguOBquOBn+OBruODpuODvOOCtuODvOOB
jOaJgOacieOBl+OAgeabuOOBjei+vOOCgeOCi+WFseacieODleOCqeODq+ODgOOCkumBuOOCk+OBp+OBj+OBoOOBleOBhOOAgicg
OzsKICAgIGZvbGRlcl9pbnNwZWN0KSBwcmludGYgJyVzJyAn5YWx5pyJ44OV44Kp44Or44OA44Gu5Lit44KS56K644GL44KB44KJ
44KM44G+44Gb44KT44CCJyA7OwogICAgZm9sZGVyX2FnZW50c193YXJuaW5nKSBwcmludGYgJyVzJyAn44Ko44O844K444Kn44Oz
44OI44Gv44CB44GT44Gu44OV44Kp44Or44OA44Gu44OV44Kh44Kk44Or44KS6Kqt44G/5Y+W44KK44CB5aSJ5pu044Gn44GN44G+
44GZ44CCJyA7OwogICAgZm9sZGVyX3NldHRpbmdzX3dhcm5pbmcpIHByaW50ZiAnJXMnICcuY2xhdWRlL+OAgS5jb2RleC/jgIEu
bWNwLmpzb24g44Gu6Kit5a6a44Gv44CB44Ko44O844K444Kn44Oz44OI44GM44OV44Kp44Or44OA44KSCumWi+OBhOOBn+aZgueC
ueOBp+OAgeeiuuiqjeOBquOBl+OBq+OCs+ODnuODs+ODieOCkuWun+ihjOOBp+OBjeOBvuOBmeOAgicgOzsKICAgIGZvbGRlcl9j
b25maXJtKSBwcmludGYgJyVzJyAn44GT44Gu44OV44Kp44Or44OA44KS5L2/44GE44G+44GZ44GLPyBbeS9OXScgOzsKICAgIHZl
cnNpb25fdGVybWluYWwpIHByaW50ZiAnJXMnICfniYjjga7lpInmm7Tjga/jgIHnq6/mnKvjgYvjgonnorroqo3jgZfjgabjgY/j
gaDjgZXjgYTjgIInIDs7CiAgICB2ZXJzaW9uX2NoYW5nZSkgcHJpbnRmICclcycgJyVzIOOCkui1t+WLleOBl+OBvuOBmSAo44GT
44KM44G+44Gn44Gu54mIOiAlcynjgIInIDs7CiAgICB1bmtub3duX3ZlcnNpb24pIHByaW50ZiAnJXMnICfkuI3mmI4nIDs7CiAg
ICB2ZXJzaW9uX29sZGVyKSBwcmludGYgJyVzJyAn5Y+k44GE54mI44Gn44Gv44CB5paw44GX44GE54mI44Gu44OH44O844K/44KS
6ZaL44GR44Gq44GE44GT44Go44GM44GC44KK44G+44GZ44CCJyA7OwogICAgdmVyc2lvbl9jb25maXJtKSBwcmludGYgJyVzJyAn
57aa44GR44G+44GZ44GLPyBbeS9OXScgOzsKICAgIGNhY2hlX2ZvcmVpZ24pIHByaW50ZiAnJXMnICdlbmdpbmUg44Gu44Kt44Oj
44OD44K344Ol44GM44CB44GT44Gu44GK6Kmm44GX54mI44Gu44KC44Gu44Gn44Gv44GC44KK44G+44Gb44KT44CCJyA7OwogICAg
Zm9sZGVyX3Byb2JlKSBwcmludGYgJyVzJyAn44GC44Gq44Gf44Gu44Om44O844K244O844GoIERvY2tlciDjga7kuKHmlrnjgYzm
m7jjgY3ovrzjgoHjgovjg5Xjgqnjg6vjg4DjgpLpgbjjgpPjgafjgY/jgaDjgZXjgYTjgIInIDs7CiAgICBzZXR1cF9zdGF0ZSkg
cHJpbnRmICclcycgJ3NldHVwIOOBrueKtuaFi+OCkueiuuOBi+OCgeOCieOCjOOBvuOBm+OCk+OAgnNldHVwIOOBruiouuaWreOC
kueiuuOBi+OCgeOBpuOBj+OBoOOBleOBhOOAgicgOzsKICAgIHNlcnZlcl9zdGFydCkgcHJpbnRmICclcycgJ3NlcnZlciDjga7o
tbfli5XjgavlpLHmlZfjgZfjgb7jgZfjgZ/jgILjg53jg7zjg4ggNDAwMCDjgYzkvb/jgo/jgozjgabjgYTjgozjgbDnqbrjgZHj
gabjgY/jgaDjgZXjgYTjgIInIDs7CiAgICBwb3J0X3ZlcmlmeSkgcHJpbnRmICclcycgJ+OBiuippuOBl+eJiOOBruODneODvOOD
iOOCkueiuuOBi+OCgeOCieOCjOOBvuOBm+OCk+OAguOCguOBhuS4gOW6pui1t+WLleOBl+OBpuOBj+OBoOOBleOBhOOAgicgOzsK
ICAgIHNldHVwX3Rlcm1pbmFsKSBwcmludGYgJyVzJyAnc2V0dXAg44Gv56uv5pyr44GL44KJ5a6f6KGM44GX44Gm44GP44Gg44GV
44GE44CCJyA7OwogICAgcGFpcmluZykgcHJpbnRmICclcycgJ+OBiuippuOBl+eJiOOBriBydW5uZXIg44Go44Gk44Gq44GS44G+
44Gb44KT44CC5ZCM44GY44Kz44Oe44Oz44OJ44Gn44KE44KK55u044GX44Gm44GP44Gg44GV44GE44CCJyA7OwogICAgcnVubmVy
X3VucmVnaXN0ZXJlZCkgcHJpbnRmICclcycgJ+OBiuippuOBl+eJiOOBriBydW5uZXIg44GM55m76Yyy44GV44KM44G+44Gb44KT
44Gn44GX44Gf44CCJyA7OwogICAgcnVubmVyX2xvZ19oaW50KSBwcmludGYgJyVzJyAncnVubmVyIOOBruODreOCsOOBr+OAgeas
oeOBruOCs+ODnuODs+ODieOBp+eiuuOBi+OCgeOCieOCjOOBvuOBmTonIDs7CiAgICBydW5uZXJfcmV2aWV3KSBwcmludGYgJyVz
JyAnc2ggLi9rYW9pcm8tdHJpYWwgc2V0dXAg44KS5a6f6KGM44GX44Gm44CB44GK6Kmm44GX54mI44Gu6Kit5a6a44KS6KaL55u0
44GX44Gm44GP44Gg44GV44GE44CCJyA7OwogICAgZW5naW5lc19mYWlsZWQpIHByaW50ZiAnJXMnICfjgYroqabjgZfniYjjga4g
ZW5naW5lIOOCkua6luWCmeOBp+OBjeOBvuOBm+OCk+OBp+OBl+OBn+OAguS4iuOBruOCqOODqeODvOOCkuiqreOCk+OBp+OBj+OB
oOOBleOBhOOAggrjg4Djgqbjg7Pjg63jg7zjg4njgavlpLHmlZfjgZfjgZ/loLTlkIjjga/jgIHjg43jg4Pjg4jjg6/jg7zjgq/j
gpLnorrjgYvjgoHjgabjgoTjgornm7TjgZfjgabjgY/jgaDjgZXjgYTjgIIK44Ko44Op44O844GMIHNldHVwIOOBruOChOOCiueb
tOOBl+OCkuaxguOCgeOBpuOBhOOCi+WgtOWQiOOChOOAgeWPluW+l+OBp+OBjeOBquOBhCBlbmdpbmUg44KSCuWkluOBl+OBn+OB
hOWgtOWQiOOBr+OAgXNoIC4va2FvaXJvLXRyaWFsIHNldHVwIOOCkuWun+ihjOOBl+OBpuOBj+OBoOOBleOBhOOAggrkv53lrZjj
gZfjgZ/oqK3lrprjgYzmraPjgZfjgY/jgarjgYTloLTlkIjjga/jgIFzaCAuL2thb2lyby10cmlhbCByZW1vdmUg44KS5a6f6KGM
44GX44Gm44GL44KJCuOChOOCiuebtOOBl+OBpuOBj+OBoOOBleOBhOOAguWJiumZpOOBmeOCi+OBqOOAgeS/neWtmOOBl+OBn+OD
reOCsOOCpOODs+OCgua2iOOBiOOBvuOBmeOAgicgOzsKICAgIHRpY2tldF9pc3N1ZSkgcHJpbnRmICclcycgJ+ODgOODg+OCt+OD
peODnOODvOODieOBruODquODs+OCr+OCkueZuuihjOOBp+OBjeOBvuOBm+OCk+OAguOCguOBhuS4gOW6pui1t+WLleOBl+OBpuOB
j+OBoOOBleOBhOOAgicgOzsKICAgIHRpY2tldF9pbnZhbGlkKSBwcmludGYgJyVzJyAnc2VydmVyIOOBjOOAgeato+OBl+OBj+OB
quOBhOODgOODg+OCt+ODpeODnOODvOODieOBruODquODs+OCr+OCkui/lOOBl+OBvuOBl+OBn+OAgicgOzsKICAgIG9wZW5fdGVy
bWluYWwpIHByaW50ZiAnJXMnICfjgZPjga7jgrPjg7Pjg5Tjg6Xjg7zjgr/jg7zjga7nq6/mnKvjgYvjgonjgIHjgYroqabjgZfn
iYjjgpLplovjgYTjgabjgY/jgaDjgZXjgYTjgIInIDs7CiAgICBvcGVuX2xpbmspIHByaW50ZiAnJXMnICfjgZPjga7jgrPjg7Pj
g5Tjg6Xjg7zjgr/jg7zjgafjgIE2MCDnp5Lku6XlhoXjgavjgZPjga7jg6rjg7Pjgq/jgpLplovjgYTjgabjgY/jgaDjgZXjgYQ6
JyA7OwogICAga2VlcF93aW5kb3cpIHByaW50ZiAnJXMnICfjgYroqabjgZfniYjjgpLkvb/jgYbplpPjga/jgIHjgZPjga7nqpPj
gpLplovjgYTjgZ/jgb7jgb7jgavjgZfjgabjgY/jgaDjgZXjgYTjgIIK6ZaJ44GY44KL44Go44CB44GK6Kmm44GX54mI44GM5q2i
44G+44KL44GT44Go44GM44GC44KK44G+44GZ44CCCuS9v+OBhOe1guOCj+OBo+OBn+OCieOAgUVudGVyIOOCkuaKvOOBl+OBpuOB
j+OBoOOBleOBhOOAgicgOzsKICAgIHN0ZXBzX25vdGUpIHByaW50ZiAnJXMnICfnt4/mlbDjga/jgIHjgZnjgbnjgabjga7jgqjj
g7Pjgrjjg7PjgpLkvb/jgYbloLTlkIjjga7mlbDjgafjgIHkvb/jgo/jgarjgYTliIbjgaDjgZHmrrXpmo7jgoLmuJvjgorjgb7j
gZnjgIInIDs7CiAgICBzZXR1cF9hbHJlYWR5KSBwcmludGYgJyVzJyAnc2V0dXAg44Gv5riI44KT44Gn44GE44G+44GZ44CCJyA7
OwogICAgc3RhcnRfaGVhZGluZykgcHJpbnRmICclcycgJ2thb2lybyDjgpLotbfli5XjgZfjgb7jgZknIDs7CiAgICAqKSByZXR1
cm4gMSA7OwogIGVzYWMKfQojIEEga2V5IG1pc3NpbmcgZnJvbSB0aGUgY2hvc2VuIGxhbmd1YWdlIGZhbGxzIGJhY2sgdG8gRW5n
bGlzaC4KbXNnKCkgeyB7IFsgIiRsYW5nIiA9IGphIF0gJiYgbXNnX2phICIkMSI7IH0gfHwgbXNnX2VuICIkMSI7IH0KIyBGb3Jt
YXQga2V5cyBvbmx5LiBUaGVpciBvbmUgY29udmVyc2lvbiBpcyAlczsgdmFsdWVzIHN0YXkgYXJndW1lbnRzLgptc2dmKCkgewog
IGtleT0kMQogIHNoaWZ0CiAgIyBzaGVsbGNoZWNrIGRpc2FibGU9U0MyMDU5CiAgcHJpbnRmICIkKG1zZyAiJGtleSIpIiAiJEAi
Cn0KCmZhaWwoKSB7IHByaW50ZiAnJXNcbicgIiQyIiA+JjI7IGV4aXQgIiQxIjsgfQpyZXRyeSgpIHsKICBwcmludGYgJyVzXG4n
ICIkKG1zZyBsb2NrX2J1c3kpIiA+JjIKICBmYWlsIDc1ICIkKG1zZ2YgbG9ja19wZXJzaXN0ICIkbG9jayIpIgp9CmNvbmZpcm0o
KSB7CiAgcHJpbnRmICclcyAnICIkMSIgPiYyCiAgSUZTPSByZWFkIC1yIGFuc3dlciA8JjMgJiYgWyAiJGFuc3dlciIgPSAiJDIi
IF0KfQpwaHlzaWNhbCgpIChDRFBBVEg9OyBjZCAtUCAiJDEiICYmIHB3ZCAtUCkKY29udGFpbnMoKSB7CiAgcGFyZW50PSQyCiAg
d2hpbGUgWyAiJHtwYXJlbnQjL30iICE9ICIkcGFyZW50IiBdOyBkbwogICAgIyBzaGVsbGNoZWNrIGRpc2FibGU9U0MzMDEzCiAg
ICBbICIkMSIgLWVmICIkcGFyZW50IiBdICYmIHJldHVybiAwCiAgICBbICIkcGFyZW50IiAhPSAvIF0gfHwgcmV0dXJuIDEKICAg
IHBhcmVudD0ke3BhcmVudCUvKn0KICAgIHBhcmVudD0ke3BhcmVudDotL30KICBkb25lCiAgcmV0dXJuIDEKfQp2YWxpZF9pbWFn
ZSgpIHsKICBjYXNlICQxIGluCiAgICBkb2NrZXIuaW8vKnxkb2NrZXIuaW86KnxpbmRleC5kb2NrZXIuaW8vKnxpbmRleC5kb2Nr
ZXIuaW86KikgcmV0dXJuIDEgOzsKICAgICpbIWEtejAtOS5fOi9ALV0qKSByZXR1cm4gMSA7OwogIGVzYWMKICByZWdpc3RyeT0n
KFthLXowLTktXStcLikrW2EtejAtOS1dKyg6WzAtOV0rKT8nCiAgY29tcG9uZW50PSdbYS16MC05XSsoKFsuX118X198LSspW2Et
ejAtOV0rKSonCiAgcHJpbnRmICclc1xuJyAiJDEiIHwgTENfQUxMPUMgZ3JlcCAtRXEgXAogICAgIl4ke3JlZ2lzdHJ5fS8ke2Nv
bXBvbmVudH0vJHtjb21wb25lbnR9QHNoYTI1NjpbYS1mMC05XXs2NH0kIgp9CgpbICIkIyIgLWxlIDEgXSB8fCBmYWlsIDY0ICIk
KG1zZyB1c2FnZSkiCmNhc2UgJHsxLX0gaW4KICAnJykgYWN0aW9uPXN0YXJ0IDs7CiAgc2V0dXB8c3RvcHxyZW1vdmUpIGFjdGlv
bj0kMSA7OwogICMgT25seSBmb3IgdGhlIFdpbmRvd3MgZW50cnksIHdoaWNoIGNhbGxzIHRoaXMgYWZ0ZXIgYSBzdGFydC4gV1NM
IHN0b3BzIHRoZQogICMgZGlzdHJpYnV0aW9uLCBhbmQgdGhlIHRyaWFsIHdpdGggaXQsIHdoZW4gbm8gc2Vzc2lvbiBpcyBsZWZ0
LgogIHdpbmRvdykgcHJpbnRmICclc1xuJyAiJChtc2cga2VlcF93aW5kb3cpIiA+JjI7IElGUz0gcmVhZCAtciBfIHx8IDo7IGV4
aXQgMCA7OwogICopIGZhaWwgNjQgIiQobXNnIHVzYWdlKSIgOzsKZXNhYwojIFRoZSBrZXJuZWxzIG9mIFdTTCBjYXJyeSBvbmUg
b2YgdGhlc2Ugd29yZHMuIHN5c3RlbWQgbG9va3MgZm9yIHRoZW0gdG9vLgp3c2w9CmNhc2UgJCh1bmFtZSAtciAyPi9kZXYvbnVs
bCB8fCA6KSBpbiAqW01tXWljcm9zb2Z0KnwqV1NMKikgd3NsPXllcyA7OyBlc2FjCmNhc2UgJHJlbGVhc2UgaW4KICAnJ3wqWyFh
LXpBLVowLTkufi1dKikgZmFpbCA2OSAiJChtc2cgcmVsZWFzZV9idW5kbGUpIiA7Owplc2FjCmlmICEgdmFsaWRfaW1hZ2UgIiRL
QU9JUk9fU0VSVkVSX0lNQUdFIiB8fAogICEgdmFsaWRfaW1hZ2UgIiRLQU9JUk9fUlVOTkVSX0lNQUdFIjsgdGhlbgogIGZhaWwg
NjkgIiQobXNnIHJlbGVhc2VfYnVuZGxlKSIKZmkKc2VydmVyX3JlcG89JHtLQU9JUk9fU0VSVkVSX0lNQUdFJUAqfQpydW5uZXJf
cmVwbz0ke0tBT0lST19SVU5ORVJfSU1BR0UlQCp9ClsgIiRzZXJ2ZXJfcmVwbyIgIT0gIiRydW5uZXJfcmVwbyIgXSB8fCBmYWls
IDY5ICIkKG1zZyBpbWFnZV9uYW1lcykiCmV4cG9ydCBLQU9JUk9fU0VSVkVSX0lNQUdFIEtBT0lST19SVU5ORVJfSU1BR0UKYnVu
ZGxlPSQocGh5c2ljYWwgIiQoZGlybmFtZSAiJDAiKSIpClsgLWYgIiRidW5kbGUvY29tcG9zZS55YW1sIiBdIHx8CiAgZmFpbCA2
OSAiJChtc2cga2VlcF9jb21wb3NlKSIKaG9tZT0kKHBoeXNpY2FsICIkSE9NRSIpCnN0YXRlPSRob21lLy5rYW9pcm8tdHJpYWwK
WyAhIC1MICIkc3RhdGUiIF0gfHwgZmFpbCA2OSAiJChtc2cgc3RhdGVfc3ltbGluaykiCm1rZGlyIC1wICIkc3RhdGUiCmlmIFsg
ISAtZCAiJHN0YXRlIiBdIHx8IFsgISAtTyAiJHN0YXRlIiBdOyB0aGVuCiAgZmFpbCA2OSAiJChtc2cgc3RhdGVfb3duZXIpIgpm
aQpjaG1vZCA3MDAgIiRzdGF0ZSIKbG9jaz0kc3RhdGUvbG9jawpjbGllbnQ9CmNoaWxkX2Vycj0yCmNoZWNrX2xvZz0KcHJvYmU9
Cm93bnNfcmVjbGFpbT0KZXhlYyAzPCYwCmNsZWFudXBfcHJvYmUoKSB7CiAgaWYgWyAtbiAiJHByb2JlIiBdOyB0aGVuCiAgICBm
b3IgZmlsZSBpbiBob3N0IHJ1bm5lcjsgZG8KICAgICAgaWYgWyAtZiAiJHByb2JlLyRmaWxlIiBdOyB0aGVuIHVubGluayAiJHBy
b2JlLyRmaWxlIjsgZmkKICAgIGRvbmUKICAgIHJtZGlyICIkcHJvYmUiIDI+L2Rldi9udWxsIHx8IDoKICAgIHByb2JlPQogIGZp
Cn0KY2xlYW51cCgpIHsKICBpZiBbIC1mICIkY2hlY2tfbG9nIiBdOyB0aGVuIHVubGluayAiJGNoZWNrX2xvZyI7IGZpCiAgY2xl
YW51cF9wcm9iZQogIGlmIFsgIiQocmVhZGxpbmsgIiRsb2NrIiAyPi9kZXYvbnVsbCB8fCA6KSIgPSAiJCQiIF07IHRoZW4gdW5s
aW5rICIkbG9jayI7IGZpCiAgaWYgWyAtbiAiJG93bnNfcmVjbGFpbSIgXTsgdGhlbiBybWRpciAiJGxvY2sucmVjbGFpbSI7IGZp
Cn0KaW50ZXJydXB0ZWQoKSB7CiAgaWYgWyAtbiAiJGNsaWVudCIgXTsgdGhlbiBraWxsIC1URVJNICIkY2xpZW50IiAyPi9kZXYv
bnVsbCB8fCA6OyBmaQogIHByaW50ZiAnJXNcbicgIiQobXNnIGludGVycnVwdGVkKSIgPiYyIHx8IDoKICBleGl0IDEzMAp9CnRy
YXAgY2xlYW51cCBFWElUCnRyYXAgaW50ZXJydXB0ZWQgSU5UIFRFUk0gSFVQCnN0YWxlX2xvY2soKSB7CiAgb3duZXI9JChyZWFk
bGluayAiJGxvY2siIDI+L2Rldi9udWxsKSB8fCByZXR1cm4gMQogIGNhc2UgJG93bmVyIGluICcnfDB8KlshMC05XSopIHJldHVy
biAxIDs7IGVzYWMKICBpZiBjb21tYW5kX2xpbmU9JChwcyAtbyBjb21tYW5kPSAtcCAiJG93bmVyIiAyPi9kZXYvbnVsbCk7IHRo
ZW4KICAgIGNhc2UgJGNvbW1hbmRfbGluZSBpbiAnJ3wqa2FvaXJvLXRyaWFsKikgcmV0dXJuIDEgOzsgZXNhYwogICAgcmV0dXJu
IDAKICBmaQogIFsgLXogIiRjb21tYW5kX2xpbmUiIF0gfHwgcmV0dXJuIDEKICBkaWFnbm9zdGljPSQoa2lsbCAtMCAiJG93bmVy
IiAyPiYxKSAmJiByZXR1cm4gMQogIGNhc2UgJGRpYWdub3N0aWMgaW4gKiJObyBzdWNoIHByb2Nlc3MiKikgcmV0dXJuIDAgOzsg
ZXNhYwogIHJldHVybiAxCn0KaWYgISBsbiAtcyAiJCQiICIkbG9jayIgMj4vZGV2L251bGw7IHRoZW4KICBzdGFsZV9sb2NrIHx8
IHJldHJ5CiAgaWYgISBta2RpciAiJGxvY2sucmVjbGFpbSIgMj4vZGV2L251bGw7IHRoZW4KICAgIHByaW50ZiAnJXNcbicgIiQo
bXNnIHJlY2xhaW1fY2hlY2spIiA+JjIKICAgIGZhaWwgNzUgIiQobXNnZiBsb2NrX3JlY2xhaW0gIiRsb2NrLnJlY2xhaW0iKSIK
ICBmaQogIG93bnNfcmVjbGFpbT15ZXMKICBpZiBzdGFsZV9sb2NrOyB0aGVuIHVubGluayAiJGxvY2siOyBmaQogIHJtZGlyICIk
bG9jay5yZWNsYWltIgogIG93bnNfcmVjbGFpbT0KICBsbiAtcyAiJCQiICIkbG9jayIgMj4vZGV2L251bGwgfHwgcmV0cnkKZmkK
CnVuc2V0IENPTVBPU0VfRklMRSBDT01QT1NFX1BST0pFQ1RfTkFNRSBDT01QT1NFX1BST0ZJTEVTIENPTVBPU0VfRU5WX0ZJTEVT
IFwKICBDT01QT1NFX0RJU0FCTEVfRU5WX0ZJTEUgQ09NUE9TRV9QQVRIX1NFUEFSQVRPUiBDT01QT1NFX1JFTU9WRV9PUlBIQU5T
IFwKICBDT01QT1NFX0lHTk9SRV9PUlBIQU5TIENPTVBPU0VfQ09OVkVSVF9XSU5ET1dTX1BBVEhTIENPTVBPU0VfTUVOVSBcCiAg
Q09NUE9TRV9BTlNJIENPTVBPU0VfU1RBVFVTX1NURE9VVCBDT01QT1NFX1BST0dSRVNTIENPTVBPU0VfQkFLRSBcCiAgQ09NUE9T
RV9QQVJBTExFTF9MSU1JVCBDT01QT1NFX0VYUEVSSU1FTlRBTCBDT01QT1NFX1BST1ZJREVSIENPTVBPU0VfWUVTCmNhc2UgJHtE
T0NLRVJfQ09ORklHLX0gaW4KICAnJ3wvKikgOzsKICAqKSBmYWlsIDY5ICIkKG1zZyBkb2NrZXJfY29uZmlnKSIgOzsKZXNhYwpp
ZiBbIC16ICIke0RPQ0tFUl9DT05URVhULX0iIF0gJiYgWyAtbiAiJHtET0NLRVJfSE9TVC19IiBdOyB0aGVuCiAgZW5kcG9pbnQ9
JERPQ0tFUl9IT1NUCmVsc2UKICBlbmRwb2ludD0kKGRvY2tlciBjb250ZXh0IGluc3BlY3QgLS1mb3JtYXQgJ3t7LkVuZHBvaW50
cy5kb2NrZXIuSG9zdH19JykgfHwKICAgIGZhaWwgNjkgIiQobXNnIGRvY2tlcl9lbmRwb2ludCkiCmZpCmNhc2UgJGVuZHBvaW50
IGluCiAgdW5peDovLy8qKSBzb2NrZXQ9JHtlbmRwb2ludCN1bml4Oi8vfSA7OwogICopIGZhaWwgNjkgIiQobXNnIGRvY2tlcl9s
b2NhbCkiIDs7CmVzYWMKdmVyc2lvbj0kKGRvY2tlciB2ZXJzaW9uIC0tZm9ybWF0ICd7ey5TZXJ2ZXIuVmVyc2lvbn19JykgfHwK
ICBmYWlsIDY5ICIkKG1zZyBkb2NrZXJfdW5yZWFjaGFibGUpIgpwcmludGYgJyVzXG4nICIkdmVyc2lvbiIgfCBMQ19BTEw9QyBn
cmVwIC1FcSAnXlswLTldezEsNn1cLlswLTldK1wuWzAtOV0rJCcgfHwKICBmYWlsIDY5ICIkKG1zZyBkb2NrZXJfdmVyc2lvbiki
ClsgIiR7dmVyc2lvbiUlLip9IiAtZ2UgMjggXSB8fAogIGZhaWwgNjkgIiQobXNnIGRvY2tlcl8yOCkiCmRvY2tlciBjb21wb3Nl
IHZlcnNpb24gPi9kZXYvbnVsbCB8fCBmYWlsIDY5ICIkKG1zZyBjb21wb3NlX3JlcXVpcmVkKSIKZG9ja2VyIGNvbXBvc2UgdXAg
LS1oZWxwIHwgZ3JlcCAtcSAtLSAnLS13YWl0ICcgfHwKICBmYWlsIDY5ICIkKG1zZyBjb21wb3NlX3dhaXQpIgoKS0FPSVJPX1VJ
RD0kKGlkIC11KQpLQU9JUk9fR0lEPSQoaWQgLWcpClsgIiRLQU9JUk9fVUlEIiAtbmUgMCBdIHx8IGZhaWwgNjkgIiQobXNnIG5v
bl9yb290KSIKS0FPSVJPX1dPUktTUEFDRT0kaG9tZS9rYW9pcm8td29ya3NwYWNlCmV4cG9ydCBLQU9JUk9fVUlEIEtBT0lST19H
SUQgS0FPSVJPX1dPUktTUEFDRQoKZGMoKSB7CiAgc2V0IC0tIGNvbXBvc2UgLXAgIiRwcm9qZWN0IiAtLXByb2plY3QtZGlyZWN0
b3J5ICIkYnVuZGxlIiBcCiAgICAtLWVudi1maWxlIC9kZXYvbnVsbCAtZiAiJGJ1bmRsZS9jb21wb3NlLnlhbWwiICIkQCIKICBl
eGVjIDQ8JjAKICBkb2NrZXIgIiRAIiA8JjQgNDwmLSAzPCYtIDI+JiIkY2hpbGRfZXJyIiAmCiAgY2xpZW50PSQhCiAgcmVzdWx0
PTAKICB3YWl0ICIkY2xpZW50IiB8fCByZXN1bHQ9JD8KICBjbGllbnQ9CiAgZXhlYyA0PCYtCiAgcmV0dXJuICIkcmVzdWx0Igp9
CmNvbXBvc2UoKSB7IGRjICIkQCIgPC9kZXYvbnVsbDsgfQpkb3duKCkgeyBjb21wb3NlIC0tcHJvZmlsZSBzZXR1cCBkb3duIC0t
cmVtb3ZlLW9ycGhhbnMgIiRAIjsgfQpkb2NrZXJfZmFpbGVkKCkgeyBmYWlsIDY5ICIkKG1zZyBkb2NrZXJfZmFpbGVkKSI7IH0K
IyBUaGUgZmFpbGVkIHN0ZXAgbmVlZGVkIHRoaXMgaW1hZ2UuIFNob3cgdGhlIHN0ZXAncyBvd24gbWVzc2FnZSBvbmx5IHdoZW4K
IyB0aGlzIGNvbXB1dGVyIGlzIGNvbmZpcm1lZCB0byBoYXZlIGl0OyBvdGhlcndpc2UgdGhlIGltYWdlIHdhcyBub3QgcHJlcGFy
ZWQsCiMgb3IgaXRzIHByZXNlbmNlIGNvdWxkIG5vdCBiZSBjaGVja2VkLgppbWFnZV9vcl9mYWlsKCkgewogIGRvY2tlciBpbWFn
ZSBpbnNwZWN0ICIkMSIgPiAvZGV2L251bGwgMj4mMSB8fAogICAgZmFpbCA2OSAiJChtc2cgaW1hZ2VfdW5jb25maXJtZWQpIgog
IGZhaWwgNjkgIiQobXNnICIkMiIpIgp9Cgpvd25zKCkgewogIGtpbmQ9JDEKICBpZGVudGlmaWVyPSQyCiAgZmllbGRzPS5MYWJl
bHMKICBbICIka2luZCIgIT0gY29udGFpbmVyIF0gfHwgZmllbGRzPS5Db25maWcuTGFiZWxzCiAgZm9ybWF0PSJ7e2luZGV4ICRm
aWVsZHMgXCIkbGFiZWxcIn19IgogIGZvcm1hdD0iJGZvcm1hdDp7e2luZGV4ICRmaWVsZHMgXCJjb20uZG9ja2VyLmNvbXBvc2Uu
cHJvamVjdFwifX0iCiAgYWN0dWFsPSQoZG9ja2VyICIka2luZCIgaW5zcGVjdCAtLWZvcm1hdCAiJGZvcm1hdCIgIiRpZGVudGlm
aWVyIikgfHwgcmV0dXJuIDEKICBbICIkYWN0dWFsIiA9ICJ0cnVlOiRwcm9qZWN0IiBdCn0Kb3duZWRfcmVzb3VyY2VzKCkgewog
IGZvciByZXNvdXJjZSBpbiBjb250YWluZXIgdm9sdW1lIG5ldHdvcms7IGRvCiAgICBjYXNlICRyZXNvdXJjZSBpbgogICAgICBj
b250YWluZXIpIHNldCAtLSAtYXEgOzsKICAgICAgKikgc2V0IC0tIC1xIDs7CiAgICBlc2FjCiAgICBlbnRyaWVzPSQoZG9ja2Vy
ICIkcmVzb3VyY2UiIGxzICIkQCIgXAogICAgICAtLWZpbHRlciAibGFiZWw9Y29tLmRvY2tlci5jb21wb3NlLnByb2plY3Q9JHBy
b2plY3QiKSB8fCBkb2NrZXJfZmFpbGVkCiAgICBmb3IgaWQgaW4gJGVudHJpZXM7IGRvCiAgICAgIG93bnMgIiRyZXNvdXJjZSIg
IiRpZCIgfHwKICAgICAgICBmYWlsIDY5ICIkKG1zZyBmb3JlaWduX3Jlc291cmNlKSIKICAgIGRvbmUKICBkb25lCiAgZm9yIHN1
ZmZpeCBpbiBzZXJ2ZXItc3RhdGUgcnVubmVyLXN0YXRlIGVuZ2luZS1jYWNoZTsgZG8KICAgIG5hbWU9JHtwcm9qZWN0fV8kc3Vm
Zml4CiAgICBhY3R1YWw9JChkb2NrZXIgdm9sdW1lIGxzIC1xIC0tZmlsdGVyICJuYW1lPV4kbmFtZSQiKSB8fCBkb2NrZXJfZmFp
bGVkCiAgICBpZiBbIC1uICIkYWN0dWFsIiBdICYmICEgb3ducyB2b2x1bWUgIiRhY3R1YWwiOyB0aGVuCiAgICAgIGZhaWwgNjkg
IiQobXNnIGZvcmVpZ25fdm9sdW1lKSIKICAgIGZpCiAgZG9uZQogIG5ldHdvcms9JChkb2NrZXIgbmV0d29yayBscyAtcSAtLWZp
bHRlciAibmFtZT1eJHtwcm9qZWN0fV9kZWZhdWx0JCIpIHx8CiAgICBkb2NrZXJfZmFpbGVkCiAgaWYgWyAtbiAiJG5ldHdvcmsi
IF0gJiYgISBvd25zIG5ldHdvcmsgIiRuZXR3b3JrIjsgdGhlbgogICAgZmFpbCA2OSAiJChtc2cgZm9yZWlnbl9uZXR3b3JrKSIK
ICBmaQp9CmltYWdlcygpIHsKICAjIFdpdGhvdXQgLWEsIHRoZSBvdmVybGF5MiBzdG9yZSBvZiBzb21lIEVuZ2luZXMgaGlkZXMg
YW4gaW1hZ2UgdGhhdCBpcwogICMga2VwdCBvbmx5IGJ5IGEgZGlnZXN0LCB3aGljaCBpcyBob3cgdGhlIHRyaWFsIHB1bGxzIGl0
cyBpbWFnZXMuCiAgcm93cz0kKAogICAgZm9yIHJlcG9zaXRvcnkgaW4gIiRzZXJ2ZXJfcmVwbyIgIiRydW5uZXJfcmVwbyI7IGRv
CiAgICAgIGRvY2tlciBpbWFnZSBscyAtYSAtLWRpZ2VzdHMgXAogICAgICAgIC0tZm9ybWF0ICd7ey5SZXBvc2l0b3J5fX0ge3su
VGFnfX0ge3suRGlnZXN0fX0nIFwKICAgICAgICAiJHJlcG9zaXRvcnkiIHx8IGV4aXQgMQogICAgZG9uZQogICkgfHwgcmV0dXJu
IDEKICBwcmludGYgJyVzXG4nICIkcm93cyIgfCBhd2sgLXYgYT0iJHNlcnZlcl9yZXBvIiAtdiBiPSIkcnVubmVyX3JlcG8iICcK
ICAgICQxICE9IGEgJiYgJDEgIT0gYiB7IG5leHQgfQogICAgJDMgfiAvXnNoYTI1NjpbYS1mMC05XSskLyB7IHByaW50ICQxICJA
IiAkMyB9CiAgICAkMiAhPSAiPG5vbmU+IiB7IHByaW50ICQxICI6IiAkMiB9CiAgJyB8IExDX0FMTD1DIHNvcnQgLXUKfQpyZW1h
aW5pbmcoKSB7CiAgZm9yIGtpbmQgaW4gY29udGFpbmVyIHZvbHVtZSBuZXR3b3JrOyBkbwogICAgY2FzZSAka2luZCBpbgogICAg
ICBjb250YWluZXIpIGRvY2tlciBjb250YWluZXIgbHMgLWEgLS1mb3JtYXQgJ3t7Lk5hbWVzfX0nIFwKICAgICAgICAtLWZpbHRl
ciAibGFiZWw9Y29tLmRvY2tlci5jb21wb3NlLnByb2plY3Q9JHByb2plY3QiIDs7CiAgICAgIHZvbHVtZXxuZXR3b3JrKSBkb2Nr
ZXIgIiRraW5kIiBscyAtLWZvcm1hdCAne3suTmFtZX19JyBcCiAgICAgICAgLS1maWx0ZXIgImxhYmVsPWNvbS5kb2NrZXIuY29t
cG9zZS5wcm9qZWN0PSRwcm9qZWN0IiA7OwogICAgZXNhYyB8fCByZXR1cm4gMQogIGRvbmUKICBpbWFnZXMKfQpyZWNvcmQoKSB7
CiAgdGVtcG9yYXJ5PSQobWt0ZW1wICIkc3RhdGUvLnJlY29yZC5YWFhYWFhYWCIpIHx8IGRvY2tlcl9mYWlsZWQKICBwcmludGYg
JyVzXG4nICIkMiIgPiAiJHRlbXBvcmFyeSIKICBtdiAtZiAiJHRlbXBvcmFyeSIgIiRzdGF0ZS8kMSIKfQpvd25lZF9yZXNvdXJj
ZXMKY2FzZSAkYWN0aW9uIGluCiAgc3RvcCkgY29tcG9zZSAtLXByb2ZpbGUgc2V0dXAgc3RvcCB8fCBkb2NrZXJfZmFpbGVkOyBl
eGl0IDAgOzsKICByZW1vdmUpCiAgICByZW1haW5pbmcgfHwgZG9ja2VyX2ZhaWxlZAogICAgWyAtdCAzIF0gfHwgZXhpdCA3OAog
ICAgcHJpbnRmICclc1xuJyAiJChtc2cgcmVtb3ZlX3dhcm5pbmcpIiA+JjIKICAgIGNvbmZpcm0gIiQobXNnIHJlbW92ZV9jb25m
aXJtKSIgcmVtb3ZlIHx8IGV4aXQgNzgKICAgIGRvd24gLXYgLS1ybWkgYWxsIHx8IGRvY2tlcl9mYWlsZWQKICAgIHJlZnM9JChp
bWFnZXMpIHx8IGRvY2tlcl9mYWlsZWQKICAgIGZvciByZWYgaW4gJHJlZnM7IGRvIGRvY2tlciBpbWFnZSBybSAtLW5vLXBydW5l
ICIkcmVmIiA8L2Rldi9udWxsIHx8IDo7IGRvbmUKICAgIGxlZnRvdmVycz0kKHJlbWFpbmluZykgfHwgZG9ja2VyX2ZhaWxlZAog
ICAgaWYgWyAtbiAiJGxlZnRvdmVycyIgXTsgdGhlbgogICAgICBwcmludGYgJyVzXG4nICIkbGVmdG92ZXJzIiA+JjIKICAgICAg
ZmFpbCA2OSAiJChtc2cgbGVmdG92ZXJzKSIKICAgIGZpCiAgICBmb3IgZmlsZSBpbiB3b3Jrc3BhY2UgcmVsZWFzZTsgZG8KICAg
ICAgWyAhIC1mICIkc3RhdGUvJGZpbGUiIF0gfHwgdW5saW5rICIkc3RhdGUvJGZpbGUiCiAgICBkb25lCiAgICBleGl0IDAgOzsK
ZXNhYwoKcHJvdGVjdGVkX3BhdGgoKSAoCiAgY3VyPS8KICBwZW5kaW5nPSR7MiMvfQogIGhvcHM9MAogIHdoaWxlIFsgLW4gIiRw
ZW5kaW5nIiBdOyBkbwogICAgY29tcG9uZW50PSR7cGVuZGluZyUlLyp9CiAgICBzdWZmaXg9JHtwZW5kaW5nIyIkY29tcG9uZW50
In0KICAgIHBlbmRpbmc9JHtzdWZmaXgjL30KICAgIGNhc2UgJGNvbXBvbmVudCBpbgogICAgICAnJ3wuKSBjb250aW51ZSA7Owog
ICAgICAuLikKICAgICAgICBbIC1kICIkY3VyIiBdICYmIFsgLXggIiRjdXIiIF0gfHwgcmV0dXJuIDIKICAgICAgICBjdXI9JHtj
dXIlLyp9CiAgICAgICAgY3VyPSR7Y3VyOi0vfQogICAgICAgIGNvbnRpbnVlIDs7CiAgICBlc2FjCiAgICBwYXRoPSR7Y3VyJS99
LyRjb21wb25lbnQKICAgICMgc2hlbGxjaGVjayBkaXNhYmxlPVNDMzAxMwogICAgWyAiJHBhdGgiIC1lZiAiJDEiIF0gJiYgcmV0
dXJuIDAKICAgIGlmIFsgLUwgIiRwYXRoIiBdOyB0aGVuCiAgICAgIFsgIiRob3BzIiAtbHQgNDAgXSB8fCByZXR1cm4gMgogICAg
ICBob3BzPSQoKGhvcHMgKyAxKSkKICAgICAgIyBUaGUgbWFya2VyIHByZXNlcnZlcyBhIHRhcmdldCB3aG9zZSBuYW1lIGVuZHMg
d2l0aCBhIG5ld2xpbmUuCiAgICAgIHRhcmdldD0kKHJlYWRsaW5rICIkcGF0aCIgJiYgcHJpbnRmICcuJykgfHwgcmV0dXJuIDIK
ICAgICAgdGFyZ2V0PSR7dGFyZ2V0JT8/fQogICAgICBjYXNlICR0YXJnZXQgaW4KICAgICAgICAvKikgY3VyPS87IHRhcmdldD0k
e3RhcmdldCMvfSA7OwogICAgICBlc2FjCiAgICAgIHBlbmRpbmc9JHRhcmdldCRzdWZmaXgKICAgIGVsc2UKICAgICAgY3VyPSRw
YXRoCiAgICAgIGlmIFsgLW4gIiRzdWZmaXgiIF0gJiYgWyAtZSAiJGN1ciIgXTsgdGhlbgogICAgICAgIFsgLWQgIiRjdXIiIF0g
JiYgWyAteCAiJGN1ciIgXSB8fCByZXR1cm4gMgogICAgICBmaQogICAgZmkKICBkb25lCiAgWyAtZCAiJGN1ciIgXSAmJiBjb250
YWlucyAiJGN1ciIgIiQxIgopCiMgV2hldGhlciBXU0wgc2hhcmVzIHRoZSBmb2xkZXIgZnJvbSBXaW5kb3dzLiB3c2xwYXRoIG5h
bWVzIHRoZSBmaWxlcyBvZiB0aGUKIyBkaXN0cmlidXRpb24gaXRzZWxmIFxcd3NsLmxvY2FsaG9zdFwuLi4sIG9yIFxcd3NsJFwu
Li4gaW4gb2xkZXIgdmVyc2lvbnMuIEEKIyBmb2xkZXIgdGhhdCBpdCBjYW5ub3QgbmFtZSBjb3VudHMgYXMgb25lIGZyb20gV2lu
ZG93cy4KZnJvbV93aW5kb3dzKCkgewogIFsgLW4gIiR3c2wiIF0gfHwgcmV0dXJuIDEKICBhbnN3ZXI9JCh3c2xwYXRoIC13ICIk
MSIgMj4vZGV2L251bGwpIHx8IHJldHVybiAwCiAgIyBzaGVsbGNoZWNrIGRpc2FibGU9U0MxMDAzCiAgY2FzZSAkYW5zd2VyIGlu
CiAgICAnXFx3c2wubG9jYWxob3N0XCcqfCdcXHdzbCRcJyopIHJldHVybiAxIDs7CiAgZXNhYwp9CiMgVGhlIHVzZXIncyBXaW5k
b3dzIHByb2ZpbGUuIFdpdGhvdXQgdGhlIGVuY29kaW5nLCBsZXR0ZXJzIG91dHNpZGUgdGhlCiMgY29uc29sZSdzIGNvZGUgcGFn
ZSB3b3VsZCBhcnJpdmUgYXMgcXVlc3Rpb24gbWFya3MuCndpbmRvd3NfaG9tZSgpIHsKICAjIHNoZWxsY2hlY2sgZGlzYWJsZT1T
QzIwMTYKICBhc2s9J1tDb25zb2xlXTo6T3V0cHV0RW5jb2RpbmcgPSBOZXctT2JqZWN0IFRleHQuVVRGOEVuY29kaW5nICRmYWxz
ZTsgJwogICMgc2hlbGxjaGVjayBkaXNhYmxlPVNDMjAxNgogIGFzaz0kYXNrJ1tDb25zb2xlXTo6T3V0LldyaXRlKCRlbnY6VVNF
UlBST0ZJTEUpJwogIGFuc3dlcj0kKHBvd2Vyc2hlbGwuZXhlIC1Ob1Byb2ZpbGUgLU5vbkludGVyYWN0aXZlIC1Db21tYW5kICIk
YXNrIiBcCiAgICA8L2Rldi9udWxsIDI+L2Rldi9udWxsKSAmJiBbIC1uICIkYW5zd2VyIiBdIHx8IHJldHVybiAxCiAgYW5zd2Vy
PSQod3NscGF0aCAtdSAiJGFuc3dlciIgMj4vZGV2L251bGwpICYmIHBoeXNpY2FsICIkYW5zd2VyIiAyPi9kZXYvbnVsbAp9CnBy
b3RlY3RlZF93b3Jrc3BhY2UoKSB7CiAgY29udGFpbnMgIiQxIiAiJGhvbWUiICYmIHJldHVybiAwCiAgIyBUaGUgd2FsayBkb3du
IHRvIHRoZXNlIHR3byBhbHNvIG1lZXRzIHRoZSBwcm9maWxlIGFuZCBhbGwgYWJvdmUgaXQuCiAgd2luZG93cz0KICBpZiBmcm9t
X3dpbmRvd3MgIiQxIjsgdGhlbgogICAgd2luZG93cz0kKHdpbmRvd3NfaG9tZSkgfHwgZmFpbCA2OSAiJChtc2cgcHJpdmF0ZV9w
YXRoX3VucmVzb2x2ZWQpIgogIGZpCiAgIyBIb3N0IElQQyBsb2NhdGlvbnM6IHRoZSBzZXNzaW9uJ3MgcnVudGltZSBkaXJlY3Rv
cnksIHRoZSBwZXItdXNlciBvbmUKICAjIG91dHNpZGUgbWFjT1MsIGFuZCB0aGUgWDExIHNvY2tldCBkaXJlY3RvcnkuIEFuIHVu
a25vd24gT1Mga2VlcHMgdGhlCiAgIyBwZXItdXNlciBvbmUgcmF0aGVyIHRoYW4gcmVmdXNpbmcgdG8gc3RhcnQuCiAgY2FzZSAk
e1hER19SVU5USU1FX0RJUi19IGluCiAgICAnJ3wvKikgOzsKICAgICopIGZhaWwgNjkgIiQobXNnIHByaXZhdGVfcGF0aF91bnJl
c29sdmVkKSIgOzsKICBlc2FjCiAgdXNlcl9ydW50aW1lPS9ydW4vdXNlci8kS0FPSVJPX1VJRAogIFsgIiQodW5hbWUgLXMgMj4v
ZGV2L251bGwgfHwgOikiICE9IERhcndpbiBdIHx8IHVzZXJfcnVudGltZT0KICBmb3IgcHJvdGVjdGVkIGluICIkc3RhdGUiICIk
YnVuZGxlL2thb2lyby10cmlhbCIgIiRidW5kbGUvY29tcG9zZS55YW1sIiBcCiAgICAgICIkaG9tZS8uZG9ja2VyIiAiJHtET0NL
RVJfQ09ORklHOi0kaG9tZS8uZG9ja2VyfSIgIiRob21lLy5zc2giICIkc29ja2V0IiBcCiAgICAgICIke3dpbmRvd3M6KyR3aW5k
b3dzLy5kb2NrZXJ9IiAiJHt3aW5kb3dzOiskd2luZG93cy8uc3NofSIgXAogICAgICAiJHtYREdfUlVOVElNRV9ESVItfSIgIiR1
c2VyX3J1bnRpbWUiIC90bXAvLlgxMS11bml4CiAgZG8KICAgICMgQW4gZW1wdHkgcGF0aCB3b3VsZCByZXNvbHZlIHRvIC8gYW5k
IG92ZXJsYXAgZXZlcnkgZm9sZGVyLgogICAgWyAtbiAiJHByb3RlY3RlZCIgXSB8fCBjb250aW51ZQogICAgcmVzdWx0PTAKICAg
IHByb3RlY3RlZF9wYXRoICIkMSIgIiRwcm90ZWN0ZWQiIHx8IHJlc3VsdD0kPwogICAgY2FzZSAkcmVzdWx0IGluCiAgICAgIDAp
IHJldHVybiAwIDs7CiAgICAgIDEpIDs7CiAgICAgICopIGZhaWwgNjkgIiQobXNnIHByaXZhdGVfcGF0aF91bnJlc29sdmVkKSIg
OzsKICAgIGVzYWMKICBkb25lCiAgcmV0dXJuIDEKfQoKIyBUaGUgbnVtYmVyZWQgc3RlcHMgb2YgYSBzZXR1cCB0aGF0IHN0YXJ0
cyB3aXRoIHRoZSBmb2xkZXIgcXVlc3Rpb246IHRoZQojIGZvbGRlciwgdGhlbiB0aGUgd2l6YXJkJ3Mgc3RlcHMgd2hlbiBldmVy
eSBvZmZlcmVkIGVuZ2luZSBpcyBjaG9zZW4uIFRoZQojIG51bWJlciBpcyBwcmludGVkIGJlZm9yZSBhbnkgaW1hZ2UgZXhpc3Rz
LCBzbyBpdCBpcyBmaXhlZCBoZXJlLiBUaGUgd2l6YXJkCiMgdGVzdCByZXF1aXJlcyBpdCB0byBlcXVhbCAxICsgdGhlIGxlbmd0
aCBvZiB0aGUgbGlzdCBpbgojIHN0YW5kYWxvbmUvcnVubmVyL3N0ZXBzLm1qcyAoaXNzdWUgIzE4MDYpLgpzZXR1cF9zdGVwcz0x
MQpzdGVwc19kb25lPTAKd29ya3NwYWNlX2Zyb21fc3RhdGU9CmlmIFsgLWYgIiRzdGF0ZS93b3Jrc3BhY2UiIF07IHRoZW4KICBJ
RlM9IHJlYWQgLXIgd29ya3NwYWNlX2Zyb21fc3RhdGUgPCAiJHN0YXRlL3dvcmtzcGFjZSIgfHwgOgpmaQppZiBbICIkYWN0aW9u
IiAhPSBzZXR1cCBdICYmIFsgLWQgIiR3b3Jrc3BhY2VfZnJvbV9zdGF0ZSIgXTsgdGhlbgogIEtBT0lST19XT1JLU1BBQ0U9JChw
aHlzaWNhbCAiJHdvcmtzcGFjZV9mcm9tX3N0YXRlIikgfHwKICAgIGZhaWwgNjkgIiQobXNnIHNhdmVkX2ZvbGRlcl91bm9wZW5h
YmxlKSIKICBbICIkS0FPSVJPX1dPUktTUEFDRSIgPSAiJHdvcmtzcGFjZV9mcm9tX3N0YXRlIiBdIHx8CiAgICBmYWlsIDY5ICIk
KG1zZyBzYXZlZF9mb2xkZXJfbW92ZWQpIgogIHByb3RlY3RlZF93b3Jrc3BhY2UgIiRLQU9JUk9fV09SS1NQQUNFIiAmJgogICAg
ZmFpbCA2OSAiJChtc2cgc2F2ZWRfZm9sZGVyX3ByaXZhdGUpIgplbHNlCiAgWyAtdCAzIF0gfHwgZmFpbCA2OSAiJChtc2cgZm9s
ZGVyX3Rlcm1pbmFsKSIKICBkZWZhdWx0X3dvcmtzcGFjZT0kS0FPSVJPX1dPUktTUEFDRQogIGlmIFsgLWQgIiR3b3Jrc3BhY2Vf
ZnJvbV9zdGF0ZSIgXSAmJgogICAgWyAiJChwaHlzaWNhbCAiJHdvcmtzcGFjZV9mcm9tX3N0YXRlIikiID0gIiR3b3Jrc3BhY2Vf
ZnJvbV9zdGF0ZSIgXTsgdGhlbgogICAgZGVmYXVsdF93b3Jrc3BhY2U9JHdvcmtzcGFjZV9mcm9tX3N0YXRlCiAgZmkKICAjIEEg
Zm9sZGVyIHF1ZXN0aW9uIGFsd2F5cyBzdGFydHMgdGhlIG51bWJlcmluZy4KICBwcmludGYgJyVzXG4oMS8lcykgJyAiJChtc2cg
c3RlcHNfbm90ZSkiICIkc2V0dXBfc3RlcHMiID4mMgogIHN0ZXBzX2RvbmU9MQogIG1zZ2Ygc2hhcmVkX2ZvbGRlcl9wcm9tcHQg
IiRkZWZhdWx0X3dvcmtzcGFjZSIgPiYyCiAgSUZTPSByZWFkIC1yIGZvbGRlciA8JjMgfHwgZXhpdCA3OAogIGZvbGRlcj0ke2Zv
bGRlcjotJGRlZmF1bHRfd29ya3NwYWNlfQogIGNhc2UgJGZvbGRlciBpbgogICAgLyopIDs7CiAgICAnficpIGZvbGRlcj0kaG9t
ZSA7OwogICAgXH4vKikgZm9sZGVyPSRob21lLyR7Zm9sZGVyIz8/fSA7OwogICAgKikgZm9sZGVyPSRQV0QvJGZvbGRlciA7Owog
IGVzYWMKICBbICIkZm9sZGVyIiA9ICIkKHByaW50ZiAnJXMnICIkZm9sZGVyIiB8IExDX0FMTD1DIHRyIC1kICdbOmNudHJsOl0n
KSIgXSB8fAogICAgZmFpbCA2NCAiJChtc2cgZm9sZGVyX2NvbnRyb2xfY2hhcikiCiAgaWYgWyAiJGZvbGRlciIgPSAiJEtBT0lS
T19XT1JLU1BBQ0UiIF0gJiYgWyAhIC1lICIkZm9sZGVyIiBdICYmCiAgICBbICEgLUwgIiRmb2xkZXIiIF07IHRoZW4gbWtkaXIg
IiRmb2xkZXIiOyBmaQogIEtBT0lST19XT1JLU1BBQ0U9JChwaHlzaWNhbCAiJGZvbGRlciIpIHx8CiAgICBmYWlsIDY5ICIkKG1z
ZyBmb2xkZXJfbWlzc2luZykiCiAgcHJvdGVjdGVkX3dvcmtzcGFjZSAiJEtBT0lST19XT1JLU1BBQ0UiICYmCiAgICBmYWlsIDY5
ICIkKG1zZyBmb2xkZXJfcHJpdmF0ZSkiCiAgaWYgWyAhIC1PICIkS0FPSVJPX1dPUktTUEFDRSIgXSB8fCBbICEgLXcgIiRLQU9J
Uk9fV09SS1NQQUNFIiBdIHx8CiAgICBbICEgLXIgIiRLQU9JUk9fV09SS1NQQUNFIiBdIHx8IFsgISAteCAiJEtBT0lST19XT1JL
U1BBQ0UiIF07IHRoZW4KICAgIGZhaWwgNjkgIiQobXNnIGZvbGRlcl9vd25lcikiCiAgZmkKICBjb250ZW50cz0kKGxzIC1BICIk
S0FPSVJPX1dPUktTUEFDRSIpIHx8CiAgICBmYWlsIDY5ICIkKG1zZyBmb2xkZXJfaW5zcGVjdCkiCiAgaWYgWyAtbiAiJGNvbnRl
bnRzIiBdICYmCiAgICBbICIkS0FPSVJPX1dPUktTUEFDRSIgIT0gIiR3b3Jrc3BhY2VfZnJvbV9zdGF0ZSIgXTsgdGhlbgogICAg
cHJpbnRmICclc1xuJyAiJChtc2cgZm9sZGVyX2FnZW50c193YXJuaW5nKSIgXAogICAgICAiJChtc2cgZm9sZGVyX3NldHRpbmdz
X3dhcm5pbmcpIiA+JjIKICAgIGNvbmZpcm0gIiQobXNnIGZvbGRlcl9jb25maXJtKSIgeSB8fCBleGl0IDc4CiAgZmkKZmkKCmxh
c3Q9JChjYXQgIiRzdGF0ZS9yZWxlYXNlIiAyPi9kZXYvbnVsbCB8fCA6KQpzZXJ2ZXJfc3RhdGU9JChkb2NrZXIgdm9sdW1lIGxz
IC1xIC0tZmlsdGVyICJuYW1lPV4ke3Byb2plY3R9X3NlcnZlci1zdGF0ZSQiKSB8fAogIGRvY2tlcl9mYWlsZWQKaWYgeyBbIC1u
ICIkbGFzdCIgXSAmJiBbICIkbGFzdCIgIT0gIiRyZWxlYXNlIiBdOyB9IHx8CiAgeyBbIC16ICIkbGFzdCIgXSAmJiBbIC1uICIk
c2VydmVyX3N0YXRlIiBdOyB9OyB0aGVuCiAgWyAtdCAzIF0gfHwgZmFpbCA3OCAiJChtc2cgdmVyc2lvbl90ZXJtaW5hbCkiCiAg
cHJldmlvdXM9JHtsYXN0Oi0kKG1zZyB1bmtub3duX3ZlcnNpb24pfQogIG1zZ2YgdmVyc2lvbl9jaGFuZ2UgIiRyZWxlYXNlIiAi
JHByZXZpb3VzIiA+JjIKICBwcmludGYgJ1xuJXNcbicgIiQobXNnIHZlcnNpb25fb2xkZXIpIiA+JjIKICBjb25maXJtICIkKG1z
ZyB2ZXJzaW9uX2NvbmZpcm0pIiB5IHx8IGV4aXQgNzgKICBjb21wb3NlIC0tcHJvZmlsZSBzZXR1cCBwdWxsIHx8IGRvY2tlcl9m
YWlsZWQKICBkb3duIHx8IGRvY2tlcl9mYWlsZWQKICBjYWNoZT0ke3Byb2plY3R9X2VuZ2luZS1jYWNoZQogIGNhY2hlX2V4aXN0
cz0kKGRvY2tlciB2b2x1bWUgbHMgLXEgLS1maWx0ZXIgIm5hbWU9XiRjYWNoZSQiKSB8fCBkb2NrZXJfZmFpbGVkCiAgaWYgWyAt
biAiJGNhY2hlX2V4aXN0cyIgXTsgdGhlbgogICAgb3ducyB2b2x1bWUgIiRjYWNoZSIgfHwgZmFpbCA2OSAiJChtc2cgY2FjaGVf
Zm9yZWlnbikiCiAgICBkb2NrZXIgdm9sdW1lIHJtICIkY2FjaGUiIHx8IGRvY2tlcl9mYWlsZWQKICBmaQpmaQoKaWYgWyAiJEtB
T0lST19XT1JLU1BBQ0UiICE9ICIkd29ya3NwYWNlX2Zyb21fc3RhdGUiIF07IHRoZW4KICBwcm9iZT0kKG1rdGVtcCAtZCAiJEtB
T0lST19XT1JLU1BBQ0UvLmthb2lyby1jaGVjay5YWFhYWFhYWCIpCiAgbWFya2VyPSR7cHJvYmUjIyovfQogIHByaW50ZiAnaG9z
dFxuJyA+ICIkcHJvYmUvaG9zdCIKICAjIFRoZSBtYXJrZXIgYXJndW1lbnQgZXhwYW5kcyBpbiB0aGUgcnVubmVyIGNvbnRhaW5l
ci4KICAjIHNoZWxsY2hlY2sgZGlzYWJsZT1TQzIwMTYKICBpZiBjb21wb3NlIHJ1biAtLXJtIC0tbm8tZGVwcyAtVCAtLWVudHJ5
cG9pbnQgc2ggcnVubmVyIC1lYyAnCiAgICAgIHRlc3QgIiQoY2F0ICIvd29ya3NwYWNlLyQxL2hvc3QiKSIgPSBob3N0CiAgICAg
IHByaW50ZiAiY29udGFpbmVyXG4iID4+ICIvd29ya3NwYWNlLyQxL2hvc3QiCiAgICAgIHByaW50ZiAicnVubmVyXG4iID4gIi93
b3Jrc3BhY2UvJDEvcnVubmVyIgogICAgJyBwcm9iZSAiJG1hcmtlciIgJiYKICAgIFsgIiQoY2F0ICIkcHJvYmUvaG9zdCIpIiA9
ICIkKHByaW50ZiAnaG9zdFxuY29udGFpbmVyJykiIF0gJiYKICAgIFsgLU8gIiRwcm9iZS9ydW5uZXIiIF0gJiYgcHJpbnRmICdo
b3N0XG4nID4+ICIkcHJvYmUvcnVubmVyIjsgdGhlbgogICAgcHJvYmVfb2s9eWVzCiAgZWxzZQogICAgcHJvYmVfb2s9CiAgZmkK
ICBjbGVhbnVwX3Byb2JlCiAgWyAtbiAiJHByb2JlX29rIiBdIHx8IGltYWdlX29yX2ZhaWwgIiRLQU9JUk9fUlVOTkVSX0lNQUdF
IiBmb2xkZXJfcHJvYmUKICByZWNvcmQgd29ya3NwYWNlICIkS0FPSVJPX1dPUktTUEFDRSIKZmkKCm9ycGhhbnM9JChkb2NrZXIg
Y29udGFpbmVyIGxzIC1hcSBcCiAgLS1maWx0ZXIgImxhYmVsPWNvbS5kb2NrZXIuY29tcG9zZS5wcm9qZWN0PSRwcm9qZWN0IiBc
CiAgLS1maWx0ZXIgJ2xhYmVsPWNvbS5kb2NrZXIuY29tcG9zZS5zZXJ2aWNlPXNldHVwJykgfHwgZG9ja2VyX2ZhaWxlZAppZiBb
IC1uICIkb3JwaGFucyIgXTsgdGhlbiBkb3duIHx8IGRvY2tlcl9mYWlsZWQ7IGZpCnNldHVwX2ZhaWxlZCgpIHsKICBmYWlsIDY5
ICIkKG1zZyBzZXR1cF9zdGF0ZSkiCn0Kc2V0dXBfc3RhdHVzPTAKIyBVbmxpbmsgdGhlIGRpYWdub3N0aWMgYXMgc29vbiBhcyBi
b3RoIGRlc2NyaXB0b3JzIGFyZSBvcGVuLgpjaGVja19sb2c9JChta3RlbXAgIiRzdGF0ZS8uY2hlY2suWFhYWFhYWFgiKSB8fCBz
ZXR1cF9mYWlsZWQKZXhlYyA1PCIkY2hlY2tfbG9nIgpleGVjIDY+IiRjaGVja19sb2ciCnVubGluayAiJGNoZWNrX2xvZyIKY2hl
Y2tfbG9nPQojIEEgc3Vic2hlbGwgd291bGQgaGlkZSB0aGUgY2xpZW50IFBJRCBmcm9tIHRoZSB0cmFwLiBSZWRpcmVjdCBvbmx5
IERvY2tlcgojIHNvIHRoZSB0cmFwIGNhbiBzdGlsbCByZXBvcnQgYW4gaW50ZXJydXB0aW9uIHdoaWxlIGNvbXBvc2Ugd2FpdHMu
CmNoaWxkX2Vycj02CmNvbXBvc2UgcnVuIC0tcm0gLS1uby1kZXBzIC1UIHNldHVwIGNoZWNrIHx8IHNldHVwX3N0YXR1cz0kPwpj
aGlsZF9lcnI9MgppZiBbICIkc2V0dXBfc3RhdHVzIiAtbmUgNzggXTsgdGhlbiBjYXQgPCY1ID4mMjsgZmkKZXhlYyA1PCYtIDY+
Ji0KY2FzZSAkc2V0dXBfc3RhdHVzIGluCiAgMCkgOzsKICA3OCkgYWN0aW9uPXNldHVwIDs7CiAgKikgaW1hZ2Vfb3JfZmFpbCAi
JEtBT0lST19SVU5ORVJfSU1BR0UiIHNldHVwX3N0YXRlIDs7CmVzYWMKIyBUaGUgZm9sZGVyIHdhcyBudW1iZXJlZCBidXQgc2V0
dXAgaXMgY29tcGxldGUsIHNvIG5vIHdpemFyZCBmb2xsb3dzLiBXaGF0IGlzCiMgbGVmdCBpcyB0aGUgc3RhcnQsIHdoaWNoIHRo
ZSB3aXphcmQgd291bGQgaGF2ZSBjb3VudGVkIGFzIGl0cyBsYXN0IHN0ZXAuCmlmIFsgIiRzdGVwc19kb25lIiA9IDEgXSAmJiBb
ICIkYWN0aW9uIiAhPSBzZXR1cCBdOyB0aGVuCiAgcHJpbnRmICclc1xuKDIvMikgJXNcbicgIiQobXNnIHNldHVwX2FscmVhZHkp
IiAiJChtc2cgc3RhcnRfaGVhZGluZykiID4mMgpmaQppZiBbICIkYWN0aW9uIiA9IHNldHVwIF0gJiYgWyAteiAiJG9ycGhhbnMi
IF07IHRoZW4gZG93biB8fCBkb2NrZXJfZmFpbGVkOyBmaQoKc3RhcnRfc2VydmVyKCkgewogIGNvbXBvc2UgdXAgLWQgLS13YWl0
IC0td2FpdC10aW1lb3V0IDQ1IHNlcnZlciB8fAogICAgaW1hZ2Vfb3JfZmFpbCAiJEtBT0lST19TRVJWRVJfSU1BR0UiIHNlcnZl
cl9zdGFydAp9CnB1Ymxpc2hlZF9wb3J0KCkgewogIFsgIiQoY29tcG9zZSBwb3J0IHNlcnZlciA0MDAwKSIgPSAnMTI3LjAuMC4x
OjQwMDAnIF0KfQpyZWNvcmQgcmVsZWFzZSAiJHJlbGVhc2UiCnN0YXJ0X3NlcnZlcgppZiAhIHB1Ymxpc2hlZF9wb3J0OyB0aGVu
CiAgZG93biB8fCBkb2NrZXJfZmFpbGVkCiAgc3RhcnRfc2VydmVyCiAgcHVibGlzaGVkX3BvcnQgfHwgZmFpbCA2OSAiJChtc2cg
cG9ydF92ZXJpZnkpIgpmaQoKaWYgWyAiJGFjdGlvbiIgPSBzZXR1cCBdOyB0aGVuCiAgWyAtdCAzIF0gfHwgZmFpbCA2OSAiJCht
c2cgc2V0dXBfdGVybWluYWwpIgogICMgUGFpcmluZyB3YWl0cyBmb3IgY2xpZW50cyB0aGF0IGlnbm9yZSBIVVA7IHRoZSBuZXh0
IGxhdW5jaCBjbGVhbnMgdXAuCiAgcGFpcmluZz0kKAogICAgewogICAgICB7IHNlbnQ9MAogICAgICAgIGNvbXBvc2UgZXhlYyAt
VCBzZXJ2ZXIgL2FwcC9iaW4vc3RhbmRhbG9uZS1zZXJ2ZXIgcnVubmVyLWlkZW50aXR5IFwKICAgICAgICAgIDI+L2Rldi9udWxs
IDU+Ji0gfHwgc2VudD0kPwogICAgICAgIHByaW50ZiAnc2VuZGVyPSVzXG4nICIkc2VudCIgPiY1OyB9IHwKICAgICAgICB7IHJl
Y2VpdmVkPTAKICAgICAgICAgIGRjIHJ1biAtLXJtIC0tbm8tZGVwcyAtVCBzZXR1cCBwcm92aXNpb24gPi9kZXYvbnVsbCAyPiYx
IDU+Ji0gfHwKICAgICAgICAgICAgcmVjZWl2ZWQ9JD8KICAgICAgICAgIHByaW50ZiAncmVjZWl2ZXI9JXNcbicgIiRyZWNlaXZl
ZCIgPiY1OyB9CiAgICB9IDU+JjEKICApCiAgaWYgISBwcmludGYgJyVzXG4nICIkcGFpcmluZyIgfCBncmVwIC1xeCAnc2VuZGVy
PTAnIHx8CiAgICAhIHByaW50ZiAnJXNcbicgIiRwYWlyaW5nIiB8IGdyZXAgLXF4ICdyZWNlaXZlcj0wJzsgdGhlbgogICAgZmFp
bCA2OSAiJChtc2cgcGFpcmluZykiCiAgZmkKICBkYyBydW4gLS1ybSAtLW5vLWRlcHMgLWUgIktBT0lST19MQU5HPSRsYW5nIiBc
CiAgICAtZSAiS0FPSVJPX1NURVBTX0RPTkU9JHN0ZXBzX2RvbmUiIHNldHVwIHdpemFyZCA8JjMgfHwKICAgIGV4aXQgIiQ/Igpm
aQoKcnVubmVyX3VucmVnaXN0ZXJlZCgpIHsKICBwcmludGYgJyVzXG4nICIkKG1zZyBydW5uZXJfdW5yZWdpc3RlcmVkKSIgPiYy
CiAgaWYgWyAtbiAiJDEiIF07IHRoZW4KICAgIG5hbWU9JChkb2NrZXIgY29udGFpbmVyIGluc3BlY3QgLS1mb3JtYXQgJ3t7Lk5h
bWV9fScgIiQxIiAyPi9kZXYvbnVsbCkgfHwKICAgICAgbmFtZT0KICAgIG5hbWU9JHtuYW1lIy99CiAgICBjYXNlICRuYW1lIGlu
CiAgICAgICcnfFshYS16QS1aMC05XSp8KlshYS16QS1aMC05Xy4tXSopIDs7CiAgICAgICopCiAgICAgICAgcHJpbnRmICclc1xu
JyAiJChtc2cgcnVubmVyX2xvZ19oaW50KSIgPiYyCiAgICAgICAgcHJpbnRmICcgIGRvY2tlciBsb2dzICVzXG4nICIkbmFtZSIg
PiYyIDs7CiAgICBlc2FjCiAgZmkKICBmYWlsIDY5ICIkKG1zZyBydW5uZXJfcmV2aWV3KSIKfQoKcnVubmluZz0kKGNvbXBvc2Ug
cHMgLS1zdGF0dXMgcnVubmluZyAtcSBydW5uZXIpIHx8IGRvY2tlcl9mYWlsZWQKaWYgWyAteiAiJHJ1bm5pbmciIF07IHRoZW4K
ICAjIEEgc3RhcnQgdGhhdCBmZXRjaGVzIGFuIGVuZ2luZSBhZ2FpbiBzYXlzIHNvIGluIHRoZSB1c2VyJ3MgbGFuZ3VhZ2UuCiAg
Y29tcG9zZSBydW4gLS1ybSAtLW5vLWRlcHMgLVQgLWUgIktBT0lST19MQU5HPSRsYW5nIiBzZXR1cCBlbmdpbmVzIHx8CiAgICBm
YWlsIDY5ICIkKG1zZyBlbmdpbmVzX2ZhaWxlZCkiCiAgY29tcG9zZSB1cCAtZCAtLW5vLWRlcHMgcnVubmVyIHx8IGRvY2tlcl9m
YWlsZWQKICBydW5uZXI9JChjb21wb3NlIHBzIC0tYWxsIC1xIHJ1bm5lcikgfHwgZG9ja2VyX2ZhaWxlZAogIFsgLW4gIiRydW5u
ZXIiIF0gfHwgcnVubmVyX3VucmVnaXN0ZXJlZCAiJHJ1bm5lciIKICBzaW5jZT0kKGRvY2tlciBjb250YWluZXIgaW5zcGVjdCAt
LWZvcm1hdCAne3suU3RhdGUuU3RhcnRlZEF0fX0nICIkcnVubmVyIikgfHwKICAgIHJ1bm5lcl91bnJlZ2lzdGVyZWQgIiRydW5u
ZXIiCiAgYXR0ZW1wdHM9MzAKICB1bnRpbCBkb2NrZXIgbG9ncyAtLXNpbmNlICIkc2luY2UiICIkcnVubmVyIiAyPiYxIHwKICAg
IExDX0FMTD1DIGdyZXAgLUVxICdecnVubmVyOiAocmUtKT9yZWdpc3RlcmVkIGhvc3Q9dHJpYWwtW2EtZjAtOV17MTZ9JCc7IGRv
CiAgICBbICIkYXR0ZW1wdHMiIC1ndCAwIF0gfHwgcnVubmVyX3VucmVnaXN0ZXJlZCAiJHJ1bm5lciIKICAgIGF0dGVtcHRzPSQo
KGF0dGVtcHRzIC0gMSkpCiAgICBzbGVlcCAxCiAgZG9uZQpmaQoKcmVzcG9uc2U9JChjb21wb3NlIGV4ZWMgLVQgc2VydmVyIC9h
cHAvYmluL2thb2lyb19zZXJ2ZXIgZXZhbCBcCiAgJ0thb2lyb1NlcnZlci5MYXVuY2hUaWNrZXQucHJpbnQhKCknIDI+L2Rldi9u
dWxsICYmIHByaW50ZiAnLicpIHx8CiAgZmFpbCA2OSAiJChtc2cgdGlja2V0X2lzc3VlKSIKbmV3bGluZT0nCicKY29kZT0ke3Jl
c3BvbnNlJSIkbmV3bGluZS4ifQppZiBbICIkeyNjb2RlfSIgLW5lIDQzIF0gfHwgWyAiJHJlc3BvbnNlIiAhPSAiJGNvZGUkbmV3
bGluZS4iIF07IHRoZW4KICBmYWlsIDY5ICIkKG1zZyB0aWNrZXRfaW52YWxpZCkiCmZpCmNhc2UgJGNvZGUgaW4KICAqWyFBLVph
LXowLTlfLV0qKSBmYWlsIDY5ICIkKG1zZyB0aWNrZXRfaW52YWxpZCkiIDs7CmVzYWMKdXJsPSJodHRwOi8vMTI3LjAuMC4xOjQw
MDAvP2xhdW5jaF90aWNrZXQ9JGNvZGUiCmNhc2UgJCh1bmFtZSAtcykgaW4gRGFyd2luKSBvcGVuZXI9b3BlbiA7OyAqKSBvcGVu
ZXI9eGRnLW9wZW4gOzsgZXNhYwppZiBbIC1uICIkd3NsIiBdICYmIFsgLXogIiR7QlJPV1NFUi19IiBdICYmCiAgY29tbWFuZCAt
diBwb3dlcnNoZWxsLmV4ZSA+L2Rldi9udWxsIDI+JjE7IHRoZW4KICAjIE9wZW4gdGhlIGJyb3dzZXIgb2YgV2luZG93cy4gVGhl
IGxpbmsgZ29lcyB0aHJvdWdoIHN0YW5kYXJkIGlucHV0IGJlY2F1c2UKICAjIHRoZSBXaW5kb3dzIGV2ZW50IGxvZyBrZWVwcyB0
aGUgYXJndW1lbnRzIG9mIFBvd2VyU2hlbGwuCiAgY2xlYW51cAogIGlmIHByaW50ZiAnJXNcbicgIiR1cmwiIHwgcG93ZXJzaGVs
bC5leGUgLU5vUHJvZmlsZSAtTm9uSW50ZXJhY3RpdmUgXAogICAgLUNvbW1hbmQgJ1N0YXJ0LVByb2Nlc3MgKFtDb25zb2xlXTo6
SW4uUmVhZExpbmUoKSknID4vZGV2L251bGwgMj4mMQogIHRoZW4gZXhpdCAwOyBmaQplbGlmIGNvbW1hbmQgLXYgIiRvcGVuZXIi
ID4vZGV2L251bGwgMj4mMTsgdGhlbgogICh0cmFwICcnIEhVUDsgZXhlYyAiJG9wZW5lciIgIiR1cmwiKSA8L2Rldi9udWxsID4v
ZGV2L251bGwgMj4mMSAzPCYtICYKICBicm93c2VyPSQhCiAgY2xlYW51cAogIHNsZWVwIDIKICBpZiBraWxsIC0wICIkYnJvd3Nl
ciIgMj4vZGV2L251bGwgfHwgd2FpdCAiJGJyb3dzZXIiOyB0aGVuIGV4aXQgMDsgZmkKZWxzZQogIGNsZWFudXAKZmkKWyAtdCAz
IF0gfHwgZmFpbCA2OSAiJChtc2cgb3Blbl90ZXJtaW5hbCkiCnByaW50ZiAnJXNcbiVzXG4nICIkKG1zZyBvcGVuX2xpbmspIiAi
JHVybCIgPi9kZXYvdHR5Cg==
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
