[CmdletBinding()]
param()

# Boots the whole bridge stack idempotently: Tailscale Funnel, gateway, worker.
# Designed for the user's Startup folder (runs hidden at logon).

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$logs = Join-Path $root 'config\logs'
[void][IO.Directory]::CreateDirectory($logs)
$log = Join-Path $logs 'start-all.log'
$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
Add-Content -LiteralPath $log -Value "[$stamp] start-all begin"

# 1) Tailscale Funnel (idempotent)
$ts = 'C:\Program Files\Tailscale\tailscale.exe'
if (Test-Path -LiteralPath $ts) {
    $funnel = & $ts funnel status 2>&1 | Out-String
    if ($funnel -notmatch 'Funnel on') {
        & $ts funnel --bg 18746 2>&1 | Out-Null
        Add-Content -LiteralPath $log -Value "[$stamp] funnel enabled"
    } else {
        Add-Content -LiteralPath $log -Value "[$stamp] funnel already on"
    }
} else {
    Add-Content -LiteralPath $log -Value "[$stamp] tailscale.exe missing"
}

# 2) Gateway on 127.0.0.1:18746
$tcp = Test-NetConnection -ComputerName '127.0.0.1' -Port 18746 -WarningAction SilentlyContinue
if (-not $tcp.TcpTestSucceeded) {
    $bat = Join-Path $root 'windows\start-gateway.cmd'
    $vbs = Join-Path $root 'windows\run-hidden.vbs'
    if (Test-Path -LiteralPath $vbs) {
        & "$env:SystemRoot\System32\wscript.exe" $vbs ('cmd /c "' + $bat + '"')
    } else {
        [System.Diagnostics.Process]::Start($env:ComSpec, '/c "' + $bat + '"') | Out-Null
    }
    Add-Content -LiteralPath $log -Value "[$stamp] gateway started"
    Start-Sleep -Seconds 3
} else {
    Add-Content -LiteralPath $log -Value "[$stamp] gateway already listening"
}

# 3) Worker (ELECTRON_RUN_AS_NODE, no DSH GUI needed)
$w = Get-CimInstance Win32_Process | Where-Object {
    $_.Name -eq 'DSH NEXT.exe' -and $_.CommandLine -match 'windows[\\/]worker\.mjs' -and $_.CommandLine -notmatch 'runner\.js'
} | Select-Object -First 1
if (-not $w) {
    & (Join-Path $root 'windows\Start-Worker-Clean.ps1') `
        -SettingsPath (Join-Path $root 'config\worker.settings.json') `
        -LogDirectory $logs | Out-Null
    Add-Content -LiteralPath $log -Value "[$stamp] worker started"
} else {
    Add-Content -LiteralPath $log -Value "[$stamp] worker already running pid $($w.ProcessId)"
}

Add-Content -LiteralPath $log -Value "[$stamp] start-all done"
