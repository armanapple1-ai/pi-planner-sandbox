# Jarvis Windows Packaging & Installer (`installer/`)

This directory contains the production build specifications for packaging **Project Jarvis** as a standalone Windows 10/11 (x64) desktop application and per-user Windows installer.

## Files

| File | Purpose |
| --- | --- |
| `Jarvis.spec` | PyInstaller 6.x specification producing `release\dist\Jarvis\Jarvis.exe` (bundles Python runtime, `jarvis`, `adapters`, `simulation`, UI static assets, `hermes_worker_entry.py`, sample JSON datasets, `tzdata`, `certifi`, and `pywin32`). |
| `Jarvis.iss` | Inno Setup 6 installer script producing `release\Jarvis-Setup.exe` when `ISCC.exe` is installed on the packaging machine. |

## Build Prerequisites

1. **Standalone Executable (`Jarvis.exe`)**:
   - Python 3.14 (x64) with `pywin32`, `jdatetime`, `tzdata`, `requests`, and `PyInstaller` (`6.21.0` verified).
   - Run `.\scripts\build.ps1` from the repository root.
   - Output: `release\dist\Jarvis\Jarvis.exe`.

2. **Windows Installer (`Jarvis-Setup.exe`)**:
   - Install **Inno Setup 6** (`ISCC.exe` in `PATH` or `C:\Program Files (x86)\Inno Setup 6\ISCC.exe`).
   - Run `.\scripts\package.ps1` (or `ISCC.exe installer\Jarvis.iss` after `.\scripts\build.ps1`).
   - Output: `release\Jarvis-Setup.exe`.
   - **Important**: If `ISCC.exe` is not installed on the build host, `.\scripts\package.ps1` explicitly logs `"SKIPPED: Inno Setup 6 (ISCC.exe) not installed"` and **never** creates a fake or placeholder `.exe`.

3. **Optional Compiled Classic Outlook VSTO Add-in**:
   - Compile `adapters\outlook_addin\JarvisOutlookAddIn.csproj` in Visual Studio 2022 (`Office/SharePoint development` workload, `.NET Framework 4.8`) matching your corporate Outlook bitness (`Release|x64` or `Release|x86`).
   - Sign with your corporate code-signing certificate and copy the build output (including `JarvisOutlookAddIn.vsto`) into `release\outlook_addin\` before running `ISCC.exe`.
   - `Jarvis.iss` detects `..\release\outlook_addin\JarvisOutlookAddIn.vsto` via `#ifexist` and automatically bundles + offers per-user HKCU registration (`LoadBehavior=3`).

## Installer Behavior & Corporate IT Notes

- **Per-user default (no admin required)**: `PrivilegesRequired=lowest` installs under `%LOCALAPPDATA%\Programs\Jarvis`, writes optional startup entries only to `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, and registers the VSTO add-in only under `HKCU\Software\Microsoft\Office\Outlook\Addins\Jarvis.OutlookAddIn`.
- **Pre-upgrade backup**: Before replacing binaries during an upgrade, `[Code]` backs up `%LOCALAPPDATA%\Jarvis\jarvis.db` into `%LOCALAPPDATA%\Jarvis\backups\`.
- **User data preservation on uninstall**: Uninstall defaults to keeping `%LOCALAPPDATA%\Jarvis` and only deletes it if the user explicitly clicks **Yes** on the post-uninstall prompt.
- **What still requires Corporate IT / Security approval**:
  - Signing `Jarvis.exe`, `Jarvis-Setup.exe`, and `JarvisOutlookAddIn.vsto` with a trusted enterprise code-signing certificate (AppLocker / WDAC / SmartScreen / Outlook Macro & VSTO Trust Center policies).
  - Allowing VSTO add-in loading under Group Policy (`DisableAllAddins` / `AddinList`).
  - Deploying an internal CA root certificate if using private HTTPS endpoints for LiteLLM or Jira.
