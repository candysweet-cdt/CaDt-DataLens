@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
    echo Node.js not found. Run this from a development computer with Node.js and Go installed.
    pause
    exit /b 1
)
node "%~dp0native-build.mjs" --launch
if errorlevel 1 pause
