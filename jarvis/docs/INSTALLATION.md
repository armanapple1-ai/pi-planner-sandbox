# Jarvis Installation, Upgrade, Repair & Uninstall Guide

Project Jarvis is designed for **per-user Windows 10/11 (x64) installation** with **no administrator privileges required by default**, full offline usability for local features, and automatic preservation of user memories, reminders, objectives, and configuration across upgrades.

## 1. System Requirements

- **OS**: Windows 10 (1809 / build 17763+) or Windows 11, **64-bit (x64)**
- **Disk Space**: ~150 MB for standalone executable + user data under `%LOCALAPPDATA%\Jarvis`
- **Desktop Browser Shell**: Microsoft Edge (preinstalled on Windows 10/11) for isolated `--app` dashboard windows; falls back to default browser if Edge is unavailable
- **Optional Corporate Integrations**:
  - Classic Microsoft Outlook (`OUTLOOK.EXE`, interactive user session — never Session 0)
  - Corporate LiteLLM OpenAI-compatible endpoint (internal HTTPS + optional corporate CA PEM bundle)
  - Installed Nous Research Hermes Agent `v0.23.6` under `%LOCALAPPDATA%\hermes` (or configured custom path)
  - Corporate Jira Server / Data Center (REST v2/v3)
  - Corporate SQL Server (Windows Integrated Auth or credentials + `pyodbc` + ODBC Driver 17/18)

## 2. Installing Jarvis

### Option A: Per-User Windows Installer (`Jarvis-Setup.exe`)
When compiled with Inno Setup 6 (`ISCC.exe`) per `docs/BUILD.md`:
1. Run `Jarvis-Setup.exe` as the standard corporate desktop user (no UAC elevation required; `PrivilegesRequired=lowest`).
2. The installer automatically checks:
   - 64-bit Windows 10/11 (`IsWin64`)
   - Classic Outlook installation and `x86` vs `x64` bitness (warns cleanly if Outlook is absent or 32-bit, while still permitting installation for Simulation Mode or x86 VSTO IPC)
3. Default installation directory: `%LOCALAPPDATA%\Programs\Jarvis\`.
4. User data directory (created on first run with owner-only NTFS ACLs): `%LOCALAPPDATA%\Jarvis\`:
   - `jarvis.db` (+ `-wal` / `-shm`) — SQLite database
   - `config.json` — non-secret configuration
   - `secrets.dpapi.json` — Windows DPAPI-encrypted secrets bound to current Windows user
   - `backups\` — online SQLite backups + `.manifest.json` SHA-256 manifests
   - `hermes_isolated\` — isolated runtime workspace for Hermes child worker (purged on shutdown)
   - `ui_profile\` — isolated Edge `--app` profile
5. Optional installer tasks:
   - **Desktop shortcut**
   - **Start with Windows**: writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\JarvisAssistant` (`"<app>\Jarvis.exe" --tray`)
   - **Register Classic Outlook VSTO Add-in**: offered automatically if compiled VSTO binaries were bundled into the installer (writes `HKCU\Software\Microsoft\Office\Outlook\Addins\Jarvis.OutlookAddIn` with `LoadBehavior=3`).

