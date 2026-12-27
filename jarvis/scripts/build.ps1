[CmdletBinding()]
param(
    [switch]$SkipPyInstaller,
    [switch]$Clean
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

Write-Host "=== Project Jarvis Build ===" -ForegroundColor Cyan

# 1. Validate Python syntax across src/, adapters/, simulation/, tests/
Write-Host "[1/4] Validating Python syntax across src/, adapters/, simulation/, tests/..."
$pyFiles = @()
foreach ($dir in @("src", "adapters", "simulation", "tests")) {
    $fullDir = Join-Path $RepoRoot $dir
    if (Test-Path $fullDir) {
        $pyFiles += Get-ChildItem -Path $fullDir -Filter "*.py" -Recurse | Where-Object { $_.FullName -notlike "*\__pycache__\*" } | Select-Object -ExpandProperty FullName
    }
}
if ($pyFiles.Count -eq 0) {
    throw "No Python source files found to validate."
}
& py -m py_compile $pyFiles
if ($LASTEXITCODE -ne 0) {
    throw "Python syntax validation failed with exit code $LASTEXITCODE."
}
Write-Host ("      OK: Compiled {0} Python files cleanly." -f $pyFiles.Count) -ForegroundColor Green

# 2. Validate JavaScript syntax via node --check
Write-Host "[2/4] Validating dashboard JavaScript (src/jarvis/ui/static/app.js)..."
$appJs = Join-Path $RepoRoot "src\jarvis\ui\static\app.js"
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $nodeCmd) {
    throw "Node.js ('node') is required to syntax-check $appJs."
}
& node --check $appJs
if ($LASTEXITCODE -ne 0) {
    throw "JavaScript syntax check failed for $appJs (exit code $LASTEXITCODE)."
}
Write-Host "      OK: app.js passed node --check." -ForegroundColor Green

# 3. Validate Outlook Ribbon XML
Write-Host "[3/4] Validating Classic Outlook Ribbon XML (adapters/outlook_addin/JarvisRibbon.xml)..."
$ribbonXmlPath = Join-Path $RepoRoot "adapters\outlook_addin\JarvisRibbon.xml"
if (-not (Test-Path $ribbonXmlPath)) {
    throw "Missing Ribbon XML at $ribbonXmlPath"
}
[xml]$ribbonXml = Get-Content -Path $ribbonXmlPath -Raw -Encoding UTF8
if ($null -eq $ribbonXml.customUI) {
    throw "Invalid Ribbon XML: missing <customUI> root element."
}
Write-Host "      OK: JarvisRibbon.xml is well-formed Office customUI XML." -ForegroundColor Green

# 4. Build standalone Windows executable via PyInstaller
if ($SkipPyInstaller) {
    Write-Host "[4/4] Skipping PyInstaller executable build (-SkipPyInstaller specified)." -ForegroundColor Yellow
    exit 0
}

Write-Host "[4/4] Building standalone Windows executable via PyInstaller (installer/Jarvis.spec)..."
$specPath = Join-Path $RepoRoot "installer\Jarvis.spec"
if (-not (Test-Path $specPath)) {
    throw "Missing PyInstaller spec file: $specPath"
}

$distPath = Join-Path $RepoRoot "release\dist"
$workPath = Join-Path $RepoRoot "build\pyinstaller"
if ($Clean) {
    if (Test-Path $distPath) { Remove-Item -Path $distPath -Recurse -Force }
    if (Test-Path $workPath) { Remove-Item -Path $workPath -Recurse -Force }
}
New-Item -ItemType Directory -Path $distPath -Force | Out-Null
New-Item -ItemType Directory -Path $workPath -Force | Out-Null

$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& py -m PyInstaller --noconfirm --clean --distpath $distPath --workpath $workPath $specPath
$pyiExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($pyiExit -ne 0) {
    throw "PyInstaller build failed with exit code $pyiExit."
}

$exePath = Join-Path $distPath "Jarvis\Jarvis.exe"
if (-not (Test-Path $exePath)) {
    throw "PyInstaller completed but expected executable was not created: $exePath"
}
$exeSizeMb = [Math]::Round(((Get-Item $exePath).Length / 1MB), 2)
Write-Host ("      OK: Built {0} ({1} MB)." -f $exePath, $exeSizeMb) -ForegroundColor Green
exit 0
