# DriftNote one-time secrets setup (also used to rotate the API key).
#
# Before running: copy your Supabase personal access token (Supabase → Account → Access Tokens) to the clipboard.
# Run (PowerShell 7):   pwsh -NoProfile -File scripts/setup-secrets.ps1
# Optional:             -RotateKeyOnly   (keeps the stored access token; only makes a new NOTES_API_KEY)
#
# What it does, without ever printing a secret:
#   1. GitHub secret SUPABASE_ACCESS_TOKEN  <- the token on the clipboard
#   2. Supabase function secret OWNER_USER_ID
#   3. Generates a new NOTES_API_KEY, stores it in Supabase and as a GitHub secret
#   4. Leaves the NEW API KEY on the clipboard (paste it into your password manager right away)
param([switch]$RotateKeyOnly)

$ErrorActionPreference = 'Stop'
$repo = 'itabro8048/DriftNote'
$projectRef = 'vctxpuljpjyxchoebdqw'
$ownerUserId = '733b287a-717c-44ee-9657-dfa3b818bfac'
$root = Split-Path -Parent $PSScriptRoot

function Assert-Ok($what) {
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)." }
  Write-Host "OK  $what" -ForegroundColor Green
}

$token = (Get-Clipboard -Raw)
if ($token) { $token = $token.Trim() }
if (-not $token -or $token -match '\s' -or $token -match '^(sb_publishable_|sb_secret_|eyJ)') {
  Write-Host 'The clipboard does not hold a Supabase access token.' -ForegroundColor Yellow
  Write-Host 'Supabase → your avatar → Account preferences → Access Tokens → Generate new token, copy it, then run this again.'
  exit 1
}
$env:SUPABASE_ACCESS_TOKEN = $token

Push-Location $root
try {
  if (-not $RotateKeyOnly) {
    $token | gh secret set SUPABASE_ACCESS_TOKEN --repo $repo | Out-Null
    Assert-Ok 'GitHub secret SUPABASE_ACCESS_TOKEN'

    npx --yes supabase secrets set --remote=$projectRef --yes "OWNER_USER_ID=$ownerUserId" *> $null
    Assert-Ok 'Supabase function secret OWNER_USER_ID'
  }

  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $key = -join ($bytes | ForEach-Object { $_.ToString('x2') })

  npx --yes supabase secrets set --remote=$projectRef --yes "NOTES_API_KEY=$key" *> $null
  Assert-Ok 'Supabase function secret NOTES_API_KEY'

  $key | gh secret set NOTES_API_KEY --repo $repo | Out-Null
  Assert-Ok 'GitHub secret NOTES_API_KEY'

  Set-Clipboard -Value $key
  Write-Host ''
  Write-Host 'The new API key is on your clipboard (the access token was replaced).' -ForegroundColor Cyan
  Write-Host 'Paste it into your password manager now, as "DriftNote API key".' -ForegroundColor Cyan
} finally {
  Pop-Location
  Remove-Variable token, key, bytes -ErrorAction SilentlyContinue
  Remove-Item Env:SUPABASE_ACCESS_TOKEN -ErrorAction SilentlyContinue
}
