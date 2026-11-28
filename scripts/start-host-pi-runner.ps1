# Native Windows PowerShell launcher for host pi-runner (pairs with docker-compose.host-pi-runner.yml)
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptDir "..")
$PiRunnerDir = if ($env:PI_RUNNER_DIR) { $env:PI_RUNNER_DIR } else { Resolve-Path (Join-Path $RepoRoot "..\pi-runner") }

$EnvFile = Join-Path $PiRunnerDir ".env"
if (Test-Path $EnvFile) {
  Get-Content $EnvFile | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
      $parts = $line.Split("=", 2)
      [System.Environment]::SetEnvironmentVariable($parts[0].Trim(), $parts[1].Trim().Trim('"').Trim("'"), "Process")
    }
  }
}

if (-not $env:PI_RUNNER_ADDR) {
  if (-not $env:PI_RUNNER_HOST) { $env:PI_RUNNER_HOST = "127.0.0.1" }
  if (-not $env:PI_RUNNER_PORT) { $env:PI_RUNNER_PORT = "4000" }
  $env:PI_RUNNER_ADDR = "$($env:PI_RUNNER_HOST):$($env:PI_RUNNER_PORT)"
}
if (-not $env:PI_SANDBOX_MODE) { $env:PI_SANDBOX_MODE = "direct" }

Write-Host "[pi-runner] Starting native Windows host gateway at http://$($env:PI_RUNNER_ADDR)/pi/admin-ui"
Push-Location $PiRunnerDir
try {
  node index.js
} finally {
  Pop-Location
}
