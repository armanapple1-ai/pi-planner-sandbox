<# Enter maintenance, disable startup/restarts, stop the runner AND its recorded Python child.
Run elevated. Never kills unrelated Python processes. Data is preserved.
#>
param([string]$TaskName = 'PI Planner')
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$settings = Get-Content -Raw -LiteralPath (Join-Path $here 'server-settings.json') | ConvertFrom-Json
$runtimePath = Join-Path $settings.DataFolder 'server-process.json'
New-Item -ItemType File -Force -Path (Join-Path $settings.DataFolder 'maintenance') | Out-Null
Disable-ScheduledTask -TaskName $TaskName | Out-Null
Stop-ScheduledTask -TaskName $TaskName
if (-not (Test-Path -LiteralPath $runtimePath)) {
    throw 'No recorded Python process. For an older installation, manually stop its exact Python server process and confirm no instance remains before upgrading. Startup is disabled.'
}
$runtime = Get-Content -Raw -LiteralPath $runtimePath | ConvertFrom-Json
$process = Get-Process -Id $runtime.ServerPid -ErrorAction SilentlyContinue
if ($process) {
    if ($process.StartTime.ToUniversalTime().ToString('o') -ne $runtime.ServerStartedUtc -or
        $process.Path -ne $settings.Python) {
        throw 'Recorded PID now belongs to a different process. No process was killed. Investigate manually.'
    }
    Stop-Process -Id $process.Id -Force
    $process.WaitForExit()
}
Write-Host 'PI Planner is stopped and startup is disabled. New requests cannot reach it. In-flight Jira actions may have completed externally; reconcile them before retrying.'
