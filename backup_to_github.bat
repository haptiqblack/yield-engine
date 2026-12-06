@echo off
set "PS_SCRIPT=%~dp0backup_to_github.ps1"
powershell -ExecutionPolicy Bypass -File "%PS_SCRIPT%"
echo.
pause