### Option B: Portable Standalone Bundle (`release\dist\Jarvis\`)
No installer required:
1. Copy the entire `release\dist\Jarvis\` folder (both `Jarvis.exe` and `_internal\`) to `%LOCALAPPDATA%\Programs\Jarvis\`.
2. Verify installation:
   ```powershell
   & "$env:LOCALAPPDATA\Programs\Jarvis\Jarvis.exe" --version
   & "$env:LOCALAPPDATA\Programs\Jarvis\Jarvis.exe" --diagnose
   ```
3. Launch interactive tray + Enterprise Dashboard:
   ```powershell
   & "$env:LOCALAPPDATA\Programs\Jarvis\Jarvis.exe" --tray
   ```

### Option C: Registering the Compiled VSTO Add-in Manually (Per-User HKCU)
After building `adapters\outlook_addin\JarvisOutlookAddIn.csproj` matching your Outlook bitness (`x64` or `x86`):
```powershell
.\adapters\outlook_addin\register-addin.ps1 -ManifestPath "file:///C:/path/to/JarvisOutlookAddIn.vsto|vstolocal"
```

## 3. Offline Behavior

Jarvis operates cleanly without internet access:
- Zero telemetry (`security.telemetry_enabled = false`) and zero automatic cloud AI fallback (`security.allow_external_cloud_fallback = false`).
- Local indexed FTS5 memory search, reminders, due notifications, briefings from local state, Simulation Mode, and diagnostics work 100% offline.
- Hermes isolated worker runs with `HERMES_DISABLE_LAZY_INSTALLS=1`, preventing PyPI or external runtime downloads.
- When the corporate LiteLLM gateway is unreachable, Jarvis surfaces a clear degraded status while preserving queued local records and firing due reminders normally.

## 4. Upgrading & Repairing

### Upgrading
1. Close running Jarvis (via System Tray -> **Exit**, or let Inno Setup close it automatically).
2. Run the new `Jarvis-Setup.exe` (or replace the `release\dist\Jarvis\` binaries).
3. **Automatic Pre-Upgrade Backup**:
   - `Jarvis.iss` invokes `Jarvis.exe --backup` (or safely copies `jarvis.db`) into `%LOCALAPPDATA%\Jarvis\backups\` before replacing binaries.
   - Additionally, `JarvisDatabase` automatically creates a pre-migration SQLite backup before applying any new numbered schema migration (`SCHEMA_VERSION`).
4. User data (`jarvis.db`, `config.json`, `secrets.dpapi.json`) is **never overwritten** by an upgrade or repair.

### Repairing
- Re-run `Jarvis-Setup.exe` over the existing installation directory to restore missing/damaged binaries while preserving `%LOCALAPPDATA%\Jarvis\`.
- If the local database is damaged, restore a verified backup:
  ```powershell
  .\scripts\restore.ps1 -BackupPath "$env:LOCALAPPDATA\Jarvis\backups\<backup-file>.db"
  ```
  `restore_backup` validates the `.manifest.json` SHA-256 checksum and `PRAGMA integrity_check` before swapping `jarvis.db`.

## 5. Uninstalling

1. Uninstall via **Windows Settings -> Apps -> Installed Apps -> Jarvis Local AI Assistant** (or Start Menu -> **Uninstall Jarvis**).
2. The uninstaller automatically removes:
   - Program files in `%LOCALAPPDATA%\Programs\Jarvis\`
   - Start Menu / Desktop shortcuts
   - `HKCU\...\Run\JarvisAssistant` startup entry
   - `HKCU\Software\Microsoft\Office\Outlook\Addins\Jarvis.OutlookAddIn` registration key
3. **User Data Prompt**: After uninstalling binaries, the uninstaller asks whether to remove `%LOCALAPPDATA%\Jarvis\` (defaulting to **No** so memories, reminders, backups, and settings are preserved unless explicitly confirmed).

## 6. What Requires Corporate IT / Security Approval

While per-user installation requires no local admin rights, corporate environments commonly enforce policies requiring IT review for:
1. **Code Signing & Application Allowlisting (AppLocker / WDAC / SmartScreen)**: Signing `Jarvis.exe`, `Jarvis-Setup.exe`, and `JarvisOutlookAddIn.vsto` with a corporate-trusted certificate.
2. **Outlook VSTO Add-in Trust & Group Policy**: Allowing `Jarvis.OutlookAddIn` if GPO restricts unsigned add-ins or sets `DisableAllAddins` / `AddinList`.
3. **Internal CA Root Certificate**: Exporting the corporate root/intermediate PEM bundle for `litellm.ca_bundle_path` and `jira.ca_bundle_path`.
4. **Database / API Credentials**: Provisioning read-only SQL Server view access (`Jira_All_Issues`, etc.), read-only Jira Personal Access Token (PAT), and corporate LiteLLM API key.
