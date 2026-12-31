@echo off
setlocal
set "OBPS1=%~dp0openbuild.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -File "%OBPS1%" %*
endlocal