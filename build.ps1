# ============================================================
#  DiskMate Windows x64 安装包构建脚本
#  双击 build.bat；完成后在 releases 目录生成 NSIS 安装包
# ============================================================
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$appDir = Join-Path $projectRoot 'app'
$packageFile = Join-Path $appDir 'package.json'
$env:ELECTRON_BUILDER_CACHE = Join-Path $projectRoot '.electron-builder-cache'

if (-not (Test-Path -LiteralPath $packageFile)) {
    Write-Host 'ERROR: app\package.json not found. Please extract the repository completely.' -ForegroundColor Red
    exit 1
}
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    Write-Host 'ERROR: Node.js/npm was not found. Install Node.js LTS and retry.' -ForegroundColor Red
    exit 1
}

Push-Location $appDir
try {
    if (Test-Path -LiteralPath (Join-Path $appDir 'package-lock.json')) {
        Write-Host 'Installing locked build dependencies...' -ForegroundColor Cyan
        & npm.cmd ci
    } else {
        Write-Host 'Installing build dependencies...' -ForegroundColor Cyan
        & npm.cmd install
    }
    if ($LASTEXITCODE -ne 0) { throw "npm dependency installation failed (exit code $LASTEXITCODE)." }

    Write-Host 'Building DiskMate installer...' -ForegroundColor Cyan
    & npm.cmd run dist
    if ($LASTEXITCODE -ne 0) { throw "electron-builder failed (exit code $LASTEXITCODE)." }
} finally {
    Pop-Location
}

$version = (Get-Content -LiteralPath $packageFile -Raw | ConvertFrom-Json).version
$installer = Join-Path $projectRoot "releases\DiskMate-Setup-v$version.exe"
if (-not (Test-Path -LiteralPath $installer)) {
    throw "Build completed but installer was not found: $installer"
}

Write-Host ''
Write-Host "DONE! Installer: $installer" -ForegroundColor Green
