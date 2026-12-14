# Native Windows PowerShell launcher for host pi-runner (pairs with docker-compose.host-pi-runner.yml)
# Thin wrapper delegating to scripts/start-host-pi-runner.mjs so 6-prefix secret
# isolation (stripping ATLAS_*, GITGW_*, S3_*, NGINX_*, SANDBOX_*) is preserved.
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "[ERROR] Node.js (>= 22.19 recommended for Pi Agent) is required on host."
  exit 1
}

& node (Join-Path $ScriptDir "start-host-pi-runner.mjs") @args
exit $LASTEXITCODE
