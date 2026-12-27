[CmdletBinding()]
param(
    [string]$Destination = "",
    [string]$DataDir = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

if ([string]::IsNullOrWhiteSpace($DataDir)) {
    $DataDir = Join-Path $env:LOCALAPPDATA "Jarvis"
}
if ([string]::IsNullOrWhiteSpace($Destination)) {
    $Destination = Join-Path $DataDir "backups"
}

Write-Host "=== Project Jarvis SQLite Backup ===" -ForegroundColor Cyan
Write-Host "Data Dir:    $DataDir"
Write-Host "Destination: $Destination"

& py -m jarvis --data-dir $DataDir --backup $Destination
exit $LASTEXITCODE
