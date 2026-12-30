@echo off
rem Start the trial in the default WSL distribution. Works from a double
rem click, Command Prompt and PowerShell. Keep this file in ASCII with CRLF
rem line ends: cmd.exe loses its place in a file with Japanese text.
setlocal
if not defined KAOIRO_LANG for /f "tokens=3" %%l in ('reg query "HKCU\Control Panel\International" /v LocaleName 2^>nul') do set "KAOIRO_LANG=%%l"
if not exist "%~dp0kaoiro-trial" goto extract
set "KAOIRO_TRIAL_WINDOWS=1"
set "WSLENV=KAOIRO_TRIAL_WINDOWS/u:KAOIRO_LANG/u:%WSLENV%"
wsl.exe --cd "%~dp0." -e test -f kaoiro-trial
set "code=%errorlevel%"
if not "%code%"=="0" goto wsl
wsl.exe --cd "%~dp0." -e sh ./kaoiro-trial %*
set "code=%errorlevel%"
if "%code%"=="0" if "%~1"=="" goto window
if "%code%"=="0" if "%~1"=="setup" goto window
if not "%~1"=="" exit /b %code%
goto stop

:window
rem Keep this on one line. An update may replace this file while it waits,
rem and cmd.exe reads the next line only when it needs it.
wsl.exe --cd "%~dp0." -e sh ./kaoiro-trial window || pause & exit /b 0

:extract
set "code=69"
echo Extract the whole downloaded archive first.
echo Then open this file in the extracted folder.
goto stop

:wsl
echo The trial could not start in WSL.
echo Check the message above and the Windows section of the guide:
echo https://github.com/sakuraiyuta/kaoiro/blob/develop/docs/operations/standalone-trial.md#windows-and-wsl

:stop
pause
exit /b %code%
