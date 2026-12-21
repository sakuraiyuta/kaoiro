# Paste the commands of get.ps1 into an interactive PowerShell of this console.
param([string]$Folder, [string]$Out)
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
$root = Join-Path $env:TEMP 'paste 1638'
$served = Join-Path $root 'served'
[void][IO.Directory]::CreateDirectory("$root\home")
[void][IO.Directory]::CreateDirectory($served)
[IO.File]::WriteAllText("$served\kaoiro-trial", "new`n")
& tar.exe -czf "$served\kaoiro-trial.tar.gz" -C $served kaoiro-trial
$hash = (Get-FileHash "$served\kaoiro-trial.tar.gz").Hash.ToLower()
[IO.File]::WriteAllText("$served\kaoiro-trial.tar.gz.sha256",
  "$hash  kaoiro-trial.tar.gz`n")
$server = Start-Process python -PassThru -WindowStyle Hidden -ArgumentList (
  "-m http.server 8638 --bind 127.0.0.1 --directory `"$served`"")
$commands = [IO.File]::ReadAllText("$Folder\get.ps1") -replace (
  'https://github\.com/\S+/download/'), 'http://127.0.0.1:8638/'
$env:USERPROFILE = "$root\home"
$env:HOMEDRIVE = $root.Substring(0, 2)
$env:HOMEPATH = "$root\home".Substring(2)
$run = Start-Process powershell.exe -NoNewWindow -PassThru -ArgumentList (
  '-NoLogo -NoProfile')
[void]$run.Handle
Start-Sleep -Seconds 8
$typed = [Keyboard]::Type($commands.Replace("`r`n", "`n").Replace("`n", "`r"))
Start-Sleep -Seconds 25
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
$lines += "pasted: $typed"
[void][Keyboard]::Type("exit`r")
if (-not $run.WaitForExit(15000)) { $run.Kill(); $lines += 'did not exit' }
Stop-Process -Id $server.Id
$file = "$root\home\kaoiro-trial\kaoiro-trial"
$lines += "unpacked: $([IO.File]::Exists($file))"
[IO.File]::WriteAllLines($Out, [string[]]$lines)
