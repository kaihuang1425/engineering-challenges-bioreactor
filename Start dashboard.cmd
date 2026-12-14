@echo off
rem Double-click to start the dashboard on the real rig. The steps are in tools\start_dashboard.ps1.
title Group 31 dashboard
cd /d "%~dp0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "tools\start_dashboard.ps1" %*
echo.
pause
