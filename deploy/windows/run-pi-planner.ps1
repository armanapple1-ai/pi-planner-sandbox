<#
Keeps PI Planner running on a shared Windows server: starts it, and starts it again if it stops.
install-pi-planner-service.ps1 runs this at startup. Everything goes to the logs folder in the data folder:
the request log (one file a day, kept 30 days, written by PI Planner itself), and per start what PI Planner
prints (readiness, backups, protection events) and any errors.

Options are read from server-settings.json next to this script, written by the installer.
#>
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$settings = Get-Content -Raw -Path (Join-Path $here 'server-settings.json') | ConvertFrom-Json
$app = Resolve-Path (Join-Path $here '..\..\app')
$logs = Join-Path $settings.DataFolder 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null

$arguments = @('server.py', '--public-url', $settings.PublicUrl, '--host', $settings.Host, '--port', [string]$settings.Port,
               '--backup-dir', (Join-Path $settings.DataFolder 'backups'), '--log-dir', $logs)
if ($settings.TlsCert) { $arguments += @('--tls-cert', $settings.TlsCert, '--tls-key', $settings.TlsKey) }
$env:PI_PLANNER_DB = Join-Path $settings.DataFolder 'planner.sqlite3'
$env:PI_PLANNER_ACCESS_POLICY = Join-Path $settings.DataFolder 'access-policy.json'
$env:PYTHONUNBUFFERED = '1'
$env:PYTHONIOENCODING = 'utf-8'

# Windows PowerShell does not quote arguments that contain spaces, such as C:\ProgramData\PI Planner.
$quoted = ($arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '

while ($true) {
    if (Test-Path -LiteralPath (Join-Path $settings.DataFolder 'maintenance')) {
        Write-Host 'PI Planner is in maintenance. Use start-pi-planner-service.ps1 after verification.'
        exit 0
    }
    # One pair of files per start: what PI Planner prints, and errors.
    $stamp = '{0:yyyyMMdd-HHmmss}' -f (Get-Date)
    $process = Start-Process -FilePath $settings.Python -ArgumentList $quoted -WorkingDirectory $app -NoNewWindow -PassThru `
        -RedirectStandardOutput (Join-Path $logs "pi-planner-$stamp.log") -RedirectStandardError (Join-Path $logs "pi-planner-$stamp.errors.log")
    # Keep the native handle before waiting: Windows PowerShell can otherwise lose ExitCode.
    $processHandle = $process.Handle
    try {
        @{ ServerPid = $process.Id; ServerStartedUtc = $process.StartTime.ToUniversalTime().ToString('o');
           Python = $settings.Python; App = [string]$app } | ConvertTo-Json |
            Set-Content -Encoding UTF8 -LiteralPath (Join-Path $settings.DataFolder 'server-process.json')
        $process.WaitForExit()
        $serverExitCode = $process.ExitCode
    } finally {
        if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
    }
    if ($serverExitCode -eq 78) {
        Add-Content -LiteralPath (Join-Path $logs "pi-planner-$stamp.errors.log") -Value 'Database/startup safety check failed. Automatic retries stopped; investigate before restarting.'
        # Exit successfully so Task Scheduler does not retry a deliberate safety stop.
        exit 0
    }
    Add-Content -Path (Join-Path $logs "pi-planner-$stamp.log") -Value ('{0:u} PI Planner stopped (exit code {1}). Restarting in 10 seconds.' -f (Get-Date), $serverExitCode)
    # Keep 30 days of these files (PI Planner prunes its own request logs).
    Get-ChildItem $logs -Filter 'pi-planner-*.log' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item
    Start-Sleep -Seconds 10
}
