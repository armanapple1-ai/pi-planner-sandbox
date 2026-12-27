<# Leave maintenance after offline verification. Run elevated. #>
param([string]$TaskName = 'PI Planner')
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$settings = Get-Content -Raw -LiteralPath (Join-Path $here 'server-settings.json') | ConvertFrom-Json
$failure = Join-Path $settings.DataFolder 'planner.sqlite3.upgrade-failed.json'
if (Test-Path -LiteralPath $failure) {
    throw "An upgrade failure is recorded at $failure. Investigate and run the offline upgrade with --retry-upgrade before reopening."
}
Remove-Item -LiteralPath (Join-Path $settings.DataFolder 'maintenance') -Force -ErrorAction SilentlyContinue
Enable-ScheduledTask -TaskName $TaskName | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "PI Planner startup enabled. Verify $($settings.PublicUrl)/api/health and a sign-in before inviting users."
