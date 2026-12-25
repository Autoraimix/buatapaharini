@echo off
setlocal EnableExtensions
title BuatApaHarini Launcher

cd /d "%~dp0"
set "PORT=3001"
set "APP_URL=http://localhost:%PORT%/admin"
set "LOG_FILE=%~dp0data\server.log"

if not exist "%~dp0data" mkdir "%~dp0data"

:: Optional restart flag: Start-BuatApaHarini.cmd restart
if /I "%~1"=="restart" goto :DO_RESTART
if /I "%~1"=="--restart" goto :DO_RESTART
goto :CHECK_BUILD

:DO_RESTART
echo Restarting BuatApaHarini server on port %PORT%...
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue; foreach ($row in $c) { Stop-Process -Id $row.OwningProcess -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul

:CHECK_BUILD
if not exist "%~dp0dist\index.html" (
  echo Frontend build not found. Building BuatApaHarini ^(one-time setup^)...
  call npm run build
  if errorlevel 1 (
    echo.
    echo [ERROR] Build failed. Press any key to close.
    pause >nul
    exit /b 1
  )
)

:: Check if server is already listening on port 3001
netstat -ano | findstr ":%PORT% " | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 (
  echo BuatApaHarini server is already running on http://localhost:%PORT%
  goto :OPEN_BROWSER
)

echo Starting BuatApaHarini server in the background...
if exist "%~dp0tools\autostart\start-silent.vbs" (
  wscript.exe "%~dp0tools\autostart\start-silent.vbs"
) else (
  start "" /B node "%~dp0server\index.js" >> "%LOG_FILE%" 2>&1
)

:: Wait up to 15 seconds for port 3001 to start listening
set /a TRIES=0
:WAIT_LOOP
netstat -ano | findstr ":%PORT% " | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 goto :SERVER_READY
set /a TRIES+=1
if %TRIES% GEQ 15 goto :START_FAILED
timeout /t 1 /nobreak >nul
goto :WAIT_LOOP

:SERVER_READY
echo BuatApaHarini server is ready on http://localhost:%PORT%

:OPEN_BROWSER
echo Opening %APP_URL% ...
start "" "%APP_URL%"
timeout /t 2 /nobreak >nul
exit /b 0

:START_FAILED
echo.
echo [ERROR] BuatApaHarini server did not start within 15 seconds.
echo Check log file: %LOG_FILE%
echo.
pause
exit /b 1
