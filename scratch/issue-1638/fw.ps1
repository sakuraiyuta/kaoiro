# Measurements for issue 1638: the firewall rules that WSL adds for its NAT
# network, and what happens when they are removed. probe.ps1 loads this file.
# Only for a throwaway Windows runner. ASCII only.
# The id in the names of the rules is not the id of the network: the last
# digit differs (F and E).
$natId = '790E58B4-7939-4434-9358-89AE7DDBE87F'
$network = '790E58B4-7939-4434-9358-89AE7DDBE87E'
$record = 'C:\probe\fw'

# A step that fails shows why, and the next one still runs.
function Step([string]$text, [scriptblock]$do) {
  Title $text
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  try { & $do } catch {
    Write-Host (Get-Plain ("   FAILED $($_.Exception.GetType().Name): " +
        "$($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))"))
  }
  Write-Host "   -- $($watch.ElapsedMilliseconds) ms"
}
function Get-Short([string[]]$lines) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $text = [System.Text.Encoding]::UTF8.GetBytes(($lines | Sort-Object) -join "`n")
  [BitConverter]::ToString($sha.ComputeHash($text)).Replace('-', '').Substring(0, 12)
}
function Get-Shared { @(Get-NetFirewallRule | Where-Object { -not $_.Owner }) }
function Get-Added {
  @(Get-Shared | Where-Object { $script:base -notcontains $_.Name })
}

# Rules, networks and adapters at one moment.
function Show-State {
  $shared = Get-Shared
  $names = @($shared | ForEach-Object { $_.Name })
  $text = "   rules without an owner: $($names.Count) $(Get-Short $names)"
  if ($null -ne $script:base) {
    $lost = @($script:base | Where-Object { $names -notcontains $_ })
    $new = @($names | Where-Object { $script:base -notcontains $_ })
    $text += ", new $($new.Count), lost $($lost.Count)"
    if ((Get-Short $names) -eq (Get-Short $script:base)) { $text += ', as before' }
  }
  Write-Host $text
  if ($null -ne $script:base) {
    $new | Sort-Object | ForEach-Object { Write-Host (Get-Plain "   + $_") }
    $lost | Sort-Object | ForEach-Object { Write-Host (Get-Plain "   - $_") }
  }
  $active = @(Get-NetFirewallRule -PolicyStore ActiveStore |
      Where-Object { $_.Name -like "*$natId*" -or $_.DisplayName -like "*$natId*" })
  Write-Host "   in the active store with the id: $($active.Count)"
  $hyper = @(Get-NetFirewallHyperVRule -ErrorAction SilentlyContinue)
  $hyperNames = @($hyper | ForEach-Object { $_.Name })
  Write-Host "   Hyper-V firewall rules: $($hyper.Count) $(Get-Short $hyperNames)"
  Get-NetFirewallHyperVVMCreator -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host "   VM creator: $($_.VMCreatorId) $($_.FriendlyName)" }
  Get-NetAdapter -IncludeHidden | Where-Object { $_.Name -like 'vEthernet*' } |
    ForEach-Object { Write-Host (Get-Plain "   adapter: $($_.Name) $($_.Status)") }
  if (Get-Command hnsdiag.exe -ErrorAction SilentlyContinue) {
    Show 'hnsdiag list networks' (Start-Raw 'hnsdiag.exe' 'list networks' 'closed' 30)
  }
}
function Show-Rule($rule) {
  foreach ($source in @($rule),
    @($rule | Get-NetFirewallPortFilter), @($rule | Get-NetFirewallAddressFilter),
    @($rule | Get-NetFirewallApplicationFilter), @($rule | Get-NetFirewallServiceFilter),
    @($rule | Get-NetFirewallInterfaceFilter), @($rule | Get-NetFirewallInterfaceTypeFilter),
    @($rule | Get-NetFirewallSecurityFilter)) {
    foreach ($item in $source) {
      $parts = @($item.CimInstanceProperties | Where-Object { $null -ne $_.Value -and
            "$($_.Value)" -ne '' } | ForEach-Object { "$($_.Name)=$($_.Value -join ',')" })
      Write-Host (Get-Plain "   $($item.CimClass.CimClassName): $($parts -join '; ')")
    }
  }
  Write-Host (Get-Plain ("   shown: store=$($rule.PolicyStoreSource) " +
      "type=$($rule.PolicyStoreSourceType) status=$($rule.PrimaryStatus) " +
      "profile=$($rule.Profile) enabled=$($rule.Enabled)"))
}

