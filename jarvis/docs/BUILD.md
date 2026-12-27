# Jarvis Build & Packaging Guide

This guide covers building every Jarvis deliverable:
1. Standalone Windows executable (`release\dist\Jarvis\Jarvis.exe`) via PyInstaller 6.x
2. Classic Microsoft Outlook C# VSTO Add-in (`adapters\outlook_addin\JarvisOutlookAddIn.csproj`) via Visual Studio 2022 / MSBuild
3. Per-user Windows installer (`release\Jarvis-Setup.exe`) via Inno Setup 6 (`ISCC.exe`)
4. Release archives, sanitized diagnostics, and SHA-256 manifests via `.\scripts\package.ps1`
5. Corporate code signing for enterprise deployment

---

## 1. Standalone Windows Executable (`Jarvis.exe`) — Verified on Build Host

### Prerequisites
- Python `3.14` (x64) with `pywin32`, `jdatetime`, `tzdata`, `requests`, and `PyInstaller` (`6.21.0` verified)
- Node.js (for `node --check` on `src/jarvis/ui/static/app.js`)

### Build Command
```powershell
.\scripts\build.ps1
```
Add `-Clean` to wipe `release\dist` and `build\pyinstaller` before rebuilding, or `-SkipPyInstaller` to run syntax/XML validation only.

