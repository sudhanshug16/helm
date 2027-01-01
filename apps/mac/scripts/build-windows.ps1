# Packages Helm's Windows desktop app into Helm_<version>_x64.zip + SHA256SUMS.txt.
#
#   apps/mac/scripts/build-windows.ps1 [-Version 1.0.0] [-Release] [-HelmExe path] [-ResourcesDir dir] [-OutDir dir]
#
# Without -HelmExe, builds apps/mac/build/windows/helm.exe via Blood.
# Output matches packages/daemon/src/updates/release-client.ts (`Helm_<version>_x64.zip`).
[CmdletBinding()]
param(
    [string]$Version = "0.0.0",
    [switch]$Release,
    [string]$HelmExe = "",
    [string]$ResourcesDir = "",
    [string]$OutDir = "",
    [switch]$Bare
)

$ErrorActionPreference = "Stop"

$here = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$desktop = Join-Path (Split-Path -Parent $here) "desktop"
if (-not $ResourcesDir) { $ResourcesDir = Join-Path $desktop "resources" }
if (-not $OutDir) { $OutDir = Join-Path $here "build\windows" }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

if (-not $HelmExe) {
    $HelmExe = Join-Path $OutDir "helm.exe"
    Push-Location $here
    try {
        & blood build --release --opt=z --lto=thin -o $HelmExe
        if ($LASTEXITCODE -ne 0) { throw "blood build failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
}
if (-not (Test-Path $HelmExe)) { throw "helm.exe not found at $HelmExe" }

if (-not $Bare) {
    $helmd = Join-Path $ResourcesDir "bin\helmd.exe"
    $webIndex = Join-Path $ResourcesDir "web\index.html"
    if (-not (Test-Path $helmd) -or -not (Test-Path $webIndex)) {
        throw "Missing bin\helmd.exe or web\index.html in $ResourcesDir (pass -Bare to skip)."
    }
}

$stage = Join-Path $OutDir "stage-$Version"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
$resDst = Join-Path $stage "resources"
New-Item -ItemType Directory -Force -Path $resDst | Out-Null

Copy-Item -Path $HelmExe -Destination (Join-Path $stage "helm.exe")
Copy-Item -Path (Join-Path $here "scripts\install-windows.ps1") -Destination (Join-Path $stage "install-windows.ps1")

$bundleId = if ($Release) { "dev.helm.desktop" } else { "dev.helm.windows.test" }
Set-Content -Path (Join-Path $resDst "VERSION") -Encoding Ascii -Value $Version
Set-Content -Path (Join-Path $resDst "BUNDLE_ID") -Encoding Ascii -Value $bundleId
Set-Content -Path (Join-Path $resDst "INSTALL_KIND") -Encoding Ascii -Value "windows"
if ($env:HELM_SENTRY_DSN) { Set-Content -Path (Join-Path $resDst "SENTRY_DSN") -Encoding Ascii -Value $env:HELM_SENTRY_DSN }
if ($env:HELM_BACKEND_SENTRY_DSN) { Set-Content -Path (Join-Path $resDst "BACKEND_SENTRY_DSN") -Encoding Ascii -Value $env:HELM_BACKEND_SENTRY_DSN }

$pluginSrc = Join-Path $desktop "ardia-plugin"
if (Test-Path $pluginSrc) {
    $pluginDst = Join-Path $resDst "ardia-plugin"
    New-Item -ItemType Directory -Force -Path $pluginDst | Out-Null
    foreach ($item in @("plugin.json", "NOTICE", "src")) {
        $p = Join-Path $pluginSrc $item
        if (Test-Path $p) { Copy-Item -Recurse -Force -Path $p -Destination $pluginDst }
    }
}

if (-not $Bare) {
    New-Item -ItemType Directory -Force -Path (Join-Path $resDst "bin") | Out-Null
    Copy-Item -Path (Join-Path $ResourcesDir "bin\helmd.exe") -Destination (Join-Path $resDst "bin\helmd.exe")
    Copy-Item -Recurse -Force -Path (Join-Path $ResourcesDir "web") -Destination (Join-Path $resDst "web")
    Get-ChildItem -Path (Join-Path $resDst "web") -Filter "*.map" -Recurse -File -ErrorAction SilentlyContinue | Remove-Item -Force
}

$zipName = "Helm_${Version}_x64.zip"
$zipPath = Join-Path $OutDir $zipName
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }

Push-Location $stage
try {
    & tar.exe -a -cf $zipPath .
    if ($LASTEXITCODE -ne 0) { throw "tar.exe failed to create $zipPath (exit $LASTEXITCODE)" }
} finally {
    Pop-Location
}

$hash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
Set-Content -Path (Join-Path $OutDir "SHA256SUMS.txt") -Encoding Ascii -Value "$hash  $zipName"

Remove-Item -Recurse -Force $stage
Write-Output $zipPath
