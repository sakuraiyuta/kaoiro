# Read-only (issue 1638, Docker Desktop test). Run it as the everyday user,
# before the test and after everything is removed.
#   gate: a reason not to start. same: must be equal before and after.
#   look: shown to tell what changed, not compared.
# It never runs wsl.exe or docker, and writes nothing.
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$test = 'kaoiro-m6'
$stops = New-Object System.Collections.ArrayList

function Get-Short([string[]]$lines) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $text = [System.Text.Encoding]::UTF8.GetBytes(($lines | Sort-Object) -join "`n")
  [BitConverter]::ToString($sha.ComputeHash($text)).Replace('-', '').Substring(0, 12)
}
function Gate([string]$name, [bool]$good, $value) {
  $word = 'ok'
  if (-not $good) { $word = 'STOP'; [void]$stops.Add($name) }
  Write-Output "gate $word ${name}: $value"
}
# A check that fails must stop the start, not vanish.
function Read-Value([string]$name, [scriptblock]$read) {
  try { & $read } catch {
    Write-Output "gate STOP ${name}: cannot read ($($_.Exception.GetType().Name))"
    [void]$stops.Add($name)
  }
}

Read-Value 'Windows' {
  $build = [System.Environment]::OSVersion.Version.Build
  Gate 'Windows build, 22631 or later' ($build -ge 22631) $build
}
Read-Value 'WSL' {
  $wsl = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Lxss\MSI'
  Gate 'WSL, 2.1.5 or later' ([version]$wsl.Version -ge [version]'2.1.5') $wsl.Version
}
Read-Value 'Docker Desktop' {
  $found = @(@(
      'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Docker Desktop'
      'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Docker Desktop'
      "$env:ProgramFiles\Docker\Docker"
      "$env:LOCALAPPDATA\Programs\DockerDesktop"
      "$env:ProgramData\DockerDesktop") | Where-Object { Test-Path -LiteralPath $_ })
  Gate 'no Docker Desktop and nothing left of it' ($found.Count -eq 0) $found.Count
  Write-Output "same traces of Docker Desktop: $($found.Count)"
}
Read-Value 'LanmanServer' {
  $service = Get-CimInstance Win32_Service -Filter "Name='LanmanServer'"
  Gate 'LanmanServer runs and starts by itself' (
    $service.State -eq 'Running' -and $service.StartMode -eq 'Auto') `
    "$($service.State), $($service.StartMode)"
}
Read-Value 'memory' {
  $free = [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1)
  Gate 'free memory, 10 GB or more' ($free -ge 10) $free
}
Read-Value 'disk' {
  $free = [math]::Round((New-Object System.IO.DriveInfo 'C').AvailableFreeSpace / 1GB, 1)
  Gate 'free space on C:, 40 GB or more' ($free -ge 40) $free
}
Read-Value 'users' {
  $users = @(Get-CimInstance Win32_UserAccount -Filter 'LocalAccount=True' |
      ForEach-Object { $_.Name })
  if (-not $users.Count) { throw 'no users' }
  Gate "no user $test" ($users -notcontains $test) $users.Count
  # Names of people stay out of the output.
  Write-Output "same local users: $($users.Count) $(Get-Short $users)"
}
Read-Value 'folders' {
  $found = @(@("$env:SystemDrive\Users\$test", "$env:PUBLIC\$test") |
      Where-Object { Test-Path -LiteralPath $_ })
  Gate "no folder $test" ($found.Count -eq 0) $found.Count
}
Read-Value 'distributions' {
  $root = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
  $rows = @()
  if (Test-Path $root) {
    $default = Get-ItemProperty $root | Select-Object -ExpandProperty DefaultDistribution -ErrorAction SilentlyContinue
    $rows = @(Get-ChildItem $root | ForEach-Object {
        $name = $_.GetValue('DistributionName')
        if ($name) { "$name$(if ($_.PSChildName -eq $default) { ' (default)' })" } })
  }
  Write-Output "same distributions: $(($rows | Sort-Object) -join ', ')"
}
Read-Value '.wslconfig' {
  $config = "$env:USERPROFILE\.wslconfig"
  $hash = 'none'
  if (Test-Path -LiteralPath $config) { $hash = (Get-FileHash -LiteralPath $config).Hash.Substring(0, 12) }
  Write-Output "same .wslconfig: $hash"
}
Read-Value 'firewall' {
  $rules = @(Get-NetFirewallRule)
  # Windows can add rules of its own for each new user. They name an owner.
  $shared = @($rules | Where-Object { -not $_.Owner })
  Write-Output "same firewall rules without an owner: $($shared.Count) $(Get-Short @($shared | ForEach-Object { $_.Name }))"
  Write-Output "look firewall rules of a user: $($rules.Count - $shared.Count)"
  # One row per rule, to tell which ones changed. A name can name people or
  # places, so only known shapes show as they are: a GUID or a built-in name.
  # A path shows only its program file; anything else only a hash.
  $shared | ForEach-Object {
    $name = $_.Name
    $leaf = ($name -split '[\\/]')[-1]
    if ($name.Length -le 100 -and
        $name -match '^(\{[0-9A-F-]{36}\}|[A-Z0-9_.]+(-[A-Z0-9_.]+)+)\z') { $name }
    elseif ($name -match '[\\/]' -and $leaf -match '^[A-Z0-9_.-]{1,40}\.(exe|dll|sys)\z') {
      "<path:${leaf}:$(Get-Short @($name))>"
    } else { "<other:$(Get-Short @($name))>" } } |
    Sort-Object | ForEach-Object { Write-Output "look firewall rule without an owner: $_" }
}
Read-Value 'ports' {
  $ports = @(Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -lt 49152 } |
      ForEach-Object { $_.LocalPort } | Sort-Object -Unique)
  Gate 'port 4000 is free' ($ports -notcontains 4000) "$($ports.Count) ports in use"
  Write-Output "same listening TCP ports below 49152: $($ports -join ' ')"
}
if ($stops.Count) { Write-Output "RESULT do not start: $($stops -join '; ')"; exit 3 }
Write-Output 'RESULT may start'
exit 0
