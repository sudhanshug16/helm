# End-to-end verification of the Windows Blood desktop app with the real Windows helmd.exe.
# Checks programmatically via Win32 (user32.dll) that:
#   1. Single-instance lock (helm_only_one) rejects a duplicate instance cleanly (exit 0).
#   2. helm.exe spawns real helmd.exe on a test port, verifies port ownership, and connects /ws/events.
#   3. The Win32 tray window ("HelmTrayWindow") exists and its real HMENU contains Helm's lines.
#   4. Live events from real helmd.exe arrive in helm.exe over /ws/events (verified via notice.json + update registration).
#   5. Triggering "Quit Helm" via Win32 WM_COMMAND ends BOTH helm.exe (exit 0) AND its spawned helmd.exe.
#   6. Attaching to a pre-existing helmd.exe works and Quit leaves that unowned helmd.exe running.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$HelmExe,
    [Parameter(Mandatory = $true)]
    [string]$ResourcesDir
)

$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class HelmWinProbe {
    public const uint WM_COMMAND = 0x0111;
    public const uint MF_BYPOSITION = 0x0400;
    public const uint MF_SEPARATOR = 0x0800;
    public const uint MF_GRAYED = 0x0001;
    public const uint MF_CHECKED = 0x0008;

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr FindWindowW(string lpClassName, string lpWindowName);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern IntPtr GetMenu(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetSubMenu(IntPtr hMenu, int nPos);

    [DllImport("user32.dll")]
    public static extern int GetMenuItemCount(IntPtr hMenu);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetMenuStringW(IntPtr hMenu, uint uIDItem, StringBuilder lpString, int cchMax, uint flags);

    [DllImport("user32.dll")]
    public static extern uint GetMenuItemID(IntPtr hMenu, int nPos);

    [DllImport("user32.dll")]
    public static extern uint GetMenuState(IntPtr hMenu, uint uId, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    public sealed class MenuEntry {
        public int Index;
        public uint CommandId;
        public bool IsSeparator;
        public bool IsDisabled;
        public bool IsChecked;
        public string Label;
    }

    public static IntPtr FindTrayWindow() {
        return FindWindowW("HelmTrayWindow", null);
    }

    public static string WindowText(IntPtr hwnd) {
        var sb = new StringBuilder(512);
        GetWindowTextW(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static uint WindowPid(IntPtr hwnd) {
        uint pid = 0;
        GetWindowThreadProcessId(hwnd, out pid);
        return pid;
    }

    public static List<MenuEntry> ReadTrayMenu(IntPtr hwnd) {
        var result = new List<MenuEntry>();
        IntPtr bar = GetMenu(hwnd);
        if (bar == IntPtr.Zero) return result;
        IntPtr popup = GetSubMenu(bar, 0);
        if (popup == IntPtr.Zero) return result;
        int count = GetMenuItemCount(popup);
        for (int i = 0; i < count; i++) {
            uint state = GetMenuState(popup, (uint)i, MF_BYPOSITION);
            bool sep = (state != 0xFFFFFFFFu) && ((state & MF_SEPARATOR) != 0);
            bool dis = (state != 0xFFFFFFFFu) && ((state & MF_GRAYED) != 0);
            bool chk = (state != 0xFFFFFFFFu) && ((state & MF_CHECKED) != 0);
            var sb = new StringBuilder(512);
            if (!sep) {
                GetMenuStringW(popup, (uint)i, sb, sb.Capacity, MF_BYPOSITION);
            }
            uint cmdId = GetMenuItemID(popup, i);
            result.Add(new MenuEntry {
                Index = i,
                CommandId = cmdId,
                IsSeparator = sep,
                IsDisabled = dis,
                IsChecked = chk,
                Label = sb.ToString()
            });
        }
        return result;
    }
}
"@

function Wait-Until {
    param(
        [string]$Label,
        [scriptblock]$Check,
        [int]$TimeoutSec = 25,
        [int]$IntervalMs = 200
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        $val = & $Check
        if ($val) { return $val }
        Start-Sleep -Milliseconds $IntervalMs
    }
    throw "Timed out after ${TimeoutSec}s waiting for: $Label"
}

function Dump-Logs {
    param([string]$Root)
    Write-Host "=== DIAGNOSTIC LOGS ($Root) ==="
    if (Test-Path $Root) {
        Write-Host "--- files under $Root ---"
        Get-ChildItem -Path $Root -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
            Write-Host ("  {0} ({1} bytes)" -f $_.FullName.Substring($Root.Length), $(if ($_.PSIsContainer) { "dir" } else { $_.Length }))
        }
    }
    foreach ($rel in @("app\logs\main.jsonl", "app\logs\errors.log", "app\menu.json", "helmd\logs\helmd-desktop.log")) {
        $p = Join-Path $Root $rel
        if (Test-Path $p) {
            Write-Host "--- $rel ---"
            Get-Content -Path $p -Tail 80 | ForEach-Object { Write-Host $_ }
        }
    }
}

function Invoke-HelmdRpc {
    param(
        [int]$Port,
        [string]$Token,
        [string]$Method,
        [hashtable]$Params
    )
    $body = @{ id = "win-ci"; method = $Method; params = $Params } | ConvertTo-Json -Depth 8 -Compress
    $headers = @{ Authorization = "Bearer $Token" }
    $resp = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/rpc" -Headers $headers -ContentType "application/json" -Body $body -TimeoutSec 10
    if ($resp.error) {
        throw "RPC $Method failed: $($resp.error | ConvertTo-Json -Compress)"
    }
    return $resp.result
}

function Start-HelmProcess {
    param(
        [string]$Room,
        [int]$Port,
        [string]$BundleId
    )
    $psi = [System.Diagnostics.ProcessStartInfo]::new($HelmExe)
    $psi.UseShellExecute = $false
    $psi.Environment["HELM_BUNDLE_ID"] = $BundleId
    $psi.Environment["HELM_VERSION"] = "0.0.0-win-trial"
    $psi.Environment["HELM_LOCAL_PORT"] = "$Port"
    $psi.Environment["HELM_DATA_DIR"] = (Join-Path $Room "helmd")
    $psi.Environment["HELM_APP_DIR"] = (Join-Path $Room "app")
    $psi.Environment["HELM_RESOURCES_DIR"] = $ResourcesDir
    $p = [System.Diagnostics.Process]::Start($psi)
    return $p
}

$room1 = Join-Path $env:RUNNER_TEMP ("helm-win-trial-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$room2 = Join-Path $env:RUNNER_TEMP ("helm-win-attach-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $room1, $room2 | Out-Null

$helm1 = $null
$helm2 = $null
$preHelmd = $null

try {
    # =========================================================================
    # PHASE 1: Spawn real helmd.exe, check tray window + HMENU + events + Quit
    # =========================================================================
    Write-Host "=== Phase 1: Spawn real helmd.exe on port 4342 ==="
    $helm1 = Start-HelmProcess -Room $room1 -Port 4342 -BundleId "dev.helm.windows.ci"

    # 1. Wait for Win32 tray window
    $hwnd = Wait-Until -Label "HelmTrayWindow" -TimeoutSec 20 -Check {
        if ($helm1.HasExited) {
            throw "helm.exe exited early with code $($helm1.ExitCode) before HelmTrayWindow appeared"
        }
        $w = [HelmWinProbe]::FindTrayWindow()
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm1.Id) { return $w }
        return $null
    }
    Write-Host ("Found HelmTrayWindow hwnd=0x{0:X} pid={1} title='{2}'" -f $hwnd.ToInt64(), $helm1.Id, [HelmWinProbe]::WindowText($hwnd))

    # 2. Verify single-instance lock (second instance must exit 0 promptly)
    Write-Host "Checking single-instance lock (helm_only_one)..."
    $dup = Start-HelmProcess -Room $room1 -Port 4342 -BundleId "dev.helm.windows.ci"
    if (-not $dup.WaitForExit(10000)) {
        $dup.Kill()
        throw "Duplicate helm.exe instance did not exit within 10s (helm_only_one failed)"
    }
    if ($dup.ExitCode -ne 0) {
        throw "Duplicate helm.exe exited with code $($dup.ExitCode), expected 0"
    }
    if ($helm1.HasExited) {
        throw "Primary helm.exe exited unexpectedly while testing single-instance lock"
    }
    Write-Host "PASS: Duplicate helm.exe exited cleanly (code 0) while primary kept running."

    # 3. Wait for real helmd.exe /health + listening to events
    $health = Wait-Until -Label "helmd.exe /health on 4342" -TimeoutSec 30 -Check {
        try {
            $r = Invoke-RestMethod -Uri "http://127.0.0.1:4342/health" -TimeoutSec 2
            if ($r.service -eq "helmd") { return $r }
        } catch {}
        return $null
    }
    Write-Host ("PASS: helmd.exe healthy on 4342 (podId=$($health.podId), version=$($health.version))")

    $tcpConn = Get-NetTCPConnection -LocalPort 4342 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $tcpConn) { throw "Could not find listening TCP connection on port 4342" }
    $helmdPid = [int]$tcpConn.OwningProcess
    Write-Host "Spawned helmd.exe PID=$helmdPid"

    $mainLog = Join-Path $room1 "app\logs\main.jsonl"
    Wait-Until -Label "listening to events in main.jsonl" -TimeoutSec 20 -Check {
        if (Test-Path $mainLog) {
            $txt = Get-Content -Path $mainLog -Raw
            if ($txt.Contains("listening to events")) { return $true }
        }
        return $false
    } | Out-Null
    Write-Host "PASS: helm.exe connected to helmd.exe /ws/events."

    # 4. Inspect real Win32 HMENU items
    $entries = Wait-Until -Label "Win32 HMENU populated with ready status" -TimeoutSec 15 -Check {
        $m = [HelmWinProbe]::ReadTrayMenu($hwnd)
        if ($m.Count -gt 0 -and ($m | Where-Object { $_.Label -like "Helm isn't set up yet*" })) {
            return ,$m
        }
        return $null
    }
    Write-Host "Win32 HMENU items ($($entries.Count)):"
    foreach ($e in $entries) {
        if ($e.IsSeparator) {
            Write-Host ("  [{0}] --- separator ---" -f $e.Index)
        } else {
            Write-Host ("  [{0}] id={1} disabled={2} checked={3} label='{4}'" -f $e.Index, $e.CommandId, $e.IsDisabled, $e.IsChecked, $e.Label)
        }
    }
    $labels = $entries | ForEach-Object { $_.Label }
    foreach ($required in @("Helm isn't set up yet", "Open Ardia", "Set Up*", "Quit Helm")) {
        if (-not ($labels | Where-Object { $_ -like $required })) {
            throw "Win32 HMENU missing expected item matching '$required'"
        }
    }
    $quitEntry = $entries | Where-Object { $_.Label -eq "Quit Helm" } | Select-Object -First 1
    if (-not $quitEntry -or $quitEntry.CommandId -lt 1000) {
        throw "Quit Helm menu entry has invalid Win32 command ID"
    }
    Write-Host "PASS: Real Win32 HMENU contains all expected lines (Quit command ID=$($quitEntry.CommandId))."

    # 5. Verify live events arrive from real helmd.exe over /ws/events
    $credsPath = Join-Path $room1 "helmd\credentials.json"
    $creds = Get-Content -Path $credsPath -Raw | ConvertFrom-Json
    $token = $creds.ownerToken
    if ([string]::IsNullOrWhiteSpace($token)) { throw "ownerToken missing in $credsPath" }

    $upd = Invoke-HelmdRpc -Port 4342 -Token $token -Method "system.update_status" -Params @{}
    $registered = $upd.clients | Where-Object { $_.clientKind -eq "desktop" }
    if (-not $registered) {
        throw "helmd.exe system.update_status did not list helm.exe as a connected desktop event client"
    }
    Write-Host ("PASS: helmd.exe registered desktop event stream clientId=$($registered[0].clientId)")

    $agents = Invoke-HelmdRpc -Port 4342 -Token $token -Method "agents.list" -Params @{}
    $roleId = $agents.roles[0].id
    $created = Invoke-HelmdRpc -Port 4342 -Token $token -Method "threads.create" -Params @{ roleId = $roleId; title = "Harbour plan"; kind = "side_chat" }
    $threadId = $created.thread.id
    Write-Host "Created real thread $threadId ('Harbour plan'); triggering run.finished event via threads.send..."
    Invoke-HelmdRpc -Port 4342 -Token $token -Method "threads.send" -Params @{ threadId = $threadId; content = "ping"; wake = $true } | Out-Null

    $noticePath = Join-Path $room1 "app\notice.json"
    $notice = Wait-Until -Label "live run.finished event delivered to helm.exe (notice.json)" -TimeoutSec 20 -Check {
        if (Test-Path $noticePath) {
            $raw = Get-Content -Path $noticePath -Raw
            if ($raw.Contains($threadId)) { return $raw }
        }
        return $null
    }
    Write-Host "PASS: Live event arrived from real helmd.exe -> notice.json: $notice"

    # 6. Trigger Quit via Win32 WM_COMMAND using the real HMENU command ID
    Write-Host ("Sending WM_COMMAND (id={0}) to HelmTrayWindow to trigger Quit Helm..." -f $quitEntry.CommandId)
    $posted = [HelmWinProbe]::PostMessageW($hwnd, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$quitEntry.CommandId), [IntPtr]::Zero)
    if (-not $posted) { throw "PostMessageW(WM_COMMAND) failed" }

    if (-not $helm1.WaitForExit(15000)) {
        throw "helm.exe did not exit within 15s after Quit Helm"
    }
    if ($helm1.ExitCode -ne 0) {
        throw "helm.exe exited with code $($helm1.ExitCode), expected 0"
    }
    Write-Host "PASS: helm.exe exited cleanly with code 0."

    Wait-Until -Label "spawned helmd.exe (PID=$helmdPid) exited" -TimeoutSec 15 -Check {
        return -not (Get-Process -Id $helmdPid -ErrorAction SilentlyContinue)
    } | Out-Null
    Write-Host "PASS: Spawned helmd.exe (PID=$helmdPid) also exited."

    if ([HelmWinProbe]::FindTrayWindow() -ne [IntPtr]::Zero) {
        throw "HelmTrayWindow still exists after Quit"
    }

    # Verify errors.log contains explicit unimplemented notices rather than silent failures
    $errLog = Join-Path $room1 "app\logs\errors.log"
    if (Test-Path $errLog) {
        Write-Host "--- errors.log (confirming unimplemented hooks report plainly) ---"
        Get-Content -Path $errLog | Select-Object -First 15 | ForEach-Object { Write-Host "  $_" }
    }

    # =========================================================================
    # PHASE 2: Attach to pre-existing helmd.exe on port 4344 (Quit leaves it up)
    # =========================================================================
    Write-Host ""
    Write-Host "=== Phase 2: Attach to pre-existing helmd.exe on port 4344 ==="
    $helmdExe = Join-Path $ResourcesDir "bin\helmd.exe"
    New-Item -ItemType Directory -Force -Path (Join-Path $room2 "helmd\home") | Out-Null
    $psi2 = [System.Diagnostics.ProcessStartInfo]::new($helmdExe)
    $psi2.UseShellExecute = $false
    $psi2.Environment["HELM_PORT"] = "4344"
    $psi2.Environment["HELM_HOST"] = "auto"
    $psi2.Environment["HELM_DATA_DIR"] = (Join-Path $room2 "helmd")
    $psi2.Environment["HELM_WEB_DIR"] = (Join-Path $ResourcesDir "web")
    $psi2.Environment["HELM_TAILSCALE"] = "0"
    $psi2.Environment["HELM_TELEMETRY"] = "0"
    $psi2.Environment["USERPROFILE"] = (Join-Path $room2 "helmd\home")
    $preHelmd = [System.Diagnostics.Process]::Start($psi2)

    Wait-Until -Label "pre-existing helmd.exe /health on 4344" -TimeoutSec 25 -Check {
        try {
            $r = Invoke-RestMethod -Uri "http://127.0.0.1:4344/health" -TimeoutSec 2
            if ($r.service -eq "helmd") { return $true }
        } catch {}
        return $false
    } | Out-Null

    $helm2 = Start-HelmProcess -Room $room2 -Port 4344 -BundleId "dev.helm.windows.ci.attach"
    $hwnd2 = Wait-Until -Label "HelmTrayWindow (attach)" -TimeoutSec 20 -Check {
        $w = [HelmWinProbe]::FindTrayWindow()
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm2.Id) { return $w }
        return $null
    }
    $entries2 = Wait-Until -Label "Win32 HMENU ready (attach)" -TimeoutSec 20 -Check {
        $m = [HelmWinProbe]::ReadTrayMenu($hwnd2)
        if ($m.Count -gt 0 -and ($m | Where-Object { $_.Label -like "Helm isn't set up yet*" })) { return ,$m }
        return $null
    }
    $quit2 = $entries2 | Where-Object { $_.Label -eq "Quit Helm" } | Select-Object -First 1
    [HelmWinProbe]::PostMessageW($hwnd2, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$quit2.CommandId), [IntPtr]::Zero) | Out-Null
    if (-not $helm2.WaitForExit(15000) -or $helm2.ExitCode -ne 0) {
        throw "Attached helm.exe did not exit cleanly (exit=$($helm2.ExitCode))"
    }
    Start-Sleep -Seconds 1
    if ($preHelmd.HasExited) {
        throw "Pre-existing unowned helmd.exe was killed when helm.exe quit!"
    }
    Write-Host "PASS: Attached helm.exe quit cleanly (code 0) and left pre-existing helmd.exe (PID=$($preHelmd.Id)) alive."
    Write-Host ""
    Write-Host "ALL WINDOWS VERIFICATION CHECKS PASSED."
} catch {
    $ErrorActionPreference = "Continue"
    Write-Host ("FAIL: {0}" -f $_.Exception.Message)
    Write-Host ("  at: {0}" -f $_.InvocationInfo.PositionMessage)
    if ($helm1) { Write-Host ("  helm1 pid={0} hasExited={1} exitCode={2}" -f $helm1.Id, $helm1.HasExited, $(if ($helm1.HasExited) { $helm1.ExitCode } else { "running" })) }
    $probeHwnd = [HelmWinProbe]::FindTrayWindow()
    Write-Host ("  FindWindowW(HelmTrayWindow) = 0x{0:X} (pid={1})" -f $probeHwnd.ToInt64(), $(if ($probeHwnd -ne [IntPtr]::Zero) { [HelmWinProbe]::WindowPid($probeHwnd) } else { 0 }))
    Dump-Logs -Root $room1
    Dump-Logs -Root $room2
    $helmdExe = Join-Path $ResourcesDir "bin\helmd.exe"
    if (Test-Path $helmdExe) {
        Write-Host "--- direct helmd.exe --version check ---"
        & $helmdExe --version 2>&1 | ForEach-Object { Write-Host "  $_" }
    }
    exit 1
} finally {
    foreach ($p in @($helm1, $helm2, $preHelmd)) {
        if ($p -and -not $p.HasExited) {
            try { $p.Kill() } catch {}
        }
    }
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $room1, $room2
}
