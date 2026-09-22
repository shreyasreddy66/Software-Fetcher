# Registers a Windows Scheduled Task that runs the software fetcher once a day.
# This is the true "cron job" equivalent on Windows: it fires daily even when
# no daemon process is running.
#
# The task runs `node src/index.js --once` in the project directory. Email and
# Nexus settings are read from the project's .env file (loaded automatically at
# startup), so the task sends the run-summary email without any environment
# variables being exported in a shell. Copy .env.example to .env and fill it in
# before (or after) registering the task.
#
# Usage (run in PowerShell, from anywhere — the script self-locates):
#   .\packages\fetcher\scripts\register-task.ps1                # default 9:00 AM daily
#   .\packages\fetcher\scripts\register-task.ps1 -Time "07:30"  # custom time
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

# Nudge about email configuration so the daily run actually emails.
$envFile = Join-Path $projectDir ".env"
if (Test-Path $envFile) {
    Write-Host ""
    Write-Host "Found .env - the task will use its SMTP/Nexus settings automatically."
} else {
    Write-Host ""
    Write-Host "NOTE: no .env file found. To have the daily run EMAIL its summary,"
    Write-Host "copy .env.example to .env and fill in the SMTP settings:"
    Write-Host "  Copy-Item .env.example .env"
}
