; Project Jarvis — Inno Setup 6 Installer Script
;
; Packaging Notes:
;   - Defaults to per-user installation (PrivilegesRequired=lowest) under
;     %LOCALAPPDATA%\Programs\Jarvis — NO administrator privileges required.
;   - Requires Inno Setup 6 (ISCC.exe) on the packaging machine.
;   - Prerequisites before compiling:
;       1. Run .\scripts\build.ps1 so ..\release\dist\Jarvis\Jarvis.exe exists.
;       2. (Optional, corporate release) Compile adapters\outlook_addin\JarvisOutlookAddIn.csproj
;          in Visual Studio (Release|x64 or Release|x86 matching corporate Outlook Classic) and
;          place signed VSTO outputs under ..\release\outlook_addin\.
;       3. (Optional, corporate IT approval) Configure Inno Setup SignTool with your
;          corporate code-signing certificate before distributing Jarvis-Setup.exe.
;   - Never overwrites user data in %LOCALAPPDATA%\Jarvis (jarvis.db, config.json, secrets.dpapi.json).
;   - Automatically creates a pre-upgrade SQLite backup before upgrading an existing install.

#define MyAppName "Jarvis"
#define MyAppVersion "0.2.0"
#define MyAppPublisher "Project Jarvis"
#define MyAppURL "https://localhost/jarvis"
#define MyAppExeName "Jarvis.exe"
#define AddInProgId "Jarvis.OutlookAddIn"

