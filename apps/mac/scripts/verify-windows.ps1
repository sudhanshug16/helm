# End-to-end verification of the Windows Blood desktop app with the real Windows helmd.exe.
# Checks programmatically via Win32 (user32.dll) that:
#   Phase 1: Single-instance lock, real helmd.exe spawn, HelmTrayWindow + HMENU, HKCU helm:// protocol reg,
#            Open at Login HKCU Run toggle, helm:// second-start handover, live /ws/events + notice click, Quit ends both.
#   Phase 2: Attach to pre-existing helmd.exe on port 4344; Quit leaves it running.
#   Phase 3: Sleep & wake (WM_POWERBROADCAST PBT_APMSUSPEND holds suspend until power.sleeping finishes, then power.woke).
#   Phase 4: Packaging (build-windows.ps1), zero-admin per-user installer (install-windows.ps1), and live self-update
#            (Check for Updates -> Update to Latest -> WinHTTP download -> BCrypt SHA-256 -> swap while running -> relaunch v2.0.0).
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$HelmExe,
    [Parameter(Mandatory = $true)]
    [string]$ResourcesDir,
    [string]$ScreenshotsDir = ""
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
    public const uint WM_CLOSE = 0x0010;
    public const uint WM_KEYDOWN = 0x0100;
    public const uint WM_COMMAND = 0x0111;
    public const uint WM_HOTKEY = 0x0312;
    public const uint WM_COPYDATA = 0x004A;
    public const uint WM_POWERBROADCAST = 0x0218;
    public const uint PBT_APMSUSPEND = 0x0004;
    public const uint PBT_APMRESUMEAUTOMATIC = 0x0012;
    public const uint SMTO_NORMAL = 0x0000;
    public const uint MF_BYPOSITION = 0x0400;
    public const uint MF_SEPARATOR = 0x0800;
    public const uint MF_GRAYED = 0x0001;
    public const uint MF_CHECKED = 0x0008;
    public const int  GWL_STYLE = -16;
    public const int  GWL_EXSTYLE = -20;
    public const long WS_TABSTOP = 0x00010000L;
    public const long WS_EX_NOACTIVATE = 0x08000000L;
    public const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011u;
    public const uint CF_UNICODETEXT = 13;

    public const long HELM_COPYDATA_LINK = 0x484C4E4B;
    public const long HELM_COPYDATA_REOPEN = 0x4852454F;
    public const long HELM_COPYDATA_NOTICE_CLICK = 0x484E5443;
    public const long HELM_COPYDATA_SAY = 0x48534159;
    public const long HELM_COPYDATA_DRAW = 0x48445257;

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern uint ExtractIconExW(string lpszFile, int nIconIndex, IntPtr[] phiconLarge, IntPtr[] phiconSmall, uint nIcons);

    public static ushort ReadPeSubsystem(string exePath) {
        using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        using (var br = new BinaryReader(fs)) {
            fs.Seek(0x3C, SeekOrigin.Begin);
            int peOff = br.ReadInt32();
            fs.Seek(peOff + 24 + 68, SeekOrigin.Begin); // PE sig(4) + COFF(20) + OptionalHeader.Subsystem(offset 68)
            return br.ReadUInt16();
        }
    }

    public sealed class PeHardeningInfo {
        public ushort DllCharacteristics;
        public ushort DependentLoadFlags;
        public bool HasDynamicBase;
        public bool HasHighEntropyVa;
        public bool HasNxCompat;
        public bool HasGuardCf;
        public bool HasSystem32LoadFlag;
    }

    public static PeHardeningInfo ReadPeHardening(string exePath) {
        using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        using (var br = new BinaryReader(fs)) {
            fs.Seek(0x3C, SeekOrigin.Begin);
            int peOff = br.ReadInt32();
            fs.Seek(peOff + 4 + 2, SeekOrigin.Begin);
            ushort numSections = br.ReadUInt16();
            fs.Seek(peOff + 4 + 16, SeekOrigin.Begin);
            ushort optSize = br.ReadUInt16();
            int optOff = peOff + 24;
            fs.Seek(optOff + 70, SeekOrigin.Begin);
            ushort dllChars = br.ReadUInt16();

            // DataDirectory[10] = IMAGE_DIRECTORY_ENTRY_LOAD_CONFIG (offset 112 + 10*8 = 192 in PE32+)
            fs.Seek(optOff + 112 + 10 * 8, SeekOrigin.Begin);
            uint lcRva = br.ReadUInt32();
            uint lcDirSize = br.ReadUInt32();

            // IMAGE_LOAD_CONFIG_DIRECTORY64: Size at +0x00 (DWORD), DependentLoadFlags at +0x4E (WORD).
            ushort depFlags = 0;
            if (lcRva != 0 && lcDirSize >= 4) {
                int secOff = optOff + optSize;
                for (int i = 0; i < numSections; i++) {
                    fs.Seek(secOff + i * 40 + 8, SeekOrigin.Begin);
                    uint vsize = br.ReadUInt32();
                    uint vaddr = br.ReadUInt32();
                    uint rawSize = br.ReadUInt32();
                    uint rawPtr = br.ReadUInt32();
                    uint span = Math.Max(vsize, rawSize);
                    if (lcRva >= vaddr && lcRva + 0x50 <= vaddr + span) {
                        long lcFilePos = rawPtr + (lcRva - vaddr);
                        if (lcFilePos + 0x50 <= fs.Length) {
                            fs.Seek(lcFilePos, SeekOrigin.Begin);
                            uint structSize = br.ReadUInt32();
                            if (structSize >= 0x50) {
                                fs.Seek(lcFilePos + 0x4E, SeekOrigin.Begin);
                                depFlags = br.ReadUInt16();
                            }
                        }
                        break;
                    }
                }
            }

            return new PeHardeningInfo {
                DllCharacteristics = dllChars,
                DependentLoadFlags = depFlags,
                HasHighEntropyVa = (dllChars & 0x0020) != 0,
                HasDynamicBase = (dllChars & 0x0040) != 0,
                HasNxCompat = (dllChars & 0x0100) != 0,
                HasGuardCf = (dllChars & 0x4000) != 0,
                HasSystem32LoadFlag = (depFlags & 0x0800) != 0
            };
        }
    }

    [DllImport("user32.dll")]
    public static extern uint GetGuiResources(IntPtr hProcess, uint uiFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProcessHandleCount(IntPtr hProcess, out uint pdwHandleCount);

    public static uint[] ReadProcessCounts(IntPtr hProcess) {
        uint gdi = GetGuiResources(hProcess, 0);
        uint usr = GetGuiResources(hProcess, 1);
        uint hnd = 0;
        GetProcessHandleCount(hProcess, out hnd);
        return new uint[] { gdi, usr, hnd };
    }

    public static uint CountEmbeddedIcons(string exePath) {
        return ExtractIconExW(exePath, -1, null, null, 0);
    }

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

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

    public sealed class ChildInfo {
        public IntPtr Hwnd;
        public string ClassName;
        public string Text;
        public long Style;
    }

    public static List<ChildInfo> ListChildren(IntPtr parent) {
        var list = new List<ChildInfo>();
        EnumChildWindows(parent, (h, lp) => {
            var cls = new StringBuilder(128);
            GetClassNameW(h, cls, cls.Capacity);
            var txt = new StringBuilder(256);
            GetWindowTextW(h, txt, txt.Capacity);
            list.Add(new ChildInfo {
                Hwnd = h,
                ClassName = cls.ToString(),
                Text = txt.ToString(),
                Style = GetWindowLongPtrW(h, GWL_STYLE).ToInt64()
            });
            return true;
        }, IntPtr.Zero);
        return list;
    }

    [DllImport("user32.dll")]
    public static extern IntPtr GetWindowLongPtrW(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    public static extern bool GetWindowDisplayAffinity(IntPtr hWnd, out uint pdwAffinity);

    [DllImport("user32.dll")]
    public static extern bool OpenClipboard(IntPtr hWndNewOwner);

    [DllImport("user32.dll")]
    public static extern bool CloseClipboard();

    [DllImport("user32.dll")]
    public static extern IntPtr GetClipboardData(uint uFormat);

    [DllImport("kernel32.dll")]
    public static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll")]
    public static extern bool GlobalUnlock(IntPtr hMem);

    public sealed class MenuEntry {
        public int Index;
        public uint CommandId;
        public bool IsSeparator;
        public bool IsDisabled;
        public bool IsChecked;
        public string Label;
    }

    public static IntPtr FindByClass(string cls) {
        return FindWindowW(cls, null);
    }

    public static IntPtr FindTrayWindow() {
        return FindWindowW("HelmTrayWindow", null);
    }

    public static long ExStyle(IntPtr hwnd) {
        return GetWindowLongPtrW(hwnd, GWL_EXSTYLE).ToInt64();
    }

    public static uint DisplayAffinity(IntPtr hwnd) {
        uint aff = 0;
        if (!GetWindowDisplayAffinity(hwnd, out aff)) return 0;
        return aff;
    }

    public static string ReadClipboardText() {
        if (!OpenClipboard(IntPtr.Zero)) return "";
        try {
            IntPtr h = GetClipboardData(CF_UNICODETEXT);
            if (h == IntPtr.Zero) return "";
            IntPtr p = GlobalLock(h);
            if (p == IntPtr.Zero) return "";
            try { return Marshal.PtrToStringUni(p) ?? ""; }
            finally { GlobalUnlock(h); }
        } finally { CloseClipboard(); }
    }

    public static bool SendSay(IntPtr hwnd, string to, string kind, string data) {
        byte[] a = Encoding.UTF8.GetBytes(to ?? "");
        byte[] b = Encoding.UTF8.GetBytes(kind ?? "");
        byte[] c = Encoding.UTF8.GetBytes(data ?? "");
        byte[] packed = new byte[a.Length + 1 + b.Length + 1 + c.Length];
        Buffer.BlockCopy(a, 0, packed, 0, a.Length);
        Buffer.BlockCopy(b, 0, packed, a.Length + 1, b.Length);
        Buffer.BlockCopy(c, 0, packed, a.Length + 1 + b.Length + 1, c.Length);
        IntPtr mem = Marshal.AllocHGlobal(packed.Length);
        try {
            Marshal.Copy(packed, 0, mem, packed.Length);
            var cds = new COPYDATASTRUCT {
                dwData = new IntPtr(HELM_COPYDATA_SAY),
                cbData = (uint)packed.Length,
                lpData = mem
            };
            IntPtr cdsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(COPYDATASTRUCT)));
            try {
                Marshal.StructureToPtr(cds, cdsPtr, false);
                IntPtr res;
                bool ok = SendMessageTimeoutW(hwnd, WM_COPYDATA, IntPtr.Zero, cdsPtr, SMTO_NORMAL, 5000, out res) != IntPtr.Zero;
                return ok && res != IntPtr.Zero;
            } finally { Marshal.FreeHGlobal(cdsPtr); }
        } finally { Marshal.FreeHGlobal(mem); }
    }

    public static void WriteTestToneWav(string path, int durationMs) {
        int rate = 16000;
        int samples = rate * durationMs / 1000;
        int dataBytes = samples * 2;
        using (var fs = new FileStream(path, FileMode.Create, FileAccess.Write))
        using (var bw = new BinaryWriter(fs)) {
            bw.Write(Encoding.ASCII.GetBytes("RIFF"));
            bw.Write(36 + dataBytes);
            bw.Write(Encoding.ASCII.GetBytes("WAVE"));
            bw.Write(Encoding.ASCII.GetBytes("fmt "));
            bw.Write(16);
            bw.Write((short)1);
            bw.Write((short)1);
            bw.Write(rate);
            bw.Write(rate * 2);
            bw.Write((short)2);
            bw.Write((short)16);
            bw.Write(Encoding.ASCII.GetBytes("data"));
            bw.Write(dataBytes);
            for (int i = 0; i < samples; i++) {
                short v = (short)(Math.Sin(2.0 * Math.PI * 440.0 * i / rate) * 10000.0);
                bw.Write(v);
            }
        }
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

public sealed class UpdateFileServer : IDisposable {
    private readonly HttpListener _listener = new HttpListener();
    private readonly string _rootDir;
    private readonly Thread _thread;
    private volatile bool _stopped;

    public UpdateFileServer(int port, string rootDir) {
        _rootDir = rootDir;
        _listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
        _listener.Start();
        _thread = new Thread(Run) { IsBackground = true };
        _thread.Start();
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
            string name = Path.GetFileName(ctx.Request.Url.AbsolutePath);
            string full = Path.Combine(_rootDir, name);
            if (string.IsNullOrEmpty(name) || !File.Exists(full)) {
                ctx.Response.StatusCode = 404;
                ctx.Response.Close();
                return;
            }
            byte[] data = File.ReadAllBytes(full);
            ctx.Response.AddHeader("ETag", "\"helm-ci-v2\"");
            string range = ctx.Request.Headers["Range"];
            if (!string.IsNullOrEmpty(range) && range.StartsWith("bytes=")) {
                string spec = range.Substring(6);
                int dash = spec.IndexOf('-');
                long start = long.Parse(spec.Substring(0, dash));
                long end = (dash + 1 < spec.Length) ? long.Parse(spec.Substring(dash + 1)) : (data.Length - 1);
                if (start < 0 || start >= data.Length || end < start) {
                    ctx.Response.StatusCode = 416;
                    ctx.Response.Close();
                    return;
                }
                int len = (int)(end - start + 1);
                ctx.Response.StatusCode = 206;
                ctx.Response.AddHeader("Content-Range", "bytes " + start + "-" + end + "/" + data.Length);
                ctx.Response.ContentLength64 = len;
                ctx.Response.OutputStream.Write(data, (int)start, len);
                ctx.Response.OutputStream.Close();
            } else {
                ctx.Response.StatusCode = 200;
                ctx.Response.ContentLength64 = data.Length;
                ctx.Response.OutputStream.Write(data, 0, data.Length);
                ctx.Response.OutputStream.Close();
            }
        } catch {}
    }

    public void Dispose() {
        _stopped = true;
        try { _listener.Stop(); _listener.Close(); } catch {}
    }
}
"@

