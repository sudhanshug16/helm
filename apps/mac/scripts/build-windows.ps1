# Builds and packages Helm's Windows desktop app into:
#   - Helm_<version>_x64.zip  (self-update archive & portable bundle, includes Uninstall Helm.exe)
#   - Helm_<version>_x64.exe  (single-file per-user double-click installer, zero admin rights)
#   - SHA256SUMS.txt          (checksums for both)
#
# Also embeds multi-resolution Helm icon + VS_VERSION_INFO into helm.exe and sets /SUBSYSTEM:WINDOWS
# (no console window). Requires MSVC DevShell (rc.exe, link.exe, editbin.exe) and LLVM clang.
#
#   apps/mac/scripts/build-windows.ps1 [-Version 1.0.0] [-Release] [-HelmExe path] [-ResourcesDir dir] [-OutDir dir]
[CmdletBinding()]
param(
    [string]$Version = "0.0.0",
    [switch]$Release,
    [string]$HelmExe = "",
    [string]$ResourcesDir = "",
    [string]$OutDir = "",
    [switch]$Bare,
    [switch]$SkipInstaller,
    [scriptblock]$SignFile = $null
)

$ErrorActionPreference = "Stop"

$here = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$desktop = Join-Path (Split-Path -Parent $here) "desktop"
if (-not $ResourcesDir) { $ResourcesDir = Join-Path $desktop "resources" }
if (-not $OutDir) { $OutDir = Join-Path $here "build\windows" }

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

# Parse numeric X.Y.Z for Win32 FILEVERSION/PRODUCTVERSION
$verNums = @(0, 0, 0, 0)
if ($Version -match '^(\d+)\.(\d+)\.(\d+)') {
    $verNums = @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3], 0)
}
$verComma = ($verNums -join ",")

# -----------------------------------------------------------------------------
# 1. Generate multi-resolution helm.ico (16, 32, 48, 256 PNG-in-ICO) from icon.png
# -----------------------------------------------------------------------------
$iconPng = Join-Path $desktop "assets\icons\icon.png"
$icoPath = Join-Path $OutDir "helm.ico"

Add-Type -AssemblyName System.Drawing
function Build-MultiResIco {
    param([string]$SrcPng, [string]$OutIco)
    $sizes = @(16, 32, 48, 256)
    $pngChunks = New-Object System.Collections.Generic.List[byte[]]
    $srcBmp = $null
    try {
        if (Test-Path $SrcPng) {
            $srcBmp = [System.Drawing.Bitmap]::new($SrcPng)
        }
        foreach ($sz in $sizes) {
            $bmp = [System.Drawing.Bitmap]::new($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
            $g = [System.Drawing.Graphics]::FromImage($bmp)
            try {
                $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
                $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
                $g.Clear([System.Drawing.Color]::Transparent)
                if ($srcBmp) {
                    $g.DrawImage($srcBmp, 0, 0, $sz, $sz)
                } else {
                    $bg = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(255, 31, 36, 45))
                    $fg = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::White)
                    $g.FillRectangle($bg, 0, 0, $sz, $sz)
                    $bar = [Math]::Max(2, [int]($sz * 0.18))
                    $pad = [Math]::Max(2, [int]($sz * 0.2))
                    $g.FillRectangle($fg, $pad, $pad, $bar, $sz - 2 * $pad)
                    $g.FillRectangle($fg, $sz - $pad - $bar, $pad, $bar, $sz - 2 * $pad)
                    $g.FillRectangle($fg, $pad, [int](($sz - $bar) / 2), $sz - 2 * $pad, $bar)
                    $bg.Dispose(); $fg.Dispose()
                }
            } finally {
                $g.Dispose()
            }
            $ms = [System.IO.MemoryStream]::new()
            $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            $bmp.Dispose()
            $pngChunks.Add($ms.ToArray())
            $ms.Dispose()
        }
    } finally {
        if ($srcBmp) { $srcBmp.Dispose() }
    }

    $fs = [System.IO.File]::Create($OutIco)
    $bw = [System.IO.BinaryWriter]::new($fs)
    try {
        $bw.Write([uint16]0) # reserved
        $bw.Write([uint16]1) # ICO
        $bw.Write([uint16]$sizes.Count)
        $offset = 6 + (16 * $sizes.Count)
        for ($i = 0; $i -lt $sizes.Count; $i++) {
            $sz = $sizes[$i]
            $chunk = $pngChunks[$i]
            $bw.Write([byte]$(if ($sz -ge 256) { 0 } else { $sz }))
            $bw.Write([byte]$(if ($sz -ge 256) { 0 } else { $sz }))
            $bw.Write([byte]0) # palette
            $bw.Write([byte]0) # reserved
            $bw.Write([uint16]1) # planes
            $bw.Write([uint16]32) # bpp
            $bw.Write([uint32]$chunk.Length)
            $bw.Write([uint32]$offset)
            $offset += $chunk.Length
        }
        foreach ($chunk in $pngChunks) { $bw.Write($chunk) }
    } finally {
        $bw.Dispose()
        $fs.Dispose()
    }
}
Build-MultiResIco -SrcPng $iconPng -OutIco $icoPath

