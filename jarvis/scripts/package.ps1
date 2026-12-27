[CmdletBinding()]
param(
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

$ReleaseDir = Join-Path $RepoRoot "release"
New-Item -ItemType Directory -Path $ReleaseDir -Force | Out-Null

Write-Host "=== Project Jarvis Release Packaging ===" -ForegroundColor Cyan

# 1. Build standalone PyInstaller executable
if (-not $SkipBuild) {
    Write-Host "[1/6] Running build.ps1 (syntax checks + PyInstaller Jarvis.exe)..."
    & (Join-Path $PSScriptRoot "build.ps1")
    if ($LASTEXITCODE -ne 0) {
        throw "build.ps1 failed with exit code $LASTEXITCODE."
    }
} else {
    Write-Host "[1/6] Skipping build.ps1 (-SkipBuild specified)." -ForegroundColor Yellow
}

$ExePath = Join-Path $ReleaseDir "dist\Jarvis\Jarvis.exe"
if (-not (Test-Path $ExePath)) {
    throw "Expected PyInstaller executable not found: $ExePath"
}

# 2. Smoke-test compiled Jarvis.exe (--version and --diagnose)
Write-Host "[2/6] Smoke-testing standalone Jarvis.exe (--version and --diagnose)..."
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$exeVersionOut = (& $ExePath --version 2>&1) -join " "
$verExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($verExit -ne 0) {
    throw "Jarvis.exe --version failed with exit code $verExit ($exeVersionOut)."
}
Write-Host "      Jarvis.exe --version -> $exeVersionOut" -ForegroundColor Green

$smokeDataDir = Join-Path ([System.IO.Path]::GetTempPath()) ("jarvis_pkg_smoke_" + [guid]::NewGuid().ToString("N").Substring(0, 10))
New-Item -ItemType Directory -Path $smokeDataDir -Force | Out-Null
try {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $diagOutRaw = & $ExePath --data-dir $smokeDataDir --mode simulation --diagnose 2>&1
    $diagExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($diagExit -ne 0) {
        throw "Jarvis.exe --diagnose failed with exit code $diagExit."
    }
    $diagParsed = ($diagOutRaw -join "`n") | ConvertFrom-Json
    $checkCount = $diagParsed.checks.Count
    Write-Host ("      Jarvis.exe --diagnose -> overall_status={0}, checks={1}" -f $diagParsed.overall_status, $checkCount) -ForegroundColor Green

    # 3. Export strictly sanitized diagnostics bundle using Jarvis.exe
    Write-Host "[3/6] Exporting sanitized release\Jarvis-Diagnostics.zip..."
    $DiagZipPath = Join-Path $ReleaseDir "Jarvis-Diagnostics.zip"
    if (Test-Path $DiagZipPath) { Remove-Item -Path $DiagZipPath -Force }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $exportOut = & $ExePath --data-dir $smokeDataDir --mode simulation --export-diagnostics $DiagZipPath 2>&1
    $exportExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($exportExit -ne 0) {
        throw "Jarvis.exe --export-diagnostics failed with exit code $exportExit ($exportOut)."
    }
    if (-not (Test-Path $DiagZipPath)) {
        throw "Expected diagnostics archive was not created: $DiagZipPath"
    }
} finally {
    if (Test-Path $smokeDataDir) {
        Remove-Item -Path $smokeDataDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# Verify zero secrets in Jarvis-Diagnostics.zip
$verifyDiagPy = @'
import re
import sys
import zipfile

zip_path = sys.argv[1]
patterns = [
    ("bearer_token", re.compile(r"(?i)\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9\-._~+/]+=*")),
    ("sk_key", re.compile(r"\bsk-[A-Za-z0-9_\-]{4,}")),
    ("private_key", re.compile(r"BEGIN\s+[A-Z ]*PRIVATE KEY")),
    ("raw_secret_field", re.compile(r'(?i)"(?:api_key|litellm_api_key|jira_token|jira_password|sql_password|client_secret)"\s*:\s*"(?!\[REDACTED\]|")[^"]+"')),
]
findings = []
with zipfile.ZipFile(zip_path, "r") as zf:
    names = zf.namelist()
    if not names:
        findings.append("empty archive")
    for name in names:
        content = zf.read(name).decode("utf-8", errors="replace")
        for label, pat in patterns:
            if pat.search(content):
                findings.append(f"{name}:{label}")
if findings:
    print("LEAK_FOUND:" + ",".join(findings))
    sys.exit(2)
print(f"VERIFIED_ZERO_SECRETS:{len(names)}_files")
'@
$diagVerifyOut = ($verifyDiagPy | & py - $DiagZipPath) -join " "
if ($LASTEXITCODE -ne 0) {
    throw "Sanitized diagnostics verification FAILED: $diagVerifyOut"
}
Write-Host "      OK: release\Jarvis-Diagnostics.zip ($diagVerifyOut)" -ForegroundColor Green

# 4. Create clean release\Jarvis-Source.zip (no .git, no .superpowers, no build/dist/cache/db/secrets)
Write-Host "[4/6] Creating clean release\Jarvis-Source.zip..."
$SourceZipPath = Join-Path $ReleaseDir "Jarvis-Source.zip"
if (Test-Path $SourceZipPath) { Remove-Item -Path $SourceZipPath -Force }

$zipSourcePy = @'
import os
from pathlib import Path
import subprocess
import sys
import zipfile

repo_root = Path(sys.argv[1]).resolve()
out_zip = Path(sys.argv[2]).resolve()

excluded_dirs = {
    ".git",
    ".superpowers",
    "__pycache__",
    ".pytest_cache",
    ".venv",
    "venv",
    "build",
    "dist",
    "jarvis_data",
    "tmp",
    ".vscode",
    ".idea",
    "bin",
    "obj",
}
excluded_suffixes = {
    ".pyc",
    ".pyo",
    ".pyd",
    ".db",
    ".db-wal",
    ".db-shm",
    ".sqlite",
    ".sqlite3",
    ".exe",
    ".zip",
    ".user",
    ".suo",
}
excluded_names = {".env", "Thumbs.db", "Desktop.ini"}


def _is_allowed_rel(rel: Path) -> bool:
    parts = rel.parts
    if any(part in excluded_dirs for part in parts[:-1]):
        return False
    if len(parts) >= 2 and parts[0] == "release" and parts[1] == "dist":
        return False
    fname = rel.name
    if fname in excluded_names or fname.endswith(".local.json"):
        return False
    if rel.suffix.lower() in excluded_suffixes:
        return False
    return True


candidate_paths: list[Path] = []
used_git = False
try:
    git_res = subprocess.run(
        ["git", "ls-files", "-z"],
        cwd=repo_root,
        capture_output=True,
        check=False,
    )
    if git_res.returncode == 0 and git_res.stdout:
        used_git = True
        for entry in git_res.stdout.decode("utf-8", errors="surrogateescape").split("\0"):
            if not entry:
                continue
            rel = Path(entry)
            fpath = (repo_root / rel).resolve()
            if fpath.is_file() and _is_allowed_rel(rel):
                candidate_paths.append(rel)
except Exception:
    used_git = False

if not used_git:
    for root, dirs, files in os.walk(repo_root):
        rel_root = Path(root).relative_to(repo_root)
        kept = []
        for d in sorted(dirs):
            if d in excluded_dirs:
                continue
            if rel_root == Path("release") and d == "dist":
                continue
            kept.append(d)
        dirs[:] = kept

        for fname in sorted(files):
            rel = rel_root / fname
            if (repo_root / rel).is_file() and _is_allowed_rel(rel):
                candidate_paths.append(rel)

files_added = 0
with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for rel in sorted(set(candidate_paths), key=lambda p: p.as_posix()):
        zf.write(repo_root / rel, f"Jarvis/{rel.as_posix()}")
        files_added += 1

mode_tag = "git_ls_files" if used_git else "walk_fallback"
print(f"PACKED_FILES:{files_added}:{mode_tag}")
'@
$srcZipOut = ($zipSourcePy | & py - $RepoRoot $SourceZipPath) -join " "
if ($LASTEXITCODE -ne 0) {
    throw "Failed creating Jarvis-Source.zip: $srcZipOut"
}
$srcSizeKb = [Math]::Round(((Get-Item $SourceZipPath).Length / 1KB), 1)
Write-Host ("      OK: release\Jarvis-Source.zip ({0}, {1} KB)" -f $srcZipOut, $srcSizeKb) -ForegroundColor Green

# 5. Detect Inno Setup 6 (ISCC.exe) — NEVER create a fake/placeholder Jarvis-Setup.exe!
Write-Host "[5/6] Checking Inno Setup 6 (ISCC.exe) for Jarvis-Setup.exe..."
$SetupExePath = Join-Path $ReleaseDir "Jarvis-Setup.exe"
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

$installerStatus = ""
if ($null -ne $isccPath) {
    Write-Host "      Found ISCC.exe at $isccPath; compiling installer\Jarvis.iss..."
    & $isccPath (Join-Path $RepoRoot "installer\Jarvis.iss")
    if ($LASTEXITCODE -ne 0) {
        throw "ISCC.exe failed with exit code $LASTEXITCODE."
    }
    if (-not (Test-Path $SetupExePath)) {
        throw "ISCC.exe succeeded but $SetupExePath was not found."
    }
    $installerStatus = "BUILT"
    Write-Host "      OK: Compiled release\Jarvis-Setup.exe" -ForegroundColor Green
} else {
    if (Test-Path $SetupExePath) {
        Remove-Item -Path $SetupExePath -Force
    }
    $installerStatus = "SKIPPED: Inno Setup 6 (ISCC.exe) not installed"
    Write-Host "      $installerStatus" -ForegroundColor Yellow
}

# 6. Write release\SHA256SUMS.txt and release\RELEASE_MANIFEST.json
Write-Host "[6/6] Writing release\SHA256SUMS.txt and release\RELEASE_MANIFEST.json..."
$manifestPy = @'
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
from datetime import datetime, timezone

repo_root = Path(sys.argv[1]).resolve()
installer_status = sys.argv[2]
exe_version_out = sys.argv[3]

release_dir = repo_root / "release"

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()

def git_output(args):
    try:
        res = subprocess.run(["git"] + args, cwd=repo_root, capture_output=True, text=True, check=False)
        return res.stdout.strip() if res.returncode == 0 else "unknown"
    except Exception:
        return "unknown"

candidates = [
    ("standalone_executable", "release/dist/Jarvis/Jarvis.exe", True),
    ("source_archive", "release/Jarvis-Source.zip", True),
    ("sanitized_diagnostics", "release/Jarvis-Diagnostics.zip", True),
    ("windows_installer", "release/Jarvis-Setup.exe", False),
    ("test_report", "release/TEST_REPORT.md", False),
]

artifacts = []
sum_lines = []
for kind, rel_path, required in candidates:
    abs_path = repo_root / rel_path
    if abs_path.is_file():
        digest = sha256_file(abs_path)
        size = abs_path.stat().st_size
        artifacts.append(
            {
                "kind": kind,
                "path": rel_path,
                "status": "built",
                "size_bytes": size,
                "sha256": digest,
            }
        )
        sum_lines.append(f"{digest}  {rel_path}")
    elif kind == "windows_installer":
        artifacts.append(
            {
                "kind": kind,
                "path": rel_path,
                "status": installer_status,
                "size_bytes": 0,
                "sha256": None,
            }
        )
    elif required:
        raise RuntimeError(f"Required release artifact missing: {rel_path}")

sums_path = release_dir / "SHA256SUMS.txt"
sums_path.write_text("\n".join(sum_lines) + "\n", encoding="utf-8")

import jarvis
import PyInstaller

manifest = {
    "app_name": jarvis.APP_NAME,
    "app_version": jarvis.__version__,
    "generated_at_utc": datetime.now(timezone.utc).isoformat(),
    "git_branch": git_output(["rev-parse", "--abbrev-ref", "HEAD"]),
    "git_commit": git_output(["rev-parse", "HEAD"]),
    "build_environment": {
        "os": platform.platform(),
        "architecture": platform.machine(),
        "python_version": platform.python_version(),
        "pyinstaller_version": getattr(PyInstaller, "__version__", "unknown"),
        "jarvis_exe_version_output": exe_version_out,
    },
    "installer_status": installer_status,
    "vsto_addin_status": "SOURCE_ONLY: requires Visual Studio 2022 + Office/SharePoint workload (.NET Framework 4.8) matching corporate Outlook bitness",
    "diagnostics_zero_secret_verified": True,
    "artifacts": artifacts,
}

manifest_path = release_dir / "RELEASE_MANIFEST.json"
manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
print(f"WROTE_MANIFEST_AND_{len(sum_lines)}_CHECKSUMS")
'@
$manifestOut = ($manifestPy | & py - $RepoRoot $installerStatus $exeVersionOut) -join " "
if ($LASTEXITCODE -ne 0) {
    throw "Failed writing SHA256SUMS.txt / RELEASE_MANIFEST.json: $manifestOut"
}
Write-Host "      OK: $manifestOut" -ForegroundColor Green
Write-Host ""
Write-Host "Packaging complete." -ForegroundColor Cyan
exit 0
