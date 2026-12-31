#!/bin/sh
# Stands in for the launcher: shows what reached the distribution.
[ "${1-}" != window ] || exit 0
for name in KAOIRO_TRIAL_WINDOWS KAOIRO_LANG WSLENV WT_SESSION \
  WT_PROFILE_ID MY_TEXT MY_PATH MY_LIST
do
  if printenv "$name" > /dev/null; then
    printf '%s=<%s>\n' "$name" "$(printenv "$name")"
  else
    printf '%s is not set\n' "$name"
  fi
done
