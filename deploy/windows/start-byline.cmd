@echo off
rem Byline launcher for Windows. Double-click it, or let install-autostart.ps1 run it at log-on.
rem Reads settings from ..\..\.env (KEY=VALUE lines; copy .env.example to .env first), keeps data in .\data,
rem daily backups in .\backups, and a log in .\logs\byline.log. Restarts Byline if it crashes.
rem Exit code 75 means "restart me" (a one-click update or rollback from Settings): Byline starts again at once.
rem Any other non-zero code is a crash: it starts again after 10 seconds. Exit code 0 ends the loop.
setlocal EnableExtensions
rem cmd.exe reads a running .cmd file from disk as it goes, so an update that changes this file mid-run could break
rem the loop. Run from a copy in %TEMP% instead (same process, so uninstall-autostart.ps1 still finds it).
if /i not "%~1"=="--copy" (
  copy /y "%~f0" "%TEMP%\byline-launcher.cmd" >nul 2>nul && "%TEMP%\byline-launcher.cmd" --copy "%~dp0."
)
set "HERE=%~dp0"
if /i "%~1"=="--copy" set "HERE=%~2\"
set "ROOT=%HERE%..\.."
pushd "%ROOT%" || exit /b 1
set "ROOT=%CD%"

rem Defaults (a value in .env wins).
set "PORT=3000"
set "HOST=127.0.0.1"
set "BYLINE_DATA_DIR=%ROOT%\data"
set "BYLINE_BACKUP_DIR=%ROOT%\backups"
rem Tells Byline a launcher will restart it (one-click updates, automatic update checks).
set "BYLINE_SUPERVISED=1"

if exist "%ROOT%\.env" (
  for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%ROOT%\.env") do (
    if not "%%B"=="" set "%%A=%%B"
  )
)

where node >nul 2>nul || (echo Node.js 22 or newer is required: https://nodejs.org & popd & exit /b 1)
if not exist "%ROOT%\logs" mkdir "%ROOT%\logs"
if not exist "%BYLINE_DATA_DIR%" mkdir "%BYLINE_DATA_DIR%"

:run
echo [%date% %time%] starting Byline on http://%HOST%:%PORT% >> "%ROOT%\logs\byline.log"
node --disable-warning=ExperimentalWarning server.js >> "%ROOT%\logs\byline.log" 2>&1
set "CODE=%ERRORLEVEL%"
echo [%date% %time%] Byline exited with code %CODE% >> "%ROOT%\logs\byline.log"
if "%CODE%"=="75" (
  timeout /t 1 /nobreak >nul
  goto run
)
if not "%CODE%"=="0" (
  timeout /t 10 /nobreak >nul
  goto run
)
popd
endlocal
