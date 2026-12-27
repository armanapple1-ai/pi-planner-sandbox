[CmdletBinding()]
param(
    [int]$MemoryCount = 10000,
    [int]$WarmIterations = 30,
    [int]$ColdRuns = 5,
    [int]$Seed = 20261222,
    [switch]$IncludeHermesLocal,
    [switch]$CorporateMode,
    [string]$OutputJson = "",
    [string]$OutputMd = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

Write-Host "=== Project Jarvis Section 15 Reproducible Benchmarks ===" -ForegroundColor Cyan

$benchArgs = @(
    "-m", "jarvis.benchmarks.runner",
    "--memory-count", $MemoryCount.ToString(),
    "--warm-iterations", $WarmIterations.ToString(),
    "--cold-runs", $ColdRuns.ToString(),
    "--seed", $Seed.ToString()
)

if ($IncludeHermesLocal) {
    $benchArgs += "--include-hermes-local"
}
if ($CorporateMode) {
    $benchArgs += "--corporate-mode"
}
if (-not [string]::IsNullOrWhiteSpace($OutputJson)) {
    $benchArgs += @("--output-json", $OutputJson)
}
if (-not [string]::IsNullOrWhiteSpace($OutputMd)) {
    $benchArgs += @("--output-md", $OutputMd)
}

& py $benchArgs
exit $LASTEXITCODE
