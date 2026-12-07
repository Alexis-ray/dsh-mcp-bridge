[CmdletBinding()]
param([switch] $Force)

# Keeps the bridge stack alive. Checks the gateway port, the worker process and
# the worker heartbeat, then repairs only what is missing. Designed to run from a
# one-minute scheduled task: every repair is rate limited, so a permanently broken
# component cannot be restarted in a loop.
#
# `config\watchdog.off` disables it; delete that file or pass -Force to override.

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$configDir = Join-Path $root 'config'
$logDir = Join-Path $configDir 'logs'
$logFile = Join-Path $logDir 'watchdog.log'
$stateFile = Join-Path $configDir 'watchdog.state.json'
$offFile = Join-Path $configDir 'watchdog.off'
$settingsPath = Join-Path $configDir 'worker.settings.json'
$port = 18746
$cooldownSeconds = 300
$logRetentionDays = 7

[void][IO.Directory]::CreateDirectory($logDir)

function Write-WatchLog([string] $message) {
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $message
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
    Write-Output $line
}

function Get-Epoch {
    [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
}

function Get-GatewayPid {
    (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty OwningProcess)
}

function Get-WorkerProcesses {
    @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'worker\.mjs' -and $_.Name -eq 'DSH Desktop.exe' })
}

function Save-State {
    $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
}

if ((Test-Path -LiteralPath $offFile) -and -not $Force) { exit 0 }

# Keep the log bounded: rotate by keeping the tail instead of growing forever.
if ((Test-Path -LiteralPath $logFile) -and (Get-Item -LiteralPath $logFile).Length -gt 262144) {
    $tail = @(Get-Content -LiteralPath $logFile -Tail 400)
    Set-Content -LiteralPath $logFile -Value $tail -Encoding UTF8
}

# Old per-restart worker logs pile up one set per start; keep a week of them.
$cutoff = (Get-Date).AddDays(-$logRetentionDays)
Get-ChildItem -LiteralPath $logDir -Filter 'worker-*' -File -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt $cutoff } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }

$state = @{ gateway = 0; worker = 0; unhealthy = 0 }
if (Test-Path -LiteralPath $stateFile) {
    try {
        $loaded = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json
        foreach ($key in 'gateway', 'worker', 'unhealthy') {
            if ($null -ne $loaded.$key) { $state[$key] = [int]$loaded.$key }
        }
    } catch {
        # A corrupt state file only costs one cooldown window.
    }
}

$now = Get-Epoch
$gatewayPid = Get-GatewayPid

if (-not $gatewayPid) {
    if ((($now - [int]$state.gateway) -ge $cooldownSeconds) -or $Force) {
        Write-WatchLog "gateway: port $port is not listening, starting the stack"
        $state.gateway = $now
        Save-State
        & (Join-Path $PSScriptRoot 'start-all.ps1') | Out-Null
        Start-Sleep -Seconds 8
        $gatewayPid = Get-GatewayPid
        if ($gatewayPid) { Write-WatchLog "gateway: up again (pid $gatewayPid)" }
        else { Write-WatchLog 'gateway: still down after repair; will retry after the cooldown' }
    } else {
        Write-WatchLog 'gateway: down and inside the cooldown window, not retrying yet'
    }
}

if (-not $gatewayPid) { Save-State; exit 1 }

$health = $null
try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/healthz" -TimeoutSec 5
} catch {
    Write-WatchLog ("healthz: unreachable (" + $_.Exception.Message + ')')
}

if ($null -eq $health) { Save-State; exit 1 }

$workers = @(Get-WorkerProcesses)
$workerAlive = $workers.Count -gt 0
$heartbeatOk = ($health.worker -eq 'online') -or ([int]$health.running -gt 0)
$healthy = $workerAlive -and $heartbeatOk

Write-WatchLog ("health: status={0} worker={1} processes={2} running={3} queued={4} idle={5}s" -f `
        $health.status, $health.worker, $workers.Count, $health.running, $health.queued, $health.last_poll_seconds)

if ($healthy) {
    if ([int]$state.unhealthy -ne 0) {
        $state.unhealthy = 0
        Save-State
    }
    exit 0
}

if ($workers.Count -gt 1) {
    Write-WatchLog "worker: $($workers.Count) processes are running; leaving them alone but this is unexpected"
}

$reason = if (-not $workerAlive) { 'worker process is missing' } else { 'worker heartbeat is stale' }

if ($workerAlive) {
    # A stale heartbeat is ambiguous for a few seconds while a long tool call
    # settles, so require two consecutive unhealthy samples before acting.
    $state.unhealthy = [int]$state.unhealthy + 1
    Save-State
    if ([int]$state.unhealthy -lt 2) {
        Write-WatchLog "worker: $reason, one sample so far, waiting for the next check"
        exit 1
    }
}

if ((($now - [int]$state.worker) -lt $cooldownSeconds) -and -not $Force) {
    Write-WatchLog 'worker: unhealthy but inside the cooldown window, not restarting yet'
    exit 1
}

Write-WatchLog "worker: $reason, restarting"
$state.worker = $now
Save-State

foreach ($process in $workers) {
    try {
        Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop
        Write-WatchLog "  stopped worker pid $($process.ProcessId)"
    } catch {
        Write-WatchLog "  could not stop worker pid $($process.ProcessId): $($_.Exception.Message)"
    }
}

Start-Sleep -Seconds 2
& (Join-Path $PSScriptRoot 'Start-Worker-Clean.ps1') -SettingsPath $settingsPath -LogDirectory $logDir | Out-Null
Start-Sleep -Seconds 8

try {
    $after = Invoke-RestMethod -Uri "http://127.0.0.1:$port/healthz" -TimeoutSec 5
    Write-WatchLog ("  after restart: worker={0} running={1}" -f $after.worker, $after.running)
    if ($after.worker -eq 'online') {
        $state.unhealthy = 0
        Save-State
    }
} catch {
    Write-WatchLog '  after restart: healthz unreachable'
}

exit 0
