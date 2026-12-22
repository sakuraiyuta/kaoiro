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

# The lines for the paper: one for each rule, without a variable or a file.
$names = @("HNS Container Networking - DNS (UDP-In) - $natId - 0",
  "HNS Container Networking - ICS DNS (TCP-In) - $natId - 0",
  "HNS Container Networking -Docker DNS (System32-TCP-In) - $natId - 0")
function Get-Line([string]$name) {
  "netsh advfirewall firewall delete rule name=`"$name`""
}
# What a console does with pasted text: one statement after the other.
function Invoke-Pasted([string]$text) {
  $info = New-Object System.Diagnostics.ProcessStartInfo 'powershell.exe', '-NoProfile -Command -'
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $process = [System.Diagnostics.Process]::Start($info)
  $out = $process.StandardOutput.ReadToEndAsync()
  $err = $process.StandardError.ReadToEndAsync()
  $process.StandardInput.Write("$text`r`n`r`n")
  $process.StandardInput.Close()
  if (-not $process.WaitForExit(60000)) { $process.Kill(); throw 'the paste hangs' }
  [void]$out.Wait(5000)
  [void]$err.Wait(5000)
  "$($out.Result)`n$($err.Result)"
}
function Get-First([string]$text) {
  $lines = @($text -split "`r?`n" | Where-Object { $_.Trim() })
  if ($lines.Count) { Get-Plain $lines[0].Trim() } else { '(nothing)' }
}
# Rules that were there before and are not now. This must stay 0.
function Get-Lost {
  $now = @((Get-NetFirewallRule).Name)
  @($script:all | Where-Object { $now -notcontains $_ }).Count
}
function Get-Left {
  $now = @((Get-NetFirewallRule).Name)
  @($names | Where-Object { $now -contains $_ }).Count
}
function Add-Missing {
  $now = @((Get-NetFirewallRule).Name)
  $names | Where-Object { $now -notcontains $_ } | ForEach-Object {
    [void](New-NetFirewallRule -Name $_ -DisplayName $_ -Direction Inbound `
        -Action Allow -Protocol UDP -LocalPort 53)
  }
}

function Test-Firewall {
  $script:base = $null
  [void][System.IO.Directory]::CreateDirectory($record)
  Step 'Before' {
    Show-State
    $script:base = @(Get-Shared | ForEach-Object { $_.Name })
    $script:all = @((Get-NetFirewallRule).Name)
    Write-Host "   all rules: $($script:all.Count)"
  }
  Step 'A command that lost its name' {
    $run = Invoke-Pasted 'Remove-NetFirewallRule -WhatIf'
    $hit = @($run -split "`n" | Where-Object { $_ -match 'What if' })
    Write-Host "   Remove-NetFirewallRule would remove: $($hit.Count)"
    foreach ($text in 'netsh advfirewall firewall delete rule',
      'netsh advfirewall firewall delete rule name=',
      'netsh advfirewall firewall delete rule name=""') {
      $run = Invoke-Pasted $text
      Write-Host "   $text -> $(Get-First $run), lost $(Get-Lost)"
    }
  }
  Step 'Install and start WSL with NAT' {
    $run = Start-Raw $wsl "--install $distro --no-launch" 'closed' 600
    Write-Host "   install exit=$($run.Code)"
    Test-Names 'inside'
    Show-State
    Get-Added | ForEach-Object {
      Write-Host "   the shown name is the name: $($_.DisplayName -ceq $_.Name)" }
  }
  Step 'What a name finds' {
    $known = (Get-NetFirewallRule -Name 'CoreNet-DHCP-In').DisplayName
    foreach ($name in @($names) + $known, 'HNS Container Networking', 'HNS*', '*',
      'kaoiro no such rule') {
      $out = @(& netsh.exe advfirewall firewall show rule "name=$name")
      $code = $LASTEXITCODE
      $found = @($out | Where-Object { $_ -match '^Rule Name:' }).Count
      Write-Host (Get-Plain "   exit=$code found=$found $name")
    }
  }
  Step 'Each line broken at each space' {
    foreach ($name in $names[0], $names[2]) {
      $line = Get-Line $name
      $worst = 0; $count = 0
      foreach ($at in 0..($line.Length - 1)) {
        if ($line[$at] -ne ' ') { continue }
        Add-Missing
        $one = $line.Substring(0, $at); $two = $line.Substring($at + 1)
        $pieces = @("$one`r`n$two")
        if ($name -eq $names[0]) { $pieces += $one, $two }
        foreach ($text in $pieces) {
          [void](Invoke-Pasted $text); $count++
        }
        $lost = Get-Lost
        if ($lost -gt $worst) { $worst = $lost }
        Write-Host "   after '$($one.Substring([math]::Max(0, $at - 24)))' lost $lost, left $(Get-Left)"
      }
      Write-Host "   pasted $count pieces, most lost: $worst"
    }
  }
  Step 'Without administrator rights' {
    Add-Missing
    $file = "$record\plain.txt"
    [System.IO.File]::WriteAllText("$record\plain.ps1",
      "$(Get-Line $names[0]) > C:\probe\fw\plain.tmp`r`n" +
      "`"exit `$LASTEXITCODE`" >> C:\probe\fw\plain.tmp`r`n" +
      "Move-Item C:\probe\fw\plain.tmp $file`r`n")
    $line = '/trustlevel:0x20000 "powershell.exe -NoProfile -ExecutionPolicy ' +
      "Bypass -File $record\plain.ps1`""
    [void](Start-Raw 'runas.exe' $line 'closed' 30)
    foreach ($i in 1..40) { if (Test-Path $file) { break }; Start-Sleep 1 }
    Get-Content $file | Where-Object { $_.Trim() } | ForEach-Object {
      Write-Host (Get-Plain "   $_") }
    Write-Host "   lost $(Get-Lost), left $(Get-Left)"
  }
  Step 'The lines on the rules that WSL made: last one first, one twice' {
    $names | ForEach-Object { Remove-NetFirewallRule -Name $_ -ErrorAction SilentlyContinue }
    Stop-Wsl
    Remove-Network
    Test-Names 'inside'
    Write-Host "   lost $(Get-Lost), left $(Get-Left)"
    foreach ($name in $names[2], $names[2], $names[0], $names[1]) {
      $run = Invoke-Pasted (Get-Line $name)
      Write-Host "   $(Get-First $run), lost $(Get-Lost), left $(Get-Left)"
    }
    Show-State
  }
  Step 'Another rule that shows the same name' {
    Add-Missing
    [void](New-NetFirewallRule -Name 'kaoiro-other' -DisplayName $names[0] `
        -Direction Inbound -Action Allow -Protocol UDP -LocalPort 53)
    $run = Invoke-Pasted (Get-Line $names[0])
    $other = @((Get-NetFirewallRule).Name -eq 'kaoiro-other').Count
    Write-Host "   $(Get-First $run), the other rule is there: $other"
  }
  Step 'Remove the distribution, then the rules' {
    Stop-Wsl
    Show-Wsl "--unregister $distro"
    Get-Added | Remove-NetFirewallRule
    Show-State
  }
}
