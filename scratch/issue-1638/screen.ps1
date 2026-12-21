# Run the entry in this console, save what it shows, then press Enter.
param([string]$Entry, [string]$Lang, [string]$Exit, [string]$Out)
$ErrorActionPreference = 'Stop'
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
  public static bool Enter() {
    Record[] records = new Record[2];
    for (int i = 0; i < 2; i++) {
      records[i].Type = 1; records[i].Down = 1 - i; records[i].Repeat = 1;
      records[i].Key = 13; records[i].Scan = 28; records[i].Letter = '\r';
    }
    int written;
    return WriteConsoleInputW(GetStdHandle(-10), records, 2, out written);
  }
}
'@
$env:KAOIRO_LANG = $Lang
$env:FAKE_EXIT = $Exit
$env:WSLENV = 'FAKE_EXIT/u'
& chcp.com 932 | Out-Null
$run = Start-Process 'cmd.exe' -NoNewWindow -PassThru -ArgumentList (
  "/c `"`"$Entry`"`"")
[void]$run.Handle
$early = $run.WaitForExit(8000)
$ui = $Host.UI.RawUI
$width = $ui.BufferSize.Width - 1
$bottom = $ui.CursorPosition.Y
$area = New-Object System.Management.Automation.Host.Rectangle -ArgumentList (
  0, 0, $width, $bottom)
$cells = $ui.GetBufferContents($area)
$lines = @()
for ($y = 0; $y -lt $cells.GetLength(0); $y++) {
  $line = New-Object System.Text.StringBuilder
  for ($x = 0; $x -lt $cells.GetLength(1); $x++) {
    # PowerShell 5.1 cannot parse this index inside a method call.
    $cell = $cells[$y, $x]
    if ($cell.BufferCellType -ne 'Trailing') {
      [void]$line.Append($cell.Character)
    }
  }
  $lines += $line.ToString().TrimEnd()
}
$lines += "ended before Enter: $early"
if (-not $early) {
  $lines += "Enter sent: $([Keyboard]::Enter())"
  $lines += "ended after Enter: $($run.WaitForExit(15000))"
}
if ($run.HasExited) { $lines += "exit=$($run.ExitCode)" } else { $run.Kill() }
$page = & chcp.com
$lines += "after: $page"
[IO.File]::WriteAllLines($Out, [string[]]$lines)
