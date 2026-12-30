# run.ps1 <A|B|W> <candidate folder>: a throwaway distribution, then the driver.
param([string]$Part, [string]$Candidate)
$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
$distro = 'Ubuntu-24.04'
$here = $PSScriptRoot
$repo = (Resolve-Path "$here\..\..").Path
function To-Wsl([string]$path) {
  '/mnt/' + $path.Substring(0, 1).ToLower() + $path.Substring(2).Replace('\', '/')
}
function Invoke-Wsl([string[]]$arguments) {
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  # Windows PowerShell must not stop at a line on the standard error.
  $ErrorActionPreference = 'Continue'
  $null | & $wsl @arguments 2>&1 | ForEach-Object {
    ([string]$_).Replace("`0", '').TrimEnd() }
  $code = $LASTEXITCODE
  Write-Host ("-- exit {0} after {1:n0} s" -f $code, $watch.Elapsed.TotalSeconds)
  if ($code -ne 0) { exit $code }
}
Invoke-Wsl @('--install', $distro, '--no-launch')
if ($Part -eq 'T') {
  # Where a shell of Linux starts when it is opened from a folder of Windows.
  $places = @("$env:USERPROFILE\kaoiro-trial", "$env:SystemDrive\a b\kaoiro-trial")
  foreach ($place in $places) {
    [void](New-Item -ItemType Directory -Force $place)
    Set-Location $place
    Write-Host "from $place"
    Invoke-Wsl @('-e', 'pwd')
    Invoke-Wsl @('-e', 'bash', '-lic', 'pwd')
  }
  Invoke-Wsl @('-e', 'sh', '-c', 'ls -d ~/kaoiro-trial 2>&1 || :')
  exit 0
}
$scripts = To-Wsl $here
$from = To-Wsl $Candidate
Invoke-Wsl @('-u', 'root', '-e', 'sh', "$scripts/install.sh")
Invoke-Wsl @('--terminate', $distro)
Invoke-Wsl @('--version')
Invoke-Wsl @('--list', '--verbose')
Invoke-Wsl @('-u', 'root', '-e', 'env', "VERSION=$env:VERSION",
  "ARCHIVE=$env:ARCHIVE", "SERVER=$env:SERVER", "RUNNER=$env:RUNNER",
  'sh', "$scripts/load.sh", $from)
# A folder name with a space and Japanese letters, kept out of this file.
$name = -join ([char[]](0x65E5, 0x672C, 0x8A9E, 0x20, 0x30D5, 0x30A9, 0x30EB,
    0x30C0))
$second = "$env:SystemDrive\$name\kaoiro-trial"
[void](New-Item -ItemType Directory -Force $second)
# What a reader who uses the Windows entry gets when opening a terminal there.
Invoke-Wsl @('--cd', $second, '-e', 'sh', '-c',
  'pwd; ls -d ~/kaoiro-trial 2>&1 || :')
# The lines of the guide are for a shell of Linux.
$line = 'export A=1'
try { Invoke-Expression $line } catch {
  Write-Host "PowerShell, ${line}: $($_.FullyQualifiedErrorId)" }
Invoke-Wsl @('-e', 'python3', '-u', "$scripts/drive.py", $Part,
  ((To-Wsl $repo) + '/docs/operations/standalone-trial.md'),
  "$from/assets", ((To-Wsl $repo) + '/out'), (To-Wsl $second))
