@echo off
rem Start the trial in the default WSL distribution. Works from a double
rem click, Command Prompt and PowerShell.
setlocal
if not defined KAOIRO_LANG for /f "tokens=3" %%l in ('reg query "HKCU\Control Panel\International" /v LocaleName 2^>nul') do set "KAOIRO_LANG=%%l"
if not exist "%~dp0kaoiro-trial" goto extract
set "KAOIRO_TRIAL_WINDOW=1"
set "WSLENV=KAOIRO_LANG/u:KAOIRO_TRIAL_WINDOW/u:%WSLENV%"
wsl.exe --cd "%~dp0." -e test -f kaoiro-trial
if errorlevel 1 goto wsl
if errorlevel 0 goto start
goto wsl
:start
wsl.exe --cd "%~dp0." -e sh ./kaoiro-trial %*
exit /b %errorlevel%

:extract
call :utf8
if /i "%KAOIRO_LANG:~0,2%"=="ja" (
  echo 先に、ダウンロードしたファイルをすべて展開してください。
  echo 展開したフォルダの中の、このファイルを開きます。
) else (
  echo Extract the whole downloaded archive first.
  echo Then open this file in the extracted folder.
)
goto stop

:wsl
call :utf8
if /i "%KAOIRO_LANG:~0,2%"=="ja" (
  echo WSL でお試し版を始められませんでした。
  echo 上の表示と、手引きの Windows の節を確かめてください:
) else (
  echo The trial could not start in WSL.
  echo Check the message above and the Windows section of the guide:
)
echo https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/standalone-trial.md#windows-and-wsl

:stop
chcp %page% >nul
pause
exit /b 69

:utf8
for /f "tokens=2 delims=:" %%c in ('chcp') do set "page=%%c"
chcp 65001 >nul
exit /b 0