[Setup]
AppId={{8F9D4A61-6D93-4F08-9D7A-4D2E9B7B2B10}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
AppUpdatesURL={#MyAppURL}
DefaultDirName={localappdata}\Programs\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
; Per-user installation by default (requires NO Windows admin elevation)
PrivilegesRequired=lowest
; Require Windows 10 1809+ / Windows 11 x64
MinVersion=10.0.17763
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\release
OutputBaseFilename=Jarvis-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
UninstallDisplayName={#MyAppName} Local AI Assistant
UninstallDisplayIcon={app}\{#MyAppExeName}
; Corporate IT signing hook (uncomment after registering 'CorpSignTool' in Inno Setup IDE):
; SignTool=CorpSignTool sign /fd sha256 /tr http://timestamp.digicert.com /td sha256 $f
; SignedUninstaller=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "startup"; Description: "Start {#MyAppName} automatically when Windows starts (per-user HKCU Run)"; GroupDescription: "Startup:"; Flags: unchecked
#ifexist "..\release\outlook_addin\JarvisOutlookAddIn.vsto"
Name: "registeraddin"; Description: "Register compiled Classic Outlook VSTO add-in (per-user HKCU, LoadBehavior=3)"; GroupDescription: "Microsoft Outlook Classic:"; Flags: checkedonce
#endif

[Files]
; Standalone PyInstaller bundle built by .\scripts\build.ps1
Source: "..\release\dist\Jarvis\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
; Per-user Outlook VSTO add-in registration helper script
Source: "..\adapters\outlook_addin\register-addin.ps1"; DestDir: "{app}\outlook_addin"; Flags: ignoreversion
Source: "..\adapters\outlook_addin\README.md"; DestDir: "{app}\outlook_addin"; Flags: ignoreversion
; Optional compiled VSTO add-in payload (included automatically when built & staged)
#ifexist "..\release\outlook_addin\JarvisOutlookAddIn.vsto"
Source: "..\release\outlook_addin\*"; DestDir: "{app}\outlook_addin\bin"; Flags: ignoreversion recursesubdirs createallsubdirs
#endif

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--tray"; Comment: "Launch Jarvis Local AI Assistant"
Name: "{autoprograms}\{#MyAppName} (Simulation Mode)"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--mode simulation --tray"; Comment: "Launch Jarvis in Simulation Mode"
Name: "{autoprograms}\{#MyAppName} Diagnostics"; Filename: "powershell.exe"; Parameters: "{code:GetDiagnoseParams}"; Comment: "Run Jarvis 28-Check Diagnostic Report"
Name: "{autoprograms}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--tray"; Tasks: desktopicon

[Registry]
; Optional per-user startup entry (NO HKLM / NO admin privileges needed)
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "JarvisAssistant"; ValueData: """{app}\{#MyAppExeName}"" --tray"; Flags: uninsdeletevalue; Tasks: startup

[Run]
#ifexist "..\release\outlook_addin\JarvisOutlookAddIn.vsto"
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\outlook_addin\register-addin.ps1"" -ManifestPath ""file:///{app}\outlook_addin\bin\JarvisOutlookAddIn.vsto|vstolocal"""; Flags: runhidden waituntilterminated; Tasks: registeraddin; StatusMsg: "Registering Jarvis Classic Outlook Add-in (HKCU)..."
#endif
Filename: "{app}\{#MyAppExeName}"; Parameters: "--tray"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

[Code]
var
  DetectedOutlookPath: String;
  DetectedOutlookBitness: String;
  OutlookInstalled: Boolean;

function GetDiagnoseParams(Param: String): String;
var
  ExePath: String;
begin
  ExePath := ExpandConstant('{app}\{#MyAppExeName}');
  StringChange(ExePath, '''', '''''');
  Result := '-NoExit -Command "& ''' + ExePath + ''' --diagnose"';
end;

procedure DetectClassicOutlook();
var
  PlatformVal: String;
  AppPathVal: String;
  LowerPath: String;
begin
  OutlookInstalled := False;
  DetectedOutlookPath := '';
  DetectedOutlookBitness := 'unknown';

  { Check Click-to-Run platform (64-bit registry view first, then 32-bit) }
  if RegQueryStringValue(HKLM64, 'SOFTWARE\Microsoft\Office\ClickToRun\Configuration', 'Platform', PlatformVal) or
     RegQueryStringValue(HKLM32, 'SOFTWARE\Microsoft\Office\ClickToRun\Configuration', 'Platform', PlatformVal) then
  begin
    if Pos('64', PlatformVal) > 0 then
      DetectedOutlookBitness := 'x64'
    else if (Pos('86', PlatformVal) > 0) or (Pos('32', PlatformVal) > 0) then
      DetectedOutlookBitness := 'x86';
  end;

  { Check App Paths for OUTLOOK.EXE }
  if RegQueryStringValue(HKLM64, 'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\OUTLOOK.EXE', '', AppPathVal) then
  begin
    AppPathVal := RemoveQuotes(Trim(AppPathVal));
    if FileExists(AppPathVal) then
    begin
      OutlookInstalled := True;
      DetectedOutlookPath := AppPathVal;
    end;
  end;

  if (not OutlookInstalled) and
     RegQueryStringValue(HKLM32, 'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\OUTLOOK.EXE', '', AppPathVal) then
  begin
    AppPathVal := RemoveQuotes(Trim(AppPathVal));
    if FileExists(AppPathVal) then
    begin
      OutlookInstalled := True;
      DetectedOutlookPath := AppPathVal;
    end;
  end;

  if OutlookInstalled and (DetectedOutlookBitness = 'unknown') then
  begin
    LowerPath := Lowercase(DetectedOutlookPath);
    if Pos('program files (x86)', LowerPath) > 0 then
      DetectedOutlookBitness := 'x86'
    else if Pos('program files\', LowerPath) > 0 then
      DetectedOutlookBitness := 'x64';
  end;
end;

function InitializeSetup(): Boolean;
var
  WarnMsg: String;
begin
  Result := True;

  if not IsWin64 then
  begin
    MsgBox(
      'Jarvis requires 64-bit Windows 10 (1809+) or Windows 11 (x64).',
      mbCriticalError, MB_OK
    );
    Result := False;
    Exit;
  end;

  DetectClassicOutlook();

  if not OutlookInstalled then
  begin
    WarnMsg :=
      'Classic Microsoft Outlook (OUTLOOK.EXE) was not detected on this computer.' + #13#10 + #13#10 +
      'You can still install Jarvis and use Simulation Mode, local memory, scheduling, and diagnostics.' + #13#10 +
      'To use real Outlook integration later, install Classic Microsoft Outlook and compile/register the VSTO add-in.' + #13#10 + #13#10 +
      'Continue installation?';
    if not WizardSilent then
    begin
      if MsgBox(WarnMsg, mbConfirmation, MB_YESNO) <> IDYES then
      begin
        Result := False;
        Exit;
      end;
    end;
  end
  else if DetectedOutlookBitness = 'x86' then
  begin
    WarnMsg :=
      '32-bit (x86) Classic Microsoft Outlook was detected at:' + #13#10 +
      DetectedOutlookPath + #13#10 + #13#10 +
      'Jarvis host runs as a 64-bit process. Out-of-process Named Pipe capture works via an x86-compiled VSTO add-in, ' +
      'but in-process COM calls require matching architecture. Please build the VSTO add-in for Release|x86 and verify with Jarvis Diagnostics.' + #13#10 + #13#10 +
      'Continue installation?';
    if not WizardSilent then
    begin
      if MsgBox(WarnMsg, mbConfirmation, MB_YESNO) <> IDYES then
      begin
        Result := False;
        Exit;
      end;
    end;
  end;
end;

procedure BackupExistingUserDatabase();
var
  DataDir: String;
  DbPath: String;
  BackupDir: String;
  Stamp: String;
  DestFile: String;
  ExistingExe: String;
  ResultCode: Integer;
begin
  DataDir := ExpandConstant('{localappdata}\Jarvis');
  DbPath := DataDir + '\jarvis.db';
  if not FileExists(DbPath) then
    Exit;

  BackupDir := DataDir + '\backups';
  ForceDirectories(BackupDir);

  { Prefer online SQLite backup via existing Jarvis.exe if present; otherwise copy safely }
  ExistingExe := ExpandConstant('{app}\{#MyAppExeName}');
  if FileExists(ExistingExe) then
  begin
    if Exec(ExistingExe, '--data-dir "' + DataDir + '" --backup "' + BackupDir + '"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    begin
      if ResultCode = 0 then
        Exit;
    end;
  end;

  Stamp := GetDateTimeString('yyyymmdd_hhnnss', '', '');
  DestFile := BackupDir + '\pre-upgrade-' + Stamp + '-jarvis.db';
  if FileCopy(DbPath, DestFile, False) then
  begin
    if FileExists(DbPath + '-wal') then
      FileCopy(DbPath + '-wal', DestFile + '-wal', False);
    if FileExists(DbPath + '-shm') then
      FileCopy(DbPath + '-shm', DestFile + '-shm', False);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
  begin
    { Preserve existing memories, reminders, objectives, and ledger before replacing binaries }
    BackupExistingUserDatabase();
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
  AddInKey: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    { Clean up per-user HKCU Outlook VSTO add-in registration if present }
    AddInKey := 'Software\Microsoft\Office\Outlook\Addins\{#AddInProgId}';
    if RegKeyExists(HKCU, AddInKey) then
      RegDeleteKeyIncludingSubkeys(HKCU, AddInKey);
  end
  else if CurUninstallStep = usPostUninstall then
  begin
    DataDir := ExpandConstant('{localappdata}\Jarvis');
    if DirExists(DataDir) and (not UninstallSilent) then
    begin
      if MsgBox(
        'Do you also want to permanently delete your local Jarvis data directory?' + #13#10 +
        DataDir + #13#10 + #13#10 +
        'Choose NO to preserve your memories, reminders, configuration, and backups for future reinstallation.',
        mbConfirmation, MB_YESNO or MB_DEFBUTTON2
      ) = IDYES then
      begin
        DelTree(DataDir, True, True, True);
      end;
    end;
  end;
end;
