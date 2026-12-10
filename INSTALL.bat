@echo off
setlocal
title InterviewAI Pro - Setup
color 0A

cd /d "%~dp0"

echo.
echo  ========================================
echo   InterviewAI Pro v2.0 - Setup
echo  ========================================
echo.

echo [*] Checking Node.js...
node --version
if errorlevel 1 (
    echo     ERROR: Node.js not found. Download LTS from https://nodejs.org
    pause
    exit /b 1
)

echo.
echo [*] Checking npm...
call npm.cmd --version
if errorlevel 1 (
    echo     ERROR: npm not found.
    pause
    exit /b 1
)

echo.
echo [*] Installing dependencies (may take 1-3 minutes on first run)...
call npm.cmd install
if errorlevel 1 (
    echo     ERROR: npm install failed! Try running DEBUG.bat for details.
    pause
    exit /b 1
)

echo.
echo [*] Verifying Electron binary...
if not exist "node_modules\electron\dist\electron.exe" (
    echo     Downloading Electron binary...
    node node_modules\electron\install.js
)

if not exist "node_modules\electron\dist\electron.exe" (
    echo     ERROR: Electron binary missing after install.
    pause
    exit /b 1
)

echo     OK: Electron binary ready!
echo.
if exist "dist\AMD Audio Service Setup 2.0.0.exe" (
    echo [*] Note: To install a standalone desktop shortcut via Windows Setup,
    echo     you can also run "dist\AMD Audio Service Setup 2.0.0.exe".
    echo.
)

echo [*] Launching InterviewAI Pro...
start "" "%~dp0node_modules\electron\dist\electron.exe" .
if errorlevel 1 (
    echo     ERROR: Failed to launch app.
    pause
    exit /b 1
)
exit /b 0
