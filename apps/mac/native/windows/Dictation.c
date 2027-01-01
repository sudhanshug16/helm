// Windows dictation audio capture, active app inspection, sleep inhibit, text insertion, and M4A pack:
//   - Mic enumeration via WinMM waveInGetNumDevs / waveInGetDevCapsW (+ HELM_TEST_AUDIO_FILE headless CI fixture)
//   - 16 kHz mono 16-bit PCM capture via waveInOpen (or streaming WAV/PCM test fixture) into PCM ring buffer
//   - Active foreground app name via GetForegroundWindow + QueryFullProcessImageNameW
//   - Paste into active app via clipboard save/set/restore + SendInput(Ctrl+V) (or clipboard-only when paste=false)
//   - Keep-awake via SetThreadExecutionState
//   - WAV -> M4A pack via ffmpeg.exe when available on PATH
#include "HelmWin.h"
#include "HelmCommon.h"
#include "MenuJson.h"

#include <mmsystem.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// --- Mic enumeration (shared with Clips.c) ------------------------------------------------------------------------------

static size_t append_json_str(char *dst, size_t cap, size_t used, const char *s) {
    if (used < cap) dst[used++] = '"';
    for (const unsigned char *p = (const unsigned char *)s; p && *p && used + 6 < cap; p++) {
        if (*p == '"' || *p == '\\') { dst[used++] = '\\'; dst[used++] = (char)*p; }
        else if (*p >= 0x20) { dst[used++] = (char)*p; }
    }
    if (used < cap) dst[used++] = '"';
    if (used < cap) dst[used] = '\0';
    return used;
}

int64_t HelmWinEnumMics(char *out, size_t cap, bool clips_format) {
    size_t used = 0;
    used += (size_t)snprintf(out, cap, clips_format ? "[" : "{\"all\":[");
    int count = 0;

    UINT n = waveInGetNumDevs();
    for (UINT i = 0; i < n && count < 16; i++) {
        WAVEINCAPSW caps;
        memset(&caps, 0, sizeof(caps));
        if (waveInGetDevCapsW(i, &caps, sizeof(caps)) != MMSYSERR_NOERROR) continue;
        char label[256] = "";
        HelmWinWideToUtf8(caps.szPname, label, sizeof(label));
        if (!label[0]) snprintf(label, sizeof(label), "Microphone %u", i + 1);
        char id[64];
        snprintf(id, sizeof(id), "winmm:%u", i);

        if (count > 0 && used + 2 < cap) out[used++] = ',';
        used += (size_t)snprintf(out + used, cap - used, clips_format ? "{\"id\":" : "{\"deviceId\":");
        used = append_json_str(out, cap, used, id);
        used += (size_t)snprintf(out + used, cap - used, clips_format ? ",\"name\":" : ",\"label\":");
        used = append_json_str(out, cap, used, label);
        if (used + 2 < cap) out[used++] = '}';
        count++;
    }

    if (count == 0 && !HelmWinIsReleased()) {
        char test_path[4096] = "";
        if (HelmWinGetEnvUtf8(L"HELM_TEST_AUDIO_FILE", test_path, sizeof(test_path)) ||
            HelmWinGetEnvUtf8(L"HELM_DICTATION_SOUND", test_path, sizeof(test_path))) {
            used += (size_t)snprintf(out + used, cap - used,
                clips_format ? "{\"id\":\"test-mic\",\"name\":\"Test Microphone\"}"
                             : "{\"deviceId\":\"test-mic\",\"label\":\"Test Microphone\"}");
        }
    }

    used += (size_t)snprintf(out + used, cap - used, clips_format ? "]" : "]}");
    return (int64_t)used;
}

int64_t helm_dictation_mics(uint8_t *out, size_t room) {
    char buf[8192];
    int64_t n = HelmWinEnumMics(buf, sizeof(buf), false);
    if (n <= 0) return 0;
    return HelmGiveBytes(buf, (size_t)n, out, room);
}

int32_t helm_dictation_may(void) { return 3; }

// --- 16 kHz mono 16-bit PCM capture ring buffer -------------------------------------------------------------------------

#define PCM_CAP (512u * 1024u)
static SRWLOCK       pcm_mu = SRWLOCK_INIT;
static uint8_t       pcm_buf[PCM_CAP];
static size_t        pcm_len = 0;

static HANDLE        cap_thread = NULL;
static HANDLE        cap_stop_ev = NULL;
static volatile LONG cap_stop = 0;

typedef struct ListenArg {
    uint64_t n;
    char     id[256];
} ListenArg;

