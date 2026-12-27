<# Start this PC's existing planner database over locally certified HTTPS.
   Machine-specific settings and the private key stay outside the application.
   -Check runs local readiness only and does not start or stop the server.
#>
param([switch]$Check, [switch]$Stop)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'local-hosting-paths.ps1')
$settings = Read-LocalHostingSettings
$runtime = $settings.Runtime
$appFolder = (Get-LocalHostingLocation).AppFolder
if ($Check -and $Stop) { throw 'Choose Check or Stop.' }
if ($Stop) {
    $listeners = @(Get-NetTCPConnection -State Listen -LocalAddress $settings.Address -LocalPort $settings.Port -ErrorAction SilentlyContinue)
    if (-not $listeners) { Write-Host 'The shared server is already stopped.'; exit 0 }
    foreach ($listener in $listeners) {
        $serverProcess = Get-Process -Id $listener.OwningProcess -ErrorAction Stop
        $details = Get-CimInstance Win32_Process -Filter "ProcessId=$($serverProcess.Id)"
        if ($serverProcess.Path -ne $settings.Python -or
            $details.CommandLine -notlike '*server.py*' -or
            (-not $details.CommandLine.Contains($settings.Certificate) -and
             -not $details.CommandLine.Contains($settings.OriginalCertificate))) {
            throw 'Another program owns this port. No process was stopped.'
        }
        Stop-Process -InputObject $serverProcess -ErrorAction Stop
        $serverProcess.WaitForExit()
    }
    Write-Host 'Shared PI Planner stopped. Saved data is retained.'
    exit 0
}
if (-not (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -eq $settings.Address })) {
    throw 'This PC no longer has the configured network address. The certificate and address need updating; see INTERNAL-HOSTING.txt.'
}
foreach ($file in @($settings.Certificate, $settings.PrivateKey, (Join-Path $appFolder 'planner.sqlite3'))) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Required file is missing: $file" }
}
if (-not (Test-Path -LiteralPath $settings.Python -PathType Leaf)) { throw 'The configured Python installation is missing.' }
if (-not $Check) {
    $listeners = @(Get-NetTCPConnection -State Listen -LocalAddress $settings.Address -LocalPort $settings.Port -ErrorAction SilentlyContinue)
    if ($listeners) {
        $existing = Get-CimInstance Win32_Process -Filter "ProcessId=$($listeners[0].OwningProcess)"
        if ($existing.ExecutablePath -eq $settings.Python -and $existing.CommandLine -like '*server.py*' -and
            $existing.CommandLine.Contains($settings.Url) -and
            ($existing.CommandLine.Contains($settings.Certificate) -or $existing.CommandLine.Contains($settings.OriginalCertificate))) {
            Write-Host "Shared PI Planner is already running: $($settings.Url)"
            exit 0
        }
        throw 'Another program is using the configured port. No process was stopped.'
    }
}
$env:PI_PLANNER_DB = Join-Path $appFolder 'planner.sqlite3'
$env:PI_PLANNER_ACCESS_POLICY = Join-Path $appFolder 'access-policy.json'
$env:PYTHONUNBUFFERED = '1'
$env:PYTHONIOENCODING = 'utf-8'
$serverArguments = @('-B', '-u', 'server.py', '--edition', 'sandbox', '--public-url', $settings.Url,
    '--host', $settings.Address, '--port', [string]$settings.Port,
    '--tls-cert', $settings.Certificate, '--tls-key', $settings.PrivateKey,
    '--backup-dir', (Join-Path $runtime 'backups'), '--log-dir', (Join-Path $runtime 'logs'))
if ($Check) { $serverArguments += '--check-offline' }
Write-Host "Colleagues' address: $($settings.Url)"
if (-not $Check) {
    Write-Host 'Stop the desktop planner before starting this shared server. Existing data is retained.'
    Write-Host 'Keep this window open and the PC awake. Press Ctrl+C to stop.'
}
Push-Location -LiteralPath $appFolder
try {
    & $settings.Python @serverArguments
    $serverExitCode = $LASTEXITCODE
} finally { Pop-Location }
exit $serverExitCode
