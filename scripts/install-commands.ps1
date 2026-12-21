# Adds two commands to every new PowerShell window:
#   update  -> runs .\update.ps1 in whatever project folder you're in
#   dev     -> runs .\dev.ps1 in whatever project folder you're in
# Works for this portfolio and any other project that has update.ps1 / dev.ps1.

$begin = '# >>> project commands (update/dev) >>>'
$end   = '# <<< project commands (update/dev) <<<'
$block = @"
$begin
function update {
  if (Test-Path '.\update.ps1') { & '.\update.ps1' @args }
  else { Write-Host "No update.ps1 in this folder. cd into your project first." -ForegroundColor Yellow }
}
function dev {
  if (Test-Path '.\dev.ps1') { & '.\dev.ps1' @args }
  else { Write-Host "No dev.ps1 in this folder. cd into your project first." -ForegroundColor Yellow }
}
$end
"@

# Windows PowerShell 5.1 and PowerShell 7 keep separate profiles - update both
$docs = [Environment]::GetFolderPath('MyDocuments')
$profiles = @(
  (Join-Path $docs 'WindowsPowerShell\Microsoft.PowerShell_profile.ps1'),
  (Join-Path $docs 'PowerShell\Microsoft.PowerShell_profile.ps1'),
  $PROFILE
) | Select-Object -Unique

foreach ($p in $profiles) {
  $dir = Split-Path -Parent $p
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $text = ''
  if (Test-Path $p) { $text = [IO.File]::ReadAllText($p) }
  $pattern = [regex]::Escape($begin) + '[\s\S]*?' + [regex]::Escape($end)
  $text = [regex]::Replace($text, $pattern, '').TrimEnd()
  # added at the end so it wins over any older 'update' function
  $text = $text + "`r`n`r`n" + $block + "`r`n"
  [IO.File]::WriteAllText($p, $text, (New-Object System.Text.UTF8Encoding($true)))
  Write-Host "Updated $p"
}

if ((Get-ExecutionPolicy -Scope CurrentUser) -in 'Undefined','Restricted') {
  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned -Force
  Write-Host "Allowed local scripts to run (RemoteSigned for your user)."
}

Write-Host ""
Write-Host "Done. Close and reopen PowerShell / the VS Code terminal, cd into the project, then type:  update" -ForegroundColor Green
