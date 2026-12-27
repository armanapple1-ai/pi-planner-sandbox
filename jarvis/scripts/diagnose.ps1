[CmdletBinding()]
param(
    [string]$DataDir = "",
    [ValidateSet("", "simulation", "production")]
    [string]$Mode = "",
    [string]$ExportZip = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

$cliArgs = @("-m", "jarvis")
if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
    $cliArgs += @("--data-dir", $DataDir)
}
if (-not [string]::IsNullOrWhiteSpace($Mode)) {
    $cliArgs += @("--mode", $Mode)
}

Write-Host "=== Running Jarvis 28-Check Diagnostic Center ===" -ForegroundColor Cyan
& py ($cliArgs + @("--diagnose"))
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

if (-not [string]::IsNullOrWhiteSpace($ExportZip)) {
    Write-Host ""
    Write-Host "=== Exporting Sanitized Diagnostics Bundle ===" -ForegroundColor Cyan
    & py ($cliArgs + @("--export-diagnostics", $ExportZip))
    exit $LASTEXITCODE
}

exit 0