static void push_pcm(const uint8_t *data, size_t len) {
    if (!data || len == 0) return;
    AcquireSRWLockExclusive(&pcm_mu);
    bool was_empty = (pcm_len == 0);
    if (len > PCM_CAP) {
        data += len - PCM_CAP;
        len = PCM_CAP;
        pcm_len = 0;
    } else if (pcm_len + len > PCM_CAP) {
        size_t drop = (pcm_len + len) - PCM_CAP;
        memmove(pcm_buf, pcm_buf + drop, pcm_len - drop);
        pcm_len -= drop;
    }
    memcpy(pcm_buf + pcm_len, data, len);
    pcm_len += len;
    ReleaseSRWLockExclusive(&pcm_mu);
    if (was_empty) HelmWinPost("dictation", "sound", "");
}

static DWORD WINAPI dict_capture_thread(LPVOID raw) {
    ListenArg *a = (ListenArg *)raw;
    uint64_t n = a->n;
    char id[256];
    snprintf(id, sizeof(id), "%s", a->id);
    free(a);

    // CI test fixture mode: stream raw 16kHz mono s16le PCM (or skip 44-byte RIFF WAV header).
    char test_path[4096] = "";
    if (!HelmWinIsReleased() &&
        (HelmWinGetEnvUtf8(L"HELM_TEST_AUDIO_FILE", test_path, sizeof(test_path)) ||
         HelmWinGetEnvUtf8(L"HELM_DICTATION_SOUND", test_path, sizeof(test_path)))) {
        wchar_t wpath[4096];
        HelmWinUtf8ToWide(test_path, strlen(test_path), wpath, 4096);
        HANDLE fh = CreateFileW(wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
        if (fh == INVALID_HANDLE_VALUE) {
            char msg[256];
            snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"Test audio file unreadable\"}", (unsigned long long)n);
            HelmWinPost("dictation", "mic", msg);
            return 0;
        }
        uint8_t hdr[44];
        DWORD got = 0;
        if (ReadFile(fh, hdr, 44, &got, NULL) && got == 44 && memcmp(hdr, "RIFF", 4) == 0 && memcmp(hdr + 8, "WAVE", 4) == 0) {
            // Skipped WAV header; positioned at PCM payload.
        } else {
            LARGE_INTEGER zero; zero.QuadPart = 0;
            SetFilePointerEx(fh, zero, NULL, FILE_BEGIN);
        }
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":true,\"id\":\"test-mic\",\"label\":\"Test Microphone\",\"why\":\"\"}", (unsigned long long)n);
        HelmWinPost("dictation", "mic", msg);

        uint8_t chunk[3200]; // 100 ms at 16 kHz mono s16le
        while (!InterlockedCompareExchange(&cap_stop, 0, 0)) {
            DWORD r = 0;
            if (ReadFile(fh, chunk, sizeof(chunk), &r, NULL) && r > 0) {
                push_pcm(chunk, (size_t)r);
                Sleep(40);
            } else {
                memset(chunk, 0, sizeof(chunk));
                push_pcm(chunk, sizeof(chunk));
                Sleep(60);
            }
        }
        CloseHandle(fh);
        return 0;
    }

    // Real Windows hardware capture via WinMM waveInOpen (16 kHz mono 16-bit PCM).
    UINT dev_id = WAVE_MAPPER;
    if (strncmp(id, "winmm:", 6) == 0) {
        dev_id = (UINT)strtoul(id + 6, NULL, 10);
    }

    WAVEFORMATEX wfx;
    memset(&wfx, 0, sizeof(wfx));
    wfx.wFormatTag = WAVE_FORMAT_PCM;
    wfx.nChannels = 1;
    wfx.nSamplesPerSec = 16000;
    wfx.wBitsPerSample = 16;
    wfx.nBlockAlign = 2;
    wfx.nAvgBytesPerSec = 32000;

    HANDLE ev = CreateEventW(NULL, FALSE, FALSE, NULL);
    HWAVEIN hwi = NULL;
    MMRESULT mm = waveInOpen(&hwi, dev_id, &wfx, (DWORD_PTR)ev, 0, CALLBACK_EVENT);
    if (mm != MMSYSERR_NOERROR || !hwi) {
        if (ev) CloseHandle(ev);
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"No Windows microphone could be opened (mm=%u)\"}",
                 (unsigned long long)n, (unsigned int)mm);
        HelmWinPost("dictation", "mic", msg);
        return 0;
    }

    char label[128] = "Windows Microphone";
    WAVEINCAPSW caps;
    memset(&caps, 0, sizeof(caps));
    if (waveInGetDevCapsW(dev_id == WAVE_MAPPER ? 0 : dev_id, &caps, sizeof(caps)) == MMSYSERR_NOERROR) {
        HelmWinWideToUtf8(caps.szPname, label, sizeof(label));
    }

    char msg[512];
    snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":true,\"id\":\"%s\",\"label\":\"%s\",\"why\":\"\"}",
             (unsigned long long)n, id[0] ? id : "winmm:default", label);
    HelmWinPost("dictation", "mic", msg);

    uint8_t bufs[4][3200];
    WAVEHDR hdrs[4];
    for (int i = 0; i < 4; i++) {
        memset(&hdrs[i], 0, sizeof(hdrs[i]));
        hdrs[i].lpData = (LPSTR)bufs[i];
        hdrs[i].dwBufferLength = sizeof(bufs[i]);
        waveInPrepareHeader(hwi, &hdrs[i], sizeof(WAVEHDR));
        waveInAddBuffer(hwi, &hdrs[i], sizeof(WAVEHDR));
    }
    waveInStart(hwi);

    HANDLE waits[2] = { ev, cap_stop_ev };
    while (!InterlockedCompareExchange(&cap_stop, 0, 0)) {
        DWORD rc = WaitForMultipleObjects(cap_stop_ev ? 2 : 1, waits, FALSE, 250);
        if (rc == WAIT_OBJECT_0 + 1) break;
        for (int i = 0; i < 4; i++) {
            if (hdrs[i].dwFlags & WHDR_DONE) {
                if (hdrs[i].dwBytesRecorded > 0) {
                    push_pcm(bufs[i], hdrs[i].dwBytesRecorded);
                }
                if (!InterlockedCompareExchange(&cap_stop, 0, 0)) {
                    hdrs[i].dwFlags &= ~WHDR_DONE;
                    waveInAddBuffer(hwi, &hdrs[i], sizeof(WAVEHDR));
                }
            }
        }
    }

    waveInReset(hwi);
    for (int i = 0; i < 4; i++) waveInUnprepareHeader(hwi, &hdrs[i], sizeof(WAVEHDR));
    waveInClose(hwi);
    if (ev) CloseHandle(ev);
    if (!InterlockedCompareExchange(&cap_stop, 0, 0)) HelmWinPost("dictation", "gone", "");
    return 0;
}

