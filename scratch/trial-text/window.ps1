# window.ps1 <steps.json> <out folder> <flags folder>: start a child in this
# console, type the answers of the steps into it and save what it shows.
param([string]$Steps, [string]$Out, [string]$Flags)
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$name = [IO.Path]::GetFileNameWithoutExtension($Steps)
$plan = [IO.File]::ReadAllText($Steps) | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Keyboard {
  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
  public struct Record {
    [FieldOffset(0)] public ushort Type;
    [FieldOffset(4)] public int Down;
    [FieldOffset(8)] public ushort Repeat;
    [FieldOffset(10)] public ushort Key;
    [FieldOffset(12)] public ushort Scan;
    [FieldOffset(14)] public char Letter;
    [FieldOffset(16)] public uint State;
  }
  [DllImport("kernel32")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern bool WriteConsoleInputW(IntPtr console, Record[] records,
    int count, out int written);
  [DllImport("user32", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern short VkKeyScanW(char letter);
  static bool Send(Record[] records) {
    int written;
    return WriteConsoleInputW(GetStdHandle(-10), records, records.Length,
      out written) && written == records.Length;
  }
  public static bool Type(string text) {
    Record[] records = new Record[2 * text.Length];
    for (int i = 0; i < records.Length; i++) {
      char letter = text[i / 2];
      records[i].Type = 1; records[i].Down = 1 - i % 2; records[i].Repeat = 1;
      records[i].Letter = letter;
      short key = VkKeyScanW(letter);
      // -1 stands for a letter that no key has. An input method sends it so.
      if (key != -1) {
        records[i].Key = (ushort)(key & 0xff);
        if ((key & 0x100) != 0) { records[i].State = 0x10; }
      }
    }
    return Send(records);
  }
  public static bool Control(char letter) {
    Record[] records = new Record[2];
    for (int i = 0; i < 2; i++) {
      records[i].Type = 1; records[i].Down = 1 - i; records[i].Repeat = 1;
      records[i].Key = letter; records[i].Letter = (char)(letter & 0x1f);
      records[i].State = 0x8;
    }
    return Send(records);
  }
}
'@
$page = 932
if ($plan.codepage) { $page = $plan.codepage }
& chcp.com $page | Out-Null
$ui = $Host.UI.RawUI
try {
  $size = $ui.BufferSize; $size.Width = 120; $size.Height = 9000
  $ui.BufferSize = $size
} catch { }
$watch = [Diagnostics.Stopwatch]::StartNew()
$log = "$Out\$name.log"
function Note([string]$text) {
  $line = '{0,6:n1} {1}' -f $watch.Elapsed.TotalSeconds, $text
  [IO.File]::AppendAllText($log, "$line`n")
}
# The rows from a position to the cursor. With code page 932 both cells of a
# wide letter hold it, so the second one is left out.
function Get-Rows([int]$top, [int]$left) {
  $rows = New-Object System.Collections.ArrayList
  $bottom = $ui.CursorPosition.Y
  if ($top -le $bottom) {
    $area = New-Object System.Management.Automation.Host.Rectangle -ArgumentList (
      0, $top, ($ui.BufferSize.Width - 1), $bottom)
    $cells = $ui.GetBufferContents($area)
    $width = $cells.GetLength(1)
    for ($y = 0; $y -lt $cells.GetLength(0); $y++) {
      $row = New-Object Text.StringBuilder
      $x = 0
      if ($y -eq 0) { $x = $left }
      while ($x -lt $width) {
        $cell = $cells[$y, $x]
        if ($cell.BufferCellType -ne 'Trailing') {
          [void]$row.Append($cell.Character)
          if ([int]$cell.Character -ge 0x1100 -and $x + 1 -lt $width) {
            $next = $cells[$y, ($x + 1)]
            if ($next.Character -eq $cell.Character) { $x++ }
          }
        }
        $x++
      }
      [void]$rows.Add($row.ToString().TrimEnd())
    }
  }
  , $rows
}
function Save-Screen([string]$label) {
  $rows = Get-Rows 0 0
  $text = ($rows -join "`n") -replace 'launch_ticket=[\w-]+',
    'launch_ticket=<hidden>'
  [IO.File]::WriteAllText("$Out\$name.$label.txt", "$text`n")
}
$script:top = 0; $script:left = 0
function Set-Mark {
  $script:top = $ui.CursorPosition.Y; $script:left = $ui.CursorPosition.X }
function Test-Shown($step, $rows, $flat) {
  # After an empty answer the word follows the question on the same row.
  if ($step.waitline) {
    return @($rows | Where-Object { $_ -ceq $step.waitline -or
      $_.EndsWith(": $($step.waitline)") }).Count -gt 0 }
  $wanted = [Environment]::ExpandEnvironmentVariables($step.wait)
  return $flat.Contains(($wanted -replace '\s'))
}
$list = @($plan.steps)
$file = [Environment]::ExpandEnvironmentVariables($plan.child)
$arguments = [Environment]::ExpandEnvironmentVariables($plan.arguments)
$run = Start-Process $file -NoNewWindow -PassThru -ArgumentList (
  $arguments) -WorkingDirectory $env:USERPROFILE
[void]$run.Handle
$soft = ''
try {
  for ($i = 0; $i -lt $list.Count; $i++) {
    $step = $list[$i]
    if ($step.when -and $step.when -ne $soft) { continue }
    $limit = 120
    if ($step.limit) { $limit = $step.limit }
    $until = $watch.Elapsed.TotalSeconds + $limit
    if ($step.waitfile) {
      while (-not [IO.File]::Exists("$Flags\$($step.waitfile)")) {
        if ($run.HasExited) { throw "$($step.name): the child ended" }
        if ($watch.Elapsed.TotalSeconds -gt $until) {
          throw "$($step.name): no flag" }
        Start-Sleep -Milliseconds 500
      }
    }
    if ($step.wait -or $step.waitline) {
      $found = $false
      while (-not $found) {
        $rows = Get-Rows $top $left
        $flat = ($rows -join '') -replace '\s'
        $found = Test-Shown $step $rows $flat
        if ($found) { break }
        foreach ($text in $plan.abort) {
          if ($flat.Contains($text)) { throw "$($step.name): saw $text" } }
        if ($run.HasExited) { throw "$($step.name): the child ended" }
        if ($watch.Elapsed.TotalSeconds -gt $until) { break }
        Start-Sleep -Milliseconds 400
      }
      if ($step.soft) {
        $soft = 'missed'
        if ($found) { $soft = 'found' }
      } elseif (-not $found) { throw "$($step.name): not shown" }
      Start-Sleep -Milliseconds 400
    }
    if ($step.hold) {
      Start-Sleep $step.hold
      if ($run.HasExited) { throw "$($step.name): the child ended" }
      Note "$($step.name): still there after $($step.hold) s"
    }
    if ($step.snap) { Save-Screen $step.snap }
    if ($step.clip) {
      [IO.File]::WriteAllText("$Out\$name.$($step.clip).clip.txt",
        [string](Get-Clipboard -Raw))
    }
    if ($step.run) {
      $line = [Environment]::ExpandEnvironmentVariables($step.run)
      & cmd.exe /c "$line < NUL > `"$Out\$name.$($step.name).run.txt`" 2>&1"
      Note "$($step.name): the command ended with $LASTEXITCODE"
      if ($LASTEXITCODE) { throw "$($step.name): the command failed" }
    }
    if ($step.touch) { [IO.File]::WriteAllText("$Flags\$($step.touch)", '') }
    if ($null -ne $step.type) {
      Set-Mark
      $text = [Environment]::ExpandEnvironmentVariables($step.type)
      $sent = [Keyboard]::Type($text)
      Note "$($step.name): typed $sent [$($text.Replace("`r", '<Enter>'))]"
    } elseif ($step.control) {
      Set-Mark
      Note "$($step.name): sent $([Keyboard]::Control($step.control))"
    } elseif ($step.paste) {
      $text = [IO.File]::ReadAllText("$here\blocks\$($step.paste).ps1")
      $text = $text.Replace("`r", '').TrimEnd("`n")
      if ($step.tail) { $text += "`n" }
      Set-Mark
      if ($step.how -eq 'clipboard') {
        Set-Clipboard -Value $text.Replace("`n", "`r`n")
        $sent = [Keyboard]::Control([char]'V')
      } else { $sent = [Keyboard]::Type($text.Replace("`n", "`r")) }
      Start-Sleep -Milliseconds 1500
      Note "$($step.name): pasted $sent, Enter $([Keyboard]::Type("`r"))"
    } elseif ($step.exit) {
      if (-not $run.WaitForExit($limit * 1000)) {
        throw "$($step.name): the child still runs" }
      Note "$($step.name): the child ended with $($run.ExitCode)"
      if ($null -ne $step.code -and $run.ExitCode -ne $step.code) {
        throw "$($step.name): expected $($step.code)" }
    } else { Note "$($step.name): $soft" }
  }
  Note 'ALL-STEPS'
} catch {
  Note "STOP $_"
} finally {
  Save-Screen 'end'
  if (-not $run.HasExited) { & taskkill.exe /pid $run.Id /t /f | Out-Null }
}
