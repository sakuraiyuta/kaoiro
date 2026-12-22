# Measurements for issue 1638: the firewall rules that WSL adds for its NAT
# network, and what happens when they are removed. probe.ps1 loads this file.
# Only for a throwaway Windows runner. ASCII only.
$natId = '790E58B4-7939-4434-9358-89AE7DDBE87F'
$record = 'C:\probe\fw'

# Each step says itself whether it saw what it must see. One that did not makes
# the job fail at the end, so a case that never happened cannot look like a pass.
function Assert([string]$what, [bool]$ok) {
  if ($ok) { $script:good++; Write-Host "   ok: $what" }
  else { $script:bad++; Write-Host "   NOT AS EXPECTED: $what" }
}
# A step that fails shows why, and the next one still runs.
function Step([string]$text, [scriptblock]$do) {
  Title $text
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  try { & $do } catch {
    $script:bad++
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
# The record file, in the form that is used over ssh: read from the input.
# $first runs before it. $without takes a text out of the file, to see that a
# case notices when it is missing.
function Get-Files {
  @(Get-ChildItem -LiteralPath $record | ForEach-Object {
      "$($_.Name) $((Get-FileHash -LiteralPath $_.FullName).Hash)" })
}
function Invoke-List([string]$to, [string]$first = '', [string]$without = '') {
  $text = [System.IO.File]::ReadAllText("$here\m6\firewall-list.ps1")
  if ($without) { $text = $text.Replace($without, '') }
  # A function in front of param() is not allowed, so it goes around it.
  if ($first) { $text = "$first`n& {`n$text`n} -To '$to'" }
  $run = '-NoProfile -Command "& ([scriptblock]::Create([Console]::In.ReadToEnd())) ' +
    $(if ($first) { '' } else { "-To '$to'" }) + '"'
  $had = Get-Files
  $paste = Start-Paste $text $run
  $out = Wait-Paste $paste
  $now = Get-Files
  $out -split "`r?`n" | Where-Object { $_.Trim() } | ForEach-Object {
    Write-Host (Get-Plain "   | $_") }
  $script:printed = @($out -split "`r?`n" | Where-Object { $_ -like 'netsh *' })
  $new = @($now | Where-Object { $had -notcontains $_ } | ForEach-Object { ($_ -split ' ')[0] })
  $gone = @($had | Where-Object { $now -notcontains $_ } | ForEach-Object { ($_ -split ' ')[0] })
  Write-Host ("   exit=$($paste.ExitCode), lines for the paper: $($script:printed.Count), " +
    "new files: [$($new -join ' ')], gone or changed: [$($gone -join ' ')]")
  $script:last = New-Object PSObject -Property @{
    Exit = $paste.ExitCode; Lines = $script:printed; New = $new -join ' '
    Gone = $gone -join ' '; Text = $out -replace '\s+', ' '
  }
}
function Assert-Refused([string]$what, [string]$why) {
  Assert "$what (no line, no new file, no other file touched)" (
    $script:last.Exit -ne 0 -and -not $script:last.Lines.Count -and
    -not $script:last.New -and -not $script:last.Gone -and $script:last.Text.Contains($why))
}
function Assert-Done([string]$what, [string[]]$lines, [string]$new) {
  Assert $what ($script:last.Exit -eq 0 -and -not $script:last.Gone -and
    ($script:last.Lines -join '|') -ceq ($lines -join '|') -and $script:last.New -eq $new)
}
# Names that are more often in the first list than in the second.
function Get-More([string[]]$one, [string[]]$two) {
  @($one | Group-Object | Where-Object {
      $name = $_.Name; $_.Count -gt @($two | Where-Object { $_ -eq $name }).Count })
}
# What netsh finds for one shown name.
function Get-Found([string]$shown) {
  $out = @(& netsh.exe advfirewall firewall show rule "name=$shown")
  $code = $LASTEXITCODE
  "exit=$code found=$(@($out | Where-Object { $_ -match '^Rule Name:' }).Count)"
}
function Show-Look {
  $out = Invoke-Pasted $look
  $out -split "`r?`n" | Where-Object { $_.Trim() } | ForEach-Object {
    Write-Host (Get-Plain "   | $_") }
  $same = [regex]::Matches($out, 'Same\s+: True').Count
  $not = [regex]::Matches($out, 'Same\s+: False').Count
  Write-Host "   Same: True $same, False $not"
  $script:seen = "$same $not"
}

function Test-Firewall {
  $script:base = $null; $script:good = 0; $script:bad = 0
  [void][System.IO.Directory]::CreateDirectory($record)
  Step 'Before, with the record file' {
    Show-State
    $script:base = @(Get-Shared | ForEach-Object { $_.Name })
    $script:all = @((Get-NetFirewallRule).Name)
    Invoke-List "$record\before.csv"
    Assert-Done 'a new record, and the three lines of the paper' $cuts 'before.csv before.hyperv.txt'
    $rows = @(Import-Csv "$record\before.csv").Count
    Assert "a row for each rule ($rows)" ($rows -eq $script:all.Count)
    Show-Look
    Assert 'the paper finds nothing yet' ($script:seen -eq '0 0')
  }
  Step 'The record is not written over' {
    Invoke-List "$record\before.csv"
    Assert-Refused 'there is a record' 'already exists'
    [System.IO.File]::WriteAllText("$record\half.hyperv.txt", 'mine')
    Invoke-List "$record\half.csv"
    Assert-Refused 'there is only the second file' 'already exists'
  }
  Step 'All that netsh can find is in the list' {
    $shown = @(& netsh.exe advfirewall firewall show rule name=all |
        Where-Object { $_ -match '^Rule Name:\s+(.*?)\s*$' } | ForEach-Object { $Matches[1] })
    $listed = @(Get-NetFirewallRule -ErrorAction Stop | ForEach-Object { "$($_.DisplayName)".Trim() })
    Assert "the same number of rules ($($shown.Count) and $($listed.Count))" (
      $shown.Count -and $shown.Count -eq $listed.Count)
    $more = @(Get-More $shown $listed); $less = @(Get-More $listed $shown)
    $more | ForEach-Object { Write-Host (Get-Plain "   netsh + $($_.Count) $($_.Name)") }
    $less | ForEach-Object { Write-Host (Get-Plain "   list + $($_.Count) $($_.Name)") }
    # An app's rule can hold a reference, @{...}, which only the list turns into text.
    $plain = @($more | Where-Object { $_.Name -notmatch '^@\{.+\?ms-resource://.+\}$' })
    Assert ("each name that netsh has more often is a reference " +
      "($($more.Count) names, $($plain.Count) others)") (-not $plain.Count)
    $found = @($less | Where-Object { (Get-Found $_.Name) -like 'exit=0 *' }).Count
    Write-Host "   names that the list has more often: $($less.Count), netsh finds $found of them"
    $known = (Get-NetFirewallRule -Name 'CoreNet-DHCP-In').DisplayName
    $short = @($listed | Where-Object { $_ -ne $known })
    Assert 'the comparison notices a rule that the list lacks' (
      @(Get-More $shown $short | Where-Object { $_.Name -eq $known }).Count -eq 1)
    Assert 'capitals make no difference for netsh' (
      (Get-Found $known) -eq 'exit=0 found=1' -and
      (Get-Found $known.ToUpperInvariant()) -eq 'exit=0 found=1')
  }
  Step 'A rule with the same shown name in another store' {
    foreach ($store in 'PersistentStore', 'ActiveStore', 'localhost') {
      [void](New-NetFirewallRule -PolicyStore $store -Name 'kaoiro-store' -DisplayName $names[1] `
          -Direction Inbound -Action Allow -Protocol TCP -LocalPort 53 -ErrorAction Stop)
      $listed = @(Get-NetFirewallRule | Where-Object { $_.DisplayName -eq $names[1] }).Count
      $found = Get-Found $names[1]
      $answer = Get-First (Invoke-Pasted $cuts[1])
      $left = @(Get-NetFirewallRule -PolicyStore $store | Where-Object { $_.Name -eq 'kaoiro-store' })
      Write-Host "   $store`: in the list $listed, netsh $found, the line says '$answer', still there $($left.Count)"
      $left | Remove-NetFirewallRule
      $sees = [int]($store -eq 'PersistentStore')
      Assert "$store`: the list and netsh see $sees, and only what they see is deleted" (
        $listed -eq $sees -and $found -like "*found=$sees" -and $left.Count -eq 1 - $sees)
    }
    Assert 'no other rule is lost' (-not (Get-Lost))
  }
  Step 'WSL adds the rules' {
    $run = Start-Raw $wsl "--install $distro --no-launch" 'closed' 600
    Write-Host "   install exit=$($run.Code)"
    Test-Names 'inside'
    Show-State
    Stop-Wsl
    Invoke-List "$record\after.csv"
    Assert-Done 'all three are there, so no line' @() 'after.csv after.hyperv.txt'
    # By name: the text shown for an app's rule can change between two readings.
    $old = @{}; Import-Csv "$record\before.csv" | ForEach-Object { $old[$_.Name] = $_ }
    $new = @(Import-Csv "$record\after.csv")
    $fields = @($new[0].PSObject.Properties.Name | Where-Object { $_ -ne 'DisplayName' })
    $diff = @(Compare-Object @($old.Values) $new -Property $fields)
    $diff | ForEach-Object { Write-Host (Get-Plain "   $($_ | ConvertTo-Json -Compress)") }
    Assert 'before and after differ by the three rules only' (
      (Get-Short @($diff | ForEach-Object { "$($_.SideIndicator)$($_.Name)" })) -eq
      (Get-Short @($names | ForEach-Object { "=>$_" })))
    $other = @($new | Where-Object {
        $old.ContainsKey($_.Name) -and $old[$_.Name].DisplayName -ne $_.DisplayName })
    $other | ForEach-Object {
      Write-Host (Get-Plain "   shown: $($old[$_.Name].DisplayName) -> $($_.DisplayName)") }
    Assert "a shown name that changed is a reference on one side ($($other.Count))" (
      -not @($other | Where-Object { "$($old[$_.Name].DisplayName) $($_.DisplayName)" -notlike '*@{*' }).Count)
    Show-Look
    Assert 'the paper finds the three' ($script:seen -eq '3 0')
  }
  Step 'Another rule with the same shown name, after the check' {
    [void](New-NetFirewallRule -Name 'kaoiro-other' -DisplayName $names[0] `
        -Direction Inbound -Action Allow -Protocol UDP -LocalPort 53)
    Show-Look
    Remove-NetFirewallRule -Name 'kaoiro-other'
    Assert 'the paper shows False for it' ($script:seen -eq '3 1')
  }
  Step 'The paper from top to bottom, on the rules that WSL made' {
    Assert 'the three are there' ((Get-Left) -eq 3)
    Show-Look
    Assert 'the paper finds the three' ($script:seen -eq '3 0')
    $still = 3
    foreach ($line in $cuts) {
      $still--
      $answer = Get-First (Invoke-Pasted $line)
      Assert "one line, one rule: '$answer', left $still" (
        $answer -like 'Deleted 1 *' -and (Get-Left) -eq $still -and -not (Get-Lost))
    }
    Show-Look
    Assert 'the paper finds nothing any more' ($script:seen -eq '0 0')
    Show-State
    Assert 'the names are the same as before WSL' (
      (Get-Short @(Get-Shared | ForEach-Object { $_.Name })) -eq (Get-Short $script:base))
  }
  Step 'One of the three was there before' {
    [void](New-NetFirewallRule -Name $names[1] -DisplayName $names[1] `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort 53)
    Invoke-List "$record\one.csv"
    Remove-NetFirewallRule -Name $names[1]
    Assert-Done 'its line is missing' @($cuts[0], $cuts[2]) 'one.csv one.hyperv.txt'
  }
  Step 'Another rule had the same shown name before' {
    [void](New-NetFirewallRule -Name 'kaoiro-other' -DisplayName $names[2] `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort 53)
    Invoke-List "$record\shown.csv"
    Remove-NetFirewallRule -Name 'kaoiro-other'
    Assert-Done 'its line is missing' @($cuts[0], $cuts[1]) 'shown.csv shown.hyperv.txt'
  }
  # A module that loads later replaces a function of the same name, so the real
  # one is loaded first in each case that puts something in its place.
  Step 'One filter is missing' {
    Invoke-List "$record\short.csv" ('Import-Module NetSecurity; ' +
      'function global:Get-NetFirewallPortFilter { [CmdletBinding()]param() ' +
      'NetSecurity\Get-NetFirewallPortFilter | Select-Object -Skip 1 }')
    Assert-Refused 'a rule without its port' 'no Port filter'
  }
  Step 'The list of rules fails, after the control rule' {
    $break = "Import-Module NetSecurity; New-Module -Name Cut { function Get-NetFirewallRule { " +
      "[CmdletBinding()]param() NetSecurity\Get-NetFirewallRule | Where-Object { `$_.Name -eq " +
      "'CoreNet-DHCP-In' }; Write-Error 'the list broke off' } } | Import-Module"
    Invoke-List "$record\cut.csv" $break
    Assert-Refused 'half a list' 'the list broke off'
    Invoke-List "$record\nostop.csv" $break ' -ErrorAction Stop'
    Assert-Done 'the case has teeth: without Stop at each call the lines come out' $cuts `
      'nostop.csv nostop.hyperv.txt'
    Invoke-List "$record\store.csv" ('$global:PSDefaultParameterValues = ' +
      "@{ 'Get-NetFirewallRule:PolicyStore' = 'kaoiro-none' }")
    Assert-Refused 'the real cmdlet fails' 'Get-NetFirewallRule'
  }
  Step 'A late failure, with brackets in the path and files that they would match' {
    foreach ($end in '.csv', '.hyperv.txt', '.csv.partial', '.hyperv.txt.partial') {
      [System.IO.File]::WriteAllText("$record\record1$end", "mine $end") }
    $own = 'record[1].csv record[1].hyperv.txt'
    $note = "$record.called.txt"
    foreach ($place in 'NetSecurity Get-NetFirewallHyperVRule',
      'Microsoft.PowerShell.Utility Get-FileHash') {
      $module, $command = $place -split ' '
      # It notes which files of this run are there at the moment it fails.
      $break = "Import-Module $module; function global:$command { [CmdletBinding()]param(`$LiteralPath) " +
        "[System.IO.File]::WriteAllText('$note', (@(Get-ChildItem -LiteralPath '$record' | " +
        "ForEach-Object { `$_.Name } | Where-Object { `$_.Contains('[1]') }) -join ' ')); " +
        "throw 'a late failure' }"
      foreach ($without in '', 'Remove-Item -LiteralPath $path') {
        if (Test-Path -LiteralPath $note) { Remove-Item -LiteralPath $note }
        Invoke-List "$record\record[1].csv" $break $without
        Assert "$command failed when both files were there" (
          (Test-Path -LiteralPath $note) -and [System.IO.File]::ReadAllText($note) -eq $own)
        if (-not $without) {
          Assert-Refused 'both are gone again' 'a late failure'
        } else {
          Assert 'the case has teeth: without the cleanup both stay' (
            $script:last.Exit -ne 0 -and $script:last.New -eq $own -and -not $script:last.Gone)
          $own -split ' ' | ForEach-Object { Remove-Item -LiteralPath "$record\$_" }
        }
      }
    }
    Invoke-List "$record\record[1].csv"
    Assert-Done 'without a failure both are written' $cuts $own
  }
  Step 'Without administrator rights' {
    [System.IO.File]::WriteAllText("$record\plain.ps1",
      "try { & '$here\m6\firewall-list.ps1' -To $record\plain.csv *> $record\plain.tmp } " +
      "catch { `"`$_`" >> $record\plain.tmp }`r`n" +
      "Move-Item $record\plain.tmp $record\plain.txt`r`n")
    [void](Start-Raw 'runas.exe' ('/trustlevel:0x20000 "powershell.exe -NoProfile ' +
        "-ExecutionPolicy Bypass -File $record\plain.ps1`"") 'closed' 30)
    foreach ($i in 1..40) { if (Test-Path "$record\plain.txt") { break }; Start-Sleep 1 }
    $text = @(Get-Content "$record\plain.txt" | Where-Object { $_.Trim() })
    $text | ForEach-Object { Write-Host (Get-Plain "   | $_") }
    Assert 'refused, and no record' (
      "$text" -like '*not an administrator*' -and -not (Test-Path "$record\plain.csv"))
  }
  Step 'The rule that must always be found is missing' {
    Remove-NetFirewallRule -Name 'CoreNet-DHCP-In'
    Invoke-List "$record\control.csv"
    Assert-Refused 'nothing can be told' 'cannot tell'
  }
  Step 'Remove the distribution' {
    Stop-Wsl
    Show-Wsl "--unregister $distro"
    Show-State
  }
  Title "as expected: $($script:good), not as expected: $($script:bad)"
  if ($script:bad) { throw 'something is not as expected' }
}
