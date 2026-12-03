[CmdletBinding()]
param([switch]$Synthetic)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
if (-not $node) { throw 'Node.js 26+ is required. Install it separately; this launcher installs nothing.' }
$major = & $node.Source -p "Number(process.versions.node.split('.')[0])"
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 26) { throw 'Node.js 26+ is required.' }

$oldData = $env:PANGDUN_DATA
$oldToken = $env:PANGDUN_TOKEN
$oldBots = $env:PANGDUN_BOTS
$oldSynthetic = $env:PANGDUN_SYNTHETIC
$oldPort = $env:PANGDUN_PORT
try {
    if ($Synthetic -or $env:PANGDUN_SYNTHETIC -eq '1') {
        $env:PANGDUN_SYNTHETIC = '1'
        # A rehearsal never opens the production database or production bot config.
        $env:PANGDUN_DATA = Join-Path $env:LOCALAPPDATA 'Pangdun\synthetic'
        $env:PANGDUN_BOTS = Join-Path $root 'config\bots.example.json'
        if (-not $env:PANGDUN_PORT) { $env:PANGDUN_PORT = '8766' }
    } elseif (-not $env:PANGDUN_DATA) {
        $env:PANGDUN_DATA = Join-Path $env:LOCALAPPDATA 'Pangdun\data'
    }
    if (-not $env:PANGDUN_TOKEN) {
        $env:PANGDUN_TOKEN = & $node.Source -p "require('node:crypto').randomBytes(32).toString('base64url')"
        if ($LASTEXITCODE -ne 0 -or -not $env:PANGDUN_TOKEN) { throw 'Could not generate an access token.' }
        Write-Host "Session access token (enter in your browser; not saved): $env:PANGDUN_TOKEN"
    }
    $status = 1
    Push-Location -LiteralPath $root
    try {
        & $node.Source (Join-Path $root 'src\cli.mjs')
        $status = $LASTEXITCODE
    } finally {
        Pop-Location
    }
} finally {
    $env:PANGDUN_DATA = $oldData
    $env:PANGDUN_TOKEN = $oldToken
    $env:PANGDUN_BOTS = $oldBots
    $env:PANGDUN_SYNTHETIC = $oldSynthetic
    $env:PANGDUN_PORT = $oldPort
}
exit $status
