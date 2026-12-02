@echo off
rem check.cmd: launcher for check.ps1 (pre-commit gate: types - arch - go test - npm test)
rem NOTE: keep this file ASCII-only with CRLF endings - cmd.exe parses batch files in the
rem OEM codepage (GBK on zh-CN); UTF-8 Chinese comments + LF endings get misparsed.
rem Exit codes are forwarded unchanged: 0 pass / 1 step failed / 2 env not bootstrapped / 3 bad skip args.
rem Contract and triage hints: docs/collaboration/gates.md
rem Keep the console open only for interactive runs; set NO_PAUSE=1 when calling from automation.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0check.ps1" %*
set "RC=%ERRORLEVEL%"
if not defined NO_PAUSE if not "%RC%"=="0" pause
exit /b %RC%