# One run inside the distribution, which starts the VM and its network.
function Test-Names([string]$label) {
  $inside = 'grep -v ^# /etc/resolv.conf; ' +
    'getent ahostsv4 github.com | head -1 || true; ' +
    'curl -sS -o /dev/null -m 20 -w %{http_code} https://github.com 2>&1; echo'
  Show $label (Start-Raw $wsl "-d $distro -u root -e sh -c `"$inside`"" 'closed' 90)
}
function Set-Config([string]$text) {
  [System.IO.File]::WriteAllText("$env:USERPROFILE\.wslconfig", $text)
}
function Stop-Wsl {
  $stop = Start-Raw $wsl '--shutdown' 'closed' 60
  Write-Host "   wsl --shutdown exit=$($stop.Code)"
  Start-Sleep -Seconds 8
}
function Remove-Network {
  Show "hnsdiag delete networks" (
    Start-Raw 'hnsdiag.exe' "delete networks $network" 'closed' 60)
  Start-Sleep -Seconds 3
}

function Test-Firewall {
  $script:base = $null
  [void][System.IO.Directory]::CreateDirectory($record)
  Step 'The machine' {
    Write-Host "   build $([System.Environment]::OSVersion.Version)"
    $me = New-Object Security.Principal.WindowsPrincipal (
      [Security.Principal.WindowsIdentity]::GetCurrent())
    Write-Host "   administrator: $($me.IsInRole('Administrators'))"
    foreach ($name in 'hnsdiag.exe', 'Get-HnsNetwork', 'Get-NetFirewallHyperVRule') {
      Write-Host "   $name $([bool](Get-Command $name -ErrorAction SilentlyContinue))"
    }
    Show-Wsl '--version'
  }
  Step 'Before' {
    Show-State
    $script:base = @(Get-Shared | ForEach-Object { $_.Name })
  }
  Step 'Install and start WSL with NAT' {
    $run = Start-Raw $wsl "--install $distro --no-launch" 'closed' 600
    Write-Host "   install exit=$($run.Code)"
    Test-Names 'inside, with the rules'
    Show-State
  }
  Step 'The same reading without administrator rights' {
    $file = "$record\plain.txt"
    [System.IO.File]::WriteAllText("$record\plain.ps1", @'
$me = New-Object Security.Principal.WindowsPrincipal (
  [Security.Principal.WindowsIdentity]::GetCurrent())
$out = @("administrator: $($me.IsInRole('Administrators'))")
foreach ($name in 'Rule', 'PortFilter', 'AddressFilter', 'HyperVRule') {
  try { $out += "${name}: $(@(& "Get-NetFirewall$name").Count)" }
  catch { $out += "${name}: $($_.Exception.Message)" }
}
$out | Set-Content C:\probe\fw\plain.tmp
Move-Item C:\probe\fw\plain.tmp C:\probe\fw\plain.txt
'@)
    $line = '/trustlevel:0x20000 "powershell.exe -NoProfile -ExecutionPolicy ' +
      "Bypass -File $record\plain.ps1`""
    Show 'runas' (Start-Raw 'runas.exe' $line 'closed' 30)
    foreach ($i in 1..60) { if (Test-Path $file) { break }; Start-Sleep 1 }
    Get-Content $file | ForEach-Object { Write-Host (Get-Plain "   $_") }
  }
  Step 'Delete the network while the rules are there' {
    Stop-Wsl
    Remove-Network
    Show-State
  }
  Step 'WSL makes the network again, with old rules or without' {
    Test-Names 'inside'
    Show-State
    Get-Added | Get-NetFirewallInterfaceFilter | ForEach-Object {
      Write-Host (Get-Plain "   interface: $($_.InterfaceAlias)") }
  }
  Step 'Remove the rules, then delete the network' {
    Stop-Wsl
    Get-Added | Remove-NetFirewallRule
    Show-State
    Remove-Network
    Show-State
  }
  Step 'WSL makes the network again after the rules were removed' {
    Test-Names 'inside'
    Show-State
  }
  Step 'Remove the distribution, then the rules' {
    Stop-Wsl
    Show-Wsl "--unregister $distro"
    Get-Added | Remove-NetFirewallRule
    Show-State
  }
}
