[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

Write-Host "=== Project Jarvis Environment Bootstrap Check ===" -ForegroundColor Cyan
Write-Host "Repository: $RepoRoot"
Write-Host ""

$requiredFailures = 0

function Report-Check {
    param(
        [string]$Name,
        [string]$Status,
        [string]$Detail
    )
    $color = "Gray"
    if ($Status -eq "OK") { $color = "Green" }
    elseif ($Status -eq "OPTIONAL-MISSING") { $color = "Yellow" }
    elseif ($Status -eq "MISSING") { $color = "Red" }
    Write-Host ("[{0,-16}] {1,-30} {2}" -f $Status, $Name, $Detail) -ForegroundColor $color
}

# 1. Python 3.14
$pyCmd = Get-Command py -ErrorAction SilentlyContinue
if ($null -eq $pyCmd) {
    Report-Check -Name "Python Launcher (py)" -Status "MISSING" -Detail "Install Python 3.14 (x64) with py launcher."
    $requiredFailures++
} else {
    $pyVer = (& py --version 2>&1) -join " "
    if ($LASTEXITCODE -eq 0) {
        Report-Check -Name "Python Runtime" -Status "OK" -Detail $pyVer
    } else {
        Report-Check -Name "Python Runtime" -Status "MISSING" -Detail "py --version failed ($pyVer)"
        $requiredFailures++
    }
}

# 2. Core Python packages & SQLite FTS5
if ($null -ne $pyCmd) {
    $pyProbe = @'
import importlib.metadata as m
import importlib.util as u
import json
import sqlite3

def has_fts5():
    c = sqlite3.connect(":memory:")
    try:
        c.execute("CREATE VIRTUAL TABLE _t USING fts5(x)")
        return True
    except sqlite3.Error:
        return False
    finally:
        c.close()

def pkg_ver(mod, dist):
    if u.find_spec(mod) is None:
        return None
    try:
        return m.version(dist)
    except Exception:
        return "installed"

out = {
    "sqlite_version": sqlite3.sqlite_version,
    "sqlite_fts5": has_fts5(),
    "pywin32": pkg_ver("win32pipe", "pywin32"),
    "jdatetime": pkg_ver("jdatetime", "jdatetime"),
    "tzdata": pkg_ver("tzdata", "tzdata"),
    "requests": pkg_ver("requests", "requests"),
    "pyinstaller": pkg_ver("PyInstaller", "pyinstaller"),
    "pyodbc": pkg_ver("pyodbc", "pyodbc"),
}
print(json.dumps(out))
'@
    $rawJson = $pyProbe | & py -
    if ($LASTEXITCODE -ne 0) {
        Report-Check -Name "Python Dependency Probe" -Status "MISSING" -Detail "Failed to inspect installed modules."
        $requiredFailures++
    } else {
        $info = $rawJson | ConvertFrom-Json
        if ($info.sqlite_fts5) {
            Report-Check -Name "SQLite + FTS5" -Status "OK" -Detail ("SQLite " + $info.sqlite_version + " (FTS5 enabled)")
        } else {
            Report-Check -Name "SQLite + FTS5" -Status "MISSING" -Detail ("SQLite " + $info.sqlite_version + " without FTS5")
            $requiredFailures++
        }

        foreach ($dep in @("pywin32", "jdatetime", "tzdata", "requests")) {
            $val = $info.$dep
            if ($val) {
                Report-Check -Name "Python: $dep" -Status "OK" -Detail "version $val"
            } else {
                Report-Check -Name "Python: $dep" -Status "MISSING" -Detail "Install with: py -m pip install $dep"
                $requiredFailures++
            }
        }

        if ($info.pyinstaller) {
            Report-Check -Name "PyInstaller" -Status "OK" -Detail ("version " + $info.pyinstaller + " (can build Jarvis.exe)")
        } else {
            Report-Check -Name "PyInstaller" -Status "OPTIONAL-MISSING" -Detail "Install with: py -m pip install pyinstaller"
        }

        if ($info.pyodbc) {
            Report-Check -Name "Python: pyodbc (SQL Server)" -Status "OK" -Detail ("version " + $info.pyodbc)
        } else {
            Report-Check -Name "Python: pyodbc (SQL Server)" -Status "OPTIONAL-MISSING" -Detail "Only required for real corporate SQL Server connections."
        }
    }
}

# 3. Node.js (JS syntax verification)
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -ne $nodeCmd) {
    $nodeVer = (& node --version 2>&1) -join " "
    Report-Check -Name "Node.js (JS lint)" -Status "OK" -Detail $nodeVer
} else {
    Report-Check -Name "Node.js (JS lint)" -Status "OPTIONAL-MISSING" -Detail "Used by build.ps1/test.ps1 for node --check on app.js"
}

