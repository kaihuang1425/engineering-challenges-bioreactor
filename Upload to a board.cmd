@echo off
rem Double-click to build a sketch and upload it to the controller or the gateway. The steps are in tools\upload_board.ps1.
title Upload to a board
cd /d "%~dp0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "tools\upload_board.ps1" %*
echo.
pause
