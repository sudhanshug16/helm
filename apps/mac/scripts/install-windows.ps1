# Per-user Windows installer for Helm (zero administrator rights required).
# Installs Helm into %LOCALAPPDATA%\Programs\Helm, registers helm:// under HKCU\Software\Classes\helm,
# creates a Start Menu shortcut, adds a user CLI shim directory to HKCU\Environment\Path, and writes uninstall-windows.ps1.
#
#   powershell -ExecutionPolicy Bypass -File install-windows.ps1 [-Source path-to-zip-or-dir] [-InstallDir dir]
[CmdletBinding()]
param(
    [string]$Source = "",
    [string]$InstallDir = "",
    [string]$StartMenuDir = "",
    [string]$ProtocolKey = "Software\Classes\helm",
    [switch]$NoShortcuts,
    [switch]$NoPath,
    [switch]$Launch
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) {
    if (-not $env:LOCALAPPDATA) { throw "LOCALAPPDATA is not set." }
    $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\Helm"
}
if (-not $StartMenuDir) {
    $StartMenuDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
}

$tempUnpack = $null
try {
    if (-not $Source) {
        $Source = Split-Path -Parent $MyInvocation.MyCommand.Path
    }
    if ((Test-Path $Source -PathType Leaf) -and $Source.EndsWith(".zip", [System.StringComparison]::OrdinalIgnoreCase)) {
        $tempUnpack = Join-Path $env:TEMP ("helm-install-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        New-Item -ItemType Directory -Force -Path $tempUnpack | Out-Null
        & tar.exe -xf $Source -C $tempUnpack
        if ($LASTEXITCODE -ne 0) { throw "Could not unpack $Source (tar.exe exit $LASTEXITCODE)" }
        $srcDir = $tempUnpack
    } else {
        $srcDir = $Source
    }

    $srcExe = Join-Path $srcDir "helm.exe"
    if (-not (Test-Path $srcExe)) {
        throw "No helm.exe found in $srcDir"
    }

    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

    function Copy-ReplacingRunning {
        param([string]$From, [string]$To)
        $parent = Split-Path -Parent $To
        if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
        $tmp = "$To.new"
        Copy-Item -Force -Path $From -Destination $tmp
        if (Test-Path $To) {
            try {
                Move-Item -Force -Path $tmp -Destination $To
                return
            } catch {
                $old = "$To.old"
                Remove-Item -Force -ErrorAction SilentlyContinue $old
                Move-Item -Force -Path $To -Destination $old
                Move-Item -Force -Path $tmp -Destination $To
                return
            }
        }
        Move-Item -Force -Path $tmp -Destination $To
    }

    $dstExe = Join-Path $InstallDir "helm.exe"
    Copy-ReplacingRunning -From $srcExe -To $dstExe

    $srcRes = Join-Path $srcDir "resources"
    if (Test-Path $srcRes) {
        $srcResFull = (Get-Item -Path $srcRes).FullName
        $dstRes = Join-Path $InstallDir "resources"
        Get-ChildItem -Path $srcResFull -Recurse -File | ForEach-Object {
            $rel = $_.FullName.Substring($srcResFull.Length).TrimStart('\', '/')
            Copy-ReplacingRunning -From $_.FullName -To (Join-Path $dstRes $rel)
        }
    }

    # CLI shim directory for user PATH (`helm` -> `helmd.exe`)
    $shimDir = Join-Path $InstallDir "bin"
    New-Item -ItemType Directory -Force -Path $shimDir | Out-Null
    $helmdRel = '..\resources\bin\helmd.exe'
    Set-Content -Path (Join-Path $shimDir "helm.cmd") -Encoding Ascii -Value @(
        "@echo off"
        "`"%~dp0$helmdRel`" %*"
    )

    # Register helm:// under HKCU (no admin rights required)
    if ($ProtocolKey) {
        $hkcuBase = "HKCU:\$ProtocolKey"
        New-Item -Path $hkcuBase -Force | Out-Null
        Set-ItemProperty -Path $hkcuBase -Name "(default)" -Value "URL:Helm Protocol"
        Set-ItemProperty -Path $hkcuBase -Name "URL Protocol" -Value ""
        New-Item -Path "$hkcuBase\DefaultIcon" -Force | Out-Null
        Set-ItemProperty -Path "$hkcuBase\DefaultIcon" -Name "(default)" -Value "`"$dstExe`",0"
        New-Item -Path "$hkcuBase\shell\open\command" -Force | Out-Null
        Set-ItemProperty -Path "$hkcuBase\shell\open\command" -Name "(default)" -Value "`"$dstExe`" `"%1`""
    }

    # Start Menu shortcut (no admin rights required)
    if (-not $NoShortcuts) {
        New-Item -ItemType Directory -Force -Path $StartMenuDir | Out-Null
        $lnkPath = Join-Path $StartMenuDir "Helm.lnk"
        $wsh = New-Object -ComObject WScript.Shell
        $sc = $wsh.CreateShortcut($lnkPath)
        $sc.TargetPath = $dstExe
        $sc.WorkingDirectory = $InstallDir
        $sc.Description = "Helm Desktop"
        $sc.IconLocation = "$dstExe,0"
        $sc.Save()
    }

    # Add user CLI shim dir to HKCU\Environment\Path
    if (-not $NoPath) {
        $curPath = [Environment]::GetEnvironmentVariable("Path", "User")
        $parts = @()
        if ($curPath) { $parts = $curPath.Split(';') | Where-Object { $_ -and $_.Trim() -ne "" } }
        $has = $parts | Where-Object { $_.TrimEnd('\') -ieq $shimDir.TrimEnd('\') }
        if (-not $has) {
            $newPath = (($parts + $shimDir) -join ';')
            [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
        }
    }

    # Write per-user uninstaller alongside the app
    $uninst = Join-Path $InstallDir "uninstall-windows.ps1"
    Set-Content -Path $uninst -Encoding Ascii -Value @(
        '$ErrorActionPreference = "Continue"'
        "Remove-Item -Path 'HKCU:\$ProtocolKey' -Recurse -Force -ErrorAction SilentlyContinue"
        'Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "Helm" -ErrorAction SilentlyContinue'
        "Remove-Item -Path '$(Join-Path $StartMenuDir "Helm.lnk")' -Force -ErrorAction SilentlyContinue"
        "Write-Host 'Helm unregistered. Remove $InstallDir after quitting Helm.'"
    )

    Write-Host "Installed Helm to $InstallDir"
    if ($Launch) {
        Start-Process -FilePath $dstExe
    }
} finally {
    if ($tempUnpack -and (Test-Path $tempUnpack)) {
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tempUnpack
    }
}
