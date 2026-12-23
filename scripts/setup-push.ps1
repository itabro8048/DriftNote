# DriftNote notifications (Web Push) setup. Run once; safe to run again.
#
# Before running: copy your Supabase personal access token (Supabase → Account → Access Tokens) to the clipboard.
# Run (PowerShell 7):   pwsh -NoProfile -File scripts/setup-push.ps1
# Optional:             -NewKeys   (makes new VAPID keys; phones re-register by themselves when the app opens)
#
# What it does, without ever printing a secret:
#   1. Applies supabase/migrations/20261223000000_web_push.sql (tables, the every-minute timer)
#   2. Makes the VAPID keys (only the first time, or with -NewKeys) and a new cron secret
#   3. Supabase function secrets VAPID_KEYS and PUSH_CRON_SECRET (private: only in Supabase)
#   4. Vault secrets driftnote_cron_secret and driftnote_push_url (read by the timer in the database)
#   5. Writes the PUBLIC VAPID key into config.js (it's meant to be public)
param([switch]$NewKeys)

$ErrorActionPreference = 'Stop'
$projectRef = 'vctxpuljpjyxchoebdqw'
$root = Split-Path -Parent $PSScriptRoot
$migration = Join-Path $root 'supabase/migrations/20261223000000_web_push.sql'
$configFile = Join-Path $root 'config.js'

function Ok($what) { Write-Host "OK  $what" -ForegroundColor Green }

$token = (Get-Clipboard -Raw)
if ($token) { $token = $token.Trim() }
if (-not $token -or $token -match '\s' -or $token -match '^(sb_publishable_|sb_secret_|eyJ)') {
  Write-Host 'The clipboard does not hold a Supabase access token.' -ForegroundColor Yellow
  Write-Host 'Supabase → your avatar → Account preferences → Access Tokens → Generate new token, copy it, then run this again.'
  exit 1
}

# Runs SQL on the project through the Supabase Management API. Never prints the SQL (it may hold a secret).
function Invoke-Sql([string]$sql, [string]$what) {
  try {
    $res = Invoke-RestMethod -Method Post -Uri "https://api.supabase.com/v1/projects/$projectRef/database/query" `
      -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json' `
      -Body (@{ query = $sql } | ConvertTo-Json -Compress)
    Ok $what
    return $res
  } catch {
    $code = $_.Exception.Response.StatusCode.value__
    throw "$what failed (HTTP $code). Check that the access token is valid and try again."
  }
}

$envFile = $null
Push-Location $root
try {
  # 1. database
  Invoke-Sql (Get-Content $migration -Raw) 'Database: notification tables and the every-minute timer' | Out-Null

  # 2. keys
  $config = Get-Content $configFile -Raw
  $hasKey = $config -match "VAPID_PUBLIC_KEY: '[A-Za-z0-9_-]{40,}'"
  $vapid = $null
  if ($NewKeys -or -not $hasKey) {
    $vapid = node scripts/make-vapid-keys.mjs | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or -not $vapid.publicKey) { throw 'Making the VAPID keys failed.' }
    Ok 'Made new VAPID keys'
  } else {
    Write-Host '--  Keeping the existing VAPID keys (use -NewKeys to replace them)'
  }
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $cronSecret = -join ($bytes | ForEach-Object { $_.ToString('x2') })

  # 3. function secrets, through a temporary file so nothing lands on the command line
  $envFile = Join-Path ([IO.Path]::GetTempPath()) ("driftnote-push-" + [guid]::NewGuid() + '.env')
  $lines = @("PUSH_CRON_SECRET=$cronSecret")
  if ($vapid) { $lines += "VAPID_KEYS=" + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($vapid.keys | ConvertTo-Json -Compress -Depth 5))) }
  Set-Content -Path $envFile -Value $lines -Encoding utf8NoBOM
  $env:SUPABASE_ACCESS_TOKEN = $token
  npx --yes supabase secrets set --remote=$projectRef --yes --env-file $envFile *> $null
  if ($LASTEXITCODE -ne 0) { throw "Supabase function secrets failed (exit code $LASTEXITCODE)." }
  Ok ('Supabase function secrets: PUSH_CRON_SECRET' + $(if ($vapid) { ', VAPID_KEYS' } else { '' }))

  # 4. Vault (the database timer reads these)
  $fnUrl = "https://$projectRef.supabase.co/functions/v1/push-send"
  Invoke-Sql @"
do `$`$
begin
  if exists (select 1 from vault.secrets where name = 'driftnote_cron_secret') then
    perform vault.update_secret((select id from vault.secrets where name = 'driftnote_cron_secret'), '$cronSecret');
  else
    perform vault.create_secret('$cronSecret', 'driftnote_cron_secret');
  end if;
  if exists (select 1 from vault.secrets where name = 'driftnote_push_url') then
    perform vault.update_secret((select id from vault.secrets where name = 'driftnote_push_url'), '$fnUrl');
  else
    perform vault.create_secret('$fnUrl', 'driftnote_push_url');
  end if;
end
`$`$;
"@ 'Vault secrets driftnote_cron_secret and driftnote_push_url' | Out-Null

  # 5. public key into config.js
  if ($vapid) {
    $line = "VAPID_PUBLIC_KEY: '$($vapid.publicKey)'"
    if ($config -match "VAPID_PUBLIC_KEY: '[^']*'") { $config = $config -replace "VAPID_PUBLIC_KEY: '[^']*'", $line }
    else { $config = $config -replace "(WEB_APP_URL: '[^']*')", "`$1,`n    $line" }
    Set-Content -Path $configFile -Value $config.TrimEnd() -Encoding utf8NoBOM
    Ok 'Public VAPID key written to config.js'
  }

  # check
  $job = Invoke-Sql "select count(*)::int as n from cron.job where jobname = 'driftnote-push' and active" 'Checked the timer'
  if ($job[0].n -ne 1) { Write-Host 'The every-minute timer was not found.' -ForegroundColor Yellow }
  Write-Host ''
  Write-Host 'Done. Tell Claude "push setup done".' -ForegroundColor Cyan
} finally {
  if ($envFile -and (Test-Path $envFile)) { Remove-Item $envFile -Force }
  Pop-Location
  Remove-Variable token, cronSecret, bytes, vapid, lines -ErrorAction SilentlyContinue
  Remove-Item Env:SUPABASE_ACCESS_TOKEN -ErrorAction SilentlyContinue
}
