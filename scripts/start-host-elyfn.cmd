@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js ^(>= 18^) is required on host to run host elyfn. 1>&2
  exit /b 1
)
node "%~dp0start-host-elyfn.mjs" %*
