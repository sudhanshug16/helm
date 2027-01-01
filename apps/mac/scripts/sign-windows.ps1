# Signs Windows binaries with Azure Trusted Signing when signing secrets are present.
# When secrets are absent, logs plainly that the build is unsigned and exits 0.
#
# Required environment variables to enable signing:
#   AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET,
#   AZURE_SIGNING_ENDPOINT, AZURE_SIGNING_ACCOUNT, AZURE_SIGNING_PROFILE
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string[]]$Files
)

$ErrorActionPreference = "Stop"

$required = @(
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_SIGNING_ENDPOINT",
    "AZURE_SIGNING_ACCOUNT",
    "AZURE_SIGNING_PROFILE"
)

$missing = @()
foreach ($v in $required) {
    if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($v))) {
        $missing += $v
    }
}

if ($missing.Count -gt 0) {
    Write-Host ("Windows code signing skipped (unsigned build): Azure Trusted Signing secrets not configured ({0})." -f ($missing -join ", "))
    exit 0
}

# Locate signtool.exe from Windows SDK and Azure Trusted Signing dlib.
$signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
if (-not $signtool) {
    $sdkBin = Get-ChildItem "C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | Select-Object -First 1
    if ($sdkBin) { $signtool = $sdkBin.FullName }
}
if (-not $signtool) { throw "signtool.exe not found in Windows SDK." }

$dlib = $env:AZURE_TRUSTED_SIGNING_DLIB
if (-not $dlib -or -not (Test-Path $dlib)) {
    # Install Microsoft.Trusted.Signing.Client NuGet package into RUNNER_TEMP on demand.
    $pkgRoot = Join-Path ($env:RUNNER_TEMP ? $env:RUNNER_TEMP : $env:TEMP) "trusted-signing-client"
    $existing = Get-ChildItem -Path $pkgRoot -Filter "Azure.CodeSigning.Dlib.dll" -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -like "*\x64\*" } | Select-Object -First 1
    if (-not $existing) {
        New-Item -ItemType Directory -Force -Path $pkgRoot | Out-Null
        $nupkg = Join-Path $pkgRoot "trusted-signing.zip"
        Invoke-WebRequest -Uri "https://www.nuget.org/api/v2/package/Microsoft.Trusted.Signing.Client" -OutFile $nupkg -UseBasicParsing
        Expand-Archive -Path $nupkg -DestinationPath $pkgRoot -Force
        $existing = Get-ChildItem -Path $pkgRoot -Filter "Azure.CodeSigning.Dlib.dll" -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -like "*\x64\*" } | Select-Object -First 1
    }
    if (-not $existing) { throw "Azure.CodeSigning.Dlib.dll (x64) not found after downloading Microsoft.Trusted.Signing.Client." }
    $dlib = $existing.FullName
}

# Verify the downloaded signing library carries a valid Microsoft Authenticode signature before executing it.
$dlibSig = Get-AuthenticodeSignature -LiteralPath $dlib
if ($dlibSig.Status -ne "Valid" -or -not ($dlibSig.SignerCertificate.Subject -like "*CN=Microsoft Corporation*")) {
    throw "Refusing untrusted Azure.CodeSigning.Dlib.dll (status=$($dlibSig.Status), subject=$($dlibSig.SignerCertificate.Subject))"
}

$metaPath = Join-Path ($env:RUNNER_TEMP ? $env:RUNNER_TEMP : $env:TEMP) "azure-signing-metadata.json"
$meta = @{
    Endpoint               = $env:AZURE_SIGNING_ENDPOINT
    CodeSigningAccountName = $env:AZURE_SIGNING_ACCOUNT
    CertificateProfileName = $env:AZURE_SIGNING_PROFILE
    CorrelationId          = if ($env:GITHUB_RUN_ID) { "helm-gh-$($env:GITHUB_RUN_ID)" } else { "helm-local" }
} | ConvertTo-Json
Set-Content -Path $metaPath -Encoding UTF8 -Value $meta

try {
    foreach ($f in $Files) {
        if (-not (Test-Path $f)) { throw "File to sign not found: $f" }
        Write-Host "Signing $f with Azure Trusted Signing..."
        & $signtool sign /v /debug /fd SHA256 `
            /tr "http://timestamp.acs.microsoft.com" /td SHA256 `
            /dlib $dlib /dmdf $metaPath `
            $f
        if ($LASTEXITCODE -ne 0) { throw "signtool failed for $f (exit $LASTEXITCODE)" }
    }
} finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $metaPath
}
