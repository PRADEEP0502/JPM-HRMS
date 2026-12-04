# SERVER PC, once: turn on automatic updates from GitHub (checked every 15 minutes).
# Run in PowerShell opened with "Run as administrator", from the downloaded code's office-server folder:
#   powershell -ExecutionPolicy Bypass -File .\install-auto-update-admin.ps1
# To turn it off later:  Unregister-ScheduledTask -TaskName 'JPM HRMS PY Auto Update' -Confirm:$false
$ErrorActionPreference = 'Stop'
$Root = 'C:\JPM-HRMS-PY'
$Task = 'JPM HRMS PY Auto Update'

function Write-Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text)   { Write-Host "   OK  $Text" -ForegroundColor Green }
function Write-Bad([string]$Text)  { Write-Host "   !!  $Text" -ForegroundColor Red }

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Bad 'Please run this in PowerShell opened with "Run as administrator".'; exit 1
}
if (-not (Get-ScheduledTask -TaskName 'JPM HRMS PY' -ErrorAction SilentlyContinue)) {
    Write-Bad "JPM HRMS is not installed on this PC yet (no 'JPM HRMS PY' task). Install it first."; exit 1
}

Write-Step "1. Copy the auto-update script to $Root"
Copy-Item -Path (Join-Path $PSScriptRoot 'auto-update.ps1') -Destination $Root -Force
Write-Ok "$Root\auto-update.ps1"

Write-Step "2. Create the '$Task' task (every 15 minutes, as SYSTEM)"
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $Root `
    -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$Root\auto-update.ps1`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 1) -StartWhenAvailable `
    -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $Task -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'Checks GitHub every 15 minutes and installs a new JPM HRMS version when there is one.' -Force | Out-Null
Write-Ok 'Task created'

Write-Step '3. First check now'
Start-ScheduledTask -TaskName $Task
Write-Ok "Started. Progress is written to $Root\logs\auto-update.log"
Write-Host ''
Write-Host 'Done. From now on a new version on GitHub goes live by itself within about 15 minutes.' -ForegroundColor Green
