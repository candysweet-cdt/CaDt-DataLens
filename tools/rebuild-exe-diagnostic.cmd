@echo off
rem rebuild-exe-diagnostic.cmd: launcher for rebuild-exe.ps1 -Diagnostic
rem Output: build\bin\CaDt-DataLens-diagnostic.exe
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0rebuild-exe.ps1" -Diagnostic %*
if errorlevel 1 pause