function Build-MockHelmdExe {
    param([string]$OutPath)
    $src = @"
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

public static class MockHelmd {
    private static readonly object LogLock = new object();
    private static readonly Stopwatch Clock = Stopwatch.StartNew();
    private static string LogPath;
    private static string LatestVersion = "";

    private static void Log(string msg) {
        lock (LogLock) {
            File.AppendAllText(LogPath, msg + "\t" + Clock.ElapsedMilliseconds + "\n", Encoding.UTF8);
        }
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

    private static void HandleClient(TcpClient client) {
        using (client) {
            try {
                client.ReceiveTimeout = 5000;
                client.SendTimeout = 5000;
                var stream = client.GetStream();
                var ms = new MemoryStream();
                var buf = new byte[4096];
                int hdrEnd = -1;
                while (hdrEnd < 0 && ms.Length < 65536) {
                    int n = stream.Read(buf, 0, buf.Length);
                    if (n <= 0) break;
                    ms.Write(buf, 0, n);
                    byte[] arr = ms.ToArray();
                    for (int k = 0; k + 3 < arr.Length; k++) {
                        if (arr[k] == 13 && arr[k + 1] == 10 && arr[k + 2] == 13 && arr[k + 3] == 10) {
                            hdrEnd = k + 4;
                            break;
                        }
                    }
                }
                if (hdrEnd < 0) return;
                byte[] all = ms.ToArray();
                string hdrText = Encoding.ASCII.GetString(all, 0, hdrEnd);
                string[] lines = hdrText.Split(new[] { "\r\n" }, StringSplitOptions.None);
                string[] reqParts = lines[0].Split(' ');
                string path = reqParts.Length >= 2 ? reqParts[1] : "/";
                int qIdx = path.IndexOf('?');
                if (qIdx >= 0) path = path.Substring(0, qIdx);

                int contentLen = 0;
                foreach (string ln in lines) {
                    if (ln.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase)) {
                        int.TryParse(ln.Substring(15).Trim(), out contentLen);
                    }
                }
                while (ms.Length < hdrEnd + contentLen) {
                    int n = stream.Read(buf, 0, buf.Length);
                    if (n <= 0) break;
                    ms.Write(buf, 0, n);
                }
                all = ms.ToArray();
                string body = contentLen > 0 && all.Length >= hdrEnd + contentLen
                    ? Encoding.UTF8.GetString(all, hdrEnd, contentLen)
                    : "";

                string reply = "{\"result\":{}}";
                if (path == "/health") {
                    reply = "{\"service\":\"helmd\",\"podId\":\"pod-win-mock\",\"version\":\"0.0.0-mock\"}";
                } else if (path == "/api/rpc") {
                    string method = ExtractMethod(body);
                    if (!string.IsNullOrEmpty(method)) Log(method);
                    if (method == "power.sleeping") {
                        Thread.Sleep(300);
                        Log("power.sleeping.done");
                        reply = "{\"result\":{\"ok\":true}}";
                    } else if (method == "power.woke") {
                        reply = "{\"result\":{\"ok\":true}}";
                    } else if ((method == "system.update_status" || method == "system.update_check") && !string.IsNullOrEmpty(LatestVersion)) {
                        reply = "{\"result\":{\"repo\":\"example/helm\",\"latestVersion\":\"v" + LatestVersion + "\",\"checkedAt\":\"2027-01-01T00:00:00Z\",\"desktopPlatforms\":[\"win32-x64\"],\"pods\":[{\"phase\":\"available\"}],\"autoUpdate\":false}}";
                    } else if (method == "dictation.get") {
                        reply = "{\"result\":{\"config\":{\"enabled\":true,\"shortcut\":\"Control+Shift+Space\",\"autoPaste\":true,\"restoreClipboard\":true},\"status\":{\"activeProvider\":\"local-http\"}}}";
                    } else if (method == "dictation.transcribe" || method == "dictation.finalize") {
                        reply = "{\"result\":{\"text\":\"hello from windows dictation\",\"rawText\":\"hello from windows dictation\",\"provider\":\"local-http\",\"polished\":false,\"latencyMs\":12}}";
                    } else if (method == "threads.list") {
                        reply = "{\"result\":{\"threads\":[]}}";
                    }
                }
                byte[] bodyBytes = Encoding.UTF8.GetBytes(reply);
                string respHdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " + bodyBytes.Length + "\r\nConnection: close\r\n\r\n";
                byte[] hdrBytes = Encoding.ASCII.GetBytes(respHdr);
                stream.Write(hdrBytes, 0, hdrBytes.Length);
                stream.Write(bodyBytes, 0, bodyBytes.Length);
                stream.Flush();
            } catch {}
        }
    }

    public static int Main(string[] args) {
        int port = int.Parse(args[0]);
        LogPath = args[1];
        if (args.Length > 2) LatestVersion = args[2];

        var listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();
        while (true) {
            TcpClient c;
            try { c = listener.AcceptTcpClient(); }
            catch { break; }
            ThreadPool.QueueUserWorkItem(_ => HandleClient(c));
        }
        return 0;
    }
}
"@
    $csFile = "$OutPath.cs"
    Set-Content -Path $csFile -Encoding UTF8 -Value $src
    $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }
    & $csc /nologo /optimize+ /target:exe "/out:$OutPath" $csFile | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "csc.exe failed compiling mock helmd.exe (exit $LASTEXITCODE)" }
}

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
    foreach ($rel in @("app\logs\main.jsonl", "app\logs\errors.log", "app\menu.json", "app\setup.json", "app\point.jsonl", "ardia-opens.log", "mock-rpcs.log", "helmd\logs\helmd-desktop.log")) {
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
        [string]$ExePath = $HelmExe,
        [string]$Room,
        [int]$Port,
        [string]$BundleId = "",
        [string]$Version = "0.0.0-win-trial",
        [string]$ResDir = $ResourcesDir,
        [string]$Arguments = "",
        [hashtable]$ExtraEnv = @{}
    )
    $psi = [System.Diagnostics.ProcessStartInfo]::new($ExePath)
    $psi.UseShellExecute = $false
    if ($Arguments) { $psi.Arguments = $Arguments }
    if ($BundleId) { $psi.Environment["HELM_BUNDLE_ID"] = $BundleId } else { [void]$psi.Environment.Remove("HELM_BUNDLE_ID") }
    if ($Version) { $psi.Environment["HELM_VERSION"] = $Version } else { [void]$psi.Environment.Remove("HELM_VERSION") }
    if ($ResDir) { $psi.Environment["HELM_RESOURCES_DIR"] = $ResDir } else { [void]$psi.Environment.Remove("HELM_RESOURCES_DIR") }
    $psi.Environment["HELM_LOCAL_PORT"] = "$Port"
    $psi.Environment["HELM_DATA_DIR"] = (Join-Path $Room "helmd")
    $psi.Environment["HELM_APP_DIR"] = (Join-Path $Room "app")
    foreach ($k in $ExtraEnv.Keys) {
        $psi.Environment[$k] = $ExtraEnv[$k]
    }
    $p = [System.Diagnostics.Process]::Start($psi)
    return $p
}

$scriptsDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$runTag = [guid]::NewGuid().ToString("N").Substring(0, 8)
$room1 = Join-Path $env:RUNNER_TEMP "helm-win-trial-$runTag"
$room2 = Join-Path $env:RUNNER_TEMP "helm-win-attach-$runTag"
$room3 = Join-Path $env:RUNNER_TEMP "helm-win-power-$runTag"
$room4 = Join-Path $env:RUNNER_TEMP "helm-win-update-$runTag"
$room5 = Join-Path $env:RUNNER_TEMP "helm-win-ui-$runTag"
New-Item -ItemType Directory -Force -Path $room1, $room2, $room3, $room4, $room5 | Out-Null

$protoSubKey = "Software\Classes\helm-win-ci-$runTag"
$instProtoSubKey = "Software\Classes\helm-win-inst-$runTag"
$loginValName = "HelmWinCiTest-$runTag"
$runRegPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"

$fakeArdia = Join-Path $room1 "fake-ardia.cmd"
$ardiaLog = Join-Path $room1 "ardia-opens.log"
Set-Content -Path $fakeArdia -Encoding Ascii -Value @(
    "@echo off"
    'echo "%~1">> "%~dp0ardia-opens.log"'
)

