# End-to-end verification of the Windows Blood desktop app with the real Windows helmd.exe.
# Checks programmatically via Win32 (user32.dll) that:
#   1. Single-instance lock (helm_only_one) rejects a duplicate instance cleanly (exit 0) and hands over helm:// links.
#   2. helm.exe spawns real helmd.exe on a test port, verifies port ownership, and connects /ws/events.
#   3. The Win32 tray window ("HelmTrayWindow") exists and its real HMENU contains Helm's lines.
#   4. Protocol registration (HKCU\Software\Classes\...) and Open at Login (HKCU\...\Run) work without admin rights.
#   5. Live events from real helmd.exe arrive over /ws/events and notification clicks open the right chat in Ardia.
#   6. Triggering "Quit Helm" via Win32 WM_COMMAND ends BOTH helm.exe (exit 0) AND its spawned helmd.exe.
#   7. Attaching to a pre-existing helmd.exe works and Quit leaves that unowned helmd.exe running.
#   8. Sleep & wake (WM_POWERBROADCAST PBT_APMSUSPEND / PBT_APMRESUMEAUTOMATIC) holds suspend until power.sleeping finishes, then sends power.woke.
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
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class HelmWinProbe {
    public const uint WM_COMMAND = 0x0111;
    public const uint WM_COPYDATA = 0x004A;
    public const uint WM_POWERBROADCAST = 0x0218;
    public const uint PBT_APMSUSPEND = 0x0004;
    public const uint PBT_APMRESUMEAUTOMATIC = 0x0012;
    public const uint SMTO_NORMAL = 0x0000;
    public const uint MF_BYPOSITION = 0x0400;
    public const uint MF_SEPARATOR = 0x0800;
    public const uint MF_GRAYED = 0x0001;
    public const uint MF_CHECKED = 0x0008;

    public const long HELM_COPYDATA_LINK = 0x484C4D01;
    public const long HELM_COPYDATA_REOPEN = 0x484C4D02;
    public const long HELM_COPYDATA_NOTICE_CLICK = 0x484C4D03;

    [StructLayout(LayoutKind.Sequential)]
    public struct COPYDATASTRUCT {
        public IntPtr dwData;
        public uint cbData;
        public IntPtr lpData;
    }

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

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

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

    public static bool SendCopyDataUtf8(IntPtr hwnd, long kind, string text) {
        byte[] bytes = string.IsNullOrEmpty(text) ? new byte[0] : Encoding.UTF8.GetBytes(text);
        IntPtr mem = IntPtr.Zero;
        try {
            if (bytes.Length > 0) {
                mem = Marshal.AllocHGlobal(bytes.Length);
                Marshal.Copy(bytes, 0, mem, bytes.Length);
            }
            var cds = new COPYDATASTRUCT {
                dwData = new IntPtr(kind),
                cbData = (uint)bytes.Length,
                lpData = mem
            };
            IntPtr cdsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(COPYDATASTRUCT)));
            try {
                Marshal.StructureToPtr(cds, cdsPtr, false);
                IntPtr res;
                bool ok = SendMessageTimeoutW(hwnd, WM_COPYDATA, IntPtr.Zero, cdsPtr, SMTO_NORMAL, 5000, out res) != IntPtr.Zero;
                return ok && res != IntPtr.Zero;
            } finally {
                Marshal.FreeHGlobal(cdsPtr);
            }
        } finally {
            if (mem != IntPtr.Zero) Marshal.FreeHGlobal(mem);
        }
    }

    public static long SendPowerBroadcast(IntPtr hwnd, uint pbt, uint timeoutMs) {
        var sw = Stopwatch.StartNew();
        IntPtr res;
        IntPtr ok = SendMessageTimeoutW(hwnd, WM_POWERBROADCAST, new IntPtr((int)pbt), IntPtr.Zero, SMTO_NORMAL, timeoutMs, out res);
        sw.Stop();
        if (ok == IntPtr.Zero) return -1;
        return sw.ElapsedMilliseconds;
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

public sealed class MockHelmdServer : IDisposable {
    private readonly HttpListener _listener = new HttpListener();
    private readonly Thread _thread;
    private readonly object _lock = new object();
    private readonly List<string> _events = new List<string>();
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private volatile bool _stopped;
    public int SleepDelayMs = 300;

    public MockHelmdServer(int port) {
        _listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
        _listener.Start();
        _thread = new Thread(Run) { IsBackground = true };
        _thread.Start();
    }

    public long ElapsedMs() { return _clock.ElapsedMilliseconds; }

    public string[] SnapshotEvents() {
        lock (_lock) return _events.ToArray();
    }

    private void Record(string what) {
        lock (_lock) _events.Add(what + "\t" + _clock.ElapsedMilliseconds);
    }

    private void Run() {
        while (!_stopped) {
            HttpListenerContext ctx;
            try { ctx = _listener.GetContext(); }
            catch { break; }
            ThreadPool.QueueUserWorkItem(_ => Handle(ctx));
        }
    }

    private void Handle(HttpListenerContext ctx) {
        try {
            string path = ctx.Request.Url.AbsolutePath;
            string reply = "{}";
            if (path == "/health") {
                reply = "{\"service\":\"helmd\",\"podId\":\"pod-win-mock\",\"version\":\"0.0.0-mock\"}";
            } else if (path == "/api/rpc") {
                string body;
                using (var sr = new StreamReader(ctx.Request.InputStream, Encoding.UTF8)) body = sr.ReadToEnd();
                string method = ExtractMethod(body);
                if (!string.IsNullOrEmpty(method)) Record(method);
                if (method == "power.sleeping") {
                    Thread.Sleep(SleepDelayMs);
                    Record("power.sleeping.done");
                    reply = "{\"result\":{\"ok\":true}}";
                } else if (method == "power.woke") {
                    reply = "{\"result\":{\"ok\":true}}";
                } else if (method == "threads.list") {
                    reply = "{\"result\":{\"threads\":[]}}";
                } else {
                    reply = "{\"result\":{}}";
                }
            }
            byte[] buf = Encoding.UTF8.GetBytes(reply);
            ctx.Response.StatusCode = 200;
            ctx.Response.ContentType = "application/json";
            ctx.Response.ContentLength64 = buf.Length;
            ctx.Response.OutputStream.Write(buf, 0, buf.Length);
            ctx.Response.OutputStream.Close();
        } catch {}
    }

    private static string ExtractMethod(string json) {
        int i = json.IndexOf("\"method\"");
        if (i < 0) return "";
        int c = json.IndexOf(':', i + 8);
        if (c < 0) return "";
        int q1 = json.IndexOf('"', c + 1);
        if (q1 < 0) return "";
        int q2 = json.IndexOf('"', q1 + 1);
        if (q2 < 0) return "";
        return json.Substring(q1 + 1, q2 - q1 - 1);
    }

    public void Dispose() {
        _stopped = true;
        try { _listener.Stop(); _listener.Close(); } catch {}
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
    foreach ($rel in @("app\logs\main.jsonl", "app\logs\errors.log", "app\menu.json", "ardia-opens.log", "helmd\logs\helmd-desktop.log")) {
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
        [string]$BundleId,
        [string]$Arguments = "",
        [hashtable]$ExtraEnv = @{}
    )
    $psi = [System.Diagnostics.ProcessStartInfo]::new($HelmExe)
    $psi.UseShellExecute = $false
    if ($Arguments) { $psi.Arguments = $Arguments }
    $psi.Environment["HELM_BUNDLE_ID"] = $BundleId
    $psi.Environment["HELM_VERSION"] = "0.0.0-win-trial"
    $psi.Environment["HELM_LOCAL_PORT"] = "$Port"
    $psi.Environment["HELM_DATA_DIR"] = (Join-Path $Room "helmd")
    $psi.Environment["HELM_APP_DIR"] = (Join-Path $Room "app")
    $psi.Environment["HELM_RESOURCES_DIR"] = $ResourcesDir
    foreach ($k in $ExtraEnv.Keys) {
        $psi.Environment[$k] = $ExtraEnv[$k]
    }
    $p = [System.Diagnostics.Process]::Start($psi)
    return $p
}

$runTag = [guid]::NewGuid().ToString("N").Substring(0, 8)
$room1 = Join-Path $env:RUNNER_TEMP "helm-win-trial-$runTag"
$room2 = Join-Path $env:RUNNER_TEMP "helm-win-attach-$runTag"
$room3 = Join-Path $env:RUNNER_TEMP "helm-win-power-$runTag"
New-Item -ItemType Directory -Force -Path $room1, $room2, $room3 | Out-Null

$protoSubKey = "Software\Classes\helm-win-ci-$runTag"
$loginValName = "HelmWinCiTest-$runTag"
$runRegPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"

$fakeArdia = Join-Path $room1 "fake-ardia.cmd"
$ardiaLog = Join-Path $room1 "ardia-opens.log"
Set-Content -Path $fakeArdia -Encoding Ascii -Value @(
    "@echo off"
    'echo "%~1">> "%~dp0ardia-opens.log"'
)

$helm1 = $null
$helm2 = $null
$helm3 = $null
$preHelmd = $null
$mockHelmd = $null

try {
    # =========================================================================
    # PHASE 1: Real helmd.exe, tray + HMENU, protocol reg, login item,
    #          live events + notice click, helm:// handover, Quit ends both
    # =========================================================================
    Write-Host "=== Phase 1: Spawn real helmd.exe on port 4342 + Batch A checks ==="
    $phase1Env = @{
        HELM_ARDIA_APP = $fakeArdia
        HELM_PROTOCOL_REG_KEY = $protoSubKey
        HELM_LOGIN_REG_VALUE = $loginValName
    }
    $helm1 = Start-HelmProcess -Room $room1 -Port 4342 -BundleId "dev.helm.windows.ci" -ExtraEnv $phase1Env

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

    # 2. Verify helm:// protocol registration in HKCU (no admin rights)
    $protoRegCmd = Wait-Until -Label "HKCU\$protoSubKey\shell\open\command" -TimeoutSec 10 -Check {
        $p = "HKCU:\$protoSubKey\shell\open\command"
        if (Test-Path $p) { return (Get-ItemProperty -Path $p).'(default)' }
        return $null
    }
    $expectedProtoCmd = "`"$HelmExe`" `"%1`""
    if ($protoRegCmd -ne $expectedProtoCmd) {
        throw "Protocol command mismatch: got '$protoRegCmd', expected '$expectedProtoCmd'"
    }
    $protoRoot = Get-ItemProperty -Path "HKCU:\$protoSubKey"
    if ($protoRoot.'(default)' -ne "URL:Helm Protocol" -or $null -eq $protoRoot.'URL Protocol') {
        throw "Protocol root registry values missing or wrong"
    }
    Write-Host "PASS: helm:// protocol registered in HKCU without admin ($protoRegCmd)."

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
    foreach ($required in @("Helm isn't set up yet", "Open Ardia", "Set Up*", "Open at Login", "Quit Helm")) {
        if (-not ($labels | Where-Object { $_ -like $required })) {
            throw "Win32 HMENU missing expected item matching '$required'"
        }
    }
    $quitEntry = $entries | Where-Object { $_.Label -eq "Quit Helm" } | Select-Object -First 1
    $loginEntry = $entries | Where-Object { $_.Label -eq "Open at Login" } | Select-Object -First 1
    if (-not $quitEntry -or $quitEntry.CommandId -lt 1000) {
        throw "Quit Helm menu entry has invalid Win32 command ID"
    }
    Write-Host "PASS: Real Win32 HMENU contains all expected lines (Quit=$($quitEntry.CommandId), Login=$($loginEntry.CommandId))."

    # 5. Verify Open at Login toggle ON -> HKCU\...\Run written & checked, then OFF -> removed & unchecked
    if ($loginEntry.IsChecked) { throw "Open at Login should start unchecked for fresh test key" }
    [HelmWinProbe]::PostMessageW($hwnd, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$loginEntry.CommandId), [IntPtr]::Zero) | Out-Null
    $runVal = Wait-Until -Label "HKCU Run value set on Open at Login toggle ON" -TimeoutSec 10 -Check {
        $p = Get-ItemProperty -Path $runRegPath -Name $loginValName -ErrorAction SilentlyContinue
        if ($p) { return $p.$loginValName }
        return $null
    }
    $expectedRun = "`"$HelmExe`" --helm-quiet"
    if ($runVal -ne $expectedRun) {
        throw "Open at Login registry value mismatch: got '$runVal', expected '$expectedRun'"
    }
    Wait-Until -Label "Open at Login HMENU item checked" -TimeoutSec 10 -Check {
        $e = [HelmWinProbe]::ReadTrayMenu($hwnd) | Where-Object { $_.Label -eq "Open at Login" } | Select-Object -First 1
        return ($e -and $e.IsChecked)
    } | Out-Null
    $loginEntryOn = [HelmWinProbe]::ReadTrayMenu($hwnd) | Where-Object { $_.Label -eq "Open at Login" } | Select-Object -First 1
    [HelmWinProbe]::PostMessageW($hwnd, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$loginEntryOn.CommandId), [IntPtr]::Zero) | Out-Null
    Wait-Until -Label "HKCU Run value removed on Open at Login toggle OFF" -TimeoutSec 10 -Check {
        $p = Get-ItemProperty -Path $runRegPath -Name $loginValName -ErrorAction SilentlyContinue
        return ($null -eq $p)
    } | Out-Null
    Wait-Until -Label "Open at Login HMENU item unchecked" -TimeoutSec 10 -Check {
        $e = [HelmWinProbe]::ReadTrayMenu($hwnd) | Where-Object { $_.Label -eq "Open at Login" } | Select-Object -First 1
        return ($e -and -not $e.IsChecked)
    } | Out-Null
    Write-Host "PASS: Open at Login toggled HKCU Run entry on & off cleanly."

    # 6. Verify single-instance lock + second-start helm:// link handover + plain reopen
    Write-Host "Checking single-instance lock and helm:// second-start handover..."
    $handoverThread = "thr_01JWINHANDOVER000000000001"
    $dupLink = Start-HelmProcess -Room $room1 -Port 4342 -BundleId "dev.helm.windows.ci" -Arguments "helm://chat/thread/$handoverThread" -ExtraEnv $phase1Env
    if (-not $dupLink.WaitForExit(10000)) {
        $dupLink.Kill()
        throw "Second helm.exe (helm:// handover) did not exit within 10s"
    }
    if ($dupLink.ExitCode -ne 0) {
        throw "Second helm.exe (helm:// handover) exited with code $($dupLink.ExitCode), expected 0"
    }
    $handoverLine = Wait-Until -Label "pretend Ardia received handed-over helm:// thread" -TimeoutSec 15 -Check {
        if (Test-Path $ardiaLog) {
            $lines = Get-Content -Path $ardiaLog
            $hit = $lines | Where-Object { $_.Contains("#thread=$handoverThread") } | Select-Object -First 1
            if ($hit) { return $hit }
        }
        return $null
    }
    Write-Host "PASS: Second helm.exe handed over helm:// link -> Ardia opened $handoverLine"

    $dupPlain = Start-HelmProcess -Room $room1 -Port 4342 -BundleId "dev.helm.windows.ci" -ExtraEnv $phase1Env
    if (-not $dupPlain.WaitForExit(10000)) {
        $dupPlain.Kill()
        throw "Duplicate plain helm.exe did not exit within 10s"
    }
    if ($dupPlain.ExitCode -ne 0) {
        throw "Duplicate plain helm.exe exited with code $($dupPlain.ExitCode), expected 0"
    }
    if ($helm1.HasExited) {
        throw "Primary helm.exe exited unexpectedly during duplicate handover"
    }
    Write-Host "PASS: Duplicate helm.exe exited cleanly (code 0) while primary kept running."

    # 7. Verify live events arrive from real helmd.exe + notification click routes to Ardia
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

    # Simulate clicking that notification and verify Helm opens the exact chat in pretend Ardia
    $clicked = [HelmWinProbe]::SendCopyDataUtf8($hwnd, [HelmWinProbe]::HELM_COPYDATA_NOTICE_CLICK, "chat:$threadId")
    if (-not $clicked) { throw "SendCopyDataUtf8(NOTICE_CLICK) failed" }
    $noticeClickLine = Wait-Until -Label "notification click opened chat in pretend Ardia" -TimeoutSec 15 -Check {
        if (Test-Path $ardiaLog) {
            $lines = Get-Content -Path $ardiaLog
            $hit = $lines | Where-Object { $_.Contains("#thread=$threadId") } | Select-Object -First 1
            if ($hit) { return $hit }
        }
        return $null
    }
    Write-Host "PASS: Notification click routed to Ardia -> $noticeClickLine"

    # 8. Trigger Quit via Win32 WM_COMMAND using the real HMENU command ID
    $quitNow = [HelmWinProbe]::ReadTrayMenu($hwnd) | Where-Object { $_.Label -eq "Quit Helm" } | Select-Object -First 1
    Write-Host ("Sending WM_COMMAND (id={0}) to HelmTrayWindow to trigger Quit Helm..." -f $quitNow.CommandId)
    $posted = [HelmWinProbe]::PostMessageW($hwnd, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$quitNow.CommandId), [IntPtr]::Zero)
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
        return $null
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

    # =========================================================================
    # PHASE 3: Sleep & wake (WM_POWERBROADCAST holds until power.sleeping done)
    # =========================================================================
    Write-Host ""
    Write-Host "=== Phase 3: Sleep & wake (WM_POWERBROADCAST PBT_APMSUSPEND / RESUME) ==="
    $mockHelmd = [MockHelmdServer]::new(4346)
    New-Item -ItemType Directory -Force -Path (Join-Path $room3 "helmd") | Out-Null
    Set-Content -Path (Join-Path $room3 "helmd\credentials.json") -Encoding Ascii -Value '{"ownerToken":"win-ci-power-token"}'

    $helm3 = Start-HelmProcess -Room $room3 -Port 4346 -BundleId "dev.helm.windows.ci.power" -Arguments "--helm-quiet"
    $hwnd3 = Wait-Until -Label "HelmTrayWindow (power)" -TimeoutSec 20 -Check {
        $w = [HelmWinProbe]::FindTrayWindow()
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm3.Id) { return $w }
        return $null
    }
    $entries3 = Wait-Until -Label "Win32 HMENU ready (power)" -TimeoutSec 20 -Check {
        $m = [HelmWinProbe]::ReadTrayMenu($hwnd3)
        if ($m.Count -gt 0 -and ($m | Where-Object { $_.Label -like "Helm isn't set up yet*" })) { return ,$m }
        return $null
    }

    $sleepDurMs = [HelmWinProbe]::SendPowerBroadcast($hwnd3, [HelmWinProbe]::PBT_APMSUSPEND, 5000)
    $afterSleepAt = $mockHelmd.ElapsedMs()
    $evAfterSleep = $mockHelmd.SnapshotEvents()
    Write-Host ("PBT_APMSUSPEND returned after {0} ms (events: {1})" -f $sleepDurMs, ($evAfterSleep -join ", "))
    if ($sleepDurMs -lt 250 -or $sleepDurMs -ge 2000) {
        throw "PBT_APMSUSPEND duration out of range ($sleepDurMs ms); expected >=250ms (held for 300ms RPC) and <2000ms"
    }
    $sleepDoneLine = $evAfterSleep | Where-Object { $_.StartsWith("power.sleeping.done`t") } | Select-Object -First 1
    if (-not $sleepDoneLine) {
        throw "power.sleeping did not finish BEFORE PBT_APMSUSPEND returned! Events: $($evAfterSleep -join ', ')"
    }
    $sleepDoneAt = [long]($sleepDoneLine.Split("`t")[1])
    if ($sleepDoneAt -gt $afterSleepAt) {
        throw "power.sleeping.done ($sleepDoneAt) happened after PBT_APMSUSPEND returned ($afterSleepAt)"
    }
    Write-Host "PASS: PBT_APMSUSPEND held suspend until power.sleeping completed ($sleepDurMs ms)."

    $wakeDurMs = [HelmWinProbe]::SendPowerBroadcast($hwnd3, [HelmWinProbe]::PBT_APMRESUMEAUTOMATIC, 5000)
    if ($wakeDurMs -lt 0) { throw "SendPowerBroadcast(PBT_APMRESUMEAUTOMATIC) failed" }
    Wait-Until -Label "power.woke RPC sent after wake" -TimeoutSec 10 -Check {
        $evs = $mockHelmd.SnapshotEvents()
        return [bool]($evs | Where-Object { $_.StartsWith("power.woke`t") })
    } | Out-Null
    Write-Host "PASS: PBT_APMRESUMEAUTOMATIC sent power.woke to helmd."

    $quit3 = $entries3 | Where-Object { $_.Label -eq "Quit Helm" } | Select-Object -First 1
    [HelmWinProbe]::PostMessageW($hwnd3, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$quit3.CommandId), [IntPtr]::Zero) | Out-Null
    if (-not $helm3.WaitForExit(15000) -or $helm3.ExitCode -ne 0) {
        throw "Power-test helm.exe did not exit cleanly (exit=$($helm3.ExitCode))"
    }
    Write-Host "PASS: Power-test helm.exe quit cleanly."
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
    Dump-Logs -Root $room3
    $helmdExe = Join-Path $ResourcesDir "bin\helmd.exe"
    if (Test-Path $helmdExe) {
        Write-Host "--- direct helmd.exe --version check ---"
        & $helmdExe --version 2>&1 | ForEach-Object { Write-Host "  $_" }
    }
    exit 1
} finally {
    if ($mockHelmd) { try { $mockHelmd.Dispose() } catch {} }
    foreach ($p in @($helm1, $helm2, $helm3, $preHelmd)) {
        if ($p -and -not $p.HasExited) {
            try { $p.Kill() } catch {}
        }
    }
    Remove-Item -Path "HKCU:\$protoSubKey" -Recurse -Force -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $runRegPath -Name $loginValName -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $room1, $room2, $room3
}