static void stop_capture(void) {
    if (!cap_thread) return;
    InterlockedExchange(&cap_stop, 1);
    if (cap_stop_ev) SetEvent(cap_stop_ev);
    WaitForSingleObject(cap_thread, 3000);
    CloseHandle(cap_thread);
    cap_thread = NULL;
    if (cap_stop_ev) { CloseHandle(cap_stop_ev); cap_stop_ev = NULL; }
    InterlockedExchange(&cap_stop, 0);
}

void helm_dictation_listen(uint64_t n, const uint8_t *id, size_t len) {
    stop_capture();
    AcquireSRWLockExclusive(&pcm_mu);
    pcm_len = 0;
    ReleaseSRWLockExclusive(&pcm_mu);

    ListenArg *a = (ListenArg *)calloc(1, sizeof(ListenArg));
    if (!a) return;
    a->n = n;
    if (id && len > 0 && len < sizeof(a->id)) {
        memcpy(a->id, id, len);
        a->id[len] = '\0';
    }
    InterlockedExchange(&cap_stop, 0);
    cap_stop_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
    cap_thread = CreateThread(NULL, 0, dict_capture_thread, a, 0, NULL);
    if (!cap_thread) {
        if (cap_stop_ev) { CloseHandle(cap_stop_ev); cap_stop_ev = NULL; }
        free(a);
    }
}

void helm_dictation_quiet(uint64_t n) {
    stop_capture();
    char buf[32];
    snprintf(buf, sizeof(buf), "%llu", (unsigned long long)n);
    HelmWinPost("dictation", "closed", buf);
}

int64_t helm_dictation_sound(uint8_t *out, size_t room) {
    AcquireSRWLockExclusive(&pcm_mu);
    size_t take = pcm_len < room ? pcm_len : room;
    if (take > 0 && out) {
        memcpy(out, pcm_buf, take);
        if (take < pcm_len) memmove(pcm_buf, pcm_buf + take, pcm_len - take);
        pcm_len -= take;
    }
    ReleaseSRWLockExclusive(&pcm_mu);
    return (int64_t)take;
}

// --- Active app name, keep awake, text insertion (Clipboard + SendInput Ctrl+V), and WAV -> M4A pack --------------------

int64_t helm_dictation_front(uint8_t *out, size_t room) {
    HWND fg = GetForegroundWindow();
    if (!fg) return 0;
    DWORD pid = 0;
    GetWindowThreadProcessId(fg, &pid);
    if (!pid) return 0;
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!proc) return 0;
    wchar_t wpath[4096] = L"";
    DWORD wl = 4096;
    BOOL ok = QueryFullProcessImageNameW(proc, 0, wpath, &wl);
    CloseHandle(proc);
    if (!ok || wl == 0) return 0;
    const wchar_t *sep = wcsrchr(wpath, L'\\');
    char name[256] = "";
    HelmWinWideToUtf8(sep ? sep + 1 : wpath, name, sizeof(name));
    return name[0] ? HelmGiveBytes(name, strlen(name), out, room) : 0;
}

