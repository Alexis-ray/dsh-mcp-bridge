[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $SettingsPath,
    [Parameter(Mandatory)] [string] $LogDirectory,
    [switch] $Foreground,
    [switch] $UseEnvironmentProxy
)

$ErrorActionPreference = 'Stop'
$settingsFile = (Resolve-Path -LiteralPath $SettingsPath).Path
try {
    $settings = Get-Content -Raw -Encoding UTF8 -LiteralPath $settingsFile | ConvertFrom-Json
} catch {
    throw 'Could not read the worker settings JSON.'
}
$executable = (Resolve-Path -LiteralPath $settings.dshExe).Path
$workerFile = Join-Path $PSScriptRoot 'worker.mjs'
$logPath = [IO.Path]::GetFullPath($LogDirectory)
[void] [IO.Directory]::CreateDirectory($logPath)
$logName = [Guid]::NewGuid().ToString('N')
$outLog = Join-Path $logPath "worker-$logName.log"
$errLog = Join-Path $logPath "worker-$logName.error.log"
$priorRunAsNode = $env:ELECTRON_RUN_AS_NODE
$priorProxyMode = $env:NODE_USE_ENV_PROXY

try {
    $env:ELECTRON_RUN_AS_NODE = '1'
    if ($UseEnvironmentProxy) {
        $env:NODE_USE_ENV_PROXY = '1'
    }
    $launch = @{
        FilePath = $executable
        ArgumentList = @('--expose-internals', ('"{0}"' -f $workerFile), ('"{0}"' -f $settingsFile))
        WindowStyle = 'Hidden'
        RedirectStandardOutput = $outLog
        RedirectStandardError = $errLog
        PassThru = $true
        Wait = $Foreground.IsPresent
    }
    $worker = Start-Process @launch
} finally {
    $env:ELECTRON_RUN_AS_NODE = $priorRunAsNode
    $env:NODE_USE_ENV_PROXY = $priorProxyMode
}

[pscustomobject] @{ Pid = $worker.Id; LogPath = $outLog; ErrorLogPath = $errLog }
if ($Foreground -and $worker.ExitCode -ne 0) {
    throw "DSH MCP worker exited with code $($worker.ExitCode). See $errLog."
}
