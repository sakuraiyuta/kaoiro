# issue 1638 の Docker Desktop の試験: 用意と取り除き。
# 使い方: powershell -ExecutionPolicy Bypass -File m6-setup.ps1 [-Remove]
param([switch]$Remove)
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
$build = '249122'
$version = '4.103.0'
$hash = 'f4466956220afa71a3faaba6ee37b695dba9ec5e26f8e59081556f107dd9f81a'
$installer = "$work\Docker Desktop Installer.exe"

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
if ($Remove) {
  Write-Host @"
これから、試験で入れた物を取り除きます ($user の中だけ)。
  1. Docker Desktop を、公式の取り除きの命令で消す
  2. $distro を、中の file ごと消す
  3. $work と $config と $env:USERPROFILE\kaoiro-trial を消す
時間の目安: 5 分ほど
残る物: Docker の公式の一覧にある、$user のフォルダの中の設定。利用者を消すと、一緒に消えます。
先に、試験の file を最後まで動かして、お試し版を消しておいてください。
"@
  Confirm-Go
  $program = "$desktop\Docker Desktop Installer.exe"
  if ([System.IO.File]::Exists($program)) {
    $run = Start-Process $program -Wait -PassThru -ArgumentList 'uninstall'
    Write-Host "Docker Desktop の取り除き: exit=$($run.ExitCode)"
    if ($run.ExitCode -ne 0) { Stop-Here 'Docker Desktop を取り除けませんでした。' }
  } else { Write-Host 'Docker Desktop は入っていません。' }
  if (@(Get-Distros) -contains $distro) {
    $result = Invoke-Program 'wsl.exe' "--unregister $distro" 300
    Write-Host "$distro の取り除き: exit=$($result.Code)"
    if ($result.Code -ne 0) { Stop-Here $result.Text }
  }
  foreach ($folder in $work, "$env:USERPROFILE\kaoiro-trial") {
    if ([System.IO.Directory]::Exists($folder)) {
      [System.IO.Directory]::Delete($folder, $true)
    }
  }
  [System.IO.File]::Delete($config)
  Write-Host "残っている distribution: $(@(Get-Distros) -join ', ')"
  Write-Host "`n済みました。サインアウトして、普段の利用者で $user を消してください。"
  exit 0
}

Write-Host @"
Docker Desktop の試験の用意をします ($user の中だけ。普段の利用者の物には触りません)。
すること
  1. $config を作る (WSL の memory を 8 GB までにする)
  2. $distro を入れる (約 1 GB。中の利用者は tester)
  3. 公式の Docker Desktop $version を取得し、hash と署名を確かめる (約 620 MB)
  4. この利用者だけに入れる (管理者の許可は要りません)
しないこと: 再起動、利用条件の同意、Docker へのサインイン。
残る物: 上の 4 つと、$work
時間の目安: 20 分ほど (取得の速さで変わります)
途中でやめても、この file に -Remove を付けて動かせば、元に戻せます。
"@
$found = @()
$distros = @(Get-Distros)
if ($distros.Count) { $found += "WSL の distribution ($($distros -join ', '))" }
foreach ($folder in $desktop, "$env:ProgramFiles\Docker\Docker") {
  if ([System.IO.Directory]::Exists($folder)) { $found += "Docker Desktop ($folder)" }
}
if ([System.IO.File]::Exists($config)) { $found += $config }
if (Get-NetTCPConnection -State Listen -LocalPort 4000 -ErrorAction SilentlyContinue) {
  $found += '4000 番の port を使っている物'
}
$system = Get-CimInstance Win32_OperatingSystem
$memory = [math]::Round($system.FreePhysicalMemory / 1MB, 1)
$disk = [math]::Round((Get-PSDrive C).Free / 1GB, 1)
Write-Host "`n空き: memory $memory GB、C: $disk GB"
if ($memory -lt 10) { $found += '10 GB より少ない空きの memory' }
if ($disk -lt 10) { $found += '40 GB より少ない C: の空き' }
if ($found.Count) { Stop-Here "次の物があります。`n  $($found -join "`n  ")" }
Confirm-Go

[void][System.IO.Directory]::CreateDirectory($work)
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
}
foreach ($name in $files.Keys) {
  [System.IO.File]::WriteAllBytes("$work\$name",
    [Convert]::FromBase64String($files[$name]))
}
[System.IO.File]::WriteAllText($config, "[wsl2]`nmemory=8GB`n", $utf8)
Write-Host "`n[2] $distro を入れています。管理者の許可や再起動を求められたら、断って、担当者に知らせてください。"
& wsl.exe --install $distro --no-launch
if ($LASTEXITCODE -ne 0) { Stop-Here "$distro を入れられませんでした (exit $LASTEXITCODE)。" }
$result = Invoke-Program 'wsl.exe' "-d $distro -u root --cd `"$work`" -e sh ./m6.sh user" 120
if ($result.Code -ne 0) { Stop-Here "中の利用者を作れませんでした。`n$($result.Text)" }
[void](Invoke-Program 'wsl.exe' "--terminate $distro")
$result = Invoke-Program 'wsl.exe' "-d $distro -e id -un" 120
if ($result.Text -ne 'tester') { Stop-Here "中の利用者が tester ではありません: $($result.Text)" }

Write-Host "`n[3] Docker Desktop を取得しています。"
& curl.exe -fL -o $installer "https://desktop.docker.com/win/main/amd64/$build/Docker%20Desktop%20Installer.exe"
if ($LASTEXITCODE -ne 0) { Stop-Here '取得できませんでした。' }
if ((Get-FileHash $installer).Hash -ne $hash) { Stop-Here '取得した file の hash が、公式の値と違います。' }
$signature = Get-AuthenticodeSignature $installer
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O="?Docker Inc') {
  Stop-Here "署名を確かめられません: $($signature.Status) $($signature.SignerCertificate.Subject)"
}
Write-Host 'hash と署名は、公式の物と合っています。'

Write-Host 'rehearsal: not installed'
Write-Host @"

用意ができました。次は、画面での操作です。
  1. スタートメニューから Docker Desktop を開く
  2. 出てきた利用条件を読み、受け入れるかを決める (受け入れないなら、この file に -Remove を付けて動かす)
  3. サインインは「Skip」などで飛ばす
  4. Settings の General で「Send usage statistics」を切り、「Use the WSL 2 based engine」が入っているのを確かめる
  5. Settings の Resources、WSL integration で、$distro だけが対象なのを確かめる。
     ほかの名前が出ていたら、進まずに、担当者に知らせてください
  6. 左下が「Engine running」になったら、試験の file を動かす
"@
