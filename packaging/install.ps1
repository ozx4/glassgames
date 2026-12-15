<#
GlassGames installer for Windows, for hosting a studio or joining one.

  & ([scriptblock]::Create((irm https://glassgames.dev/install.ps1))) --join HOST --repo owner/name
  & ([scriptblock]::Create((irm https://glassgames.dev/install.ps1))) --host
  .\install.ps1 [-Prefix DIR] [-NoSetup] [-PubKey FILE] [ggd setup flags...]

The same flow as install.sh: download ggd-win-x64.exe, SHA256SUMS and SHA256SUMS.sig from the release location, then
refuse to install unless (1) the signature of SHA256SUMS verifies against the release public key embedded below,
(2) the binary's SHA-256 equals its line in SHA256SUMS, and (3) Get-AuthenticodeSignature says the binary's
Authenticode signature is Valid. Installs into %LOCALAPPDATA%\Programs\ggd (no administrator rights), says how to put it
on PATH, and ends by running `ggd setup` with the arguments it doesn't use itself.

It downloads from the latest GitHub release of ozx4/glassgames. For tests only, GGD_INSTALL_BASE points it at a local http server (127.0.0.1 or localhost) and then -PubKey FILE
(or GGD_INSTALL_PUBKEY) must name the key that signed it; neither override works against the release location.

Tested on Windows PowerShell 5.1 (Windows 11, 2026-12-10) against the real signed release: installs it, and refuses a
tampered SHA256SUMS and a different key.
#>
[CmdletBinding()]
param(
  [string]$Prefix = (Join-Path $env:LOCALAPPDATA 'Programs\ggd'),
  [string]$PubKey = '',
  [switch]$NoSetup,
  [Parameter(ValueFromRemainingArguments = $true)] [string[]]$Rest = @()
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# The release download location (https): the latest release's assets.
$ReleaseBase = 'https://github.com/ozx4/glassgames/releases/latest/download'

# The release signing public key: the AWS KMS key alias/glassgames-release (ECC P-256), as PEM (the same bytes as
# packaging/glassgames-release.pub in this repository).
$EmbeddedKey = @'
-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEvUTsbm4pNMfY5vecZroVGX1IBTHv
UAmtkFt4xHPe+FbCkjarCulCI08wnhBTszfozG3WN4k4abmYqjOSBk0eSw==
-----END PUBLIC KEY-----
'@

# throw, not exit: run as `irm … | iex` this is the person's own PowerShell session, which exit would close.
function Die([string]$m) { throw "ggd installer: $m" }

# Verify a P-256 ECDSA signature (DER, as cosign and openssl write it) over $data with the key in $spki (a
# SubjectPublicKeyInfo, as in a PEM public key), using CNG: the key becomes an ECCPUBLIC blob, the signature r||s.
function Test-ReleaseSignature([byte[]]$spki, [byte[]]$data, [byte[]]$der) {
  # A P-256 SubjectPublicKeyInfo ends with the uncompressed point: 0x04, X (32 bytes), Y (32 bytes).
  if ($spki.Length -lt 65 -or $spki[$spki.Length - 65] -ne 4) { return $false }
  $point = $spki[($spki.Length - 64)..($spki.Length - 1)]
  # BCRYPT_ECCKEY_BLOB: magic "ECS1" (an ECDSA P-256 public key), key size 32, then X and Y.
  $blob = [byte[]](0x45, 0x43, 0x53, 0x31, 0x20, 0, 0, 0) + [byte[]]$point
  $key = [System.Security.Cryptography.CngKey]::Import($blob, [System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
  $ec = New-Object System.Security.Cryptography.ECDsaCng($key)
  # DER: SEQUENCE { INTEGER r, INTEGER s } with short lengths (a P-256 signature is at most 72 bytes).
  if ($der.Length -lt 8 -or $der[0] -ne 0x30 -or $der[1] -ne ($der.Length - 2) -or $der[2] -ne 2) { return $false }
  $rLen = $der[3]
  if ($rLen -lt 1) { return $false }
  $r = $der[4..(3 + $rLen)]
  $i = 4 + $rLen
  if ($der[$i] -ne 2) { return $false }
  $sLen = $der[$i + 1]
  if ($sLen -lt 1) { return $false }
  $sPart = $der[($i + 2)..($i + 1 + $sLen)]
  if ($i + 2 + $sLen -ne $der.Length) { return $false }
  $fixed = {
    param([byte[]]$n)
    while ($n.Length -gt 32 -and $n[0] -eq 0) { $n = $n[1..($n.Length - 1)] }  # a leading zero keeps it positive
    if ($n.Length -gt 32) { return $null }
    return [byte[]](@(0) * (32 - $n.Length)) + $n
  }
  $rs1 = & $fixed ([byte[]]$r); $rs2 = & $fixed ([byte[]]$sPart)
  if (-not $rs1 -or -not $rs2) { return $false }
  return $ec.VerifyData($data, [byte[]]($rs1 + $rs2), [System.Security.Cryptography.HashAlgorithmName]::SHA256)
}

# ---- where from, and which key ----
$testMode = $false
$envBase = $env:GGD_INSTALL_BASE
if ($envBase) {
  $testMode = $true
  $base = $envBase.TrimEnd('/')
  if ($base -match '@' -or $base -notmatch '^http://(127\.0\.0\.1|localhost)(:[0-9]{1,5})?(/[A-Za-z0-9._/-]*)?$') { Die 'GGD_INSTALL_BASE is for tests and must be a local address (http://127.0.0.1:PORT)' }
  if (-not $PubKey) { $PubKey = $env:GGD_INSTALL_PUBKEY }
  if (-not $PubKey) { Die 'GGD_INSTALL_BASE needs -PubKey FILE: the key that signed that SHA256SUMS' }
  if (-not (Test-Path -LiteralPath $PubKey)) { Die "no such key file: $PubKey" }
  $pem = Get-Content -LiteralPath $PubKey -Raw
  Write-Warning "TEST MODE. Installing from $base and trusting the key in $PubKey, not the release location and key."
} else {
  if ($PubKey -or $env:GGD_INSTALL_PUBKEY) { Die '-PubKey and GGD_INSTALL_PUBKEY are for tests: a release install uses only the key built into this script' }
  $base = $ReleaseBase
  if ($base -match 'TODO|\.invalid') { Die "there is no published release yet (this script's release location is still a placeholder)" }
  if ($base -notmatch '^https://') { Die 'the release location must be https' }
  $pem = $EmbeddedKey
}

if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -notin @('AMD64')) { Die "no build for this processor ($env:PROCESSOR_ARCHITECTURE); there is only ggd-win-x64" }
$name = 'ggd-win-x64.exe'

$work = Join-Path ([IO.Path]::GetTempPath()) ("ggd-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
try {
  Write-Host "Downloading $name from $base ..."
  foreach ($f in @('SHA256SUMS', 'SHA256SUMS.sig', $name)) {
    # In test mode nothing is followed off the local address.
    $redirects = if ($testMode) { 0 } else { 5 }
    try { Invoke-WebRequest -Uri "$base/$f" -OutFile (Join-Path $work $f) -UseBasicParsing -MaximumRedirection $redirects } catch { Die "couldn't download $f" }
  }
  $sums = Join-Path $work 'SHA256SUMS'
  $sig = Join-Path $work 'SHA256SUMS.sig'
  $exe = Join-Path $work $name

  # ---- 1. the signature of SHA256SUMS (a raw DER ECDSA signature, P-256, SHA-256) ----
  # With Windows' own cryptography only (CNG): it is there on every supported Windows, in Windows PowerShell 5.1 and
  # PowerShell 7 alike, so nothing else (openssl, Git) has to be installed first.
  $verified = $false
  try {
    $spki = [Convert]::FromBase64String(($pem -replace '-----[A-Z ]+-----', '' -replace '\s', ''))
    $verified = Test-ReleaseSignature $spki ([IO.File]::ReadAllBytes($sums)) ([IO.File]::ReadAllBytes($sig))
  } catch { $verified = $false }
  if ($verified -ne $true) { Die "REFUSED: the signature of SHA256SUMS doesn't verify against the release key. Nothing was installed." }
  Write-Host 'ok  SHA256SUMS is signed by the release key'

  # ---- 2. the binary's checksum ----
  $want = @(Get-Content -LiteralPath $sums | ForEach-Object {
      $p = $_ -split '\s+', 2
      if ($p.Count -eq 2 -and ($p[1].TrimStart('*') -eq $name)) { $p[0].ToLowerInvariant() }
    })
  if ($want.Count -ne 1) { Die "REFUSED: SHA256SUMS has no single line for $name. Nothing was installed." }
  $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
  if ($got -ne $want[0]) { Die "REFUSED: $name doesn't match its checksum in SHA256SUMS. Nothing was installed." }
  Write-Host "ok  $name matches its signed checksum"

  # ---- 3. Authenticode (a test build isn't signed: only a warning in test mode) ----
  $auth = Get-AuthenticodeSignature -LiteralPath $exe
  # Valid, and Drycraf's: any trusted signer's binary would otherwise pass this step.
  if ($auth.Status -eq 'Valid' -and $auth.SignerCertificate.Subject -match '(^|, )O="?Drycraf,? Inc\.?"?(,|$)') { Write-Host "ok  Authenticode is valid ($($auth.SignerCertificate.Subject))" }
  elseif ($auth.Status -eq 'Valid' -and -not $testMode) { Die "REFUSED: signed by $($auth.SignerCertificate.Subject), not Drycraf Inc. Nothing was installed." }
  elseif ($testMode) { Write-Warning "Authenticode says $($auth.Status) (a test build isn't signed)" }
  else { Die "REFUSED: the Authenticode signature is $($auth.Status). Nothing was installed." }

  # ---- install, no administrator rights ----
  New-Item -ItemType Directory -Force -Path $Prefix | Out-Null
  $dest = Join-Path $Prefix 'ggd.exe'
  $tmp = Join-Path $Prefix ".ggd.$PID.exe"
  Copy-Item -LiteralPath $exe -Destination $tmp -Force
  Move-Item -LiteralPath $tmp -Destination $dest -Force
  Write-Host "Installed $dest"
  $onPath = ($env:PATH -split ';') -contains $Prefix
  if (-not $onPath) {
    Write-Host "Add it to your PATH (then open a new terminal):"
    Write-Host "  [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ';$Prefix', 'User')"
  }
} finally {
  Remove-Item -Recurse -Force -LiteralPath $work -ErrorAction SilentlyContinue
}

if ($NoSetup) { Write-Host 'Next: ggd setup --join HOST --repo owner/name (or ggd setup --host to host a studio)'; return }
if ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
  & $dest setup @Rest
  return
}
Write-Host ("No terminal here, so setup wasn't started. Run it yourself: ggd setup " + ($Rest -join ' '))