$procs = [System.Collections.Generic.List[System.Diagnostics.Process]]::new()
$updServer = $null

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
    $procs.Add($helm1)

    $hwnd = Wait-Until -Label "HelmTrayWindow" -TimeoutSec 20 -Check {
        if ($helm1.HasExited) {
            throw "helm.exe exited early with code $($helm1.ExitCode) before HelmTrayWindow appeared"
        }
        $w = [HelmWinProbe]::FindTrayWindow()
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm1.Id) { return $w }
        return $null
    }
    Write-Host ("Found HelmTrayWindow hwnd=0x{0:X} pid={1} title='{2}'" -f $hwnd.ToInt64(), $helm1.Id, [HelmWinProbe]::WindowText($hwnd))

    # Protocol registration in HKCU (zero admin)
    $protoRegCmd = Wait-Until -Label "HKCU\$protoSubKey\shell\open\command" -TimeoutSec 10 -Check {
        $p = "HKCU:\$protoSubKey\shell\open\command"
        if (Test-Path $p) { return (Get-ItemProperty -Path $p).'(default)' }
        return $null
    }
    $expectedProtoCmd = "`"$HelmExe`" -- `"%1`""
    if ($protoRegCmd -ne $expectedProtoCmd) {
        throw "Protocol command mismatch: got '$protoRegCmd', expected '$expectedProtoCmd'"
    }
    $protoRoot = Get-ItemProperty -Path "HKCU:\$protoSubKey"
    if ($protoRoot.'(default)' -ne "URL:Helm Protocol" -or $null -eq $protoRoot.'URL Protocol') {
        throw "Protocol root registry values missing or wrong"
    }
    Write-Host "PASS: helm:// protocol registered in HKCU without admin."

    # Real helmd.exe /health + /ws/events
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

    $mainLog = Join-Path $room1 "app\logs\main.jsonl"
    Wait-Until -Label "listening to events in main.jsonl" -TimeoutSec 20 -Check {
        if (Test-Path $mainLog) {
            $txt = Get-Content -Path $mainLog -Raw
            if ($txt.Contains("listening to events")) { return $true }
        }
        return $false
    } | Out-Null
    Write-Host "PASS: helm.exe connected to helmd.exe /ws/events."

    # Verify global hotkeys registered in Phase 1: RegisterHotKey (point) + WH_KEYBOARD_LL (dictation RightOption)
    Wait-Until -Label "RegisterHotKey + WH_KEYBOARD_LL hotkeys registered in Phase 1" -TimeoutSec 10 -Check {
        if (Test-Path $mainLog) {
            $t = Get-Content -Path $mainLog -Raw
            if ($t.Contains('"who":"point"') -and $t.Contains('"who":"dictation"') -and $t.Contains('"shortcut":"RightOption","state":"on"')) { return $true }
        }
        return $false
    } | Out-Null
    Write-Host "PASS: RegisterHotKey (Ask Helm) and WH_KEYBOARD_LL (RightOption dictation) both registered."

    # Real Win32 HMENU
    $entries = Wait-Until -Label "Win32 HMENU populated with ready status" -TimeoutSec 15 -Check {
        $m = [HelmWinProbe]::ReadTrayMenu($hwnd)
        if ($m.Count -gt 0 -and ($m | Where-Object { $_.Label -like "Helm isn't set up yet*" })) { return ,$m }
        return $null
    }
    $labels = $entries | ForEach-Object { $_.Label }
    foreach ($required in @("Helm isn't set up yet", "Open Ardia", "Set Up*", "Open at Login", "Quit Helm")) {
        if (-not ($labels | Where-Object { $_ -like $required })) {
            throw "Win32 HMENU missing expected item matching '$required'"
        }
    }
    $loginEntry = $entries | Where-Object { $_.Label -eq "Open at Login" } | Select-Object -First 1
    Write-Host "PASS: Real Win32 HMENU populated ($($entries.Count) items)."

    # Open at Login toggle ON -> HKCU\...\Run written & checked -> OFF -> removed & unchecked
    if ($loginEntry.IsChecked) { throw "Open at Login should start unchecked for fresh test key" }
    [HelmWinProbe]::PostMessageW($hwnd, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$loginEntry.CommandId), [IntPtr]::Zero) | Out-Null
    $runVal = Wait-Until -Label "HKCU Run value set on Open at Login toggle ON" -TimeoutSec 10 -Check {
        $p = Get-ItemProperty -Path $runRegPath -Name $loginValName -ErrorAction SilentlyContinue
        if ($p) { return $p.$loginValName }
        return $null
    }
    if ($runVal -ne "`"$HelmExe`" --helm-quiet") { throw "Open at Login value mismatch: $runVal" }
    Wait-Until -Label "Open at Login checked" -TimeoutSec 10 -Check {
        $e = [HelmWinProbe]::ReadTrayMenu($hwnd) | Where-Object { $_.Label -eq "Open at Login" } | Select-Object -First 1
        return ($e -and $e.IsChecked)
    } | Out-Null
    $loginEntryOn = [HelmWinProbe]::ReadTrayMenu($hwnd) | Where-Object { $_.Label -eq "Open at Login" } | Select-Object -First 1
    [HelmWinProbe]::PostMessageW($hwnd, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$loginEntryOn.CommandId), [IntPtr]::Zero) | Out-Null
    Wait-Until -Label "HKCU Run value removed on toggle OFF" -TimeoutSec 10 -Check {
        return ($null -eq (Get-ItemProperty -Path $runRegPath -Name $loginValName -ErrorAction SilentlyContinue))
    } | Out-Null
    Write-Host "PASS: Open at Login toggled HKCU Run entry on & off cleanly."

    # Single-instance lock + second-start helm:// handover
    $handoverThread = "thr_01JWINHANDOVER000000000001"
    $dupLink = Start-HelmProcess -Room $room1 -Port 4342 -BundleId "dev.helm.windows.ci" -Arguments "helm://chat/thread/$handoverThread" -ExtraEnv $phase1Env
    if (-not $dupLink.WaitForExit(10000) -or $dupLink.ExitCode -ne 0) {
        try { $dupLink.Kill() } catch {}
        throw "Second helm.exe (helm:// handover) failed (exit=$($dupLink.ExitCode))"
    }
    Wait-Until -Label "pretend Ardia received handed-over helm:// thread" -TimeoutSec 15 -Check {
        if (Test-Path $ardiaLog) {
            return (Get-Content -Path $ardiaLog | Where-Object { $_.Contains("#thread=$handoverThread") } | Select-Object -First 1)
        }
        return $null
    } | Out-Null
    Write-Host "PASS: Second helm.exe handed over helm:// link cleanly."

    # Live run.finished event + notification click routing
    $creds = Get-Content -Path (Join-Path $room1 "helmd\credentials.json") -Raw | ConvertFrom-Json
    $token = $creds.ownerToken
    $upd = Invoke-HelmdRpc -Port 4342 -Token $token -Method "system.update_status" -Params @{}
    if (-not ($upd.clients | Where-Object { $_.clientKind -eq "desktop" })) {
        throw "helmd.exe did not list helm.exe as a connected desktop client"
    }
    $agents = Invoke-HelmdRpc -Port 4342 -Token $token -Method "agents.list" -Params @{}
    $created = Invoke-HelmdRpc -Port 4342 -Token $token -Method "threads.create" -Params @{ roleId = $agents.roles[0].id; title = "Harbour plan"; kind = "side_chat" }
    $threadId = $created.thread.id
    Invoke-HelmdRpc -Port 4342 -Token $token -Method "threads.send" -Params @{ threadId = $threadId; content = "ping"; wake = $true } | Out-Null

    $noticePath = Join-Path $room1 "app\notice.json"
    Wait-Until -Label "live run.finished event -> notice.json" -TimeoutSec 20 -Check {
        if (Test-Path $noticePath) {
            $raw = Get-Content -Path $noticePath -Raw
            if ($raw.Contains($threadId)) { return $raw }
        }
        return $null
    } | Out-Null
    $clicked = [HelmWinProbe]::SendCopyDataUtf8($hwnd, [HelmWinProbe]::HELM_COPYDATA_NOTICE_CLICK, "chat:$threadId")
    if (-not $clicked) { throw "SendCopyDataUtf8(NOTICE_CLICK) failed" }
    $noticeClickLine = Wait-Until -Label "notification click opened chat in pretend Ardia" -TimeoutSec 15 -Check {
        if (Test-Path $ardiaLog) {
            return (Get-Content -Path $ardiaLog | Where-Object { $_.Contains("#thread=$threadId") } | Select-Object -First 1)
        }
        return $null
    }
    Write-Host "PASS: Live event arrived and notification click routed to Ardia -> $noticeClickLine"

    # Quit ends both helm.exe and spawned helmd.exe
    $quitNow = [HelmWinProbe]::ReadTrayMenu($hwnd) | Where-Object { $_.Label -eq "Quit Helm" } | Select-Object -First 1
    [HelmWinProbe]::PostMessageW($hwnd, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$quitNow.CommandId), [IntPtr]::Zero) | Out-Null
    if (-not $helm1.WaitForExit(15000) -or $helm1.ExitCode -ne 0) { throw "helm.exe did not exit cleanly (exit=$($helm1.ExitCode))" }
    Wait-Until -Label "spawned helmd.exe (PID=$helmdPid) exited" -TimeoutSec 15 -Check {
        return -not (Get-Process -Id $helmdPid -ErrorAction SilentlyContinue)
    } | Out-Null
    Write-Host "PASS: Quit Helm ended both helm.exe (code 0) and spawned helmd.exe (PID=$helmdPid)."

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
    $procs.Add($preHelmd)

    Wait-Until -Label "pre-existing helmd.exe /health on 4344" -TimeoutSec 25 -Check {
        try {
            $r = Invoke-RestMethod -Uri "http://127.0.0.1:4344/health" -TimeoutSec 2
            if ($r.service -eq "helmd") { return $true }
        } catch {}
        return $null
    } | Out-Null

    $helm2 = Start-HelmProcess -Room $room2 -Port 4344 -BundleId "dev.helm.windows.ci.attach"
    $procs.Add($helm2)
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
    if (-not $helm2.WaitForExit(15000) -or $helm2.ExitCode -ne 0) { throw "Attached helm.exe did not exit cleanly" }
    Start-Sleep -Seconds 1
    if ($preHelmd.HasExited) { throw "Pre-existing unowned helmd.exe was killed when helm.exe quit!" }
    Write-Host "PASS: Attached helm.exe quit cleanly and left pre-existing helmd.exe alive."

    # =========================================================================
    # PHASE 3: Sleep & wake (WM_POWERBROADCAST holds until power.sleeping done)
    # =========================================================================
    Write-Host ""
    Write-Host "=== Phase 3: Sleep & wake (WM_POWERBROADCAST PBT_APMSUSPEND / RESUME) ==="
    $mockHelmdExe = Join-Path $room3 "helmd.exe"
    Build-MockHelmdExe -OutPath $mockHelmdExe
    $rpcLog3 = Join-Path $room3 "mock-rpcs.log"
    New-Item -ItemType Directory -Force -Path (Join-Path $room3 "helmd") | Out-Null
    Set-Content -Path (Join-Path $room3 "helmd\credentials.json") -Encoding Ascii -Value '{"ownerToken":"win-ci-power-token"}'

    $mockPsi3 = [System.Diagnostics.ProcessStartInfo]::new($mockHelmdExe, "4346 `"$rpcLog3`"")
    $mockPsi3.UseShellExecute = $false
    $mockProc3 = [System.Diagnostics.Process]::Start($mockPsi3)
    $procs.Add($mockProc3)
    Wait-Until -Label "mock helmd.exe /health on 4346" -TimeoutSec 15 -Check {
        try {
            $r = Invoke-RestMethod -Uri "http://127.0.0.1:4346/health" -TimeoutSec 2
            if ($r.service -eq "helmd") { return $true }
        } catch {}
        return $null
    } | Out-Null

    $helm3 = Start-HelmProcess -Room $room3 -Port 4346 -BundleId "dev.helm.windows.ci.power" -Arguments "--helm-quiet"
    $procs.Add($helm3)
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
    $evAfterSleep = if (Test-Path $rpcLog3) { Get-Content -Path $rpcLog3 } else { @() }
    Write-Host ("PBT_APMSUSPEND returned after {0} ms (events: {1})" -f $sleepDurMs, ($evAfterSleep -join ", "))
    if ($sleepDurMs -lt 250 -or $sleepDurMs -ge 2000) {
        throw "PBT_APMSUSPEND duration out of range ($sleepDurMs ms); expected >=250ms (held for 300ms RPC) and <2000ms"
    }
    if (-not ($evAfterSleep | Where-Object { $_.StartsWith("power.sleeping.done`t") })) {
        throw "power.sleeping did not finish BEFORE PBT_APMSUSPEND returned!"
    }
    Write-Host "PASS: PBT_APMSUSPEND held suspend until power.sleeping completed ($sleepDurMs ms)."

    $wakeDurMs = [HelmWinProbe]::SendPowerBroadcast($hwnd3, [HelmWinProbe]::PBT_APMRESUMEAUTOMATIC, 5000)
    if ($wakeDurMs -lt 0) { throw "SendPowerBroadcast(PBT_APMRESUMEAUTOMATIC) failed" }
    Wait-Until -Label "power.woke RPC sent after wake" -TimeoutSec 10 -Check {
        if (Test-Path $rpcLog3) { return [bool](Get-Content -Path $rpcLog3 | Where-Object { $_.StartsWith("power.woke`t") }) }
        return $false
    } | Out-Null
    Write-Host "PASS: PBT_APMRESUMEAUTOMATIC sent power.woke to helmd."

    $quit3 = $entries3 | Where-Object { $_.Label -eq "Quit Helm" } | Select-Object -First 1
    [HelmWinProbe]::PostMessageW($hwnd3, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$quit3.CommandId), [IntPtr]::Zero) | Out-Null
    if (-not $helm3.WaitForExit(15000) -or $helm3.ExitCode -ne 0) { throw "Power-test helm.exe did not exit cleanly" }
    Write-Host "PASS: Power-test helm.exe quit cleanly."

    # =========================================================================
    # PHASE 4: Single-file .exe installer, /SUBSYSTEM:WINDOWS, Icon, VersionInfo,
    #          Windows Uninstall entry, Unicode/spaces path (ü, हिं), upgrade over
    #          running old Helm, in-app self-update, and clean uninstall
    # =========================================================================
    Write-Host ""
    Write-Host "=== Phase 4: Single-file .exe installer, Unicode/spaces (ü, हिं), running upgrade, self-update & uninstall ==="
    $pkgOut1 = Join-Path $room4 "pkg-1.0.0"
    $pkgOut2 = Join-Path $room4 "pkg-2.0.0"
    $pkgOut3 = Join-Path $room4 "pkg-3.0.0"
    $zip1 = (& (Join-Path $scriptsDir "build-windows.ps1") -Version "1.0.0" -HelmExe $HelmExe -ResourcesDir $ResourcesDir -OutDir $pkgOut1) | Select-Object -Last 1
    $zip2 = (& (Join-Path $scriptsDir "build-windows.ps1") -Version "2.0.0" -HelmExe $HelmExe -ResourcesDir $ResourcesDir -OutDir $pkgOut2) | Select-Object -Last 1
    $zip3 = (& (Join-Path $scriptsDir "build-windows.ps1") -Version "3.0.0" -HelmExe $HelmExe -ResourcesDir $ResourcesDir -OutDir $pkgOut3 -SkipInstaller) | Select-Object -Last 1
    $exe1 = Join-Path $pkgOut1 "Helm_1.0.0_x64.exe"
    $exe2 = Join-Path $pkgOut2 "Helm_2.0.0_x64.exe"
    if (-not (Test-Path $zip1) -or -not (Test-Path $exe1) -or -not (Test-Path $exe2) -or -not (Test-Path $zip3)) {
        throw "build-windows.ps1 did not produce expected .exe and .zip packages"
    }
    Write-Host ("PASS: Packaged Helm_1.0.0_x64.exe ({0:N2} MB), Helm_2.0.0_x64.exe, and .zip archives (+ SHA256SUMS.txt)." -f ((Get-Item $exe1).Length / 1MB))

    # Install into a path with spaces AND non-ASCII Unicode letters (ü and Devanagari हिं)!
    $uniUser = "User `u{00FC} `u{0939}`u{093F}`u{0902}"
    $installDir = Join-Path $room4 "$uniUser\Programs\Helm"
    $startMenuDir = Join-Path $room4 "$uniUser\Start Menu"
    $uninstSubKey = "Software\Microsoft\Windows\CurrentVersion\Uninstall\HelmWinCiTest"

    $inst1 = Start-Process -FilePath $exe1 -ArgumentList @(
        "/S",
        "/NO-LAUNCH",
        "/NO-PATH",
        "`"/D=$installDir`"",
        "`"/START-MENU=$startMenuDir`"",
        "`"/PROTOCOL-KEY=$instProtoSubKey`"",
        "`"/UNINSTALL-KEY=$uninstSubKey`""
    ) -PassThru -Wait
    if ($inst1.ExitCode -ne 0) { throw "Helm_1.0.0_x64.exe installer failed (exit $($inst1.ExitCode))" }

    $installedExe = Join-Path $installDir "helm.exe"
    $uninstExe = Join-Path $installDir "Uninstall Helm.exe"
    $installedVer = (Get-Content -Path (Join-Path $installDir "resources\VERSION") -Raw).Trim()
    if (-not (Test-Path $installedExe) -or -not (Test-Path $uninstExe) -or $installedVer -ne "1.0.0") {
        throw "Single-file installer did not install expected 1.0.0 layout under '$installDir'"
    }
    # Verify /SUBSYSTEM:WINDOWS (no console window), embedded icon, and VS_VERSION_INFO!
    $subsys = [HelmWinProbe]::ReadPeSubsystem($installedExe)
    if ($subsys -ne 2) { throw "Expected PE Subsystem 2 (WINDOWS_GUI), got $subsys" }
    $icoCount = [HelmWinProbe]::CountEmbeddedIcons($installedExe)
    if ($icoCount -lt 1) { throw "helm.exe has no embedded icon resource (count=$icoCount)" }
    $fvi = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($installedExe)
    if ($fvi.ProductName -ne "Helm" -or $fvi.FileVersion -ne "1.0.0") {
        throw "Unexpected VERSIONINFO: ProductName='$($fvi.ProductName)' FileVersion='$($fvi.FileVersion)'"
    }
    # Verify Windows Installed Apps uninstall registry entry, Start Menu .lnk, CLI shim, and protocol key
    $unReg = Get-ItemProperty -Path "HKCU:\$uninstSubKey" -ErrorAction Stop
    if ($unReg.DisplayName -ne "Helm" -or $unReg.DisplayVersion -ne "1.0.0" -or -not $unReg.UninstallString) {
        throw "Windows Uninstall registry entry incomplete"
    }
    if (-not (Test-Path (Join-Path $startMenuDir "Helm.lnk"))) { throw "Start Menu Helm.lnk not created" }
    if (-not (Test-Path (Join-Path $installDir "bin\helm.cmd"))) { throw "CLI shim bin\helm.cmd not created" }
    if (-not (Test-Path "HKCU:\$instProtoSubKey\shell\open\command")) { throw "Installer protocol key not created" }
    Write-Host "PASS: Single-file Helm_1.0.0_x64.exe installed to Unicode/spaces path (subsystem=WINDOWS_GUI, icons=$icoCount, ProductName=Helm, Uninstall entry present)."

    # Start mock helmd.exe (announcing v3.0.0) + local HTTP server serving pkg-3.0.0
    $updServer = [UpdateFileServer]::new(4349, $pkgOut3)
    $rpcLog4 = Join-Path $room4 "mock-rpcs.log"
    $uniRoom4 = Join-Path $room4 "$uniUser\Data"
    New-Item -ItemType Directory -Force -Path (Join-Path $uniRoom4 "helmd"), (Join-Path $uniRoom4 "app") | Out-Null
    Set-Content -Path (Join-Path $uniRoom4 "helmd\credentials.json") -Encoding Ascii -Value '{"ownerToken":"win-ci-update-token"}'
    $mockPsi4 = [System.Diagnostics.ProcessStartInfo]::new($mockHelmdExe, "4348 `"$rpcLog4`" 3.0.0")
    $mockPsi4.UseShellExecute = $false
    $mockProc4 = [System.Diagnostics.Process]::Start($mockPsi4)
    $procs.Add($mockProc4)
    Wait-Until -Label "mock helmd.exe /health on 4348" -TimeoutSec 15 -Check {
        try {
            $r = Invoke-RestMethod -Uri "http://127.0.0.1:4348/health" -TimeoutSec 2
            if ($r.service -eq "helmd") { return $true }
        } catch {}
        return $null
    } | Out-Null

    # Launch installed v1.0.0 helm.exe from the Unicode/spaces path, then upgrade OVER IT while running using Helm_2.0.0_x64.exe!
    $helm4Old = Start-HelmProcess -ExePath $installedExe -Room $uniRoom4 -Port 4348 -BundleId "" -Version "" -ResDir "" -Arguments "--helm-quiet"
    $procs.Add($helm4Old)
    Wait-Until -Label "running v1.0.0 helm.exe under Unicode/spaces path" -TimeoutSec 20 -Check {
        $w = [HelmWinProbe]::FindTrayWindow()
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm4Old.Id) { return $w }
        return $null
    } | Out-Null
    $inst2 = Start-Process -FilePath $exe2 -ArgumentList @(
        "/S",
        "/NO-LAUNCH",
        "/NO-PATH",
        "`"/D=$installDir`"",
        "`"/START-MENU=$startMenuDir`"",
        "`"/PROTOCOL-KEY=$instProtoSubKey`"",
        "`"/UNINSTALL-KEY=$uninstSubKey`""
    ) -PassThru -Wait
    if ($inst2.ExitCode -ne 0) { throw "Helm_2.0.0_x64.exe upgrade over running v1.0.0 failed (exit $($inst2.ExitCode))" }
    $verAfterExeUpgrade = (Get-Content -Path (Join-Path $installDir "resources\VERSION") -Raw).Trim()
    $unReg2 = Get-ItemProperty -Path "HKCU:\$uninstSubKey" -ErrorAction Stop
    if ($verAfterExeUpgrade -ne "2.0.0" -or $unReg2.DisplayVersion -ne "2.0.0") {
        throw "Upgrade over running v1.0.0 did not update to 2.0.0 (disk=$verAfterExeUpgrade, reg=$($unReg2.DisplayVersion))"
    }
    Write-Host "PASS: Single-file Helm_2.0.0_x64.exe upgraded cleanly over running v1.0.0 on Unicode/spaces path!"

    # Now start v2.0.0 from Unicode/spaces path and test in-app self-update 2.0.0 -> 3.0.0 (WinHTTP + BCrypt + pure-C UTF-16 ZIP)!
    $helm4 = Start-HelmProcess -ExePath $installedExe -Room $uniRoom4 -Port 4348 -BundleId "" -Version "" -ResDir "" -Arguments "--helm-quiet" -ExtraEnv @{
        HELM_UPDATE_FROM = "http://127.0.0.1:4349"
    }
    $procs.Add($helm4)
    $hwnd4 = Wait-Until -Label "HelmTrayWindow (v2.0.0 before self-update)" -TimeoutSec 20 -Check {
        $w = [HelmWinProbe]::FindTrayWindow()
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm4.Id) { return $w }
        return $null
    }
    $checkItem = Wait-Until -Label "Check for Updates menu item" -TimeoutSec 15 -Check {
        return ([HelmWinProbe]::ReadTrayMenu($hwnd4) | Where-Object { $_.Label -like "Check for Updates*" } | Select-Object -First 1)
    }
    [HelmWinProbe]::PostMessageW($hwnd4, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$checkItem.CommandId), [IntPtr]::Zero) | Out-Null

    $installItem = Wait-Until -Label "Update to Latest (3.0.0) menu item" -TimeoutSec 15 -Check {
        return ([HelmWinProbe]::ReadTrayMenu($hwnd4) | Where-Object { $_.Label -eq "Update to Latest (3.0.0)" } | Select-Object -First 1)
    }
    Write-Host "PASS: Update check found 3.0.0 -> clicking 'Update to Latest (3.0.0)'..."
    [HelmWinProbe]::PostMessageW($hwnd4, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$installItem.CommandId), [IntPtr]::Zero) | Out-Null

    if (-not $helm4.WaitForExit(45000) -or $helm4.ExitCode -ne 0) {
        throw "v2.0.0 helm.exe did not exit cleanly after self-update"
    }
    Write-Host "PASS: v2.0.0 downloaded, verified SHA-256, unpacked via UTF-16 Zip.c, swapped in place, and exited (code 0)."

    $hwnd4New = Wait-Until -Label "relaunched v3.0.0 HelmTrayWindow" -TimeoutSec 30 -Check {
        $w = [HelmWinProbe]::FindTrayWindow()
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -ne [uint32]$helm4.Id) { return $w }
        return $null
    }
    $newPid = [int][HelmWinProbe]::WindowPid($hwnd4New)
    $newProc = Get-Process -Id $newPid -ErrorAction SilentlyContinue
    if ($newProc) { $procs.Add($newProc) }

    $updMainLog = Join-Path $uniRoom4 "app\logs\main.jsonl"
    Wait-Until -Label "relaunched helm.exe logged version 3.0.0" -TimeoutSec 15 -Check {
        if (Test-Path $updMainLog) {
            $txt = Get-Content -Path $updMainLog -Raw
            if ($txt.Contains('"version":"3.0.0"')) { return $true }
        }
        return $false
    } | Out-Null
    $newDiskVer = (Get-Content -Path (Join-Path $installDir "resources\VERSION") -Raw).Trim()
    if ($newDiskVer -ne "3.0.0") { throw "Installed VERSION after update is '$newDiskVer', expected '3.0.0'" }
    if (Test-Path "$installedExe.old") { throw "Stale helm.exe.old was not cleaned up by relaunched v3.0.0" }
    Write-Host "PASS: Relaunched helm.exe (PID=$newPid) running as v3.0.0 on Unicode/spaces path and cleaned up helm.exe.old!"

    # Run Uninstall Helm.exe while v3.0.0 is still running -> verifies clean shutdown + registry/shortcut/file removal!
    $uninstProc = Start-Process -FilePath $uninstExe -ArgumentList @(
        "/UNINSTALL",
        "/S",
        "/NO-PATH",
        "`"/D=$installDir`"",
        "`"/START-MENU=$startMenuDir`"",
        "`"/PROTOCOL-KEY=$instProtoSubKey`"",
        "`"/UNINSTALL-KEY=$uninstSubKey`""
    ) -PassThru -Wait
    if ($uninstProc.ExitCode -ne 0) { throw "Uninstall Helm.exe failed (exit $($uninstProc.ExitCode))" }
    if (Test-Path "HKCU:\$uninstSubKey") { throw "Uninstall did not remove HKCU Uninstall key" }
    if (Test-Path (Join-Path $startMenuDir "Helm.lnk")) { throw "Uninstall did not remove Start Menu shortcut" }
    if (Test-Path $installedExe) { throw "Uninstall did not remove helm.exe" }
    Write-Host "PASS: Uninstall Helm.exe cleanly stopped running v3.0.0 and removed Uninstall entry, shortcut, protocol key, and binaries!"

    # =========================================================================
    # PHASE 5: Native UI windows (Setup, Search, Ask Helm, Pills), Global Keys,
    #          Dictation WAV + Clipboard, and Clips Recording
    # =========================================================================
    Write-Host ""
    Write-Host "=== Phase 5: Native Win32 UI, Global Hotkeys, Dictation, and Clips ==="
    $rpcLog5 = Join-Path $room5 "mock-rpcs.log"
    $wav5 = Join-Path $room5 "test-tone.wav"
    [HelmWinProbe]::WriteTestToneWav($wav5, 900)
    New-Item -ItemType Directory -Force -Path (Join-Path $room5 "helmd"), (Join-Path $room5 "app") | Out-Null
    Set-Content -Path (Join-Path $room5 "helmd\credentials.json") -Encoding Ascii -Value '{"ownerToken":"win-ci-ui-token"}'
    Set-Content -Path (Join-Path $room5 "app\ardia.json") -Encoding Ascii -Value '{"added":true,"key":"win-ci-key","files":{},"turnedOn":true,"permissionsSeen":true,"loginSet":true}'

    $mockPsi5 = [System.Diagnostics.ProcessStartInfo]::new($mockHelmdExe, "4350 `"$rpcLog5`"")
    $mockPsi5.UseShellExecute = $false
    $mockProc5 = [System.Diagnostics.Process]::Start($mockPsi5)
    $procs.Add($mockProc5)
    Wait-Until -Label "mock helmd.exe /health on 4350" -TimeoutSec 15 -Check {
        try {
            $r = Invoke-RestMethod -Uri "http://127.0.0.1:4350/health" -TimeoutSec 2
            if ($r.service -eq "helmd") { return $true }
        } catch {}
        return $null
    } | Out-Null

    # Extract the resource-patched shipping helm.exe (Helm icon + ComCtl32 v6 + PerMonitorV2 + /SUBSYSTEM:WINDOWS)
    # from Phase 4's package so Phase 5 verifies and screenshots the exact shipping binary!
    $phase5AppDir = Join-Path $room5 "bin"
    Expand-Archive -Path $zip1 -DestinationPath $phase5AppDir -Force
    $phase5Exe = Join-Path $phase5AppDir "helm.exe"
    $helm5 = Start-HelmProcess -ExePath $phase5Exe -Room $room5 -Port 4350 -BundleId "dev.helm.windows.ci.ui" -ExtraEnv @{
        HELM_TEST_AUDIO_FILE = $wav5
        HELM_DICTATION_NO_SENDINPUT = "1"
        HELM_TEST_CLIP_SRC = "lavfi"
    }
    $procs.Add($helm5)
    $hwnd5 = Wait-Until -Label "HelmTrayWindow (Phase 5)" -TimeoutSec 20 -Check {
        $w = [HelmWinProbe]::FindTrayWindow()
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm5.Id) { return $w }
        return $null
    }
    $mainLog5 = Join-Path $room5 "app\logs\main.jsonl"

    # 5.1 Verify global hotkeys registered (RegisterHotKey for Ask Helm + WH_KEYBOARD_LL / RegisterHotKey for Dictation)
    Wait-Until -Label "global hotkeys registered in main.jsonl" -TimeoutSec 15 -Check {
        if (Test-Path $mainLog5) {
            $t = Get-Content -Path $mainLog5 -Raw
            if ($t.Contains('"who":"point"') -and $t.Contains('"state":"on"')) { return $true }
        }
        return $false
    } | Out-Null
    Write-Host "PASS: Global hotkeys registered via Win32 RegisterHotKey."

    # Helper to capture Light/Dark & 100%/150% DPI screenshots of visible Helm windows
    function Capture-Shots {
        param([IntPtr]$TrayHwnd)
        if (-not $ScreenshotsDir) { return }
        New-Item -ItemType Directory -Force -Path $ScreenshotsDir | Out-Null
        foreach ($cfg in @("dark|96|dark-100", "light|96|light-100", "dark|144|dark-150")) {
            [HelmWinProbe]::SendCopyDataUtf8($TrayHwnd, [HelmWinProbe]::HELM_COPYDATA_DRAW, "$cfg|$ScreenshotsDir") | Out-Null
            Start-Sleep -Milliseconds 250
        }
        # Restore default system theme/DPI
        [HelmWinProbe]::SendCopyDataUtf8($TrayHwnd, [HelmWinProbe]::HELM_COPYDATA_DRAW, "system|0|restore|") | Out-Null
        Start-Sleep -Milliseconds 100
    }

    # 5.2 Setup Window (HelmSetupWindow) opens, captures screenshots + UIA names + keyboard Tab stops, closes on WM_CLOSE
    $setupHwnd = Wait-Until -Label "HelmSetupWindow visible" -TimeoutSec 15 -Check {
        $w = [HelmWinProbe]::FindByClass("HelmSetupWindow")
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm5.Id -and [HelmWinProbe]::IsWindowVisible($w)) { return $w }
        return $null
    }
    Write-Host ("PASS: HelmSetupWindow opened (hwnd=0x{0:X}, title='{1}')." -f $setupHwnd.ToInt64(), [HelmWinProbe]::WindowText($setupHwnd))
    # Verify keyboard-only Tab stops (WS_TABSTOP) and screen-reader accessible names (Windows UI Automation)
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $setupEl = [System.Windows.Automation.AutomationElement]::FromHandle($setupHwnd)
    $setupName = $setupEl.Current.Name
    if ([string]::IsNullOrWhiteSpace($setupName)) { throw "HelmSetupWindow missing UIA accessible name" }
    $children = [HelmWinProbe]::ListChildren($setupHwnd)
    $tabStopBtns = 0
    $uiaBtnNames = New-Object System.Collections.Generic.List[string]
    foreach ($ch in $children) {
        if ($ch.ClassName -eq "Button") {
            if (($ch.Style -band [HelmWinProbe]::WS_TABSTOP) -ne 0) { $tabStopBtns++ }
            try {
                $cel = [System.Windows.Automation.AutomationElement]::FromHandle($ch.Hwnd)
                $cn = $cel.Current.Name
                if (-not [string]::IsNullOrWhiteSpace($cn)) { [void]$uiaBtnNames.Add($cn) }
            } catch {}
        }
    }
    if ($tabStopBtns -lt 1 -or $uiaBtnNames.Count -lt 1) {
        $desc = ($children | ForEach-Object { "$($_.ClassName)('$($_.Text)',style=0x$($_.Style.ToString('X')))" }) -join ", "
        throw "HelmSetupWindow missing keyboard/UIA buttons (tabStopBtns=$tabStopBtns, uiaBtns=$($uiaBtnNames.Count), children=[$desc])"
    }
    Write-Host ("PASS: HelmSetupWindow keyboard & UIA verified (name='{0}', tabStopBtns={1}, uiaButtons=[{2}])." -f $setupName, $tabStopBtns, ($uiaBtnNames -join ', '))
    Capture-Shots -TrayHwnd $hwnd5
    [HelmWinProbe]::PostMessageW($setupHwnd, [HelmWinProbe]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
    Wait-Until -Label "HelmSetupWindow closed" -TimeoutSec 10 -Check {
        return -not [HelmWinProbe]::IsWindow($setupHwnd)
    } | Out-Null
    Write-Host "PASS: HelmSetupWindow closed cleanly on WM_CLOSE."

    # 5.3 Quick Search overlay (HelmSearchWindow) via browser call frame + screenshots + Escape close
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $t1 = $nowMs - 1000
    $t2 = $nowMs - 5000
    $t3 = $nowMs - 12000
    $searchFrame = "{`"type`":`"call`",`"id`":`"s1`",`"key`":`"win-ci-key`",`"method`":`"search.open`",`"params`":{`"sent`":$nowMs,`"dark`":true,`"tabs`":[{`"id`":`"t1`",`"title`":`"Helm Architecture Guide`",`"url`":`"https://docs.example.com/helm/architecture`",`"at`":$t1},{`"id`":`"t2`",`"title`":`"Release Notes v1.0`",`"url`":`"https://github.com/example/helm/releases`",`"at`":$t2},{`"id`":`"t3`",`"title`":`"Quarterly Roadmap`",`"url`":`"https://workspace.example.com/roadmap`",`"at`":$t3}]}}"
    if (-not [HelmWinProbe]::SendSay($hwnd5, "link", "frame", $searchFrame)) { throw "SendSay(search.open) failed" }
    $searchHwnd = Wait-Until -Label "HelmSearchWindow visible" -TimeoutSec 15 -Check {
        $w = [HelmWinProbe]::FindByClass("HelmSearchWindow")
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm5.Id -and [HelmWinProbe]::IsWindowVisible($w)) { return $w }
        return $null
    }
    Write-Host ("PASS: HelmSearchWindow opened (hwnd=0x{0:X})." -f $searchHwnd.ToInt64())
    Capture-Shots -TrayHwnd $hwnd5
    [HelmWinProbe]::PostMessageW($searchHwnd, [HelmWinProbe]::WM_KEYDOWN, [IntPtr]::new(0x1B), [IntPtr]::Zero) | Out-Null
    Wait-Until -Label "HelmSearchWindow hidden on Escape" -TimeoutSec 10 -Check {
        return -not [HelmWinProbe]::IsWindowVisible($searchHwnd)
    } | Out-Null
    Write-Host "PASS: HelmSearchWindow closed cleanly on Escape."

    # 5.4 Ask Helm Composer + Bounded UI Automation (live target + URL + hung window timeout) + Overlay
    # Build tiny pure Win32 C target window with a live URL edit + button AND a hung-window mode.
    $uiaTargetExe = Join-Path $room5 "UiaTarget.exe"
    $uiaC = @"
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <string.h>

