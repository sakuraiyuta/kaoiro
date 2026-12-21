# Run the entry in this console and save what the console shows.
param([string]$Entry, [string]$Lang, [string]$Out)
$env:KAOIRO_LANG = $Lang
& chcp.com 932 | Out-Null
& cmd.exe /c "`"$Entry`" < NUL"
$code = $LASTEXITCODE
$page = & chcp.com
$ui = $Host.UI.RawUI
$area = New-Object System.Management.Automation.Host.Rectangle 0, 0,
  ($ui.BufferSize.Width - 1), $ui.CursorPosition.Y
$cells = $ui.GetBufferContents($area)
$lines = for ($y = 0; $y -lt $cells.GetLength(0); $y++) {
  $line = New-Object System.Text.StringBuilder
  for ($x = 0; $x -lt $cells.GetLength(1); $x++) {
    # PowerShell 5.1 cannot parse this index inside a method call.
    $cell = $cells[$y, $x]
    if ($cell.BufferCellType -ne 'Trailing') {
      [void]$line.Append($cell.Character)
    }
  }
  $line.ToString().TrimEnd()
}
$lines += "exit=$code", "after: $page"
[IO.File]::WriteAllLines($Out, [string[]]$lines)
