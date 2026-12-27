[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$BackupPath,
    [string]$DataDir = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

if ([string]::IsNullOrWhiteSpace($DataDir)) {
    $DataDir = Join-Path $env:LOCALAPPDATA "Jarvis"
}

if (-not (Test-Path $BackupPath)) {
    throw "Backup file not found: $BackupPath"
}

Write-Host "=== Project Jarvis SQLite Restore ===" -ForegroundColor Cyan
Write-Host "Data Dir:    $DataDir"
Write-Host "Backup File: $BackupPath"

& py -m jarvis --data-dir $DataDir --restore $BackupPath
exit $LASTEXITCODE
