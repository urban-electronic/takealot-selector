# Install a Windows scheduled task that syncs the Takealot seller portal token
# from the local browser (Chrome/Edge/Brave) to the backend every 30 minutes.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/install-portal-token-sync.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/install-portal-token-sync.ps1 -OpenBrowser
#   powershell -ExecutionPolicy Bypass -File scripts/install-portal-token-sync.ps1 -ApiKey <key>
#   powershell -ExecutionPolicy Bypass -File scripts/install-portal-token-sync.ps1 -Uninstall
param(
    [switch]$Uninstall,
    [switch]$OpenBrowser,
    [string]$Python = "",
    [string]$ApiKey = ""
)
$ErrorActionPreference = "Stop"
$TaskName = "ZentyPortalTokenSync"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$SyncScript = Join-Path $ScriptDir "portal-token-sync.py"

if ($Uninstall) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Removed $TaskName"
    exit 0
}

if (-not $Python) {
    $candidates = @(
        "$env:LOCALAPPDATA\Programs\Python\Python313\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe"
    )
    foreach ($c in $candidates) { if (Test-Path $c) { $Python = $c; break } }
}
if (-not $Python) {
    $cmd = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($cmd) { $Python = $cmd.Source }
}
if (-not $Python) { throw "python.exe not found; pass -Python <path>" }

$ConfigDir = Join-Path $env:USERPROFILE ".zenty"
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
$Config = Join-Path $ConfigDir "portal-token-sync.json"
if (-not (Test-Path $Config)) {
    if (-not $ApiKey) { $ApiKey = Read-Host "API Key (leave empty to skip)" }
    if ($ApiKey) { & $Python $SyncScript --save-key $ApiKey }
}

if ($OpenBrowser) {
    $cfg = @{}
    if (Test-Path $Config) {
        $raw = Get-Content $Config -Raw
        if ($raw.Trim()) {
            $obj = $raw | ConvertFrom-Json
            foreach ($p in $obj.PSObject.Properties) { $cfg[$p.Name] = $p.Value }
        }
    }
    $cfg["auto_open_browser"] = $true
    $cfg | ConvertTo-Json -Depth 5 | Set-Content -Path $Config -Encoding utf8
    Write-Host "Enabled auto browser refresh (auto_open_browser = true)"
}

# Copy the sync script next to the config so the task does not depend on the
# repo staying at its current path.
$Installed = Join-Path $ConfigDir "portal-token-sync.py"
Copy-Item $SyncScript $Installed -Force

$Action = New-ScheduledTaskAction -Execute $Python -Argument "`"$Installed`""
$Trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 30)
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings `
    -Description "Sync Takealot seller portal token from local browser to backend every 30 min" -Force | Out-Null
Write-Host "Installed $TaskName (every 30 minutes)"
& $Python $Installed
