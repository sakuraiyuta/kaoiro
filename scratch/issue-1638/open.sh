#!/bin/sh
# M2: the command proposed in the design, with a made-up code of 43 letters.
url="http://127.0.0.1:4000/?launch_ticket=$1"
echo "powershell.exe at [$(command -v powershell.exe)] from $2"
open_stdin() {
  start=$(date +%s%N)
  printf '%s\n' "$1" | powershell.exe -NoProfile -NonInteractive -Command \
    'Start-Process ([Console]::In.ReadLine())' >/dev/null 2>&1
  result=$?
  echo "$2: exit=$result ms=$((($(date +%s%N) - start) / 1000000))"
}
open_stdin "$url" 'address through stdin'
[ "$2" = failures ] || exit 0
open_stdin 'nosuchscheme1638://x' 'unknown scheme'
open_stdin '' 'empty line'
printf '%s\n' 'nosuchscheme1638://x' | powershell.exe -NoProfile \
  -NonInteractive -Command 'Start-Process ([Console]::In.ReadLine())' \
  2>&1 | head -c 300 | od -An -tx1 | head -5
# Control for the event log: here the address is an argument.
powershell.exe -NoProfile -NonInteractive -Command \
  "Start-Process 'http://127.0.0.1:4000/?launch_ticket=CONTROL_$1'"
echo "address as an argument: exit=$?"
