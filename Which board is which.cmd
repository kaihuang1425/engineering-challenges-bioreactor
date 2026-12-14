@echo off
rem Double-click to see which COM port is which board. It only reads Windows' device list: tools\find_boards.ps1.
title Which board is which
cd /d "%~dp0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "tools\find_boards.ps1" %*
echo.
pause
