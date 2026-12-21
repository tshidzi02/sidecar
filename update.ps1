# Deploy Sidecar (website + API function).   .\update.ps1   or just:  update
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (-not (Test-Path '.firebaserc')) { Write-Host "Run .\scripts\setup-firebase.ps1 first." -ForegroundColor Red; exit 1 }
Push-Location functions
if (-not (Test-Path node_modules)) { npm install }
Pop-Location
firebase deploy --only "functions:sidecar,hosting"
if ($LASTEXITCODE -ne 0) { Write-Host "Deploy failed." -ForegroundColor Red; exit 1 }
$site = [regex]::Match((Get-Content firebase.json -Raw), '"site":\s*"([^"]*)"').Groups[1].Value
Write-Host "Live at https://$site.web.app" -ForegroundColor Green
