<#
Installs PI Planner as an always-on service on a Windows server, using the built-in Task Scheduler.
Run in an elevated PowerShell window, for example:

  .\install-pi-planner-service.ps1 -PublicUrl https://planner.example.local -ServiceAccount 'EXAMPLE\svc-piplanner'

Behind IIS or another reverse proxy (recommended): keep the default -ListenHost 127.0.0.1 and let the proxy serve
HTTPS (deploy\iis\web.config). Serving HTTPS directly: add -ListenHost 0.0.0.0 -Port 443 -TlsCert C:\certs\planner.pem
-TlsKey C:\certs\planner-key.pem.

The planner database, backups, logs and owner file live in -DataFolder (default C:\ProgramData\PI Planner),
outside the app folder, so upgrading the app never touches them.

Before registering anything, the installer runs PI Planner's readiness check (server.py --check) with the same
options and stops if something must be fixed. -SkipCheck installs anyway.
#>
param(
    [Parameter(Mandatory = $true)][string]$PublicUrl,
    [string]$ServiceAccount = 'NT AUTHORITY\NETWORK SERVICE',
    [string]$ListenHost = '127.0.0.1',
    [int]$Port = 8030,
    [string]$DataFolder = 'C:\ProgramData\PI Planner',
    [string]$Python = '',
    [string]$TlsCert = '',
    [string]$TlsKey = '',
    [string]$TaskName = 'PI Planner',
    [switch]$InitializeDatabase,
    [switch]$SkipCheck
)
$ErrorActionPreference = 'Stop'
if ((Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue).State -eq 'Running') {
    throw 'Stop the existing service before installing. Use update-pi-planner-service.ps1 for version upgrades.'
}
if ([bool]$TlsCert -ne [bool]$TlsKey) { throw '-TlsCert and -TlsKey go together.' }
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$app = (Resolve-Path (Join-Path $here '..\..\app')).Path
$profiles = Join-Path $env:SystemDrive 'Users'

# The service account runs the real python.exe, not the per-user 'py' launcher, so find the interpreter itself.
if (-not $Python) {
    $launcher = Get-Command py -ErrorAction SilentlyContinue
    if ($launcher) { $Python = (& $launcher.Source -3 -c 'import sys; print(sys.executable)').Trim() }
}
if (-not $Python -or -not (Test-Path $Python)) {
    throw 'Python was not found. Install Python 3.11 or newer for all users, or pass -Python C:\Path\To\python.exe.'
}
$version = (& $Python -c 'import sys; print("%d.%d" % sys.version_info[:2])').Trim()
if ([version]$version -lt [version]'3.11') { throw "Python $version is too old: PI Planner needs 3.11 or newer ($Python)." }
# A service account cannot read another person's profile folder, so neither Python nor the app may live there.
if ($Python.StartsWith($profiles, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Python is installed for one person only ($Python). Install Python for all users (for example in C:\Program Files) and run this again, or pass -Python."
}
if ($app.StartsWith($profiles, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The app is in a personal folder ($app) that the service account cannot read. Copy the pi-planner folder to a shared place such as C:\Apps\pi-planner and run this script from there."
}

New-Item -ItemType Directory -Force -Path $DataFolder, (Join-Path $DataFolder 'backups'), (Join-Path $DataFolder 'logs') | Out-Null
$owners = Join-Path $DataFolder 'access-policy.json'
if (-not (Test-Path $owners)) { Copy-Item (Join-Path $app 'access-policy.json') $owners }
# The service account needs to change the database and write backups and logs, nothing more.
icacls $DataFolder /grant "${ServiceAccount}:(OI)(CI)M" | Out-Null
# ...and to read the app (Program Files and most shared folders already allow this).
icacls $app /grant "${ServiceAccount}:(OI)(CI)RX" | Out-Null

$arguments = @('server.py', '--public-url', $PublicUrl, '--host', $ListenHost, '--port', [string]$Port,
               '--backup-dir', (Join-Path $DataFolder 'backups'), '--log-dir', (Join-Path $DataFolder 'logs'))
if ($TlsCert) { $arguments += @('--tls-cert', $TlsCert, '--tls-key', $TlsKey) }

$env:PI_PLANNER_DB = Join-Path $DataFolder 'planner.sqlite3'
$env:PI_PLANNER_ACCESS_POLICY = $owners
if (-not (Test-Path -LiteralPath $env:PI_PLANNER_DB)) {
    if (-not $InitializeDatabase) {
        throw 'No database exists in the data folder. Migrate your existing data first, or use -InitializeDatabase for an intentional empty first installation.'
    }
    Push-Location $app
    try {
        & $Python @arguments --upgrade-only --allow-new-database
        if ($LASTEXITCODE -ne 0) { throw 'Initial database setup failed. No startup task was installed.' }
    } finally { Pop-Location }
}

if (-not $SkipCheck) {
    Write-Host 'Checking whether PI Planner is ready to run here...'
    $env:PI_PLANNER_DB = Join-Path $DataFolder 'planner.sqlite3'
    $env:PI_PLANNER_ACCESS_POLICY = $owners
    Push-Location $app
    try { & $Python @arguments --check-offline; $checked = $LASTEXITCODE } finally { Pop-Location }
    if ($checked -ne 0) {
        throw 'The readiness check found something to fix (FAIL lines above). Fix it and run this again, or add -SkipCheck to install anyway.'
    }
}

@{ PublicUrl = $PublicUrl; Host = $ListenHost; Port = $Port; DataFolder = $DataFolder; Python = $Python;
   TlsCert = $TlsCert; TlsKey = $TlsKey } | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $here 'server-settings.json')

$runner = Join-Path $here 'run-pi-planner.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$runner`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $ServiceAccount -LogonType ServiceAccount -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

if ($ListenHost -ne '127.0.0.1') {
    New-NetFirewallRule -DisplayName $TaskName -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -ErrorAction SilentlyContinue | Out-Null
}
Write-Host "PI Planner is installed as the scheduled task '$TaskName' and starts with Windows."
Write-Host "Check it once the proxy is set up: in $app run the same server.py options with --check, or Invoke-RestMethod $PublicUrl/api/health"
Write-Host "Data, backups and logs: $DataFolder"
