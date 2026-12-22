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

# The lines come from the paper itself: the first looks, the others delete.
$names = @("HNS Container Networking - DNS (UDP-In) - $natId - 0",
  "HNS Container Networking - ICS DNS (TCP-In) - $natId - 0",
  "HNS Container Networking -Docker DNS (System32-TCP-In) - $natId - 0")
$lines = @([System.IO.File]::ReadAllLines("$here\m6\undo-lines.txt"))
$look = $lines[0]
$cuts = $lines[1..3]
# What a console does with pasted text: one statement after the other.
function Start-Paste([string]$text, [string]$run = '-NoProfile -Command -') {
  $info = New-Object System.Diagnostics.ProcessStartInfo 'powershell.exe', $run
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $process = [System.Diagnostics.Process]::Start($info)
  Add-Member -InputObject $process OutTask $process.StandardOutput.ReadToEndAsync()
  Add-Member -InputObject $process ErrTask $process.StandardError.ReadToEndAsync()
  $process.StandardInput.Write("$text`r`n`r`n")
  $process.StandardInput.Close()
  $process
}
function Wait-Paste($process) {
  if (-not $process.WaitForExit(60000)) { $process.Kill(); throw 'the paste hangs' }
  [void]$process.OutTask.Wait(5000)
  [void]$process.ErrTask.Wait(5000)
  "$($process.OutTask.Result)`n$($process.ErrTask.Result)"
}
function Invoke-Pasted([string]$text) { Wait-Paste (Start-Paste $text) }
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

function Test-Lines([string[]]$texts) {
  $before = Get-Left
  $running = @($texts | ForEach-Object { Start-Paste $_ })
  $running | ForEach-Object { [void](Wait-Paste $_) }
  $script:worst = [math]::Max($script:worst, (Get-Lost))
  if ((Get-Left) -ne $before) { $script:gone++; Add-Missing }
}
# The record file, in the form that is used over ssh: read from the input.
function Invoke-List([string]$to, [string]$first = '') {
  $text = "$first`n" + [System.IO.File]::ReadAllText("$here\m6\firewall-list.ps1")
  if ($first) {
    # A function in front of param() is not allowed, so it goes around it.
    $text = "$first`n& {`n" + [System.IO.File]::ReadAllText(
      "$here\m6\firewall-list.ps1") + "`n} -To '$to'"
  }
  $run = '-NoProfile -Command "& ([scriptblock]::Create([Console]::In.ReadToEnd())) ' +
    $(if ($first) { '' } else { "-To '$to'" }) + '"'
  $paste = Start-Paste $text $run
  $out = Wait-Paste $paste
  $out -split "`r?`n" | Where-Object { $_.Trim() } | ForEach-Object {
    Write-Host (Get-Plain "   | $_") }
  $script:printed = @($out -split "`r?`n" | Where-Object { $_ -like 'netsh *' })
  Write-Host ("   exit=$($paste.ExitCode), lines for the paper: $($script:printed.Count), " +
    "record: $(Test-Path $to), left behind: $(@(Get-ChildItem $record -Filter *.partial).Count)")
}
function Show-Look {
  $out = Invoke-Pasted $look
  $out -split "`r?`n" | Where-Object { $_.Trim() } | ForEach-Object {
    Write-Host (Get-Plain "   | $_") }
  $same = [regex]::Matches($out, 'Same\s+: True').Count
  $not = [regex]::Matches($out, 'Same\s+: False').Count
  Write-Host "   Same: True $same, False $not"
}

