# Run the entry in this console, save what it shows, then press Enter.
param([string]$Entry, [string]$Lang, [string]$Exit, [string]$Out,
  [int]$Wait = 8, [switch]$Stop)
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
  [DllImport("user32", CharSet = CharSet.Unicode, ExactSpelling = true)]
  static extern short VkKeyScanW(char letter);
  public static bool Type(string text) {
    Record[] records = new Record[2 * text.Length];
    for (int i = 0; i < records.Length; i++) {
      char letter = text[i / 2];
      records[i].Type = 1; records[i].Down = 1 - i % 2; records[i].Repeat = 1;
      records[i].Letter = letter;
      short key = VkKeyScanW(letter);
      records[i].Key = (ushort)(key & 0xff);
      if ((key & 0x100) != 0) { records[i].State = 0x10; }
    }
    int written;
    return WriteConsoleInputW(GetStdHandle(-10), records, records.Length,
      out written) && written == records.Length;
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
$early = $run.WaitForExit($Wait * 1000)
$stopped = 'not tried'
$health = 'not tried'
if ($Stop) {
  try {
    $health = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 `
        http://127.0.0.1:4000/api/health).StatusCode
  } catch { $health = $_.Exception.GetType().Name }
  # What another terminal would do while the window waits.
  $folder = Split-Path -Parent $Entry
  # Redirect in cmd.exe: PowerShell 5.1 turns redirected errors into failures.
  & cmd.exe /c "wsl.exe --cd `"$folder\.`" -e sh ./kaoiro-trial stop > NUL 2>&1"
  $stopped = "exit=$LASTEXITCODE, the window still waits: $(-not $run.HasExited)"
}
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
if ($Stop) {
  $lines += "health after $Wait s, before the stop: $health"
  $lines += "stop from another session: $stopped"
}
if (-not $early) {
  $lines += "Enter sent: $([Keyboard]::Type("`r"))"
  $lines += "ended after Enter: $($run.WaitForExit(15000))"
}
if ($run.HasExited) { $lines += "exit=$($run.ExitCode)" } else { $run.Kill() }
$page = & chcp.com
$lines += "after: $page"
[IO.File]::WriteAllLines($Out, [string[]]$lines)
