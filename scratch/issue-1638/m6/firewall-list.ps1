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
$To = [System.IO.Path]::GetFullPath($To)
$other = [System.IO.Path]::ChangeExtension($To, '.hyperv.txt')

$me = New-Object Security.Principal.WindowsPrincipal (
  [Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'not an administrator: ports and addresses would be missing'
}

# One list answers for all names, so a search that fails cannot look like a
# rule that is not there. Each call says Stop itself, because a cmdlet from a
# module does not see the preference above and would go on with half a list.
$rules = @(Get-NetFirewallRule -ErrorAction Stop)
if (-not @($rules | Where-Object { $_.Name -eq $control -and $_.DisplayName }).Count) {
  throw "cannot tell: no rule $control"
}
# The line that deletes looks at the shown name, so that one counts as well.
$answers = @(foreach ($name in $names) {
    if (@($rules | Where-Object { $_.Name -eq $name -or $_.DisplayName -eq $name }).Count) {
      "there: $name"
    } else { "netsh advfirewall firewall delete rule name=`"$name`"" }
  })

# One call for each kind of filter, because one for each rule takes minutes.
$of = @{}
foreach ($kind in 'Port', 'Address', 'Application', 'Service', 'Interface') {
  $of[$kind] = @{}
  & "Get-NetFirewall${kind}Filter" -ErrorAction Stop |
    ForEach-Object { $of[$kind][$_.InstanceID] = $_ }
}
$rows = @($rules | Sort-Object Name | ForEach-Object {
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

# Both files must be new. If anything fails, only those made here go away.
[void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($To))
$made = @()
try {
  foreach ($path in $To, $other) {
    [System.IO.File]::Open($path, 'CreateNew').Dispose()
    $made += $path
  }
  $rows | Export-Csv -LiteralPath $To -NoTypeInformation -Encoding UTF8
  if (@(Import-Csv -LiteralPath $To).Count -ne $rows.Count) { throw 'the record is short' }
  [System.IO.File]::WriteAllLines($other, [string[]]@(
      Get-NetFirewallHyperVRule -ErrorAction Stop | ForEach-Object { $_.Name } | Sort-Object))
  $sums = @($made | ForEach-Object { "record: $((Get-FileHash -LiteralPath $_ -ErrorAction Stop).Hash) $_" })
  $made = @()
} finally {
  foreach ($path in $made) { Remove-Item -LiteralPath $path }
}
$sums
"rules: $($rows.Count)"
# Last, so that a run that failed gives no line for the paper.
$answers
