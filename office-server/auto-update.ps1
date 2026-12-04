# SERVER PC: automatic update. The "JPM HRMS PY Auto Update" task runs this every 15 minutes (as SYSTEM).
# It asks GitHub for the newest version; only when there is a new one does it download it, build it and
# install it with get-from-github.ps1 (which keeps the running app if the build fails, and update.ps1
# goes back to the previous version if the new one does not start).
# Everything it does is written to C:\JPM-HRMS-PY\logs\auto-update.log.
$ErrorActionPreference = 'Stop'
$Root      = 'C:\JPM-HRMS-PY'
$Repo      = 'PRADEEP0502/JPM-HRMS'
$Work      = 'C:\JPM-HRMS-PY-src'                     # the downloaded code is unpacked here (replaced each time)
$Installed = Join-Path $Root 'installed-version.txt'   # GitHub version now running
$Failed    = Join-Path $Root 'failed-version.txt'      # a version that did not install (not retried)
$Log       = Join-Path $Root 'logs\auto-update.log'
New-Item -ItemType Directory -Path (Split-Path $Log) -Force | Out-Null

function Write-Log([string]$Text) {
    Add-Content -Path $Log -Value ('{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Text) -Encoding UTF8
}
function Read-Text([string]$Path) { if (Test-Path $Path) { (Get-Content $Path -Raw).Trim() } else { '' } }

# Only one update at a time (a slow build could still be running when the next check starts).
$mutex = New-Object System.Threading.Mutex($false, 'Global\JpmHrmsAutoUpdate')
if (-not $mutex.WaitOne(0)) { exit 0 }
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    try {
        $latest = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/commits/main" -TimeoutSec 30 `
            -Headers @{ 'User-Agent' = 'jpm-hrms-auto-update'; 'Accept' = 'application/vnd.github+json' }
    } catch {
        exit 0   # no internet or GitHub busy: just try again at the next check
    }
    $sha = [string]$latest.sha
    if (-not $sha) { exit 0 }
    if ($sha -eq (Read-Text $Installed)) { exit 0 }   # already up to date
    if ($sha -eq (Read-Text $Failed)) { exit 0 }      # this version failed before; wait for a newer one

    $message = ([string]$latest.commit.message -split "`n")[0]
    Write-Log "New version $($sha.Substring(0, 7)) found: $message"

    if (Test-Path $Work) { Remove-Item -Path $Work -Recurse -Force }
    New-Item -ItemType Directory -Path $Work | Out-Null
    $zip = Join-Path $Work 'code.zip'
    Invoke-WebRequest -Uri "https://github.com/$Repo/archive/$sha.zip" -OutFile $zip -UseBasicParsing -TimeoutSec 300
    Expand-Archive -Path $zip -DestinationPath $Work -Force
    $script = Get-ChildItem -Path $Work -Directory | ForEach-Object { Join-Path $_.FullName 'office-server\get-from-github.ps1' } |
        Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $script) { throw 'get-from-github.ps1 not found in the download.' }

    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script 2>&1 |
            ForEach-Object { "    $_" } | Out-File -FilePath $Log -Append -Encoding UTF8
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old }

    if ($code -eq 0) {
        Set-Content -Path $Installed -Value $sha -Encoding ASCII
        if (Test-Path $Failed) { Remove-Item $Failed -Force }
        Write-Log "Installed $($sha.Substring(0, 7)). The app is running the new version."
    } else {
        Set-Content -Path $Failed -Value $sha -Encoding ASCII
        Write-Log "Install of $($sha.Substring(0, 7)) FAILED (exit $code). The previous version is still running."
    }
} catch {
    Write-Log "Auto update error: $($_.Exception.Message)"
} finally {
    $mutex.ReleaseMutex()
}
