# Native Windows PowerShell launcher for host pi-runner (pairs with docker-compose.host-pi-runner.yml)
# Aligned with scripts/start-host-pi-runner.mjs and scripts/start-host-pi-runner.sh
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..")).Path
$PiRunnerDir = if ($env:PI_RUNNER_DIR) { $env:PI_RUNNER_DIR } else { (Resolve-Path (Join-Path $RepoRoot "..\pi-runner")).Path }

# Load atlas-workshop/.env without overwriting already-exported process variables
$EnvFile = Join-Path $RepoRoot ".env"
if (Test-Path $EnvFile) {
  Get-Content $EnvFile | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
      $parts = $line.Split("=", 2)
      $k = $parts[0].Trim()
      if ($k -match '^[A-Za-z_][A-Za-z0-9_]*$') {
        $existing = [System.Environment]::GetEnvironmentVariable($k, "Process")
        if ($null -eq $existing) {
          $v = $parts[1].Trim()
          if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
            if ($v.Length -ge 2) { $v = $v.Substring(1, $v.Length - 2) }
          }
          [System.Environment]::SetEnvironmentVariable($k, $v, "Process")
        }
      }
    }
  }
}

if ($env:PI_RUNNER_ADDR -and $env:PI_RUNNER_ADDR.Contains(":")) {
  $idx = $env:PI_RUNNER_ADDR.LastIndexOf(":")
  $env:PI_RUNNER_HOST = $env:PI_RUNNER_ADDR.Substring(0, $idx).Trim("[", "]")
  $env:PI_RUNNER_PORT = $env:PI_RUNNER_ADDR.Substring($idx + 1)
}
if (-not $env:PI_RUNNER_HOST) { $env:PI_RUNNER_HOST = "0.0.0.0" }
if (-not $env:PI_RUNNER_PORT) { $env:PI_RUNNER_PORT = "4000" }
$env:PI_RUNNER_ADDR = "$($env:PI_RUNNER_HOST):$($env:PI_RUNNER_PORT)"
if (-not $env:PI_SANDBOX_MODE) { $env:PI_SANDBOX_MODE = "direct" }
if (-not $env:PI_PATH) { $env:PI_PATH = "pi" }
if (-not $env:PI_RUNNER_DATA_DIR) {
  $env:PI_RUNNER_DATA_DIR = if ($env:HOST_PI_RUNNER_DATA_DIR) { $env:HOST_PI_RUNNER_DATA_DIR } else { Join-Path $RepoRoot "data\host-pi-runner" }
}
New-Item -ItemType Directory -Force -Path $env:PI_RUNNER_DATA_DIR | Out-Null
$HostPort = if ($env:HOST_PORT) { $env:HOST_PORT } else { "8080" }
if (-not $env:ATLAS_BASE_URL) { $env:ATLAS_BASE_URL = "http://127.0.0.1:$HostPort" }

if (-not $env:PI_ADMIN_KEY -or $env:PI_ADMIN_KEY.StartsWith("change-me-")) {
  Write-Warning "PI_ADMIN_KEY is unset or using a default placeholder; admin endpoints will return 403/401."
}

Write-Host "[host-pi-runner] dir:    $PiRunnerDir"
Write-Host "[host-pi-runner] data:   $($env:PI_RUNNER_DATA_DIR)"
Write-Host "[host-pi-runner] listen: http://$($env:PI_RUNNER_ADDR)"
Write-Host "[host-pi-runner] atlas:  $($env:ATLAS_BASE_URL)"
Push-Location $PiRunnerDir
try {
  node index.js
} finally {
  Pop-Location
}
