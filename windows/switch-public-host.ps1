[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $PublicHost
)

# Switches the bridge gateway OAuth issuer from loopback to the public HTTPS host.
# Run after `tailscale funnel --bg 18746` is active, then restart the gateway.

$ErrorActionPreference = 'Stop'
if ($PublicHost -notmatch '^[A-Za-z0-9.-]+$') {
    throw 'PublicHost must be a bare hostname such as machine.tailXXXX.ts.net (no scheme, no path).'
}
$issuer = 'https://' + $PublicHost
$cfgPath = 'D:\Files\Github\dsh-mcp-bridge\config\gateway.settings.json'
$cfg = Get-Content -Raw -LiteralPath $cfgPath | ConvertFrom-Json
if (-not $cfg.oauth) {
    throw 'gateway.settings.json has no oauth section; run the local setup first.'
}
$cfg.oauth.issuer = $issuer
$cfg | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $cfgPath -Encoding utf8

Write-Output "oauth.issuer => $issuer"
Write-Output ''
Write-Output 'Next:'
Write-Output '  1. restart the gateway process (python gateway/server.py --settings config/gateway.settings.json)'
Write-Output "  2. verify from outside: curl $issuer/healthz"
Write-Output "  3. verify metadata:    curl $issuer/.well-known/oauth-authorization-server"
Write-Output "  4. Gemini Connected Apps -> add custom app -> $issuer/mcp"
