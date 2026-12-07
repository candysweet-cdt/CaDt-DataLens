@echo off
rem rebuild-exe-dev.cmd: launcher for rebuild-exe.ps1 -Devtools (production,devtools build)
rem NOTE: keep this file ASCII-only with CRLF endings - cmd.exe parses batch files in the
rem OEM codepage (GBK on zh-CN); UTF-8 Chinese comments + LF endings get misparsed.
rem The ps1 handles the final press-any-key itself; pause here only on launch failure.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0rebuild-exe.ps1" -Devtools %*
if errorlevel 1 pause
