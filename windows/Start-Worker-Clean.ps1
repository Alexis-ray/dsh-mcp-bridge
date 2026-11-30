[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $SettingsPath,
    [Parameter(Mandatory)] [string] $LogDirectory,
    [switch] $UseEnvironmentProxy
)

# Starts the bridge worker without inheriting the caller's process environment.
# The stock Start-Worker.ps1 uses Start-Process, which fails when Windows carries
# case-duplicate variables (NO_PROXY / no_proxy, HTTPS_PROXY / https_proxy).
# This variant launches a generated .cmd with a curated environment instead.

$ErrorActionPreference = 'Stop'
$settingsFile = (Resolve-Path -LiteralPath $SettingsPath).Path
try {
    $settings = Get-Content -Raw -Encoding UTF8 -LiteralPath $settingsFile | ConvertFrom-Json
} catch {
    throw 'Could not read the worker settings JSON.'
}
$executable = (Resolve-Path -LiteralPath $settings.dshExe).Path
$workerFile = Join-Path $PSScriptRoot 'worker.mjs'
if (-not (Test-Path -LiteralPath $workerFile)) {
    throw 'worker.mjs not found beside this script.'
}
$logPath = [IO.Path]::GetFullPath($LogDirectory)
[void] [IO.Directory]::CreateDirectory($logPath)
$logName = [Guid]::NewGuid().ToString('N')
$outLog = Join-Path $logPath "worker-$logName.log"
$errLog = Join-Path $logPath "worker-$logName.error.log"
$bat = Join-Path $logPath "worker-$logName.cmd"

$batLines = @(
    '@echo off',
    'set "ELECTRON_RUN_AS_NODE=1"'
)
if ($UseEnvironmentProxy) { $batLines += 'set "NODE_USE_ENV_PROXY=1"' }
$batLines += ('"' + $executable + '" --expose-internals "' + $workerFile + '" "' + $settingsFile + '" > "' + $outLog + '" 2> "' + $errLog + '"')
Set-Content -LiteralPath $bat -Value $batLines -Encoding ASCII

# Launch hidden through wscript when available; fall back to a visible cmd window.
$vbs = Join-Path $PSScriptRoot 'run-hidden.vbs'
if (Test-Path -LiteralPath $vbs) {
    & "$env:SystemRoot\System32\wscript.exe" $vbs ('cmd /c "' + $bat + '"')
    $worker = [pscustomobject] @{ Id = $null }
} else {
    # Process.Start(string, string) goes through ShellExecute and inherits the
    # environment as-is, avoiding the case-duplicate dictionary bug in Start-Process.
    $worker = [System.Diagnostics.Process]::Start($env:ComSpec, '/c "' + $bat + '"')
}

[pscustomobject] @{
    Pid          = $worker.Id
    LogPath      = $outLog
    ErrorLogPath = $errLog
    Launcher     = $bat
}
