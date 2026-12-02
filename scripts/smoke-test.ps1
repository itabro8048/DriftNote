# DriftNote end-to-end API smoke test.
# Usage (PowerShell 7):
#   $env:DRIFTNOTE_API_URL = 'https://<project-ref>.supabase.co/functions/v1/notes-api'
#   $env:DRIFTNOTE_API_KEY = Get-Clipboard    # paste the key from the clipboard; never type it into a chat
#   ./scripts/smoke-test.ps1
# Prints PASS/FAIL per step. Leaves its test note in the Trash, tagged [smoke-test].

$ErrorActionPreference = 'Stop'
$base = $env:DRIFTNOTE_API_URL
$key = $env:DRIFTNOTE_API_KEY
if (-not $base -or -not $key) {
  Write-Host 'Set $env:DRIFTNOTE_API_URL and $env:DRIFTNOTE_API_KEY first (see the top of this script).' -ForegroundColor Yellow
  exit 2
}
$base = $base.TrimEnd('/')
$script:failed = 0

function Invoke-Api {
  param([string]$Method, [string]$Path, $Body = $null, [switch]$NoAuth, [string]$Url = $null)
  $headers = @{}
  if (-not $NoAuth) { $headers['Authorization'] = "Bearer $key" }
  $params = @{
    Method = $Method; Uri = ($Url ? $Url : "$base$Path"); Headers = $headers
    SkipHttpErrorCheck = $true; StatusCodeVariable = 'status'
  }
  if ($null -ne $Body) {
    $params['ContentType'] = 'application/json; charset=utf-8'
    $params['Body'] = [Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Depth 10 -Compress))
  }
  $result = Invoke-RestMethod @params
  [pscustomobject]@{ Status = [int]$status; Body = $result }
}

function Test-Step {
  param([string]$Name, [scriptblock]$Check)
  try {
    $ok = & $Check
    if ($ok) { Write-Host "PASS  $Name" -ForegroundColor Green }
    else { Write-Host "FAIL  $Name" -ForegroundColor Red; $script:failed++ }
  } catch {
    Write-Host "FAIL  $Name — $($_.Exception.Message)" -ForegroundColor Red
    $script:failed++
  }
}

$stamp = Get-Date -Format 'HHmmss'
$title = "[smoke-test] בדיקה $stamp English"
$script:id = $null

Write-Host "`nREST" -ForegroundColor Cyan
Test-Step 'no key → 401' { (Invoke-Api GET '/notes' -NoAuth).Status -eq 401 }
Test-Step 'wrong key → 401' {
  (Invoke-RestMethod -Uri "$base/notes" -Headers @{ Authorization = 'Bearer wrong' } -SkipHttpErrorCheck -StatusCodeVariable s) | Out-Null
  $s -eq 401
}
Test-Step 'GET /openapi.json without a key' {
  $r = Invoke-Api GET '/openapi.json' -NoAuth
  $r.Status -eq 200 -and $r.Body.openapi -eq '3.1.0' -and $r.Body.servers[0].url -eq $base
}
Test-Step 'create a Hebrew + English note' {
  $r = Invoke-Api POST '/notes' @{ title = $title; content = "שורה ראשונה`nsecond line חלב"; color = 'green' }
  $script:id = $r.Body.id
  $r.Status -eq 201 -and $r.Body.title -eq $title
}
Test-Step 'get it' { $r = Invoke-Api GET "/notes/$($script:id)"; $r.Status -eq 200 -and $r.Body.color -eq 'green' }
Test-Step 'search for a Hebrew word' {
  $q = [uri]::EscapeDataString("חלב $stamp")
  $r = Invoke-Api GET "/notes?q=$q"
  $r.Status -eq 200 -and ($r.Body.notes | Where-Object id -eq $script:id)
}
Test-Step 'patch color and pinned' {
  $r = Invoke-Api PATCH "/notes/$($script:id)" @{ color = 'blue'; pinned = $true }
  $r.Status -eq 200 -and $r.Body.color -eq 'blue' -and $r.Body.pinned -eq $true
}
Test-Step 'bad color → 400' { (Invoke-Api PATCH "/notes/$($script:id)" @{ color = 'red' }).Status -eq 400 }
Test-Step 'delete moves it to the Trash' {
  $r = Invoke-Api DELETE "/notes/$($script:id)"
  $r.Status -eq 200 -and $r.Body.in_trash -eq $true
}
Test-Step 'hidden from the list' {
  $r = Invoke-Api GET "/notes?q=$stamp"
  -not ($r.Body.notes | Where-Object id -eq $script:id)
}
Test-Step 'visible with trash=true' {
  $r = Invoke-Api GET "/notes?trash=true&q=$stamp"
  [bool]($r.Body.notes | Where-Object id -eq $script:id)
}
Test-Step 'restore' {
  $r = Invoke-Api POST "/notes/$($script:id)/restore"
  $r.Status -eq 200 -and $r.Body.in_trash -eq $false
}

Write-Host "`nMCP" -ForegroundColor Cyan
function Invoke-Rpc($msg, [string]$Url = $null) {
  if ($Url) { Invoke-Api POST '' $msg -NoAuth -Url $Url } else { Invoke-Api POST '/mcp' $msg }
}
Test-Step 'initialize' {
  $r = Invoke-Rpc @{ jsonrpc = '2.0'; id = 1; method = 'initialize'; params = @{ protocolVersion = '2025-06-18'; capabilities = @{}; clientInfo = @{ name = 'smoke'; version = '1' } } }
  $r.Status -eq 200 -and $r.Body.result.protocolVersion -eq '2025-06-18'
}
Test-Step 'notifications/initialized → 202' {
  (Invoke-Rpc @{ jsonrpc = '2.0'; method = 'notifications/initialized' }).Status -eq 202
}
Test-Step 'tools/list → 6 tools' {
  $r = Invoke-Rpc @{ jsonrpc = '2.0'; id = 2; method = 'tools/list' }
  $r.Body.result.tools.Count -eq 6
}
Test-Step 'tools/call list_notes' {
  $r = Invoke-Rpc @{ jsonrpc = '2.0'; id = 3; method = 'tools/call'; params = @{ name = 'list_notes'; arguments = @{ q = "$stamp" } } }
  $r.Body.result.isError -eq $false -and $r.Body.result.structuredContent.count -ge 1
}
Test-Step 'key in the URL path (/mcp/<key>)' {
  $r = Invoke-Rpc @{ jsonrpc = '2.0'; id = 4; method = 'ping' } "$base/mcp/$key"
  $r.Status -eq 200
}

Write-Host "`nCleanup" -ForegroundColor Cyan
Test-Step 'move the test note to the Trash' { (Invoke-Api DELETE "/notes/$($script:id)").Status -eq 200 }

Write-Host ''
if ($script:failed) { Write-Host "$($script:failed) step(s) failed." -ForegroundColor Red; exit 1 }
Write-Host 'All steps passed.' -ForegroundColor Green
