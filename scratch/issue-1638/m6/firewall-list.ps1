# Read-only (issue 1638, Docker Desktop test). Run it as an administrator,
# before the test and after everything is removed.
#   1. Which of the three rules that WSL adds are not there yet. Only their
#      lines may go into the paper for the operator.
#   2. A record of all rules, for people to compare. Nothing is decided by it.
param([Parameter(Mandatory = $true)][string]$To)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$id = '790E58B4-7939-4434-9358-89AE7DDBE87F'
$names = @("HNS Container Networking - DNS (UDP-In) - $id - 0",
  "HNS Container Networking - ICS DNS (TCP-In) - $id - 0",
  "HNS Container Networking -Docker DNS (System32-TCP-In) - $id - 0")
$control = 'CoreNet-DHCP-In'
$other = [System.IO.Path]::ChangeExtension($To, '.hyperv.txt')
$parts = "$To.partial", "$other.partial"

function Test-Name([string]$name) {
  try { @(Get-NetFirewallRule -Name $name -ErrorAction Stop).Count -gt 0 }
  catch { if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }; $false }
}
# The same search as the line that deletes: netsh looks at the shown name.
function Test-Shown([string]$shown) {
  [void](& netsh.exe advfirewall firewall show rule "name=$shown")
  $LASTEXITCODE -eq 0
}

$me = New-Object Security.Principal.WindowsPrincipal (
  [Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'not an administrator: ports and addresses would be missing'
}
foreach ($path in $To, $other) {
  if (Test-Path -LiteralPath $path) { throw "there is a record already: $path" }
}

# Both searches must find a rule that Windows always has.
if (-not (Test-Name $control)) { throw "cannot tell: no rule $control" }
$shown = (Get-NetFirewallRule -Name $control).DisplayName
if (-not (Test-Shown $shown)) { throw "cannot tell: netsh does not find $control" }
$answers = @(foreach ($name in $names) {
    if ((Test-Name $name) -or (Test-Shown $name)) { "there: $name" }
    else { "netsh advfirewall firewall delete rule name=`"$name`"" }
  })

# One call for each kind of filter, because one for each rule takes minutes.
$of = @{}
foreach ($kind in 'Port', 'Address', 'Application', 'Service', 'Interface') {
  $of[$kind] = @{}
  & "Get-NetFirewall${kind}Filter" | ForEach-Object { $of[$kind][$_.InstanceID] = $_ }
}
$rows = @(Get-NetFirewallRule | Sort-Object Name | ForEach-Object {
    $key = $_.InstanceID
    foreach ($kind in $of.Keys) {
      if (-not $of[$kind].ContainsKey($key)) { throw "no $kind filter for $key" }
    }
    [pscustomobject][ordered]@{
        Name = $_.Name; DisplayName = $_.DisplayName; Enabled = $_.Enabled
        Direction = $_.Direction; Action = $_.Action; Profile = $_.Profile
        Protocol = $of.Port[$key].Protocol
        LocalPort = $of.Port[$key].LocalPort -join ' '
        RemotePort = $of.Port[$key].RemotePort -join ' '
        Program = $of.Application[$key].Program
        Service = $of.Service[$key].Service
        LocalAddress = $of.Address[$key].LocalAddress -join ' '
        RemoteAddress = $of.Address[$key].RemoteAddress -join ' '
        Interface = $of.Interface[$key].InterfaceAlias -join ' '
        Store = $_.PolicyStoreSource; Owner = $_.Owner
      }
  })
if (-not $rows.Count) { throw 'no rules' }
[void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($To))
try {
  $rows | Export-Csv -LiteralPath $parts[0] -NoTypeInformation -Encoding UTF8
  if (@(Import-Csv -LiteralPath $parts[0]).Count -ne $rows.Count) { throw 'the record is short' }
  [System.IO.File]::WriteAllLines($parts[1], [string[]]@(
      Get-NetFirewallHyperVRule | ForEach-Object { $_.Name } | Sort-Object))
  Move-Item -LiteralPath $parts[1] -Destination $other
  Move-Item -LiteralPath $parts[0] -Destination $To
} finally {
  $parts | Where-Object { Test-Path -LiteralPath $_ } | Remove-Item
}
foreach ($path in $To, $other) {
  Write-Output "record: $((Get-FileHash -LiteralPath $path).Hash) $path"
}
Write-Output "rules: $($rows.Count)"
# Last, so that a run that failed gives no line for the paper.
$answers