# -----------------------------------------------------------------------------
# 2. Win32 resource injection helper (copies RT_ICON, RT_GROUP_ICON, RT_VERSION
#    from a compiled resource-only DLL into helm.exe without losing its manifest)
# -----------------------------------------------------------------------------
if (-not ("HelmResPatcher" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class HelmResPatcher {
    private const uint LOAD_LIBRARY_AS_DATAFILE = 0x00000002;
    private delegate bool EnumResNameProc(IntPtr hModule, IntPtr lpszType, IntPtr lpszName, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadLibraryExW(string path, IntPtr hFile, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FreeLibrary(IntPtr hModule);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EnumResourceNamesW(IntPtr hModule, IntPtr lpszType, EnumResNameProc lpEnumFunc, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr FindResourceW(IntPtr hModule, IntPtr lpName, IntPtr lpType);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LoadResource(IntPtr hModule, IntPtr hResInfo);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LockResource(IntPtr hResData);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint SizeofResource(IntPtr hModule, IntPtr hResInfo);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr BeginUpdateResourceW(string pFileName, bool bDeleteExistingResources);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool UpdateResourceW(IntPtr hUpdate, IntPtr lpType, IntPtr lpName, ushort wLanguage, IntPtr lpData, uint cb);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool EndUpdateResourceW(IntPtr hUpdate, bool fDiscard);

    public static void CopyResources(string srcDll, string dstExe, int[] types) {
        IntPtr mod = LoadLibraryExW(srcDll, IntPtr.Zero, LOAD_LIBRARY_AS_DATAFILE);
        if (mod == IntPtr.Zero) throw new InvalidOperationException("LoadLibraryExW failed: " + Marshal.GetLastWin32Error());
        IntPtr upd = BeginUpdateResourceW(dstExe, false);
        if (upd == IntPtr.Zero) {
            FreeLibrary(mod);
            throw new InvalidOperationException("BeginUpdateResourceW failed: " + Marshal.GetLastWin32Error());
        }
        bool ok = false;
        try {
            foreach (int t in types) {
                IntPtr rt = new IntPtr(t);
                var names = new List<IntPtr>();
                EnumResourceNamesW(mod, rt, (h, ty, nm, lp) => { names.Add(nm); return true; }, IntPtr.Zero);
                foreach (IntPtr nm in names) {
                    IntPtr hr = FindResourceW(mod, nm, rt);
                    if (hr == IntPtr.Zero) continue;
                    uint sz = SizeofResource(mod, hr);
                    IntPtr hd = LoadResource(mod, hr);
                    IntPtr ptr = LockResource(hd);
                    if (ptr != IntPtr.Zero && sz > 0) {
                        if (!UpdateResourceW(upd, rt, nm, 0x0409, ptr, sz)) {
                            throw new InvalidOperationException("UpdateResourceW failed: " + Marshal.GetLastWin32Error());
                        }
                    }
                }
            }
            ok = EndUpdateResourceW(upd, false);
            if (!ok) throw new InvalidOperationException("EndUpdateResourceW failed: " + Marshal.GetLastWin32Error());
        } finally {
            if (!ok) EndUpdateResourceW(upd, true);
            FreeLibrary(mod);
        }
    }
}
"@
}

function Compile-ResourceFile {
    param([string]$RcPath, [string]$ResPath)
    & rc.exe /nologo /c65001 /fo $ResPath $RcPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "rc.exe failed for $RcPath (exit $LASTEXITCODE)" }
}

# -----------------------------------------------------------------------------
# 3. Build helm.exe (if not pre-built), embed Icon + VERSIONINFO, set /SUBSYSTEM:WINDOWS
# -----------------------------------------------------------------------------
if (-not $HelmExe) {
    $HelmExe = Join-Path $OutDir "helm-raw.exe"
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

$stagedExe = Join-Path $stage "helm.exe"
Copy-Item -Path $HelmExe -Destination $stagedExe

# Compile helm.rc (icon + PerMonitorV2/UTF-8 manifest + version info) -> resource DLL -> inject into staged helm.exe
$icoEsc = $icoPath.Replace('\', '\\')
$appManifest = Join-Path $OutDir "helm-app.manifest"
Set-Content -Path $appManifest -Encoding UTF8 -Value @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"
          xmlns:asmv3="urn:schemas-microsoft-com:asm.v3">
  <assemblyIdentity version="$($verNums[0]).$($verNums[1]).$($verNums[2]).0"
                    processorArchitecture="amd64"
                    name="Helm.Desktop"
                    type="win32"/>
  <description>Helm Desktop</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"
                        processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
  <asmv3:application>
    <asmv3:windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2, PerMonitor</dpiAwareness>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>
    </asmv3:windowsSettings>
  </asmv3:application>
</assembly>
"@
$appManEsc = $appManifest.Replace('\', '\\')
$helmRc = Join-Path $OutDir "helm-app.rc"
$helmRes = Join-Path $OutDir "helm-app.res"
$helmResDll = Join-Path $OutDir "helm-app-res.dll"
$modeFile = Join-Path $OutDir "helm-build-mode.txt"
$modeText = if ($Release) { "release" } else { "test" }
[System.IO.File]::WriteAllText($modeFile, $modeText, [System.Text.UTF8Encoding]::new($false))
$modeEsc = $modeFile.Replace('\', '\\')
Set-Content -Path $helmRc -Encoding Ascii -Value @"
#include <winver.h>
1 ICON "$icoEsc"
1 24 "$appManEsc"
100 10 "$modeEsc"
1 VERSIONINFO
FILEVERSION $verComma
PRODUCTVERSION $verComma
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS VOS_NT_WINDOWS32
FILETYPE VFT_APP
FILESUBTYPE 0x0L
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904B0"
        BEGIN
            VALUE "CompanyName",      "Helm"
            VALUE "FileDescription",  "Helm"
            VALUE "FileVersion",      "$Version"
            VALUE "InternalName",     "helm"
            VALUE "OriginalFilename", "helm.exe"
            VALUE "ProductName",      "Helm"
            VALUE "ProductVersion",   "$Version"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x0409, 1200
    END
END
"@
Compile-ResourceFile -RcPath $helmRc -ResPath $helmRes
& link.exe /NOLOGO /DLL /NOENTRY /MACHINE:X64 "/OUT:$helmResDll" $helmRes | Out-Null
if ($LASTEXITCODE -ne 0) { throw "link.exe resource DLL failed (exit $LASTEXITCODE)" }
# RT_ICON=3, RT_RCDATA=10, RT_GROUP_ICON=14, RT_VERSION=16, RT_MANIFEST=24
[HelmResPatcher]::CopyResources($helmResDll, $stagedExe, @(3, 10, 14, 16, 24))
Remove-Item -Force -ErrorAction SilentlyContinue $helmRc, $helmRes, $helmResDll, $appManifest, $modeFile

# Switch helm.exe to Windows GUI subsystem and ensure ASLR/DEP/High-Entropy VA are set.
& editbin.exe /NOLOGO /SUBSYSTEM:WINDOWS /DYNAMICBASE /HIGHENTROPYVA /NXCOMPAT $stagedExe | Out-Null
if ($LASTEXITCODE -ne 0) { throw "editbin.exe /SUBSYSTEM:WINDOWS /DYNAMICBASE /HIGHENTROPYVA /NXCOMPAT failed (exit $LASTEXITCODE)" }

# -----------------------------------------------------------------------------
# 4. Compile native single-file Win32 installer / uninstaller stub (asInvoker, no admin)
# -----------------------------------------------------------------------------
$instManifest = Join-Path $OutDir "helm-installer.manifest"
Set-Content -Path $instManifest -Encoding UTF8 -Value @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"
          xmlns:asmv3="urn:schemas-microsoft-com:asm.v3">
  <assemblyIdentity version="$($verNums[0]).$($verNums[1]).$($verNums[2]).0"
                    processorArchitecture="amd64"
                    name="Helm.Installer"
                    type="win32"/>
  <description>Helm Installer</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"
                        processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
  <asmv3:application>
    <asmv3:windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2, PerMonitor</dpiAwareness>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>
    </asmv3:windowsSettings>
  </asmv3:application>
</assembly>
"@

$instRc = Join-Path $OutDir "helm-installer.rc"
$instRes = Join-Path $OutDir "helm-installer.res"
$manEsc = $instManifest.Replace('\', '\\')
Set-Content -Path $instRc -Encoding Ascii -Value @"
#include <winver.h>
1 ICON "$icoEsc"
1 24 "$manEsc"
1 VERSIONINFO
FILEVERSION $verComma
PRODUCTVERSION $verComma
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS VOS_NT_WINDOWS32
FILETYPE VFT_APP
FILESUBTYPE 0x0L
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904B0"
        BEGIN
            VALUE "CompanyName",      "Helm"
            VALUE "FileDescription",  "Helm Installer"
            VALUE "FileVersion",      "$Version"
            VALUE "InternalName",     "helm-installer"
            VALUE "OriginalFilename", "Helm_${Version}_x64.exe"
            VALUE "ProductName",      "Helm"
            VALUE "ProductVersion",   "$Version"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x0409, 1200
    END
END
"@
Compile-ResourceFile -RcPath $instRc -ResPath $instRes

$stubExe = Join-Path $OutDir "helm-installer-stub.exe"
$stubObjDir = Join-Path $OutDir "installer-obj"
New-Item -ItemType Directory -Force -Path $stubObjDir | Out-Null
$winNative = Join-Path $here "native\windows"
& cl.exe /nologo /O2 /MT /W4 /WX /guard:cf /external:anglebrackets /external:W0 `
    /DWIN32_LEAN_AND_MEAN /DNOMINMAX /DUNICODE /D_UNICODE /D_CRT_SECURE_NO_WARNINGS `
    "/I$winNative" `
    "/Fo$stubObjDir\" `
    "/Fe:$stubExe" `
    (Join-Path $winNative "Installer.c") `
    (Join-Path $winNative "Zip.c") `
    /link $instRes `
    user32.lib shell32.lib gdi32.lib advapi32.lib bcrypt.lib ole32.lib comctl32.lib uuid.lib `
    /SUBSYSTEM:WINDOWS /GUARD:CF /DYNAMICBASE /HIGHENTROPYVA /NXCOMPAT /DEPENDENTLOADFLAG:0x800 | Out-Null
if ($LASTEXITCODE -ne 0) { throw "cl.exe failed building Windows installer stub (exit $LASTEXITCODE)" }
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $stubObjDir
Remove-Item -Force -ErrorAction SilentlyContinue $instRc, $instRes, $instManifest

# Ship Uninstall Helm.exe right inside the installed folder (and ZIP).
$uninstExe = Join-Path $stage "Uninstall Helm.exe"
Copy-Item -Path $stubExe -Destination $uninstExe
Copy-Item -Path (Join-Path $here "scripts\install-windows.ps1") -Destination (Join-Path $stage "install-windows.ps1")

# -----------------------------------------------------------------------------
# 5. Stage resources (VERSION, BUNDLE_ID, ardia-plugin, helmd.exe, web/)
# -----------------------------------------------------------------------------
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
    $stagedHelmd = Join-Path $resDst "bin\helmd.exe"
    Copy-Item -Path (Join-Path $ResourcesDir "bin\helmd.exe") -Destination $stagedHelmd
    Copy-Item -Recurse -Force -Path (Join-Path $ResourcesDir "web") -Destination (Join-Path $resDst "web")
    Get-ChildItem -Path (Join-Path $resDst "web") -Filter "*.map" -Recurse -File -ErrorAction SilentlyContinue | Remove-Item -Force
    if ($SignFile) { & $SignFile $stagedHelmd }
}

if ($SignFile) {
    & $SignFile $stagedExe
    & $SignFile $uninstExe
}

# -----------------------------------------------------------------------------
# 6. Create Helm_<version>_x64.zip (UTF-8 entries via System.IO.Compression)
# -----------------------------------------------------------------------------
$zipName = "Helm_${Version}_x64.zip"
$zipPath = Join-Path $OutDir $zipName
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }

Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stage,
    $zipPath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false,
    [System.Text.Encoding]::UTF8
)

# -----------------------------------------------------------------------------
# 7. Create single-file Helm_<version>_x64.exe = stub + ZIP + 24-byte HLMZ0001 footer
# -----------------------------------------------------------------------------
$exeName = "Helm_${Version}_x64.exe"
$exePath = Join-Path $OutDir $exeName
$sumLines = New-Object System.Collections.Generic.List[string]

if (-not $SkipInstaller) {
    if (Test-Path $exePath) { Remove-Item -Force $exePath }
    $stubBytes = [System.IO.File]::ReadAllBytes($stubExe)
    $zipBytes = [System.IO.File]::ReadAllBytes($zipPath)
    $outStream = [System.IO.File]::Create($exePath)
    try {
        $outStream.Write($stubBytes, 0, $stubBytes.Length)
        $zipOffset = [uint64]$stubBytes.Length
        $zipSize = [uint64]$zipBytes.Length
        $outStream.Write($zipBytes, 0, $zipBytes.Length)
        $magic = [System.Text.Encoding]::ASCII.GetBytes("HLMZ0001")
        $offBytes = [System.BitConverter]::GetBytes($zipOffset)
        $szBytes = [System.BitConverter]::GetBytes($zipSize)
        $outStream.Write($magic, 0, 8)
        $outStream.Write($offBytes, 0, 8)
        $outStream.Write($szBytes, 0, 8)
    } finally {
        $outStream.Dispose()
    }
    if ($SignFile) { & $SignFile $exePath }
    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    $exeHash = (Get-FileHash -Path $exePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $sumLines.Add("$exeHash  $exeName")
    [System.IO.File]::WriteAllText("$exePath.sha256", "$exeHash  $exeName`n", $utf8NoBom)
}

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$zipHash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
$sumLines.Add("$zipHash  $zipName")
[System.IO.File]::WriteAllText("$zipPath.sha256", "$zipHash  $zipName`n", $utf8NoBom)
[System.IO.File]::WriteAllText((Join-Path $OutDir "SHA256SUMS.txt"), (($sumLines -join "`n") + "`n"), $utf8NoBom)

Remove-Item -Recurse -Force $stage
Remove-Item -Force -ErrorAction SilentlyContinue $stubExe
Write-Output $zipPath
