<#
.SYNOPSIS
  轮换网关与 worker 之间的静态令牌,并重新拉起栈。

.DESCRIPTION
  gateway.settings.json 里的 mcpToken / bridgeToken 长期不变等于长期暴露面。
  本脚本重新生成两者,同步写入 worker 与 client 配置,备份原文件后重启栈并自检。

  注意:OAuth 授权(网页 Gemini 的绑定)与这些令牌是两套机制,轮换不会断开已授权的 Gemini。

.EXAMPLE
  .\rotate-tokens.ps1
  .\rotate-tokens.ps1 -SkipRestart
#>
param(
  [switch]$SkipRestart
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$cfgDir = Join-Path $repo "config"

$gatewayPath = Join-Path $cfgDir "gateway.settings.json"
$workerPath = Join-Path $cfgDir "worker.settings.json"
$clientPath = Join-Path $cfgDir "client.settings.json"

foreach ($path in @($gatewayPath, $workerPath, $clientPath)) {
  if (-not (Test-Path $path)) { throw "缺少配置文件: $path" }
}

function New-Token {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=')
}

function Read-Json($path) {
  Get-Content $path -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Write-Json($path, $obj) {
  $json = $obj | ConvertTo-Json -Depth 12
  [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $cfgDir "backup-$stamp"
New-Item -ItemType Directory -Force -Path $backup | Out-Null
Copy-Item $gatewayPath, $workerPath, $clientPath -Destination $backup
"备份: $backup"

$gateway = Read-Json $gatewayPath
$worker = Read-Json $workerPath
$client = Read-Json $clientPath

$mcpToken = New-Token
$bridgeToken = New-Token

$gateway.mcpToken = $mcpToken
$gateway.bridgeToken = $bridgeToken
$worker.bridgeToken = $bridgeToken
if ($client.PSObject.Properties.Name -contains "mcpToken") { $client.mcpToken = $mcpToken }

Write-Json $gatewayPath $gateway
Write-Json $workerPath $worker
Write-Json $clientPath $client

"已写入新令牌(mcpToken {0} 字符 / bridgeToken {1} 字符)" -f $mcpToken.Length, $bridgeToken.Length

if ($SkipRestart) {
  "已跳过重启;新令牌在下次启动时生效"
  return
}

Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -match 'gateway\\server\.py' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
# worker 内存里也缓存着 bridgeToken,只重启网关会让它一直 401
Get-CimInstance Win32_Process -Filter "Name='DSH Desktop.exe'" |
  Where-Object { $_.CommandLine -match 'expose-internals.*worker\.mjs' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 3
& (Join-Path $PSScriptRoot "start-all.ps1") | Out-Null
Start-Sleep -Seconds 8

Push-Location $repo
try {
  $ok = $false
  foreach ($attempt in 1..3) {
    node verification\verify.mjs online config\client.settings.json
    if ($LASTEXITCODE -eq 0) { $ok = $true; break }
    "第 $attempt 次自检失败,等 worker 重连后重试"
    Start-Sleep -Seconds 6
  }
  if (-not $ok) { throw "轮换后自检失败,备份在 $backup" }
  "自检通过"
} finally {
  Pop-Location
}
