@echo off
rem Start the trial in the default WSL distribution. Works from a double
rem click, Command Prompt and PowerShell.
setlocal
if not defined KAOIRO_LANG for /f "tokens=3" %%l in ('reg query "HKCU\Control Panel\International" /v LocaleName 2^>nul') do set "KAOIRO_LANG=%%l"
if not exist "%~dp0kaoiro-trial" goto extract
set "WSLENV=KAOIRO_LANG/u:%WSLENV%"
wsl.exe --cd "%~dp0." -e test -f kaoiro-trial
if not "%errorlevel%"=="0" goto wsl
wsl.exe --cd "%~dp0." -e sh ./kaoiro-trial %*
set "code=%errorlevel%"
if "%code%"=="0" if "%~1"=="" goto hold
if "%code%"=="0" if "%~1"=="setup" goto hold
if not "%~1"=="" exit /b %code%
goto stop

:hold
call :utf8
if /i "%KAOIRO_LANG:~0,2%"=="ja" (
  echo お試し版を使う間は、この窓を開いたままにしてください。
  echo 閉じると、お試し版が止まることがあります。
  echo 使い終わったら、Enter を押すと閉じます。
) else (
  echo Keep this window open while you use the trial.
  echo The trial may stop when you close it.
  echo When you are done, press Enter to close this window.
)
chcp %page% >nul
wsl.exe --cd "%~dp0." -e sh -c "read -r _"
exit /b 0

:extract
set "code=69"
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
set "code=%errorlevel%"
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
if defined page chcp %page% >nul
pause
exit /b %code%

:utf8
for /f "tokens=2 delims=:" %%c in ('chcp') do set "page=%%c"
chcp 65001 >nul
exit /b 0
