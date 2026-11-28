# Native Windows PowerShell launcher for host elyfn (supports ELYFN_ADDR=ip:port)
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptDir "..")
$ElyfnDir = if ($env:ELYFN_DIR) { $env:ELYFN_DIR } else { Resolve-Path (Join-Path $RepoRoot "..\elyfn") }

$EnvFile = Join-Path $RepoRoot ".env"
if (Test-Path $EnvFile) {
  Get-Content $EnvFile | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
      $parts = $line.Split("=", 2)
      [System.Environment]::SetEnvironmentVariable($parts[0].Trim(), $parts[1].Trim().Trim('"').Trim("'"), "Process")
    }
  }
}

if ($env:ELYFN_ADDR -and $env:ELYFN_ADDR.Contains(":")) {
  $idx = $env:ELYFN_ADDR.LastIndexOf(":")
  $env:ELYFN_HOST = $env:ELYFN_ADDR.Substring(0, $idx).Trim("[", "]")
  $env:ELYFN_PORT = $env:ELYFN_ADDR.Substring($idx + 1)
}
if (-not $env:ELYFN_HOST) { $env:ELYFN_HOST = "127.0.0.1" }
if (-not $env:ELYFN_PORT) { $env:ELYFN_PORT = "3000" }
if (-not $env:ELYFN_BASE_DIR) { $env:ELYFN_BASE_DIR = Join-Path $RepoRoot "data\host-elyfn" }

Write-Host "[host-elyfn] Starting on http://$($env:ELYFN_HOST):$($env:ELYFN_PORT)"
Push-Location $ElyfnDir
try {
  node index.js
} finally {
  Pop-Location
}