function Test-Firewall {
  $script:base = $null; $script:worst = 0; $script:gone = 0
  [void][System.IO.Directory]::CreateDirectory($record)
  Step 'Before, with the record file' {
    Show-State
    $script:base = @(Get-Shared | ForEach-Object { $_.Name })
    $script:all = @((Get-NetFirewallRule).Name)
    Invoke-List "$record\before.csv"
    Write-Host "   the same lines as in the paper: $(($script:printed -join '|') -ceq ($cuts -join '|'))"
    Write-Host "   rules now: $($script:all.Count), rows: $(@(Import-Csv "$record\before.csv").Count)"
    Show-Look
  }
  Step 'The record is not written over' {
    $hash = (Get-FileHash "$record\before.csv").Hash
    Invoke-List "$record\before.csv"
    Write-Host "   unchanged: $((Get-FileHash "$record\before.csv").Hash -eq $hash)"
  }
  Step 'WSL adds the rules' {
    $run = Start-Raw $wsl "--install $distro --no-launch" 'closed' 600
    Write-Host "   install exit=$($run.Code)"
    Test-Names 'inside'
    Show-State
    Stop-Wsl
    Invoke-List "$record\after.csv"
    $old = Import-Csv "$record\before.csv"; $new = Import-Csv "$record\after.csv"
    Compare-Object $old $new -Property @($new[0].PSObject.Properties.Name) |
      ForEach-Object { Write-Host (Get-Plain "   $($_ | ConvertTo-Json -Compress)") }
    Show-Look
  }
  Step 'Another rule with the same shown name, after the check' {
    [void](New-NetFirewallRule -Name 'kaoiro-other' -DisplayName $names[0] `
        -Direction Inbound -Action Allow -Protocol UDP -LocalPort 53)
    Show-Look
    Remove-NetFirewallRule -Name 'kaoiro-other'
  }
  Step 'All lines of the paper, broken at each space' {
    $count = 0
    foreach ($line in $lines) {
      foreach ($at in 0..($line.Length - 1)) {
        if ($line[$at] -ne ' ') { continue }
        $one = $line.Substring(0, $at); $two = $line.Substring($at + 1)
        Test-Lines "$one`r`n$two", $one, $two
        $count += 3
      }
    }
    Write-Host "   pasted $count pieces of $($lines.Count) lines, most lost: $($script:worst), one of the three gone: $($script:gone) times"
  }
  Step 'The paper from top to bottom' {
    $names | ForEach-Object { Remove-NetFirewallRule -Name $_ -ErrorAction SilentlyContinue }
    Remove-Network
    Test-Names 'inside'
    Show-Look
    foreach ($line in $cuts) {
      Write-Host "   $(Get-First (Invoke-Pasted $line)), lost $(Get-Lost), left $(Get-Left)" }
    Show-Look
    Show-State
  }
  Step 'One of the three was there before' {
    [void](New-NetFirewallRule -Name $names[1] -DisplayName $names[1] `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort 53)
    Invoke-List "$record\one.csv"
    Remove-NetFirewallRule -Name $names[1]
  }
  Step 'Another rule had the same shown name before' {
    [void](New-NetFirewallRule -Name 'kaoiro-other' -DisplayName $names[2] `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort 53)
    Invoke-List "$record\shown.csv"
    Remove-NetFirewallRule -Name 'kaoiro-other'
  }
  Step 'One filter is missing' {
    Invoke-List "$record\short.csv" ('Import-Module NetSecurity; function global:Get-NetFirewallPortFilter ' +
      '{ NetSecurity\Get-NetFirewallPortFilter | Select-Object -Skip 1 }')
  }
  Step 'Without administrator rights' {
    [System.IO.File]::WriteAllText("$record\plain.ps1",
      "try { & '$here\m6\firewall-list.ps1' -To $record\plain.csv *> $record\plain.tmp } " +
      "catch { `"`$_`" >> $record\plain.tmp }`r`n" +
      "Move-Item $record\plain.tmp $record\plain.txt`r`n")
    [void](Start-Raw 'runas.exe' ('/trustlevel:0x20000 "powershell.exe -NoProfile ' +
        "-ExecutionPolicy Bypass -File $record\plain.ps1`"") 'closed' 30)
    foreach ($i in 1..40) { if (Test-Path "$record\plain.txt") { break }; Start-Sleep 1 }
    Get-Content "$record\plain.txt" | Where-Object { $_.Trim() } | ForEach-Object {
      Write-Host (Get-Plain "   | $_") }
    Write-Host "   record: $(Test-Path "$record\plain.csv")"
  }
  Step 'The rule that must always be found is missing' {
    Remove-NetFirewallRule -Name 'CoreNet-DHCP-In'
    Invoke-List "$record\control.csv"
  }
  Step 'Remove the distribution' {
    Stop-Wsl
    Show-Wsl "--unregister $distro"
    Show-State
  }
}
