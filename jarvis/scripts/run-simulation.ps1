[CmdletBinding()]
param(
    [string]$DataDir = "",
    [int]$Port = 0,
    [switch]$Headless
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot
$env:PYTHONPATH = "src;."

if ([string]::IsNullOrWhiteSpace($DataDir)) {
    $DataDir = Join-Path $env:LOCALAPPDATA "Jarvis-Sim"
}

Write-Host "=== Starting Jarvis (Full Simulation Mode) ===" -ForegroundColor Cyan
Write-Host "Data Dir: $DataDir"
Write-Host "Samples:  $(Join-Path $RepoRoot 'samples')"
Write-Host ""

# Launch in simulation mode; print the authenticated dashboard URL cleanly.
$launcherPy = @'
import json
import os
from pathlib import Path
import sys
import threading

from jarvis import APP_NAME, __version__ as APP_VERSION
from jarvis.app import JarvisHost
from jarvis.ui.desktop_window import DesktopWindowLauncher
from jarvis.ui.tray import SystemTrayHost

data_dir = Path(sys.argv[1])
port = int(sys.argv[2])
headless = sys.argv[3].lower() == "true"

stop_event = threading.Event()
host = JarvisHost(
    data_dir,
    mode="simulation",
    enable_ipc=True,
    enable_http=True,
    http_port=port,
    start_scheduler=True,
    start_hermes_async=False,
)
launcher = DesktopWindowLauncher(
    data_dir / "ui_profile",
    headless=headless,
    http_server=host.http_server,
)
tray = SystemTrayHost(
    on_open=lambda: launcher.open(host.create_launch_url()),
    on_quick_instruction=lambda: launcher.open(host.create_launch_url("quick-capture")),
    on_pause=host.pause_automation,
    on_resume=host.resume_automation,
    on_pending_approvals=lambda: launcher.open(host.create_launch_url("approvals")),
    on_run_diagnostics=lambda: launcher.open(host.create_launch_url("diagnostics")),
    on_exit=stop_event.set,
    pending_approvals_count=lambda: len(host.approvals.list_approvals(status="pending")),
    is_automation_paused=host.is_automation_paused,
    tooltip=f"{APP_NAME} (simulation)",
    headless=headless,
)
host.set_desktop_notifier(tray.notify_payload)
host.start()
tray.start()
try:
    sim_msgs = len(host.adapter_registry.outlook.list_messages())
    sim_jira = len(host.adapter_registry.jira.search_jql(""))
    print(f"Authenticated Dashboard URL: {host.dashboard_url}", flush=True)
    print(f"Named Pipe IPC:              {host.pipe_name or 'disabled'}", flush=True)
    print(f"Simulation Sample Loaded:    {sim_msgs} emails, {sim_jira} Jira issues", flush=True)
    print("Press Ctrl+C to stop Jarvis Simulation Mode.", flush=True)
    if not headless:
        launcher.open(host.create_launch_url())
    while not stop_event.is_set():
        stop_event.wait(timeout=0.5)
except KeyboardInterrupt:
    pass
finally:
    tray.stop()
    host.stop()
'@

$headlessArg = if ($Headless) { "true" } else { "false" }
$launcherPy | & py - $DataDir $Port.ToString() $headlessArg
exit $LASTEXITCODE
