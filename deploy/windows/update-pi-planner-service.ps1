<# Upgrade from a trusted, separately extracted version folder. Run elevated from
the CURRENT deployment. Leaves the server in maintenance for an operator smoke test.
Never copies a package database over live data, restores data, or writes to Jira.
#>
param(
    [Parameter(Mandatory = $true)][string]$NewFolder,
    [string]$TaskName = 'PI Planner',
    [switch]$RetryUpgrade
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$settingsPath = Join-Path $here 'server-settings.json'
$settings = Get-Content -Raw -LiteralPath $settingsPath | ConvertFrom-Json
$candidate = (Resolve-Path -LiteralPath $NewFolder).Path
$oldRoot = (Resolve-Path -LiteralPath (Join-Path $here '..\..')).Path
$dataRoot = (Resolve-Path -LiteralPath $settings.DataFolder).Path
if ($candidate -eq $oldRoot -or $candidate.StartsWith($dataRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $candidate -eq $dataRoot -or $dataRoot.StartsWith($candidate + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Extract the new version into its own folder, separate from the current application and data.'
}
$profiles = Join-Path $env:SystemDrive 'Users'
if ($candidate.StartsWith($profiles + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The service cannot use an application inside a personal Windows profile. Use C:\Apps.'
}
foreach ($relative in @('app\server.py','app\database_upgrades.py','app\release.json','app\web\planner.html',
                         'deploy\windows\run-pi-planner.ps1','deploy\windows\start-pi-planner-service.ps1')) {
    if (-not (Test-Path -LiteralPath (Join-Path $candidate $relative))) { throw "Incomplete new application: $relative" }
}
$privateFiles = Get-ChildItem -LiteralPath (Join-Path $candidate 'app') -File -Recurse |
    Where-Object { $_.Name -like '*.sqlite3*' -or $_.Name -like '*.secret' -or
                   $_.Name -eq 'ai-providers.local.json' -or $_.Name -like '*.pem' -or
                   $_.Name -like '*.key' -or $_.Name -like '*.bak' }
if ($privateFiles -or (Test-Path -LiteralPath (Join-Path $candidate 'app\community-files'))) {
    throw 'The update contains a database, attachments or private configuration/key files. Use an application-only package; do not ship development data or credentials.'
}
if (-not (Test-Path -LiteralPath (Join-Path $dataRoot 'planner.sqlite3'))) {
    throw 'Live database is missing. Check the data folder before upgrading.'
}
# A whole version folder is retained for rollback; configuration is copied, never replaced by package defaults.
$newDeploy = Join-Path $candidate 'deploy\windows'
$newSettings = Join-Path $newDeploy 'server-settings.json'
if (Test-Path -LiteralPath $newSettings) {
    if (-not $RetryUpgrade -or (Get-FileHash -LiteralPath $newSettings).Hash -ne (Get-FileHash -LiteralPath $settingsPath).Hash) {
        throw 'New folder already has service settings. Use a fresh extraction, or -RetryUpgrade only after investigating a failed attempt with identical settings.'
    }
}
& (Join-Path $here 'stop-pi-planner-service.ps1') -TaskName $TaskName
Copy-Item -LiteralPath $settingsPath -Destination $newSettings
icacls $candidate /grant "$((Get-ScheduledTask -TaskName $TaskName).Principal.UserId):(OI)(CI)RX" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not grant the service account read access to the new application.' }
$oldDbEnv = $env:PI_PLANNER_DB
$oldPolicyEnv = $env:PI_PLANNER_ACCESS_POLICY
$env:PI_PLANNER_DB = Join-Path $dataRoot 'planner.sqlite3'
$env:PI_PLANNER_ACCESS_POLICY = Join-Path $dataRoot 'access-policy.json'
Push-Location (Join-Path $candidate 'app')
try {
    $upgradeArgs = @('server.py','--upgrade-only','--public-url',$settings.PublicUrl,
                     '--backup-dir',(Join-Path $dataRoot 'backups'))
    if ($RetryUpgrade) { $upgradeArgs += '--retry-upgrade' }
    & $settings.Python @upgradeArgs
    if ($LASTEXITCODE -ne 0) { throw 'Offline upgrade failed. Server remains stopped. Inspect recovery/logs; no automatic rollback or restart.' }
    $checkArgs = @('server.py','--check-offline','--public-url',$settings.PublicUrl,
                  '--host',$settings.Host,'--port',[string]$settings.Port,
                  '--backup-dir',(Join-Path $dataRoot 'backups'),'--log-dir',(Join-Path $dataRoot 'logs'))
    if ($settings.TlsCert) { $checkArgs += @('--tls-cert',$settings.TlsCert,'--tls-key',$settings.TlsKey) }
    & $settings.Python @checkArgs
    if ($LASTEXITCODE -ne 0) { throw 'Local readiness failed after migration. Server remains stopped; fix the reported problems before reopening.' }
} finally {
    Pop-Location
    $env:PI_PLANNER_DB = $oldDbEnv
    $env:PI_PLANNER_ACCESS_POLICY = $oldPolicyEnv
}
$runner = Join-Path $newDeploy 'run-pi-planner.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$runner`""
Set-ScheduledTask -TaskName $TaskName -Action $action | Out-Null
Write-Host "Offline upgrade passed. Server stays in maintenance. Keep $oldRoot for recovery."
Write-Host "After review, run $newDeploy\start-pi-planner-service.ps1 -TaskName '$TaskName', then verify health/sign-in/saved data before sharing access."
