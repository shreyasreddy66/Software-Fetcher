# Registers a Windows Scheduled Task that runs the software fetcher once a day.
# This is the true "cron job" equivalent on Windows: it fires daily even when
# no daemon process is running.
#
# Usage (run in PowerShell):
#   .\scripts\register-task.ps1                # default 9:00 AM daily
#   .\scripts\register-task.ps1 -Time "07:30"  # custom time
#
# To remove the task later:
#   Unregister-ScheduledTask -TaskName "SoftwareFetcherDaily" -Confirm:$false

param(
    [string]$Time = "09:00",
    [string]$TaskName = "SoftwareFetcherDaily"
)

$ErrorActionPreference = "Stop"

# Resolve project paths relative to this script.
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectDir = Split-Path -Parent $scriptDir
$entryPoint = Join-Path $projectDir "src\index.js"

# Locate node.exe.
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
    Write-Error "Could not find 'node' on PATH. Install Node.js or add it to PATH."
    exit 1
}

Write-Host "Project dir : $projectDir"
Write-Host "Entry point : $entryPoint"
Write-Host "Node        : $node"
Write-Host "Daily time  : $Time"

# The action: run a single fetch cycle (--once), then exit.
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$entryPoint`" --once" -WorkingDirectory $projectDir

# Daily trigger at the requested time.
$trigger = New-ScheduledTaskTrigger -Daily -At $Time

# Run whether or not the user is logged on is optional; here we run on logon-session.
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

# Register (replace if it already exists).
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Write-Host "Task '$TaskName' already exists. Replacing..."
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description "Fetches latest stable software releases daily and saves installers to the download folder." | Out-Null

Write-Host ""
Write-Host "Registered scheduled task '$TaskName' to run daily at $Time."
Write-Host "You can view/edit it in Task Scheduler, or run it now with:"
Write-Host "  Start-ScheduledTask -TaskName $TaskName"
