[CmdletBinding()]
param(
    [ValidateSet("simulation", "production")]
    [string]$Mode = "simulation",
    [string]$DataDir = "",
    [int]$Port = 0,
    [switch]$Headless
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

if ([string]::IsNullOrWhiteSpace($DataDir)) {
    $DataDir = Join-Path $env:LOCALAPPDATA "Jarvis-Dev"
}

Write-Host "=== Starting Jarvis (Development Mode) ===" -ForegroundColor Cyan
Write-Host "Mode:     $Mode"
Write-Host "Data Dir: $DataDir"

$cliArgs = @("-m", "jarvis", "--data-dir", $DataDir, "--mode", $Mode, "--port", $Port.ToString())
if ($Headless) {
    $cliArgs += "--headless"
} else {
    $cliArgs += "--tray"
}

& py $cliArgs
exit $LASTEXITCODE