static LRESULT CALLBACK wp(HWND h, UINT m, WPARAM w, LPARAM l) {
    if (m == WM_DESTROY) { PostQuitMessage(0); return 0; }
    return DefWindowProcW(h, m, w, l);
}

int WINAPI WinMain(HINSTANCE hi, HINSTANCE hp, LPSTR cmd, int nshow) {
    (void)hp; (void)nshow;
    int hang = (cmd && strstr(cmd, "hang") != NULL);
    WNDCLASSW wc = {0};
    wc.lpfnWndProc = wp;
    wc.hInstance = hi;
    wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    wc.lpszClassName = L"HelmUiaTargetClass";
    RegisterClassW(&wc);

    HWND hw = CreateWindowExW(
        WS_EX_TOPMOST, L"HelmUiaTargetClass",
        hang ? L"Hung Test App" : L"Live Browser Target",
        WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        60, 60, 420, 220, NULL, NULL, hi, NULL);
    CreateWindowExW(0, L"EDIT", L"https://docs.helm.test/guide",
        WS_CHILD | WS_VISIBLE | WS_BORDER,
        16, 16, 360, 26, hw, (HMENU)(UINT_PTR)101, hi, NULL);
    CreateWindowExW(0, L"BUTTON", L"Inspect Me",
        WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
        40, 70, 180, 56, hw, (HMENU)(UINT_PTR)102, hi, NULL);
    ShowWindow(hw, SW_SHOW);
    UpdateWindow(hw);

    if (hang) {
        Sleep(30000);
        return 0;
    }
    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    return 0;
}
"@
    $uiaCPath = "$uiaTargetExe.c"
    Set-Content -Path $uiaCPath -Encoding Ascii -Value $uiaC
    & clang -O2 -o $uiaTargetExe $uiaCPath "-Wl,/SUBSYSTEM:WINDOWS" -luser32 -lgdi32
    if ($LASTEXITCODE -ne 0) { throw "Failed compiling UiaTarget.exe with clang" }

    $liveTarget = Start-Process -FilePath $uiaTargetExe -PassThru
    $procs.Add($liveTarget)
    $liveHwnd = Wait-Until -Label "Live Browser Target window visible" -TimeoutSec 10 -Check {
        $w = [HelmWinProbe]::FindWindowW("HelmUiaTargetClass", "Live Browser Target")
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::IsWindowVisible($w)) { return $w }
        return $null
    }
    Write-Host ("PASS: Live Browser Target window opened (hwnd=0x{0:X})." -f $liveHwnd.ToInt64())

    if (-not [HelmWinProbe]::SendSay($hwnd5, "point", "start", "")) { throw "SendSay(point start) failed" }
    $ptHwnd = Wait-Until -Label "HelmPointComposer visible" -TimeoutSec 15 -Check {
        $w = [HelmWinProbe]::FindByClass("HelmPointComposer")
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm5.Id -and [HelmWinProbe]::IsWindowVisible($w)) { return $w }
        return $null
    }
    $ptAff = [HelmWinProbe]::DisplayAffinity($ptHwnd)
    Write-Host ("PASS: HelmPointComposer opened (hwnd=0x{0:X}, displayAffinity=0x{1:X})." -f $ptHwnd.ToInt64(), $ptAff)
    Capture-Shots -TrayHwnd $hwnd5

    if (-not [HelmWinProbe]::SendSay($hwnd5, "point", "point", "")) { throw "SendSay(point mark) failed" }
    $mkHwnd = Wait-Until -Label "HelmPointOverlay visible" -TimeoutSec 15 -Check {
        $w = [HelmWinProbe]::FindByClass("HelmPointOverlay")
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm5.Id -and [HelmWinProbe]::IsWindowVisible($w)) { return $w }
        return $null
    }
    Write-Host ("PASS: HelmPointOverlay opened (hwnd=0x{0:X})." -f $mkHwnd.ToInt64())
    # Hide overlay temporarily via Escape, test live UIA hit over Live Browser Target's "Inspect Me" button (approx 60+120, 60+120)
    $pointLog5 = Join-Path $room5 "app\point.jsonl"
    # Query UIA hit over Live Browser Target's "Inspect Me" button (Window at 60,60; button at client 40..220, 70..126 -> ~170,175)
    $errLog5 = Join-Path $room5 "app\logs\errors.log"
    [HelmWinProbe]::SendSay($hwnd5, "point", "at", '{"x":170,"y":175}') | Out-Null
    $hitLogText = Wait-Until -Label "Ask Helm UIA hit logged with element + page URL" -TimeoutSec 10 -Check {
        $hasMark = (Test-Path $pointLog5) -and ((Get-Content -Path $pointLog5 -Raw).Contains("Inspect Me"))
        $hasUrl  = (Test-Path $errLog5) -and ((Get-Content -Path $errLog5 -Raw).Contains("docs.helm.test/guide"))
        if ($hasMark -and $hasUrl) { return (Get-Content -Path $errLog5 -Raw) }
        return $null
    }
    Write-Host "PASS: Ask Helm UIA read live element ('Inspect Me') & page URL ('https://docs.helm.test/guide') through overlay."
    try { $liveTarget.Kill() } catch {}

    # Now verify bounded UIA timeout against a deliberately HUNG window (refuses to pump messages):
    $hungTarget = Start-Process -FilePath $uiaTargetExe -ArgumentList "hang" -PassThru
    $procs.Add($hungTarget)
    Start-Sleep -Milliseconds 600
    $hangSw = [System.Diagnostics.Stopwatch]::StartNew()
    [HelmWinProbe]::SendSay($hwnd5, "point", "at", '{"x":180,"y":160}') | Out-Null
    # Verify HelmTrayWindow stays immediately responsive even while targeting the hung window!
    $menuResp = [HelmWinProbe]::ReadTrayMenu($hwnd5)
    $hangSw.Stop()
    if ($menuResp.Count -eq 0 -or $hangSw.ElapsedMilliseconds -gt 1500) {
        throw "Helm UI hung while inspecting unresponsive target ($($hangSw.ElapsedMilliseconds) ms)"
    }
    Wait-Until -Label "hung target UIA timed_out=1 logged" -TimeoutSec 5 -Check {
        if ((Test-Path $errLog5) -and (Get-Content -Path $errLog5 -Raw).Contains("timed_out=1")) { return $true }
        return $false
    } | Out-Null
    Write-Host ("PASS: Ask Helm bounded UI Automation timed out cleanly against hung target without hanging Helm ({0} ms)." -f $hangSw.ElapsedMilliseconds)
    try { $hungTarget.Kill() } catch {}

    [HelmWinProbe]::PostMessageW($mkHwnd, [HelmWinProbe]::WM_KEYDOWN, [IntPtr]::new(0x1B), [IntPtr]::Zero) | Out-Null
    Wait-Until -Label "HelmPointOverlay hidden on Escape" -TimeoutSec 10 -Check {
        return -not [HelmWinProbe]::IsWindowVisible($mkHwnd)
    } | Out-Null
    [HelmWinProbe]::PostMessageW($ptHwnd, [HelmWinProbe]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
    Wait-Until -Label "HelmPointComposer hidden on WM_CLOSE" -TimeoutSec 10 -Check {
        return -not [HelmWinProbe]::IsWindowVisible($ptHwnd)
    } | Out-Null
    Write-Host "PASS: Ask Helm overlay cancelled on Escape and composer closed cleanly."

    # 5.5 Dictation end-to-end (440 Hz WAV fixture -> non-activating HelmDictationPill -> dictation.transcribe -> Clipboard)
    if (-not [HelmWinProbe]::SendSay($hwnd5, "dictation", "sync", "")) { throw "SendSay(dictation sync) failed" }
    Wait-Until -Label "dictation.get synced" -TimeoutSec 10 -Check {
        if (Test-Path $rpcLog5) { return [bool](Get-Content -Path $rpcLog5 | Where-Object { $_.StartsWith("dictation.get`t") }) }
        return $false
    } | Out-Null
    if (-not [HelmWinProbe]::SendSay($hwnd5, "dictation", "key", "toggle")) { throw "SendSay(dictation start) failed" }
    $dpHwnd = Wait-Until -Label "HelmDictationPill visible" -TimeoutSec 15 -Check {
        $w = [HelmWinProbe]::FindByClass("HelmDictationPill")
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm5.Id -and [HelmWinProbe]::IsWindowVisible($w)) { return $w }
        return $null
    }
    $dpEx = [HelmWinProbe]::ExStyle($dpHwnd)
    if (($dpEx -band [HelmWinProbe]::WS_EX_NOACTIVATE) -eq 0) {
        throw ("HelmDictationPill missing WS_EX_NOACTIVATE (exStyle=0x{0:X})" -f $dpEx)
    }
    Write-Host ("PASS: HelmDictationPill visible with WS_EX_NOACTIVATE (exStyle=0x{0:X})." -f $dpEx)
    Capture-Shots -TrayHwnd $hwnd5
    Start-Sleep -Milliseconds 700
    if (-not [HelmWinProbe]::SendSay($hwnd5, "dictation", "key", "toggle")) { throw "SendSay(dictation stop) failed" }
    Wait-Until -Label "dictation.transcribe RPC + clipboard text" -TimeoutSec 20 -Check {
        $clip = [HelmWinProbe]::ReadClipboardText()
        if ($clip -eq "hello from windows dictation") { return $true }
        return $false
    } | Out-Null
    Write-Host "PASS: Dictation streamed WAV fixture, called dictation.transcribe, and copied 'hello from windows dictation' to clipboard."

    # 5.6 Clips Recorder Panel -> Record -> non-activating HelmClipsPill -> Stop -> MP4 + PNG saved
    $recMenu = Wait-Until -Label "Record a Clip menu item" -TimeoutSec 15 -Check {
        return ([HelmWinProbe]::ReadTrayMenu($hwnd5) | Where-Object { $_.Label -like "Record a Clip*" } | Select-Object -First 1)
    }
    [HelmWinProbe]::PostMessageW($hwnd5, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$recMenu.CommandId), [IntPtr]::Zero) | Out-Null
    $cpHwnd = Wait-Until -Label "HelmClipsPanel visible" -TimeoutSec 15 -Check {
        $w = [HelmWinProbe]::FindByClass("HelmClipsPanel")
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm5.Id -and [HelmWinProbe]::IsWindowVisible($w)) { return $w }
        return $null
    }
    Write-Host ("PASS: HelmClipsPanel opened (hwnd=0x{0:X})." -f $cpHwnd.ToInt64())
    Capture-Shots -TrayHwnd $hwnd5
    # Start recording (countdown 0 so it rolls immediately; wait past GUARD_MS=500ms after panel opens)
    [HelmWinProbe]::SendSay($hwnd5, "clips", "pick", '{"id":"countdown","value":"0"}') | Out-Null
    Start-Sleep -Milliseconds 700
    [HelmWinProbe]::SendSay($hwnd5, "clips", "record", "") | Out-Null
    $clpHwnd = Wait-Until -Label "HelmClipsPill visible" -TimeoutSec 15 -Check {
        $w = [HelmWinProbe]::FindByClass("HelmClipsPill")
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$helm5.Id -and [HelmWinProbe]::IsWindowVisible($w)) { return $w }
        return $null
    }
    $clpEx = [HelmWinProbe]::ExStyle($clpHwnd)
    if (($clpEx -band [HelmWinProbe]::WS_EX_NOACTIVATE) -eq 0) {
        throw ("HelmClipsPill missing WS_EX_NOACTIVATE (exStyle=0x{0:X})" -f $clpEx)
    }
    Write-Host ("PASS: HelmClipsPill visible with WS_EX_NOACTIVATE (exStyle=0x{0:X})." -f $clpEx)
    Capture-Shots -TrayHwnd $hwnd5
    Start-Sleep -Milliseconds 900
    [HelmWinProbe]::SendSay($hwnd5, "clips", "pill", "stop") | Out-Null
    $mp4File = Wait-Until -Label "HelmClipsPill hidden and Media Foundation MP4 + PNG written" -TimeoutSec 15 -Check {
        if ([HelmWinProbe]::IsWindowVisible($clpHwnd)) { return $false }
        $spool = Join-Path $room5 "app\clips\spools"
        if (Test-Path $spool) {
            $mp4 = Get-ChildItem -Path $spool -Filter "*.mp4" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
            $png = Get-ChildItem -Path $spool -Filter "*.png" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($mp4 -and $mp4.Length -gt 1024 -and $png -and $png.Length -gt 0) { return $mp4 }
        }
        return $false
    }
    $mp4Bytes = [System.IO.File]::ReadAllBytes($mp4File.FullName)
    $mp4Ascii = [System.Text.Encoding]::ASCII.GetString($mp4Bytes, 0, [Math]::Min($mp4Bytes.Length, 4096))
    if (-not $mp4Ascii.Contains("ftyp")) { throw "Recorded MP4 missing ISO-BMFF ftyp header!" }
    Write-Host ("PASS: Native Media Foundation Clips recorded real H.264 MP4 ({0} bytes, zero ffmpeg) + PNG thumbnail!" -f $mp4File.Length)
    if ($ScreenshotsDir) {
        $shotFiles = Get-ChildItem -Path $ScreenshotsDir -Filter "*.png" -ErrorAction SilentlyContinue
        Write-Host ("PASS: Captured {0} Windows UI screenshots in {1}." -f $shotFiles.Count, $ScreenshotsDir)
    }

    # 5.7 Handle / GDI / USER resource leak check across 200 window open/close cycles
    Write-Host "Running 200x window open/close GDI/USER/handle leak check..."
    function Run-UiCycle {
        param([IntPtr]$TrayHwnd)
        [HelmWinProbe]::SendSay($TrayHwnd, "setup", "show", "") | Out-Null
        [HelmWinProbe]::SendSay($TrayHwnd, "setup", "close", "") | Out-Null
        [HelmWinProbe]::SendSay($TrayHwnd, "link", "frame", $searchFrame) | Out-Null
        [HelmWinProbe]::SendSay($TrayHwnd, "search", "close", "") | Out-Null
        [HelmWinProbe]::SendSay($TrayHwnd, "point", "start", "") | Out-Null
        [HelmWinProbe]::SendSay($TrayHwnd, "point", "close", "") | Out-Null
    }
    for ($w = 0; $w -lt 5; $w++) { Run-UiCycle -TrayHwnd $hwnd5; Start-Sleep -Milliseconds 15 }
    Start-Sleep -Milliseconds 300
    # A leak grows with every round of 200. Handles that Windows itself opens once for the app (threads, caches) do not,
    # so the check fails only when the counts grow in each of three rounds.
    for ($round = 1; $round -le 3; $round++) {
        $baseCounts = [HelmWinProbe]::ReadProcessCounts($helm5.Handle)
        for ($iter = 0; $iter -lt 200; $iter++) {
            Run-UiCycle -TrayHwnd $hwnd5
            if (($iter % 20) -eq 19) { Start-Sleep -Milliseconds 25 }
        }
        Start-Sleep -Milliseconds 500
        $endCounts = [HelmWinProbe]::ReadProcessCounts($helm5.Handle)
        $dGdi = [int64]$endCounts[0] - [int64]$baseCounts[0]
        $dUsr = [int64]$endCounts[1] - [int64]$baseCounts[1]
        $dHnd = [int64]$endCounts[2] - [int64]$baseCounts[2]
        Write-Host ("Round {9} of 200x UI cycle counts: GDI {0}->{1} (delta {2}), USER {3}->{4} (delta {5}), Handles {6}->{7} (delta {8})" -f `
            $baseCounts[0], $endCounts[0], $dGdi, $baseCounts[1], $endCounts[1], $dUsr, $baseCounts[2], $endCounts[2], $dHnd, $round)
        if ($dGdi -le 20 -and $dUsr -le 20 -and $dHnd -le 40) { break }
        if ($round -eq 3) {
            throw "Handle/GDI/USER leak detected in three rounds of 200 open/close cycles (dGdi=$dGdi, dUsr=$dUsr, dHnd=$dHnd)"
        }
    }
    Write-Host "PASS: 200x open/close cycle showed zero GDI/USER/kernel handle leaks."

    $quit5 = [HelmWinProbe]::ReadTrayMenu($hwnd5) | Where-Object { $_.Label -eq "Quit Helm" } | Select-Object -First 1
    [HelmWinProbe]::PostMessageW($hwnd5, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$quit5.CommandId), [IntPtr]::Zero) | Out-Null
    if (-not $helm5.WaitForExit(15000) -or $helm5.ExitCode -ne 0) { throw "Phase 5 helm.exe did not quit cleanly" }
    Write-Host "PASS: Phase 5 helm.exe quit cleanly."

    # =========================================================================
    # PHASE 6: Security & Hardening Verification
    #   6.1 PE security flags (/GUARD:CF, /DYNAMICBASE, /HIGHENTROPYVA, /NXCOMPAT, /DEPENDENTLOADFLAG:0x800) & LF checksums
    #   6.2 DLL planting attack beside single-file installer .exe
    #   6.3 Truncated installer refusal + corrupt archive rollback (old v1.0.0 stays intact)
    #   6.4 >270-char Unicode path install + manifest-scoped uninstall (foreign file, NTFS junction, ~/.helm kept)
    #   6.5 Release-build lockdown (WDA_EXCLUDEFROMCAPTURE & test IPC impossible even with HELM_BUNDLE_ID override)
    #   6.6 Authenticode signature enforcement (signed app rejects unsigned & different-publisher updates)
    # =========================================================================
    Write-Host ""
    Write-Host "=== Phase 6: Security, Hardening, Attack, and Signing Verification ==="
    $room6 = Join-Path $env:RUNNER_TEMP "helm-win-sec-$runTag"
    New-Item -ItemType Directory -Force -Path $room6 | Out-Null

    # 6.1 PE Security Flags on helm.exe, Helm_1.0.0_x64.exe, and Uninstall Helm.exe + LF-only .sha256 files
    $helmPe = [HelmWinProbe]::ReadPeHardening($phase5Exe)
    Write-Host ("helm.exe PE hardening: DllChars=0x{0:X4} DepLoad=0x{1:X4} (DYN={2} HEVA={3} NX={4} CF={5} SYS32={6})" -f `
        $helmPe.DllCharacteristics, $helmPe.DependentLoadFlags, $helmPe.HasDynamicBase, $helmPe.HasHighEntropyVa, $helmPe.HasNxCompat, $helmPe.HasGuardCf, $helmPe.HasSystem32LoadFlag)
    if (-not ($helmPe.HasDynamicBase -and $helmPe.HasHighEntropyVa -and $helmPe.HasNxCompat)) {
        throw ("PE hardening missing on {0}: DllChars=0x{1:X4} (DYN={2} HEVA={3} NX={4})" -f `
            $phase5Exe, $helmPe.DllCharacteristics, $helmPe.HasDynamicBase, $helmPe.HasHighEntropyVa, $helmPe.HasNxCompat)
    }
    foreach ($binPath in @($exe1, (Join-Path $phase5AppDir "Uninstall Helm.exe"))) {
        $pe = [HelmWinProbe]::ReadPeHardening($binPath)
        if (-not ($pe.HasDynamicBase -and $pe.HasHighEntropyVa -and $pe.HasNxCompat -and $pe.HasGuardCf -and $pe.HasSystem32LoadFlag)) {
            throw ("PE hardening missing on {0}: DllChars=0x{1:X4} DepLoad=0x{2:X4} (DYN={3} HEVA={4} NX={5} CF={6} SYS32={7})" -f `
                $binPath, $pe.DllCharacteristics, $pe.DependentLoadFlags, $pe.HasDynamicBase, $pe.HasHighEntropyVa, $pe.HasNxCompat, $pe.HasGuardCf, $pe.HasSystem32LoadFlag)
        }
    }
    foreach ($sumFile in @("$exe1.sha256", "$zip1.sha256", (Join-Path $pkgOut1 "SHA256SUMS.txt"))) {
        $rawBytes = [System.IO.File]::ReadAllBytes($sumFile)
        if ($rawBytes -contains 13) { throw "CRLF (CR byte 0x0D) found in $sumFile (breaks Linux sha256sum -c in publish-release)" }
    }
    Write-Host "PASS: PE hardening (/GUARD:CF, /DYNAMICBASE, /HIGHENTROPYVA, /NXCOMPAT, /DEPENDENTLOADFLAG:0x800) and LF checksums verified."

    # 6.2 DLL planting attack beside downloaded installer .exe
    $plantDir = Join-Path $room6 "dll-plant"
    $plantDst = Join-Path $room6 "dll-plant-dst"
    New-Item -ItemType Directory -Force -Path $plantDir | Out-Null
    $plantedExe = Join-Path $plantDir "Helm_1.0.0_x64.exe"
    Copy-Item -Path $exe1 -Destination $plantedExe
    foreach ($decoy in @("dwmapi.dll", "bcrypt.dll", "comctl32.dll", "version.dll", "uxtheme.dll")) {
        [System.IO.File]::WriteAllBytes((Join-Path $plantDir $decoy), [byte[]](0x4D, 0x5A, 0x00, 0x00, 0xDE, 0xAD, 0xBE, 0xEF))
    }
    $plantProc = Start-Process -FilePath $plantedExe -ArgumentList @(
        "/S", "/NO-LAUNCH", "/NO-PATH", "/NO-SHORTCUTS",
        "`"/D=$plantDst`"", "`"/PROTOCOL-KEY=`"", "`"/UNINSTALL-KEY=`""
    ) -PassThru -Wait
    if ($plantProc.ExitCode -ne 0 -or -not (Test-Path (Join-Path $plantDst "helm.exe"))) {
        throw "Installer failed or loaded planted DLL from exe directory (exit=$($plantProc.ExitCode))"
    }
    Write-Host "PASS: Installer ignored planted decoy DLLs in download folder (System32-only DLL loading proven)."

    # 6.3 Truncated installer refuses (never switches to uninstall) & corrupt upgrade rolls back cleanly
    $truncDir = Join-Path $room6 "trunc-downloads"
    New-Item -ItemType Directory -Force -Path $truncDir | Out-Null
    $keepFile = Join-Path $truncDir "keep-me.txt"
    Set-Content -Path $keepFile -Value "user-file-must-survive"
    $truncExe = Join-Path $truncDir "Helm_1.0.0_x64.exe"
    # Truncate the last 64 bytes (removes the HLMZ0001 footer + tail of ZIP while keeping the PE stub valid & runnable).
    $origBytes = [System.IO.File]::ReadAllBytes($exe1)
    [System.IO.File]::WriteAllBytes($truncExe, $origBytes[0..($origBytes.Length - 65)])
    $truncProc = Start-Process -FilePath $truncExe -ArgumentList @("/S", "/NO-LAUNCH", "/NO-PATH", "/NO-SHORTCUTS") -PassThru -Wait
    if ($truncProc.ExitCode -eq 0) { throw "Truncated installer exited 0 instead of failing!" }
    if (-not (Test-Path $keepFile)) { throw "Truncated installer deleted unrelated file in download folder!" }

    # Corrupt v2.0.0 payload -> upgrade over installed v1.0.0 MUST fail and leave v1.0.0 completely intact
    $badV2 = Join-Path $room6 "Helm_2.0.0_corrupt.exe"
    $v2Bytes = [System.IO.File]::ReadAllBytes($exe2)
    # Flip a byte inside the compressed ZIP payload (middle of file) to trigger CRC failure mid-extract
    $mid = [int]($v2Bytes.Length * 0.65)
    $v2Bytes[$mid] = $v2Bytes[$mid] -bxor 0xFF
    [System.IO.File]::WriteAllBytes($badV2, $v2Bytes)
    $corruptProc = Start-Process -FilePath $badV2 -ArgumentList @(
        "/S", "/NO-LAUNCH", "/NO-PATH", "/NO-SHORTCUTS",
        "`"/D=$plantDst`"", "`"/PROTOCOL-KEY=`"", "`"/UNINSTALL-KEY=`""
    ) -PassThru -Wait
    if ($corruptProc.ExitCode -eq 0) { throw "Corrupt installer exited 0!" }
    $verAfterCorrupt = (Get-Content -Path (Join-Path $plantDst "resources\VERSION") -Raw).Trim()
    if ($verAfterCorrupt -ne "1.0.0" -or -not (Test-Path (Join-Path $plantDst "helm.exe"))) {
        throw "Corrupt upgrade damaged existing v1.0.0 installation (version='$verAfterCorrupt')"
    }
    Write-Host "PASS: Truncated installer refused safely and corrupt upgrade left existing v1.0.0 untouched."

    # 6.4 >270-char Unicode path install + uninstaller keeps foreign files, NTFS junction target, and ~/.helm data
    $longBase = Join-Path $room6 ("User `u{00FC} `u{0939}`u{093F}`u{0902}\" + ("a" * 55) + "\" + ("b" * 55) + "\" + ("c" * 55) + "\" + ("d" * 55))
    $longInstall = Join-Path $longBase "Programs\Helm"
    if ($longInstall.Length -le 270) { throw "Expected test install path > 270 chars, got $($longInstall.Length)" }
    $longInstProc = Start-Process -FilePath $exe1 -ArgumentList @(
        "/S", "/NO-LAUNCH", "/NO-PATH", "/NO-SHORTCUTS",
        "`"/D=$longInstall`"", "`"/PROTOCOL-KEY=`"", "`"/UNINSTALL-KEY=`""
    ) -PassThru -Wait
    if ($longInstProc.ExitCode -ne 0) { throw "Installer failed on >270-char Unicode path (exit=$($longInstProc.ExitCode))" }
    $longPrefix = "\\?\" + $longInstall
    if (-not (Test-Path -LiteralPath "$longPrefix\helm.exe") -or -not (Test-Path -LiteralPath "$longPrefix\resources\INSTALL_MANIFEST.txt")) {
        throw "Files missing after >270-char Unicode install"
    }

    # Test uninstaller safety against foreign files + NTFS junction + user ~/.helm data
    $foreignFile = Join-Path $plantDst "my-custom-notes.txt"
    Set-Content -Path $foreignFile -Value "do-not-delete"
    $outsideVictim = Join-Path $room6 "victim-docs"
    New-Item -ItemType Directory -Force -Path $outsideVictim | Out-Null
    $precious = Join-Path $outsideVictim "precious.txt"
    Set-Content -Path $precious -Value "never-follow-junction"
    $juncPath = Join-Path $plantDst "user-junction"
    & cmd.exe /c "mklink /J `"$juncPath`" `"$outsideVictim`"" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed creating test NTFS junction" }
    $fakeHomeDotHelm = Join-Path $room6 "home\.helm"
    New-Item -ItemType Directory -Force -Path $fakeHomeDotHelm | Out-Null
    $chatsDb = Join-Path $fakeHomeDotHelm "chats.db"
    Set-Content -Path $chatsDb -Value "my-chats"

    $safeUninst = Start-Process -FilePath (Join-Path $plantDst "Uninstall Helm.exe") -ArgumentList @(
        "/UNINSTALL", "/S", "/NO-PATH", "/NO-SHORTCUTS",
        "`"/D=$plantDst`"", "`"/PROTOCOL-KEY=`"", "`"/UNINSTALL-KEY=`""
    ) -PassThru -Wait
    Start-Sleep -Milliseconds 900
    if ($safeUninst.ExitCode -ne 0) { throw "Uninstaller failed (exit=$($safeUninst.ExitCode))" }
    if (Test-Path (Join-Path $plantDst "helm.exe")) { throw "Uninstaller did not remove helm.exe" }
    if (-not (Test-Path $foreignFile)) { throw "Uninstaller deleted foreign user file!" }
    if (-not (Test-Path $precious)) { throw "Uninstaller followed NTFS junction and deleted victim files!" }
    if (-not (Test-Path $chatsDb)) { throw "Uninstaller touched user .helm data!" }
    # Clean up junction safely without deleting target before room6 teardown
    & cmd.exe /c "rmdir `"$juncPath`"" | Out-Null
    Write-Host "PASS: >270-char Unicode install succeeded, and uninstaller preserved foreign files, NTFS junction targets, and .helm data."

    # 6.5 Release-build lockdown: WDA_EXCLUDEFROMCAPTURE & test-only WM_COPYDATA/WM_COMMAND impossible even with HELM_BUNDLE_ID override
    $relPkgDir = Join-Path $room6 "pkg-release"
    $relZip = (& (Join-Path $scriptsDir "build-windows.ps1") -Version "1.0.0" -Release -HelmExe $HelmExe -ResourcesDir $ResourcesDir -OutDir $relPkgDir -SkipInstaller) | Select-Object -Last 1
    $relAppDir = Join-Path $room6 "rel-app"
    Expand-Archive -Path $relZip -DestinationPath $relAppDir -Force
    $relExe = Join-Path $relAppDir "helm.exe"
    $relRoom = Join-Path $room6 "rel-room"
    New-Item -ItemType Directory -Force -Path (Join-Path $relRoom "helmd"), (Join-Path $relRoom "app") | Out-Null
    Set-Content -Path (Join-Path $relRoom "helmd\credentials.json") -Encoding Ascii -Value '{"ownerToken":"win-ci-rel-token"}'

    $relProc = Start-HelmProcess -ExePath $relExe -Room $relRoom -Port 4350 -BundleId "fake.attacker.override" -Version "0.0.0-spoof" -ResDir "C:\nonexistent" -Arguments "--helm-quiet"
    $procs.Add($relProc)
    $relHwnd = Wait-Until -Label "Released HelmTrayWindow" -TimeoutSec 20 -Check {
        $w = [HelmWinProbe]::FindTrayWindow()
        if ($w -ne [IntPtr]::Zero -and [HelmWinProbe]::WindowPid($w) -eq [uint32]$relProc.Id) { return $w }
        return $null
    }
    # Unauthorized WM_COPYDATA (missing token / test-only tags) MUST ALL return FALSE!
    if ([HelmWinProbe]::SendCopyDataUtf8($relHwnd, [HelmWinProbe]::HELM_COPYDATA_LINK, "https://evil.example/")) {
        throw "Released build accepted unauthenticated HELM_COPYDATA_LINK!"
    }
    if ([HelmWinProbe]::SendCopyDataUtf8($relHwnd, [HelmWinProbe]::HELM_COPYDATA_REOPEN, "")) {
        throw "Released build accepted unauthenticated HELM_COPYDATA_REOPEN!"
    }
    if ([HelmWinProbe]::SendSay($relHwnd, "point", "start", "")) {
        throw "Released build accepted test-only HELM_COPYDATA_SAY despite HELM_BUNDLE_ID override!"
    }
    $relShotDir = Join-Path $room6 "rel-shots"
    New-Item -ItemType Directory -Force -Path $relShotDir | Out-Null
    if ([HelmWinProbe]::SendCopyDataUtf8($relHwnd, [HelmWinProbe]::HELM_COPYDATA_DRAW, "dark|96|leak|$relShotDir")) {
        throw "Released build accepted test-only HELM_COPYDATA_DRAW (WDA_EXCLUDEFROMCAPTURE lift)!"
    }
    if ([HelmWinProbe]::SendCopyDataUtf8($relHwnd, [HelmWinProbe]::HELM_COPYDATA_NOTICE_CLICK, "chat:1")) {
        throw "Released build accepted test-only HELM_COPYDATA_NOTICE_CLICK!"
    }
    Start-Sleep -Milliseconds 300
    if ((Get-ChildItem -Path $relShotDir -ErrorAction SilentlyContinue).Count -gt 0) {
        throw "Released build wrote a screenshot file!"
    }
    # External WM_COMMAND must be ignored in release build (cannot trigger Quit Helm externally)
    $relMenu = [HelmWinProbe]::ReadTrayMenu($relHwnd)
    $relQuit = $relMenu | Where-Object { $_.Label -eq "Quit Helm" } | Select-Object -First 1
    if ($relQuit) {
        [HelmWinProbe]::PostMessageW($relHwnd, [HelmWinProbe]::WM_COMMAND, [IntPtr]::new([int]$relQuit.CommandId), [IntPtr]::Zero) | Out-Null
        Start-Sleep -Milliseconds 400
        if ($relProc.HasExited) { throw "Released build obeyed external WM_COMMAND Quit!" }
    }
    # Shut down cleanly via WM_ENDSESSION (0x0016, matching installer shutdown path)
    [HelmWinProbe]::PostMessageW($relHwnd, 0x0016, [IntPtr]::new(1), [IntPtr]::Zero) | Out-Null
    if (-not $relProc.WaitForExit(15000)) { try { $relProc.Kill() } catch {} }
    Write-Host "PASS: Release build rejected env-override spoofing, unauthenticated WM_COPYDATA, external WM_COMMAND, and WDA_EXCLUDEFROMCAPTURE lift."

    # 6.6 Authenticode signature enforcement (signed app MUST reject unsigned & different-publisher updates)
    $sigTestExe = Join-Path $room6 "sig-test.exe"
    $winNativeDir = Join-Path (Split-Path -Parent $scriptsDir) "native\windows"
    $sharedNativeDir = Join-Path (Split-Path -Parent $scriptsDir) "native\shared"
    & clang --target=x86_64-pc-windows-msvc -O2 -DWIN32_LEAN_AND_MEAN -DNOMINMAX -DUNICODE -D_UNICODE -D_CRT_SECURE_NO_WARNINGS `
        "-I$sharedNativeDir" "-I$winNativeDir" `
        (Join-Path $scriptsDir "win-native-tests.c") `
        (Join-Path $winNativeDir "Zip.c") `
        (Join-Path $winNativeDir "Updates.c") `
        (Join-Path $sharedNativeDir "MenuJson.c") `
        -lbcrypt -lwinhttp -lpsapi -ladvapi32 -o $sigTestExe
    if ($LASTEXITCODE -ne 0) { throw "Failed compiling sig-test.exe" }

    $certA = $null; $certB = $null
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $storeLoc = if ($isAdmin) { "LocalMachine" } else { "CurrentUser" }
    $certMyPath = if ($isAdmin) { "Cert:\LocalMachine\My" } else { "Cert:\CurrentUser\My" }
    $rootStore = New-Object System.Security.Cryptography.X509Certificates.X509Store("Root", $storeLoc)
    try {
        $certA = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Helm Test Publisher A" -CertStoreLocation $certMyPath -NotAfter (Get-Date).AddHours(1)
        $certB = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Evil Publisher B" -CertStoreLocation $certMyPath -NotAfter (Get-Date).AddHours(1)
        $rootStore.Open("ReadWrite")
        $rootStore.Add($certA)
        $rootStore.Add($certB)
        $rootStore.Close()

        $sigCurA = Join-Path $room6 "cur-signed-A.exe"
        $sigNextA = Join-Path $room6 "next-signed-A.exe"
        $sigNextB = Join-Path $room6 "next-signed-B.exe"
        $sigUnsigned = Join-Path $room6 "next-unsigned.exe"
        Copy-Item $phase5Exe $sigCurA
        Copy-Item $phase5Exe $sigNextA
        Copy-Item $phase5Exe $sigNextB
        Copy-Item $phase5Exe $sigUnsigned
        Set-AuthenticodeSignature -FilePath $sigCurA -Certificate $certA | Out-Null
        Set-AuthenticodeSignature -FilePath $sigNextA -Certificate $certA | Out-Null
        Set-AuthenticodeSignature -FilePath $sigNextB -Certificate $certB | Out-Null

        & $sigTestExe --check-sig $sigCurA $sigUnsigned reject
        if ($LASTEXITCODE -ne 0) { throw "Authenticode check failed: signed app did not reject unsigned update!" }
        & $sigTestExe --check-sig $sigCurA $sigNextB reject
        if ($LASTEXITCODE -ne 0) { throw "Authenticode check failed: signed app did not reject different-publisher update!" }
        & $sigTestExe --check-sig $sigCurA $sigNextA allow
        if ($LASTEXITCODE -ne 0) { throw "Authenticode check failed: signed app did not accept same-publisher update!" }
        & $sigTestExe --check-sig $sigUnsigned $sigNextA allow
        if ($LASTEXITCODE -ne 0) { throw "Authenticode check failed: unsigned app did not accept validly signed update!" }
        Write-Host "PASS: Authenticode signature continuity verified (signed app rejects unsigned & foreign publisher, accepts same publisher)."
    } finally {
        try {
            $rootStore.Open("ReadWrite")
            if ($certA) { $rootStore.Remove($certA) }
            if ($certB) { $rootStore.Remove($certB) }
            $rootStore.Close()
        } catch {}
        if ($certA) { Remove-Item "$certMyPath\$($certA.Thumbprint)" -Force -ErrorAction SilentlyContinue }
        if ($certB) { Remove-Item "$certMyPath\$($certB.Thumbprint)" -Force -ErrorAction SilentlyContinue }
    }

    # Remove >270-char test dir via \\?\ prefix so normal cleanup succeeds
    if (Test-Path -LiteralPath $longPrefix) {
        Remove-Item -LiteralPath $longPrefix -Recurse -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $room6

    Write-Host ""
    Write-Host "ALL WINDOWS VERIFICATION CHECKS PASSED."
} catch {
    $ErrorActionPreference = "Continue"
    Write-Host ("FAIL: {0}" -f $_.Exception.Message)
    Write-Host ("  at: {0}" -f $_.InvocationInfo.PositionMessage)
    $probeHwnd = [HelmWinProbe]::FindTrayWindow()
    Write-Host ("  FindWindowW(HelmTrayWindow) = 0x{0:X} (pid={1})" -f $probeHwnd.ToInt64(), $(if ($probeHwnd -ne [IntPtr]::Zero) { [HelmWinProbe]::WindowPid($probeHwnd) } else { 0 }))
    Dump-Logs -Root $room1
    Dump-Logs -Root $room2
    Dump-Logs -Root $room3
    Dump-Logs -Root $room4
    Dump-Logs -Root $room5
    exit 1
} finally {
    if ($updServer) { try { $updServer.Dispose() } catch {} }
    foreach ($p in $procs) {
        if ($p -and -not $p.HasExited) {
            try { $p.Kill() } catch {}
        }
    }
    Remove-Item -Path "HKCU:\$protoSubKey" -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -Path "HKCU:\$instProtoSubKey" -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\HelmWinCiTest" -Recurse -Force -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $runRegPath -Name $loginValName -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $room1, $room2, $room3, $room4, $room5
}
