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

function Test-SafeZipEntry {
    param([string]$EntryName)
    if ([string]::IsNullOrEmpty($EntryName)) { return $false }
    if ($EntryName.StartsWith("/") -or $EntryName.StartsWith("\")) { return $false }
    $trimmed = $EntryName.TrimEnd('/', '\')
    if ([string]::IsNullOrEmpty($trimmed)) { return $false }
    if ($trimmed.IndexOfAny([char[]]@(':', '<', '>', '"', '|', '?', '*')) -ge 0) { return $false }
    foreach ($seg in ($trimmed -split '[/\\]')) {
        if ([string]::IsNullOrEmpty($seg) -or $seg -eq "." -or $seg -eq "..") { return $false }
        if ($seg.EndsWith(".") -or $seg.EndsWith(" ")) { return $false }
        $base = ($seg -split '\.')[0].TrimEnd(' ').ToUpperInvariant()
        if ($base -match '^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$') { return $false }
    }
    return $true
}

function Expand-ZipSafely {
    param([string]$ZipPath, [string]$DestDir)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $destFull = [System.IO.Path]::GetFullPath($DestDir)
    if (-not $destFull.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
        $destFull += [System.IO.Path]::DirectorySeparatorChar
    }
    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        [int64]$totalBytes = 0
        foreach ($entry in $archive.Entries) {
            if (-not (Test-SafeZipEntry -EntryName $entry.FullName)) {
                throw "Refusing unsafe ZIP entry: $($entry.FullName)"
            }
            # Reject Unix symlink entries (mode 0xA000 in upper 16 bits of ExternalAttributes)
            $mode = ($entry.ExternalAttributes -shr 16) -band 0xF000
            if ($mode -eq 0xA000) {
                throw "Refusing symlink ZIP entry: $($entry.FullName)"
            }
            $totalBytes += $entry.Length
            if ($totalBytes -gt 1073741824) {
                throw "Archive exceeds extraction size limit."
            }
            $rel = $entry.FullName.Replace('/', '\')
            $target = [System.IO.Path]::GetFullPath((Join-Path $destFull $rel))
            if (-not $target.StartsWith($destFull, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "Archive entry escapes destination: $($entry.FullName)"
            }
            if ($entry.FullName.EndsWith("/") -or $entry.FullName.EndsWith("\")) {
                [System.IO.Directory]::CreateDirectory($target) | Out-Null
                continue
            }
            $parent = [System.IO.Path]::GetDirectoryName($target)
            if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null }
            $inStream = $entry.Open()
            try {
                $outStream = [System.IO.File]::Open($target, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
                try { $inStream.CopyTo($outStream) } finally { $outStream.Dispose() }
            } finally {
                $inStream.Dispose()
            }
        }
    } finally {
        $archive.Dispose()
    }
}

$tempUnpack = $null
try {
    if (-not $Source) {
        $Source = Split-Path -Parent $MyInvocation.MyCommand.Path
    }
    if ((Test-Path -LiteralPath $Source -PathType Leaf) -and $Source.EndsWith(".zip", [System.StringComparison]::OrdinalIgnoreCase)) {
        $tempUnpack = Join-Path $env:TEMP ("helm-install-" + [guid]::NewGuid().ToString("N"))
        if (Test-Path -LiteralPath $tempUnpack) { throw "Temporary staging path already exists: $tempUnpack" }
        [System.IO.Directory]::CreateDirectory($tempUnpack) | Out-Null
        if (([System.IO.File]::GetAttributes($tempUnpack) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing to extract into a reparse point: $tempUnpack"
        }
        Expand-ZipSafely -ZipPath $Source -DestDir $tempUnpack
        $srcDir = $tempUnpack
    } else {
        $srcDir = $Source
    }

    $srcExe = Join-Path $srcDir "helm.exe"
    if (-not (Test-Path -LiteralPath $srcExe)) {
        throw "No helm.exe found in $srcDir"
    }

    [System.IO.Directory]::CreateDirectory($InstallDir) | Out-Null
    if (([System.IO.File]::GetAttributes($InstallDir) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Refusing to install into a reparse point: $InstallDir"
    }

    function Copy-ReplacingRunning {
        param([string]$From, [string]$To)
        $parent = Split-Path -Parent $To
        if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null }
        if ((Test-Path -LiteralPath $To) -and (([System.IO.File]::GetAttributes($To) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
            throw "Refusing to overwrite reparse point: $To"
        }
        $tmp = "$To.new"
        Copy-Item -Force -LiteralPath $From -Destination $tmp
        if (Test-Path -LiteralPath $To) {
            try {
                Move-Item -Force -LiteralPath $tmp -Destination $To
                return
            } catch {
                $old = "$To.old"
                Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $old
                Move-Item -Force -LiteralPath $To -Destination $old
                Move-Item -Force -LiteralPath $tmp -Destination $To
                return
            }
        }
        Move-Item -Force -LiteralPath $tmp -Destination $To
    }

    $dstExe = Join-Path $InstallDir "helm.exe"
    Copy-ReplacingRunning -From $srcExe -To $dstExe

    $srcRes = Join-Path $srcDir "resources"
    if (Test-Path -LiteralPath $srcRes) {
        $srcResFull = (Get-Item -LiteralPath $srcRes).FullName
        $dstRes = Join-Path $InstallDir "resources"
        Get-ChildItem -LiteralPath $srcResFull -Recurse -File | ForEach-Object {
            $rel = $_.FullName.Substring($srcResFull.Length).TrimStart('\', '/')
            Copy-ReplacingRunning -From $_.FullName -To (Join-Path $dstRes $rel)
        }
    }

    # CLI shim directory for user PATH (`helm` -> `helmd.exe`)
    $shimDir = Join-Path $InstallDir "bin"
    [System.IO.Directory]::CreateDirectory($shimDir) | Out-Null
    $helmdRel = '..\resources\bin\helmd.exe'
    Set-Content -LiteralPath (Join-Path $shimDir "helm.cmd") -Encoding Ascii -Value @(
        "@echo off"
        "chcp 65001 >nul"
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
        Set-ItemProperty -Path "$hkcuBase\shell\open\command" -Name "(default)" -Value "`"$dstExe`" -- `"%1`""
    }

    # Start Menu shortcut (no admin rights required)
    if (-not $NoShortcuts) {
        [System.IO.Directory]::CreateDirectory($StartMenuDir) | Out-Null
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

    # Write per-user uninstaller alongside the app (properly escaped for single-quoted PS strings)
    $escProto = $ProtocolKey.Replace("'", "''")
    $escLnk = (Join-Path $StartMenuDir "Helm.lnk").Replace("'", "''")
    $escDir = $InstallDir.Replace("'", "''")
    $uninst = Join-Path $InstallDir "uninstall-windows.ps1"
    Set-Content -LiteralPath $uninst -Encoding UTF8 -Value @(
        '$ErrorActionPreference = "Continue"'
        "Remove-Item -LiteralPath 'HKCU:\$escProto' -Recurse -Force -ErrorAction SilentlyContinue"
        'Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "Helm" -ErrorAction SilentlyContinue'
        "Remove-Item -LiteralPath '$escLnk' -Force -ErrorAction SilentlyContinue"
        "Write-Host 'Helm unregistered. Remove $escDir after quitting Helm.'"
    )

    Write-Host "Installed Helm to $InstallDir"
    if ($Launch) {
        Start-Process -FilePath $dstExe
    }
} finally {
    if ($tempUnpack -and (Test-Path -LiteralPath $tempUnpack)) {
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $tempUnpack
    }
}
