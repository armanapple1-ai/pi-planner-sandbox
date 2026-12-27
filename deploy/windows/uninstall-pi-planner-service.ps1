<# Stops PI Planner and removes its startup task. The data folder (database, backups, logs) is kept. #>
param([string]$TaskName = 'PI Planner')
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path $here 'stop-pi-planner-service.ps1') -TaskName $TaskName
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Remove-NetFirewallRule -DisplayName $TaskName -ErrorAction SilentlyContinue
Write-Host "PI Planner's startup task was removed. Its data folder was kept."
