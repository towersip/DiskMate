$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
npm.cmd ci
if ($LASTEXITCODE) { exit $LASTEXITCODE }
npm.cmd run app:win
exit $LASTEXITCODE
