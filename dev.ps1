# Run Sidecar on your computer: starts the local key proxy, then opens the page.
# Your keys go in local\.env  (copy local\.env.example to local\.env and fill it in).
Set-Location $PSScriptRoot
$local = Join-Path $PSScriptRoot 'local'
if (-not (Test-Path (Join-Path $local '.env'))) {
  Copy-Item (Join-Path $local '.env.example') (Join-Path $local '.env')
  Write-Host "Created local\.env - put your API key in it, save, then run .\dev.ps1 again." -ForegroundColor Yellow
  code (Join-Path $local '.env')
  exit
}
$py = 'python'
if (-not (Get-Command python -ErrorAction SilentlyContinue)) { $py = 'py' }
& $py -m pip install -q -r (Join-Path $local 'requirements.txt')
Start-Process powershell -ArgumentList '-NoExit', '-Command', "Set-Location '$local'; $py proxy_server.py"
Start-Sleep -Seconds 2
Start-Process (Join-Path $PSScriptRoot 'public\index.html')
Write-Host "Proxy running in the new window; Sidecar opened in your browser." -ForegroundColor Green
