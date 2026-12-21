@echo off
title Update Sidecar
cd /d "%~dp0"
rem Use PowerShell 7 (pwsh) when installed. Windows PowerShell 5.1 breaks when started from a pwsh terminal.
where pwsh >nul 2>nul
if %errorlevel%==0 (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0update-sidecar.ps1"
) else (
  set "PSModulePath="
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update-sidecar.ps1"
)
echo.
pause
