[CmdletBinding()]
param(
    [string]$Pattern = "test*.py",
    [string]$ReportPath = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

Write-Host "=== Project Jarvis Test Suite ===" -ForegroundColor Cyan

# 1. Python unittest discovery with strict ResourceWarning escalation
Write-Host "[1/2] Running Python unittest suite (warnings: default, error::ResourceWarning)..."
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$testOutput = & py -W default -W error::ResourceWarning -m unittest discover -s tests -p $Pattern -v 2>&1
$pyExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
$sw.Stop()

$cleanLines = foreach ($line in $testOutput) {
    if ($line -is [System.Management.Automation.ErrorRecord]) {
        $line.Exception.Message
    } else {
        $line.ToString()
    }
}
foreach ($line in $cleanLines) {
    Write-Host $line
}
if ($pyExit -ne 0) {
    Write-Host ("Python test suite FAILED with exit code {0}." -f $pyExit) -ForegroundColor Red
    exit $pyExit
}

# 2. Dashboard JavaScript syntax check
Write-Host "[2/2] Running node --check on src/jarvis/ui/static/app.js..."
$appJs = Join-Path $RepoRoot "src\jarvis\ui\static\app.js"
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeCmd) {
    Write-Host "Node.js ('node') not found in PATH." -ForegroundColor Red
    exit 1
}
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$jsOut = & node --check $appJs 2>&1
$jsExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
foreach ($line in $jsOut) {
    if ($line -is [System.Management.Automation.ErrorRecord]) {
        Write-Host $line.Exception.Message
    } else {
        Write-Host ($line.ToString())
    }
}
if ($jsExit -ne 0) {
    Write-Host ("JavaScript syntax check FAILED with exit code {0}." -f $jsExit) -ForegroundColor Red
    exit $jsExit
}

# Optional test report capture
if (-not [string]::IsNullOrWhiteSpace($ReportPath)) {
    $fullReport = if ([System.IO.Path]::IsPathRooted($ReportPath)) { $ReportPath } else { Join-Path $RepoRoot $ReportPath }
    $parent = Split-Path -Parent $fullReport
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $summaryLine = ($cleanLines | Where-Object { $_ -match "^Ran \d+ tests?" } | Select-Object -Last 1)
    $resultLine = ($cleanLines | Where-Object { $_ -match "^(OK|FAILED)" } | Select-Object -Last 1)
    $utcNow = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    $pyVer = (& py --version 2>&1) -join " "
    $nodeVer = (& node --version 2>&1) -join " "
    $lines = @(
        "# Jarvis Automated Verification & Test Report",
        "",
        "- **Generated (UTC):** ``$utcNow``",
        "- **Command:** ``.\scripts\test.ps1``",
        "- **Python:** ``$pyVer``",
        "- **Node.js:** ``$nodeVer``",
        "- **Wall Duration:** ``$([Math]::Round($sw.Elapsed.TotalSeconds, 2))s``",
        "- **Unit & Integration Summary:** ``$summaryLine`` — **$resultLine**",
        "- **JavaScript Check (``node --check src/jarvis/ui/static/app.js``):** **PASS** (exit 0)",
        "- **ResourceWarning Policy:** ``-W default -W error::ResourceWarning`` (**0 warnings**)",
        "",
        "## Full Verification Output",
        "",
        '```text'
    ) + $cleanLines + @(
        '```'
    )
    Set-Content -Path $fullReport -Value $lines -Encoding UTF8
    Write-Host "Wrote test report to $fullReport" -ForegroundColor Green
}

Write-Host ("All tests and JS syntax checks PASSED in {0}s." -f [Math]::Round($sw.Elapsed.TotalSeconds, 2)) -ForegroundColor Green
exit 0