# 4. Hermes Agent v0.23.6 (optional local runtime)
$hermesRoot = Join-Path $env:LOCALAPPDATA "hermes"
$hermesRepo = Join-Path $hermesRoot "hermes-agent"
$hermesExe = Join-Path $hermesRoot "bin\hermes.exe"
$hermesPy = $null
$installsDir = Join-Path $hermesRoot "installs"
if (Test-Path $installsDir) {
    $found = Get-ChildItem -Path $installsDir -Filter "python.exe" -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.FullName -like "*\venv\Scripts\python.exe" } | Select-Object -First 1
    if ($null -ne $found) { $hermesPy = $found.FullName }
}
if ((Test-Path (Join-Path $hermesRepo "run_agent.py")) -and ($null -ne $hermesPy)) {
    $headHash = ""
    $headPath = Join-Path $hermesRepo ".git\HEAD"
    if (Test-Path $headPath) {
        $headHash = (Get-Content -Path $headPath -Raw).Trim()
        if ($headHash.Length -gt 12) { $headHash = $headHash.Substring(0, 12) }
    }
    $exeNote = if (Test-Path $hermesExe) { "CLI present" } else { "CLI absent" }
    Report-Check -Name "Hermes Agent Runtime" -Status "OK" -Detail "commit=$headHash ($exeNote)"
} else {
    Report-Check -Name "Hermes Agent Runtime" -Status "OPTIONAL-MISSING" -Detail "Not found under $hermesRoot (Simulation & opt-in Direct LiteLLM still work)"
}

# 5. Inno Setup 6 (ISCC.exe)
$isccPath = $null
$isccCmd = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if ($null -ne $isccCmd) {
    $isccPath = $isccCmd.Source
} else {
    foreach ($candidate in @(
        "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
        "C:\Program Files\Inno Setup 6\ISCC.exe"
    )) {
        if (Test-Path $candidate) {
            $isccPath = $candidate
            break
        }
    }
}
if ($null -ne $isccPath) {
    Report-Check -Name "Inno Setup 6 (ISCC.exe)" -Status "OK" -Detail $isccPath
} else {
    Report-Check -Name "Inno Setup 6 (ISCC.exe)" -Status "OPTIONAL-MISSING" -Detail "Required only to compile release\Jarvis-Setup.exe"
}

# 6. MSBuild / Visual Studio (for C# VSTO add-in)
$msbuildCmd = Get-Command msbuild.exe -ErrorAction SilentlyContinue
if ($null -ne $msbuildCmd) {
    Report-Check -Name "MSBuild / Visual Studio" -Status "OK" -Detail $msbuildCmd.Source
} else {
    Report-Check -Name "MSBuild / Visual Studio" -Status "OPTIONAL-MISSING" -Detail "Required only to compile adapters\outlook_addin\JarvisOutlookAddIn.csproj"
}

# 7. Classic Outlook read-only validation
if ($null -ne $pyCmd) {
    $env:PYTHONPATH = "src;."
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $outlookRaw = & py -m adapters.outlook.validator 2>&1
    $olExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($olExit -eq 0) {
        $ol = ($outlookRaw -join "`n") | ConvertFrom-Json
        if ($ol.outlook_installed) {
            $olDetail = "version=$($ol.outlook_version) bitness=$($ol.outlook_bitness) running=$($ol.outlook_running) addin_registered=$($ol.addin_registered)"
            Report-Check -Name "Classic Outlook" -Status "OK" -Detail $olDetail
        } else {
            Report-Check -Name "Classic Outlook" -Status "OPTIONAL-MISSING" -Detail "Not installed (Simulation Mode ready; real Outlook requires corporate workstation)"
        }
    } else {
        Report-Check -Name "Classic Outlook" -Status "OPTIONAL-MISSING" -Detail "Validator returned non-zero status"
    }
}

Write-Host ""
if ($requiredFailures -gt 0) {
    Write-Host "Bootstrap check FAILED with $requiredFailures missing required component(s)." -ForegroundColor Red
    exit 1
}

Write-Host "Bootstrap check PASSED: all required core runtime dependencies are present." -ForegroundColor Green
exit 0
