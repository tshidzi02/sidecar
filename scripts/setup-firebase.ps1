# Puts Sidecar live on Firebase, all from the VS Code terminal.
# Run from the sidecar folder:   .\scripts\setup-firebase.ps1
#
# Sidecar needs Cloud Functions to keep your API key secret, and Functions need
# the Blaze (pay-as-you-go) plan. Easiest: use a project that's already on Blaze,
# such as your TexNest project. Sidecar gets its own web address and its own
# functions group, so nothing in that project is touched.
# Safe to run again.

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Step($msg) { Write-Host ""; Write-Host "==> $msg" -ForegroundColor Cyan }
function Fail($msg) { Write-Host $msg -ForegroundColor Red; exit 1 }

function Set-Secret($name, $value, $projectId) {
  $tmp = [IO.Path]::GetTempFileName()
  [IO.File]::WriteAllText($tmp, $value, $utf8NoBom)
  firebase functions:secrets:set $name --data-file $tmp --project $projectId --force | Out-Host
  $ok = ($LASTEXITCODE -eq 0)
  Remove-Item $tmp -Force
  return $ok
}

function Read-Env($path) {
  $vals = @{}
  if (Test-Path $path) {
    foreach ($line in Get-Content $path) {
      if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*)\s*$') { $vals[$matches[1]] = $matches[2].Trim('"', "'", ' ') }
    }
  }
  return $vals
}

function Read-Plain($prompt) {
  # typed text is hidden on screen
  $sec = Read-Host $prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

# 1. CLI + sign-in -----------------------------------------------------------
Step "Firebase CLI"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail "Install Node.js LTS from https://nodejs.org first." }
if (-not (Get-Command firebase -ErrorAction SilentlyContinue)) { npm install -g firebase-tools@latest }
firebase --version
firebase login

# 2. Project + web address ---------------------------------------------------
Step "Which Firebase project?"
Write-Host "It must be on the Blaze plan (your TexNest project is)."
firebase projects:list
$projectId = (Read-Host "Project ID [texnest-mutshidzi]").Trim()
if (-not $projectId) { $projectId = 'texnest-mutshidzi' }

$rc = "{`n  `"projects`": {`n    `"default`": `"$projectId`"`n  }`n}`n"
[IO.File]::WriteAllText((Join-Path $root '.firebaserc'), $rc, $utf8NoBom)

Step "Web address"
$fjPath = Join-Path $root 'firebase.json'
$fj = [IO.File]::ReadAllText($fjPath)
$current = [regex]::Match($fj, '"site":\s*"([^"]*)"').Groups[1].Value
$site = (Read-Host "Site name, becomes https://<name>.web.app [$current]").Trim()
if (-not $site) { $site = $current }

$sites = (firebase hosting:sites:list --project $projectId 2>$null) | Out-String
if ($sites -match [regex]::Escape($site)) {
  Write-Host "Site '$site' already exists in this project - using it."
} else {
  firebase hosting:sites:create $site --project $projectId
  if ($LASTEXITCODE -ne 0) { Fail "That name is taken or not allowed. Run this again and pick another (e.g. sidecar-mutshidzi-2026)." }
}
$fj = [regex]::Replace($fj, '"site":\s*"[^"]*"', "`"site`": `"$site`"")
[IO.File]::WriteAllText($fjPath, $fj, $utf8NoBom)

# 3. Secrets -----------------------------------------------------------------
Step "API keys (stored in Google Secret Manager, never in the website)"
$envVals = Read-Env (Join-Path $root 'local\.env')
$ant = $envVals['ANTHROPIC_API_KEY']
if ($ant) { Write-Host "Using ANTHROPIC_API_KEY from local\.env" } else { $ant = Read-Plain "Paste your Anthropic API key (hidden)" }
if (-not $ant) { Fail "An Anthropic key is needed for live answers." }
$oai = $envVals['OPENAI_API_KEY']
if (-not $oai) { $oai = Read-Plain "OpenAI API key (optional - press Enter to skip)" }
if (-not $oai) { $oai = 'none' }

if (-not (Set-Secret 'ANTHROPIC_API_KEY' $ant $projectId)) {
  Fail "Couldn't save the secret. If it mentions billing, the project isn't on the Blaze plan - pick another project."
}
Set-Secret 'OPENAI_API_KEY' $oai $projectId | Out-Null

$alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
$code = -join (1..12 | ForEach-Object { $alphabet[(Get-Random -Maximum $alphabet.Length)] })
$pretty = $code.Substring(0, 4) + '-' + $code.Substring(4, 4) + '-' + $code.Substring(8, 4)
$custom = (Read-Host "Access code for live AI [$pretty]").Trim()
if ($custom) { $pretty = $custom }
Set-Secret 'SIDECAR_ACCESS_CODE' $pretty $projectId | Out-Null

# 4. Deploy ------------------------------------------------------------------
Step "Installing function packages"
Push-Location (Join-Path $root 'functions'); npm install; Pop-Location

Step "Deploying (first time takes a few minutes)"
firebase deploy --only "functions:sidecar,hosting" --project $projectId
if ($LASTEXITCODE -ne 0) { Fail "Deploy failed. Wait a minute and run .\update.ps1 (new APIs take time to switch on)." }

Step "Sidecar is live"
Write-Host "Site:         https://$site.web.app"
Write-Host "Access code:  $pretty" -ForegroundColor Green
Write-Host "Share link:   https://$site.web.app/?code=$pretty"
Write-Host ""
Write-Host "Put the access code into your portfolio's /admin > access tab as Sidecar's login,"
Write-Host "and if the site name changed, update Sidecar's link there too."
Write-Host "Change the code any time:  .\scripts\setup-firebase.ps1  (or firebase functions:secrets:set SIDECAR_ACCESS_CODE, then .\update.ps1)"