void helm_dictation_awake(int32_t on) {
    SetThreadExecutionState(on ? (ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED) : ES_CONTINUOUS);
}

typedef struct InsertArg {
    char *text;
    bool  paste;
} InsertArg;

static wchar_t *save_clipboard_text(void) {
    wchar_t *saved = NULL;
    if (OpenClipboard(HelmWinTrayHwnd())) {
        HANDLE h = GetClipboardData(CF_UNICODETEXT);
        if (h) {
            const wchar_t *p = (const wchar_t *)GlobalLock(h);
            if (p) {
                size_t len = wcslen(p);
                saved = (wchar_t *)malloc((len + 1) * sizeof(wchar_t));
                if (saved) memcpy(saved, p, (len + 1) * sizeof(wchar_t));
                GlobalUnlock(h);
            }
        }
        CloseClipboard();
    }
    return saved;
}

static void restore_clipboard_text(const wchar_t *saved) {
    if (!saved) return;
    char utf8[8192];
    size_t n = HelmWinWideToUtf8(saved, utf8, sizeof(utf8));
    if (n > 0) HelmWinCopyTextClipboard(utf8, n);
}

static DWORD WINAPI insert_thread(LPVOID raw) {
    InsertArg *a = (InsertArg *)raw;
    if (!a) return 0;
    char no_input[16] = "";
    bool skip_send = !HelmWinIsReleased() && HelmWinGetEnvUtf8(L"HELM_DICTATION_NO_SENDINPUT", no_input, sizeof(no_input));

    if (a->paste && !skip_send) {
        wchar_t *prev = save_clipboard_text();
        if (HelmWinCopyTextClipboard(a->text, strlen(a->text))) {
            INPUT in[4];
            memset(in, 0, sizeof(in));
            in[0].type = INPUT_KEYBOARD; in[0].ki.wVk = VK_CONTROL;
            in[1].type = INPUT_KEYBOARD; in[1].ki.wVk = 'V';
            in[2].type = INPUT_KEYBOARD; in[2].ki.wVk = 'V';        in[2].ki.dwFlags = KEYEVENTF_KEYUP;
            in[3].type = INPUT_KEYBOARD; in[3].ki.wVk = VK_CONTROL; in[3].ki.dwFlags = KEYEVENTF_KEYUP;
            UINT sent = SendInput(4, in, sizeof(INPUT));
            Sleep(120);
            if (prev) {
                restore_clipboard_text(prev);
                free(prev);
            }
            HelmWinPost("dictation", "inserted", sent == 4 ? "pasted" : "copied");
        } else {
            if (prev) free(prev);
            HelmWinPost("dictation", "inserted", "copied");
        }
    } else {
        HelmWinCopyTextClipboard(a->text, strlen(a->text));
        HelmWinPost("dictation", "inserted", "copied");
    }
    free(a->text);
    free(a);
    return 0;
}

void helm_dictation_insert(const uint8_t *json, size_t len) {
    if (!json || len == 0) { HelmWinPost("dictation", "inserted", "copied"); return; }
    char *text = (char *)malloc(len + 16);
    if (!text) return;
    if (!HelmParseJsonString((const char *)json, len, "text", text, len + 16) || !text[0]) {
        free(text);
        HelmWinPost("dictation", "inserted", "copied");
        return;
    }
    bool paste = true;
    HelmParseJsonBool((const char *)json, len, "paste", &paste);
    InsertArg *a = (InsertArg *)malloc(sizeof(InsertArg));
    if (!a) { free(text); return; }
    a->text = text;
    a->paste = paste;
    HANDLE t = CreateThread(NULL, 0, insert_thread, a, 0, NULL);
    if (t) CloseHandle(t);
    else { free(a->text); free(a); }
}

int32_t helm_dictation_pack(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t head) {
    (void)head;
    if (!from || from_len == 0 || !to || to_len == 0) return 0;
    wchar_t ff[4096] = L"";
    if (SearchPathW(NULL, L"ffmpeg.exe", NULL, 4096, ff, NULL) == 0) return 0;

    wchar_t wfrom[4096], wto[4096];
    HelmWinUtf8ToWide((const char *)from, from_len, wfrom, 4096);
    HelmWinUtf8ToWide((const char *)to, to_len, wto, 4096);
    wchar_t cmd[9000];
    _snwprintf(cmd, 9000, L"\"%s\" -y -v error -i \"%s\" -c:a aac -b:a 64k -movflags +faststart \"%s\"", ff, wfrom, wto);
    cmd[8999] = L'\0';

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    if (!CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi)) return 0;
    WaitForSingleObject(pi.hProcess, 60000);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return code == 0 ? 1 : 0;
}
