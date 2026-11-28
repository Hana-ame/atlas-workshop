@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js ^(>= 22.19 recommended^) is required on host to run host pi-runner. 1>&2
  exit /b 1
)
node "%~dp0start-host-pi-runner.mjs" %*