### What `build.ps1` Verifies & Produces
1. Compiles every `.py` file under `src/`, `adapters/`, `simulation/`, and `tests/` (`py -m py_compile`).
2. Checks `src/jarvis/ui/static/app.js` with `node --check`.
3. Parses `adapters/outlook_addin/JarvisRibbon.xml` as well-formed Office `customUI` XML.
4. Runs PyInstaller using `installer/Jarvis.spec`, bundling:
   - `src/jarvis/__main__.py` entry point
   - `src/jarvis/ui/static/` (Enterprise Dashboard HTML/CSS/JS)
   - `src/jarvis/ai/hermes_worker_entry.py` (plain `.py` file on disk inside `_internal/jarvis/ai/` so Hermes's external venv Python can execute it)
   - `samples/` (EN/FA simulation JSON datasets)
   - `tzdata` (IANA timezone database including `Asia/Tehran`) and `certifi` CA bundle
   - Hidden imports for `pywin32`, `jdatetime`, `sqlite3`, `requests`, `jarvis.*`, `adapters.*`, `simulation.*`
5. Outputs `release\dist\Jarvis\Jarvis.exe` + `_internal\`.

### Smoke Test the Built Executable
```powershell
.\release\dist\Jarvis\Jarvis.exe --version
.\release\dist\Jarvis\Jarvis.exe --data-dir "$env:TEMP\jarvis-smoke" --mode simulation --diagnose
```

---

## 2. Classic Outlook C# VSTO Add-in (`adapters\outlook_addin\`)

> **Build-host status**: Visual Studio 2022 / MSBuild is **not installed** on this build host; the repository ships verified C# source and valid `JarvisRibbon.xml` ready to compile on a Windows build machine with Visual Studio.

### Prerequisites
- Visual Studio 2022 with **Office/SharePoint development** workload
- **.NET Framework 4.8 Developer Pack**
- Visual Studio Tools for Office (VSTO) runtime

### Determine Target Outlook Bitness First
Run on a representative corporate workstation (read-only; never launches Outlook):
```powershell
$env:PYTHONPATH = "src;."
py -m adapters.outlook.validator
```
Check `"outlook_bitness"` (`x64` or `x86`). Match the VSTO build target to corporate Outlook's bitness.

### Build Steps (Visual Studio / MSBuild)
1. Open `adapters\outlook_addin\JarvisOutlookAddIn.csproj` in Visual Studio 2022 (or run Developer PowerShell for VS 2022):
   ```powershell
   msbuild adapters\outlook_addin\JarvisOutlookAddIn.csproj /p:Configuration=Release /p:Platform=x64
   # Or for 32-bit Classic Outlook:
   msbuild adapters\outlook_addin\JarvisOutlookAddIn.csproj /p:Configuration=Release /p:Platform=x86
   ```
2. Sign the ClickOnce/VSTO deployment manifest (`.vsto`) and assembly (`.dll`) with your corporate code-signing certificate (Section 5 below).
3. Stage the built output (including `JarvisOutlookAddIn.vsto` and DLLs) into `release\outlook_addin\` if you want Inno Setup (`installer\Jarvis.iss`) to bundle and register it automatically.

---

## 3. Windows Installer (`release\Jarvis-Setup.exe`) via Inno Setup 6

> **Build-host status**: Inno Setup 6 (`ISCC.exe`) is **not installed** on this build host. `.\scripts\package.ps1` detects `ISCC.exe` automatically, compiles `release\Jarvis-Setup.exe` when present, and logs `"SKIPPED: Inno Setup 6 (ISCC.exe) not installed"` when absent (never creating a fake/placeholder `.exe`).

### Prerequisites on Packaging Machine
- Install **Inno Setup 6** (adds `C:\Program Files (x86)\Inno Setup 6\ISCC.exe`)
- Built `release\dist\Jarvis\Jarvis.exe` (via `.\scripts\build.ps1`)
- Optional: staged signed VSTO add-in under `release\outlook_addin\JarvisOutlookAddIn.vsto`

### Compile Command
```powershell
# Either via full packaging pipeline (recommended):
.\scripts\package.ps1

# Or directly with Inno Setup Compiler:
& "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" installer\Jarvis.iss
```
Output: `release\Jarvis-Setup.exe`.

---

## 4. Full Release Packaging Pipeline (`scripts/package.ps1`)

```powershell
# Run full test suite and refresh release/TEST_REPORT.md first:
.\scripts\test.ps1 -ReportPath release\TEST_REPORT.md

# Build Jarvis.exe, smoke-test it, create source & diagnostics archives, compile installer if ISCC exists, write checksums:
.\scripts\package.ps1
```

Artifacts produced in `release/`:
- `release\dist\Jarvis\Jarvis.exe` — real PyInstaller standalone executable (git-ignored)
- `release\Jarvis-Source.zip` — clean source snapshot excluding `.git`, `.superpowers`, caches, databases, and secrets (git-ignored)
- `release\Jarvis-Diagnostics.zip` — zero-secret sanitized diagnostic export generated by `Jarvis.exe` and scanned for residual credential patterns (git-ignored)
- `release\Jarvis-Setup.exe` — compiled **only** when `ISCC.exe` is installed (git-ignored)
- `release\TEST_REPORT.md` — full `unittest` + `node --check` output (tracked)
- `release\SHA256SUMS.txt` — SHA-256 digests of built artifacts (tracked)
- `release\RELEASE_MANIFEST.json` — machine-readable build metadata and honest artifact statuses (tracked)

---

## 5. Corporate Code Signing (Before Broad Enterprise Rollout)

For corporate workstations enforcing SmartScreen, AppLocker, WDAC, or Outlook VSTO Trust policies:
1. Sign `release\dist\Jarvis\Jarvis.exe` (and bundled internal binaries if required by WDAC) using Windows SDK `signtool.exe`:
   ```powershell
   signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /a release\dist\Jarvis\Jarvis.exe
   ```
2. Sign the VSTO manifest (`JarvisOutlookAddIn.vsto`) with your corporate EV/code-signing certificate via Visual Studio Signing properties or `mage.exe -Sign`.
3. Configure an Inno Setup `SignTool` entry (e.g., `CorpSignTool`), uncomment `SignTool=` and `SignedUninstaller=yes` in `installer\Jarvis.iss`, and compile `release\Jarvis-Setup.exe`.
4. Verify signatures with `Get-AuthenticodeSignature release\Jarvis-Setup.exe`.
