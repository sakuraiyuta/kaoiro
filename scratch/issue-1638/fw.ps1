# Measurements for issue 1638: the firewall rules that WSL adds for its NAT
# network, and what happens when they are removed. probe.ps1 loads this file.
# Only for a throwaway Windows runner. ASCII only.
$natId = '790E58B4-7939-4434-9358-89AE7DDBE87F'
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
    Start-Raw 'hnsdiag.exe' "delete networks $natId" 'closed' 60)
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
  Step 'What a record costs' {
    $rules = @(Get-NetFirewallRule)
    foreach ($kind in 'Port', 'Address', 'Application', 'Service', 'Interface',
      'InterfaceType', 'Security') {
      $watch = [System.Diagnostics.Stopwatch]::StartNew()
      $all = @(& "Get-NetFirewall${kind}Filter")
      $keys = @{}
      $all | ForEach-Object { $keys[$_.InstanceID] = $true }
      $hit = @($rules | Where-Object { $keys.ContainsKey($_.InstanceID) }).Count
      Write-Host ("   ${kind}: $($all.Count) filters, $hit of $($rules.Count) " +
        "rules found, $($watch.ElapsedMilliseconds) ms")
    }
    $same = @($rules | Where-Object { $_.InstanceID -eq $_.Name }).Count
    $unique = @($rules | ForEach-Object { $_.Name } | Sort-Object -Unique).Count
    Write-Host "   InstanceID is the name: $same, different names: $unique"
    $rules | Group-Object PolicyStoreSource, PolicyStoreSourceType | ForEach-Object {
      Write-Host "   store $($_.Name): $($_.Count)" }
  }
  Step 'The same reading without administrator rights' {
    $file = "$record\plain.txt"
    [System.IO.File]::WriteAllText("$record\plain.ps1", @'
$me = New-Object Security.Principal.WindowsPrincipal (
  [Security.Principal.WindowsIdentity]::GetCurrent())
$out = @("administrator: $($me.IsInRole('Administrators'))")
foreach ($name in 'Rule', 'PortFilter', 'AddressFilter', 'ApplicationFilter') {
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
  Step 'Install and start WSL with NAT' {
    $run = Start-Raw $wsl "--install $distro --no-launch" 'closed' 600
    Write-Host "   install exit=$($run.Code)"
    Test-Names 'inside, with the rules'
    Show-State
  }
  Step 'The new rules in full' { Get-Added | ForEach-Object { Show-Rule $_ } }
  Step 'Names with the rules, without DNS tunneling' {
    Stop-Wsl
    Set-Config "[wsl2]`ndnsTunneling=false`n"
    Test-Names 'inside'
    Show-State
  }
  Step 'After WSL has stopped' { Stop-Wsl; Show-State }
  Step 'Remove the rules' {
    $added = Get-Added
    Write-Host "   to remove: $($added.Count)"
    foreach ($rule in $added) {
      Write-Host "   found by its exact name: $(@(Get-NetFirewallRule -Name $rule.Name).Count)"
      $rule | Remove-NetFirewallRule
    }
    Show-State
    Start-Sleep -Seconds 30
    Write-Host '   30 seconds later'
    Show-State
  }
  Step 'WSL without the rules, without DNS tunneling' {
    Test-Names 'inside'
    Show-State
  }
  Step 'WSL without the rules, as it is by default' {
    Stop-Wsl
    Set-Config ''
    Test-Names 'inside'
    Show-State
  }
  Step 'Delete the network, then start WSL' {
    Stop-Wsl
    Remove-Network
    Show-State
    Test-Names 'inside'
    Show-State
  }
  Step 'Delete the network while the rules are there' {
    Stop-Wsl
    Remove-Network
    Show-State
  }
  Step 'Restart the network service while the rules are there' {
    Test-Names 'inside'
    Stop-Wsl
    Show-State
    Restart-Service hns -Force
    Start-Sleep -Seconds 10
    Write-Host '   after the restart of hns'
    Show-State
    Test-Names 'inside, after the restart'
    Show-State
  }
  Step 'Remove the distribution, then the rules' {
    Stop-Wsl
    Show-Wsl "--unregister $distro"
    Get-Added | Remove-NetFirewallRule
    Show-State
  }
}
