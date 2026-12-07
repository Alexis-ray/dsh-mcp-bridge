[CmdletBinding()]
param([switch] $Uninstall)

# Registers (or removes) the one-minute watchdog task. Runs as the signed-in
# user, because the bridge needs that user's session: DSH Desktop, the workspace
# and the Tailscale identity all live there.

$ErrorActionPreference = 'Stop'
$taskName = 'DSH-MCP-Bridge Watchdog'
$scriptPath = Join-Path $PSScriptRoot 'watchdog.ps1'

if ($Uninstall) {
    & schtasks.exe /Delete /TN $taskName /F 2>&1 | Out-Null
    "removed scheduled task: $taskName"
    return
}

if (-not (Test-Path -LiteralPath $scriptPath)) {
    throw 'watchdog.ps1 not found beside this script'
}

$action = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $scriptPath + '"'
& schtasks.exe /Create /TN $taskName /TR $action /SC MINUTE /MO 1 /F 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "schtasks failed with exit code $LASTEXITCODE"
}

$query = (& schtasks.exe /Query /TN $taskName /FO LIST 2>&1) -join "`n"
if ($query -notmatch [regex]::Escape($taskName)) {
    throw 'the task was created but cannot be queried'
}

"registered scheduled task: $taskName (every 1 minute)"
$query
