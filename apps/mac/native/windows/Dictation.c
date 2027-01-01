// Windows dictation audio capture (WASAPI), hotplug notifications (IMMNotificationClient),
// active app inspection, sleep inhibit, clipboard + SendInput Ctrl+V paste, and
// Media Foundation WAV -> AAC M4A encoding (zero ffmpeg dependency).
#ifndef COBJMACROS
#define COBJMACROS
#endif
#include "HelmWin.h"
#include "HelmCommon.h"
#include "MenuJson.h"

#include <audioclient.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mmdeviceapi.h>
#include <objbase.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// Standard KS / WASAPI format subformat GUIDs and PKEY_Device_FriendlyName (pure C, no initguid collisions).
static const PROPERTYKEY HELM_PKEY_Device_FriendlyName = {
    { 0xa45c254e, 0xdf1c, 0x4efd, { 0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0 } }, 14
};
static const GUID HELM_KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = {
    0x00000003u, 0x0000, 0x0010, { 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71 }
};
static const CLSID HELM_CLSID_MMDeviceEnumerator = {
    0xbcde0395, 0xe52f, 0x467c, { 0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e }
};
static const IID HELM_IID_IMMDeviceEnumerator = {
    0xa95664d2, 0x9614, 0x4f35, { 0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6 }
};
static const IID HELM_IID_IAudioClient = {
    0x1cb9ad4c, 0xdbfa, 0x4c32, { 0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2 }
};
static const IID HELM_IID_IAudioCaptureClient = {
    0xc8adbd64, 0xe71e, 0x48a0, { 0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17 }
};
static const IID HELM_IID_IMMNotificationClient = {
    0x7991eec9, 0x7e89, 0x4d85, { 0x83, 0x90, 0x6c, 0x70, 0x3c, 0xec, 0x60, 0xc0 }
};

#ifndef AUDCLNT_E_DEVICE_INVALIDATED
#define AUDCLNT_E_DEVICE_INVALIDATED ((HRESULT)0x88890004L)
#endif

// --- JSON string escape helper ------------------------------------------------------------------------------------------

static size_t append_json_lit(char *dst, size_t cap, size_t used, const char *lit) {
    if (!dst || cap == 0 || used >= cap) return used;
    for (const char *p = lit; p && *p && used + 1 < cap; p++) dst[used++] = *p;
    dst[used] = '\0';
    return used;
}

static size_t append_json_str(char *dst, size_t cap, size_t used, const char *s) {
    if (!dst || cap == 0 || used >= cap) return used;
    if (used + 1 < cap) dst[used++] = '"';
    for (const unsigned char *p = (const unsigned char *)s; p && *p && used + 6 < cap; p++) {
        if (*p == '"' || *p == '\\') { dst[used++] = '\\'; dst[used++] = (char)*p; }
        else if (*p >= 0x20) { dst[used++] = (char)*p; }
    }
    if (used + 1 < cap) dst[used++] = '"';
    dst[used] = '\0';
    return used;
}

// --- WASAPI device hotplug watcher (IMMNotificationClient in pure C) ----------------------------------------------------

static SRWLOCK active_mic_mu = SRWLOCK_INIT;
static wchar_t active_mic_id[512] = L"";
static HANDLE  notify_thread = NULL;
static HANDLE  notify_stop_ev = NULL;

typedef struct HelmMicNotify {
    const IMMNotificationClientVtbl *lpVtbl;
    LONG ref_count;
} HelmMicNotify;

static HRESULT STDMETHODCALLTYPE mn_qi(IMMNotificationClient *self, REFIID riid, void **ppv) {
    if (!ppv) return E_POINTER;
    if (IsEqualIID(riid, &IID_IUnknown) || IsEqualIID(riid, &HELM_IID_IMMNotificationClient)) {
        *ppv = self;
        InterlockedIncrement(&((HelmMicNotify *)self)->ref_count);
        return S_OK;
    }
    *ppv = NULL;
    return E_NOINTERFACE;
}
static ULONG STDMETHODCALLTYPE mn_addref(IMMNotificationClient *self) {
    return (ULONG)InterlockedIncrement(&((HelmMicNotify *)self)->ref_count);
}
static ULONG STDMETHODCALLTYPE mn_release(IMMNotificationClient *self) {
    ULONG r = (ULONG)InterlockedDecrement(&((HelmMicNotify *)self)->ref_count);
    if (r == 0) free(self);
    return r;
}
static void notify_device_change(LPCWSTR dev_id, bool removed) {
    if (removed && dev_id) {
        bool was_active = false;
        AcquireSRWLockShared(&active_mic_mu);
        if (active_mic_id[0] && _wcsicmp(active_mic_id, dev_id) == 0) was_active = true;
        ReleaseSRWLockShared(&active_mic_mu);
        if (was_active) HelmWinPost("dictation", "gone", "");
    }
    HelmWinPost("dictation", "devices", "");
}
static HRESULT STDMETHODCALLTYPE mn_state(IMMNotificationClient *s, LPCWSTR id, DWORD state) {
    (void)s;
    notify_device_change(id, state != DEVICE_STATE_ACTIVE);
    return S_OK;
}
static HRESULT STDMETHODCALLTYPE mn_added(IMMNotificationClient *s, LPCWSTR id) {
    (void)s;
    notify_device_change(id, false);
    return S_OK;
}
static HRESULT STDMETHODCALLTYPE mn_removed(IMMNotificationClient *s, LPCWSTR id) {
    (void)s;
    notify_device_change(id, true);
    return S_OK;
}
static HRESULT STDMETHODCALLTYPE mn_default(IMMNotificationClient *s, EDataFlow flow, ERole role, LPCWSTR id) {
    (void)s; (void)role;
    if (flow == eCapture) notify_device_change(id, false);
    return S_OK;
}
static HRESULT STDMETHODCALLTYPE mn_prop(IMMNotificationClient *s, LPCWSTR id, const PROPERTYKEY key) {
    (void)s; (void)id; (void)key;
    return S_OK;
}

static const IMMNotificationClientVtbl MN_VTBL = {
    mn_qi, mn_addref, mn_release, mn_state, mn_added, mn_removed, mn_default, mn_prop
};

static DWORD WINAPI mic_notify_thread_fn(LPVOID arg) {
    (void)arg;
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(hr);
    IMMDeviceEnumerator *en = NULL;
    if (SUCCEEDED(CoCreateInstance(&HELM_CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL, &HELM_IID_IMMDeviceEnumerator, (void **)&en)) && en) {
        HelmMicNotify *cb = (HelmMicNotify *)calloc(1, sizeof(HelmMicNotify));
        if (cb) {
            cb->lpVtbl = &MN_VTBL;
            cb->ref_count = 1;
            if (SUCCEEDED(IMMDeviceEnumerator_RegisterEndpointNotificationCallback(en, (IMMNotificationClient *)cb))) {
                if (notify_stop_ev) {
                    WaitForSingleObject(notify_stop_ev, INFINITE);
                }
                IMMDeviceEnumerator_UnregisterEndpointNotificationCallback(en, (IMMNotificationClient *)cb);
            }
            IMMNotificationClient_Release((IMMNotificationClient *)cb);
        }
        IMMDeviceEnumerator_Release(en);
    }
    if (com_inited) CoUninitialize();
    return 0;
}

static void ensure_mic_watcher(void) {
    static volatile LONG started = 0;
    if (InterlockedCompareExchange(&started, 1, 0) == 0) {
        notify_stop_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
        if (notify_stop_ev) {
            notify_thread = CreateThread(NULL, 0, mic_notify_thread_fn, NULL, 0, NULL);
        }
    }
}

// --- WASAPI Microphone Enumeration (shared with Clips.c) ----------------------------------------------------------------

static void read_device_friendly_name(IMMDevice *dev, char *out, size_t cap, const char *fallback) {
    snprintf(out, cap, "%s", fallback ? fallback : "Microphone");
    IPropertyStore *ps = NULL;
    if (SUCCEEDED(IMMDevice_OpenPropertyStore(dev, STGM_READ, &ps)) && ps) {
        PROPVARIANT pv;
        PropVariantInit(&pv);
        if (SUCCEEDED(IPropertyStore_GetValue(ps, &HELM_PKEY_Device_FriendlyName, &pv)) && pv.vt == VT_LPWSTR && pv.pwszVal) {
            HelmWinWideToUtf8(pv.pwszVal, out, cap);
        }
        PropVariantClear(&pv);
        IPropertyStore_Release(ps);
    }
}

int64_t HelmWinEnumMics(char *out, size_t cap, bool clips_format) {
    ensure_mic_watcher();
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(hr);

    char usual_id[512] = "";
    char list_buf[7168] = "";
    size_t lused = 0;
    int count = 0;

    IMMDeviceEnumerator *en = NULL;
    if (SUCCEEDED(CoCreateInstance(&HELM_CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL, &HELM_IID_IMMDeviceEnumerator, (void **)&en)) && en) {
        IMMDevice *def = NULL;
        if (SUCCEEDED(IMMDeviceEnumerator_GetDefaultAudioEndpoint(en, eCapture, eConsole, &def)) && def) {
            LPWSTR wid = NULL;
            if (SUCCEEDED(IMMDevice_GetId(def, &wid)) && wid) {
                HelmWinWideToUtf8(wid, usual_id, sizeof(usual_id));
                CoTaskMemFree(wid);
            }
            IMMDevice_Release(def);
        }

        IMMDeviceCollection *coll = NULL;
        if (SUCCEEDED(IMMDeviceEnumerator_EnumAudioEndpoints(en, eCapture, DEVICE_STATE_ACTIVE, &coll)) && coll) {
            UINT n = 0;
            IMMDeviceCollection_GetCount(coll, &n);
            for (UINT i = 0; i < n && count < 24; i++) {
                IMMDevice *dev = NULL;
                if (FAILED(IMMDeviceCollection_Item(coll, i, &dev)) || !dev) continue;
                LPWSTR wid = NULL;
                char id[512] = "", label[256] = "";
                if (SUCCEEDED(IMMDevice_GetId(dev, &wid)) && wid) {
                    HelmWinWideToUtf8(wid, id, sizeof(id));
                    CoTaskMemFree(wid);
                }
                char fb[64];
                snprintf(fb, sizeof(fb), "Microphone %u", i + 1);
                read_device_friendly_name(dev, label, sizeof(label), fb);
                IMMDevice_Release(dev);
                if (!id[0]) continue;

                if (count > 0 && lused + 2 < sizeof(list_buf)) { list_buf[lused++] = ','; list_buf[lused] = '\0'; }
                lused = append_json_lit(list_buf, sizeof(list_buf), lused, clips_format ? "{\"id\":" : "{\"deviceId\":");
                lused = append_json_str(list_buf, sizeof(list_buf), lused, id);
                lused = append_json_lit(list_buf, sizeof(list_buf), lused, clips_format ? ",\"name\":" : ",\"label\":");
                lused = append_json_str(list_buf, sizeof(list_buf), lused, label);
                lused = append_json_lit(list_buf, sizeof(list_buf), lused, "}");
                count++;
            }
            IMMDeviceCollection_Release(coll);
        }
        IMMDeviceEnumerator_Release(en);
    }

    if (com_inited) CoUninitialize();

    if (count == 0 && !HelmWinIsReleased()) {
        char test_path[4096] = "";
        if (HelmWinGetEnvUtf8(L"HELM_TEST_AUDIO_FILE", test_path, sizeof(test_path)) ||
            HelmWinGetEnvUtf8(L"HELM_DICTATION_SOUND", test_path, sizeof(test_path))) {
            snprintf(list_buf, sizeof(list_buf),
                     clips_format ? "{\"id\":\"test-mic\",\"name\":\"Test Microphone\"}"
                                  : "{\"deviceId\":\"test-mic\",\"label\":\"Test Microphone\"}");
            snprintf(usual_id, sizeof(usual_id), "test-mic");
        }
    }

    size_t used = 0;
    if (cap > 0) out[0] = '\0';
    if (clips_format) {
        used = append_json_lit(out, cap, used, "[");
        used = append_json_lit(out, cap, used, list_buf);
        used = append_json_lit(out, cap, used, "]");
    } else if (usual_id[0]) {
        used = append_json_lit(out, cap, used, "{\"usual\":");
        used = append_json_str(out, cap, used, usual_id);
        used = append_json_lit(out, cap, used, ",\"all\":[");
        used = append_json_lit(out, cap, used, list_buf);
        used = append_json_lit(out, cap, used, "]}");
    } else {
        used = append_json_lit(out, cap, used, "{\"all\":[");
        used = append_json_lit(out, cap, used, list_buf);
        used = append_json_lit(out, cap, used, "]}");
    }
    return (int64_t)used;
}

int64_t helm_dictation_mics(uint8_t *out, size_t room) {
    char buf[8192];
    int64_t n = HelmWinEnumMics(buf, sizeof(buf), false);
    if (n <= 0) return 0;
    return HelmGiveBytes(buf, (size_t)n, out, room);
}

int32_t helm_dictation_may(void) { return 3; }

// --- 16 kHz mono 16-bit PCM capture ring buffer & WASAPI capture thread -------------------------------------------------

#define PCM_CAP (512u * 1024u)
static SRWLOCK       pcm_mu = SRWLOCK_INIT;
static uint8_t       pcm_buf[PCM_CAP];
static size_t        pcm_len = 0;

typedef struct CapSession {
    uint64_t      n;
    char          id[512];
    HANDLE        stop_ev;
    volatile LONG stop_flag;
    volatile LONG refs;
} CapSession;

static void cap_session_release(CapSession *s) {
    if (!s) return;
    if (InterlockedDecrement(&s->refs) == 0) {
        if (s->stop_ev) CloseHandle(s->stop_ev);
        free(s);
    }
}

static SRWLOCK     cap_mu = SRWLOCK_INIT;
static HANDLE      cap_thread = NULL;
static CapSession *cap_active = NULL;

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

// Mixes one input frame to mono float [-1.0, 1.0].
static float read_mono_sample(const uint8_t *frame, const WAVEFORMATEX *wf, bool is_float) {
    int ch = wf->nChannels > 0 ? wf->nChannels : 1;
    float sum = 0.0f;
    if (is_float && wf->wBitsPerSample == 32) {
        const float *fp = (const float *)frame;
        for (int c = 0; c < ch; c++) sum += fp[c];
    } else if (wf->wBitsPerSample == 16) {
        const int16_t *sp = (const int16_t *)frame;
        for (int c = 0; c < ch; c++) sum += (float)sp[c] / 32768.0f;
    } else if (wf->wBitsPerSample == 32) {
        const int32_t *ip = (const int32_t *)frame;
        for (int c = 0; c < ch; c++) sum += (float)ip[c] / 2147483648.0f;
    } else if (wf->wBitsPerSample == 24) {
        for (int c = 0; c < ch; c++) {
            const uint8_t *p = frame + c * 3;
            int32_t v = ((int32_t)p[0] << 8) | ((int32_t)p[1] << 16) | ((int32_t)p[2] << 24);
            sum += (float)(v >> 8) / 8388608.0f;
        }
    }
    return sum / (float)ch;
}

static bool wave_is_float(const WAVEFORMATEX *wf) {
    if (wf->wFormatTag == WAVE_FORMAT_IEEE_FLOAT) return true;
    if (wf->wFormatTag == WAVE_FORMAT_EXTENSIBLE && wf->cbSize >= 22) {
        const WAVEFORMATEXTENSIBLE *ex = (const WAVEFORMATEXTENSIBLE *)wf;
        return IsEqualGUID(&ex->SubFormat, &HELM_KSDATAFORMAT_SUBTYPE_IEEE_FLOAT) ? true : false;
    }
    return false;
}

typedef struct Resampler {
    double src_rate;
    double phase;
    float  prev;
    bool   have_prev;
} Resampler;

static void resample_and_push(Resampler *rs, const uint8_t *data, UINT32 frames, bool silent, const WAVEFORMATEX *wf, bool is_float) {
    if (frames == 0) return;
    double step = rs->src_rate / 16000.0;
    if (step <= 0.0) step = 1.0;

    int16_t out[4096];
    size_t out_n = 0;
    size_t frame_bytes = wf->nBlockAlign > 0 ? wf->nBlockAlign : (size_t)(wf->nChannels * (wf->wBitsPerSample / 8));

    for (UINT32 i = 0; i < frames; i++) {
        float cur = silent ? 0.0f : read_mono_sample(data + (size_t)i * frame_bytes, wf, is_float);
        if (!rs->have_prev) {
            rs->prev = cur;
            rs->have_prev = true;
            continue;
        }
        while (rs->phase < 1.0) {
            float v = rs->prev + (cur - rs->prev) * (float)rs->phase;
            if (v > 1.0f) v = 1.0f;
            if (v < -1.0f) v = -1.0f;
            out[out_n++] = (int16_t)(v * 32767.0f);
            if (out_n == 4096) {
                push_pcm((const uint8_t *)out, out_n * sizeof(int16_t));
                out_n = 0;
            }
            rs->phase += step;
        }
        rs->phase -= 1.0;
        rs->prev = cur;
    }
    if (out_n > 0) {
        push_pcm((const uint8_t *)out, out_n * sizeof(int16_t));
    }
}

static DWORD WINAPI dict_capture_thread(LPVOID raw) {
    CapSession *sess = (CapSession *)raw;
    if (!sess) return 0;
    uint64_t n = sess->n;
    char id[512];
    snprintf(id, sizeof(id), "%s", sess->id);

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
            cap_session_release(sess);
            return 0;
        }
        uint8_t hdr[44];
        DWORD got = 0;
        if (ReadFile(fh, hdr, 44, &got, NULL) && got == 44 && memcmp(hdr, "RIFF", 4) == 0 && memcmp(hdr + 8, "WAVE", 4) == 0) {
            // Skipped WAV header.
        } else {
            LARGE_INTEGER zero; zero.QuadPart = 0;
            SetFilePointerEx(fh, zero, NULL, FILE_BEGIN);
        }
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":true,\"id\":\"test-mic\",\"label\":\"Test Microphone\",\"why\":\"\"}", (unsigned long long)n);
        HelmWinPost("dictation", "mic", msg);

        uint8_t chunk[3200];
        while (!InterlockedCompareExchange(&sess->stop_flag, 0, 0)) {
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
        cap_session_release(sess);
        return 0;
    }

    // Real Windows hardware capture via WASAPI (IAudioClient + IAudioCaptureClient).
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(hr);

    IMMDeviceEnumerator *en = NULL;
    IMMDevice *dev = NULL;
    IAudioClient *ac = NULL;
    IAudioCaptureClient *cc = NULL;
    WAVEFORMATEX *wf = NULL;
    HANDLE ev = NULL;
    bool invalidated = false;

    if (FAILED(CoCreateInstance(&HELM_CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL, &HELM_IID_IMMDeviceEnumerator, (void **)&en)) || !en) {
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"WASAPI device enumerator unavailable\"}", (unsigned long long)n);
        HelmWinPost("dictation", "mic", msg);
        goto cleanup;
    }

    if (id[0]) {
        wchar_t wid[512];
        HelmWinUtf8ToWide(id, strlen(id), wid, 512);
        IMMDeviceEnumerator_GetDevice(en, wid, &dev);
    }
    if (!dev) {
        IMMDeviceEnumerator_GetDefaultAudioEndpoint(en, eCapture, eConsole, &dev);
    }
    if (!dev) {
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"gone\"}", (unsigned long long)n);
        HelmWinPost("dictation", "mic", msg);
        goto cleanup;
    }

    char actual_id[512] = "", label[256] = "Windows Microphone";
    LPWSTR wactual = NULL;
    if (SUCCEEDED(IMMDevice_GetId(dev, &wactual)) && wactual) {
        HelmWinWideToUtf8(wactual, actual_id, sizeof(actual_id));
        AcquireSRWLockExclusive(&active_mic_mu);
        wcsncpy(active_mic_id, wactual, 511);
        active_mic_id[511] = L'\0';
        ReleaseSRWLockExclusive(&active_mic_mu);
        CoTaskMemFree(wactual);
    }
    read_device_friendly_name(dev, label, sizeof(label), "Windows Microphone");

    if (FAILED(IMMDevice_Activate(dev, &HELM_IID_IAudioClient, CLSCTX_ALL, NULL, (void **)&ac)) || !ac ||
        FAILED(IAudioClient_GetMixFormat(ac, &wf)) || !wf) {
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"Could not activate WASAPI microphone\"}", (unsigned long long)n);
        HelmWinPost("dictation", "mic", msg);
        goto cleanup;
    }

    ev = CreateEventW(NULL, FALSE, FALSE, NULL);
    hr = IAudioClient_Initialize(ac, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                                 1000000, 0, wf, NULL);
    if (FAILED(hr) || FAILED(IAudioClient_SetEventHandle(ac, ev)) ||
        FAILED(IAudioClient_GetService(ac, &HELM_IID_IAudioCaptureClient, (void **)&cc)) || !cc ||
        FAILED(IAudioClient_Start(ac))) {
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":false,\"id\":\"\",\"label\":\"\",\"why\":\"WASAPI stream start failed (0x%08lx)\"}",
                 (unsigned long long)n, (unsigned long)hr);
        HelmWinPost("dictation", "mic", msg);
        goto cleanup;
    }

    {
        char msg[1024];
        int h = snprintf(msg, sizeof(msg), "{\"n\":%llu,\"ok\":true,\"id\":", (unsigned long long)n);
        size_t u = (h > 0 && (size_t)h < sizeof(msg)) ? (size_t)h : 0;
        u = append_json_str(msg, sizeof(msg), u, actual_id);
        u = append_json_lit(msg, sizeof(msg), u, ",\"label\":");
        u = append_json_str(msg, sizeof(msg), u, label);
        u = append_json_lit(msg, sizeof(msg), u, ",\"why\":\"\"}");
        (void)u;
        HelmWinPost("dictation", "mic", msg);
    }

    Resampler rs;
    memset(&rs, 0, sizeof(rs));
    rs.src_rate = (double)wf->nSamplesPerSec;
    bool is_float = wave_is_float(wf);

    HANDLE waits[2] = { ev, sess->stop_ev };
    while (!InterlockedCompareExchange(&sess->stop_flag, 0, 0)) {
        DWORD rc = WaitForMultipleObjects(sess->stop_ev ? 2 : 1, waits, FALSE, 200);
        if (rc == WAIT_OBJECT_0 + 1) break;

        for (;;) {
            UINT32 pkt = 0;
            hr = IAudioCaptureClient_GetNextPacketSize(cc, &pkt);
            if (hr == AUDCLNT_E_DEVICE_INVALIDATED) { invalidated = true; break; }
            if (FAILED(hr) || pkt == 0) break;

            BYTE *data = NULL;
            UINT32 frames = 0;
            DWORD flags = 0;
            hr = IAudioCaptureClient_GetBuffer(cc, &data, &frames, &flags, NULL, NULL);
            if (hr == AUDCLNT_E_DEVICE_INVALIDATED) { invalidated = true; break; }
            if (FAILED(hr)) break;

            resample_and_push(&rs, data, frames, (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0, wf, is_float);
            IAudioCaptureClient_ReleaseBuffer(cc, frames);
        }
        if (invalidated) break;
    }

    IAudioClient_Stop(ac);

cleanup:
    AcquireSRWLockExclusive(&active_mic_mu);
    active_mic_id[0] = L'\0';
    ReleaseSRWLockExclusive(&active_mic_mu);

    if (cc) IAudioCaptureClient_Release(cc);
    if (ac) IAudioClient_Release(ac);
    if (wf) CoTaskMemFree(wf);
    if (dev) IMMDevice_Release(dev);
    if (en) IMMDeviceEnumerator_Release(en);
    if (ev) CloseHandle(ev);
    if (com_inited) CoUninitialize();
    if (invalidated && !InterlockedCompareExchange(&sess->stop_flag, 0, 0)) {
        HelmWinPost("dictation", "gone", "");
    }
    cap_session_release(sess);
    return 0;
}

static void stop_capture(void) {
    AcquireSRWLockExclusive(&cap_mu);
    HANDLE t = cap_thread;
    CapSession *sess = cap_active;
    cap_thread = NULL;
    cap_active = NULL;
    ReleaseSRWLockExclusive(&cap_mu);

    if (sess) {
        InterlockedExchange(&sess->stop_flag, 1);
        if (sess->stop_ev) SetEvent(sess->stop_ev);
    }
    if (t) {
        WaitForSingleObject(t, 3000);
        CloseHandle(t);
    }
    if (sess) cap_session_release(sess);
}

void HelmWinDictationStop(void) {
    stop_capture();
    if (notify_stop_ev) SetEvent(notify_stop_ev);
    if (notify_thread) {
        WaitForSingleObject(notify_thread, 1500);
        CloseHandle(notify_thread);
        notify_thread = NULL;
    }
    if (notify_stop_ev) {
        CloseHandle(notify_stop_ev);
        notify_stop_ev = NULL;
    }
}

void helm_dictation_listen(uint64_t n, const uint8_t *id, size_t len) {
    stop_capture();
    AcquireSRWLockExclusive(&pcm_mu);
    pcm_len = 0;
    ReleaseSRWLockExclusive(&pcm_mu);

    CapSession *sess = (CapSession *)calloc(1, sizeof(CapSession));
    if (!sess) return;
    sess->n = n;
    if (id && len > 0 && len < sizeof(sess->id)) {
        memcpy(sess->id, id, len);
        sess->id[len] = '\0';
    }
    sess->stop_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!sess->stop_ev) { free(sess); return; }
    sess->refs = 2; // 1 for cap_active, 1 for dict_capture_thread

    HANDLE t = CreateThread(NULL, 0, dict_capture_thread, sess, 0, NULL);
    if (!t) {
        CloseHandle(sess->stop_ev);
        free(sess);
        return;
    }
    AcquireSRWLockExclusive(&cap_mu);
    cap_thread = t;
    cap_active = sess;
    ReleaseSRWLockExclusive(&cap_mu);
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

// --- Active app name, keep awake, text insertion (Clipboard + SendInput Ctrl+V) -----------------------------------------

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
    bool  restore;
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
    size_t cap = wcslen(saved) * 4 + 16;
    char *utf8 = (char *)malloc(cap);
    if (!utf8) return;
    size_t n = HelmWinWideToUtf8(saved, utf8, cap);
    if (n > 0) HelmWinCopyTextClipboard(utf8, n);
    free(utf8);
}

static DWORD WINAPI insert_thread(LPVOID raw) {
    InsertArg *a = (InsertArg *)raw;
    if (!a) return 0;
    char no_input[16] = "";
    bool skip_send = !HelmWinIsReleased() && HelmWinGetEnvUtf8(L"HELM_DICTATION_NO_SENDINPUT", no_input, sizeof(no_input));

    if (a->paste && !skip_send) {
        wchar_t *prev = a->restore ? save_clipboard_text() : NULL;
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
    if (!json || len == 0 || len > 2u * 1024u * 1024u) { HelmWinPost("dictation", "inserted", "copied"); return; }
    char *text = (char *)malloc(len + 16);
    if (!text) return;
    if (!HelmParseJsonString((const char *)json, len, "text", text, len + 16) || !text[0]) {
        free(text);
        HelmWinPost("dictation", "inserted", "copied");
        return;
    }
    bool paste = true, restore = true;
    HelmParseJsonBool((const char *)json, len, "paste", &paste);
    HelmParseJsonBool((const char *)json, len, "back", &restore);
    InsertArg *a = (InsertArg *)malloc(sizeof(InsertArg));
    if (!a) { free(text); return; }
    a->text = text;
    a->paste = paste;
    a->restore = restore;
    HANDLE t = CreateThread(NULL, 0, insert_thread, a, 0, NULL);
    if (t) CloseHandle(t);
    else { free(a->text); free(a); }
}

// --- Native Media Foundation WAV (16 kHz mono s16le) -> AAC M4A encoder (zero ffmpeg!) ----------------------------------

int32_t helm_dictation_pack(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t head) {
    if (!from || from_len == 0 || !to || to_len == 0) return 0;

    wchar_t wfrom[4096], wto[4096];
    if (HelmWinUtf8ToWide((const char *)from, from_len, wfrom, 4096) == 0) return 0;
    if (HelmWinUtf8ToWide((const char *)to, to_len, wto, 4096) == 0) return 0;
    for (size_t i = 0; wfrom[i]; i++) if (wfrom[i] == L'/') wfrom[i] = L'\\';
    for (size_t i = 0; wto[i]; i++) if (wto[i] == L'/') wto[i] = L'\\';

    HANDLE fh = CreateFileW(wfrom, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (fh == INVALID_HANDLE_VALUE) return 0;
    LARGE_INTEGER fsz;
    if (!GetFileSizeEx(fh, &fsz) || fsz.QuadPart <= 0 || head >= (uint64_t)fsz.QuadPart || (uint64_t)fsz.QuadPart - head < 2) {
        CloseHandle(fh);
        return 0;
    }
    uint64_t pcm_bytes = (uint64_t)fsz.QuadPart - head;
    if (pcm_bytes > 128ULL * 1024ULL * 1024ULL) {
        CloseHandle(fh);
        return 0;
    }
    uint8_t *src_raw = (uint8_t *)malloc((size_t)pcm_bytes);
    if (!src_raw) { CloseHandle(fh); return 0; }
    LARGE_INTEGER off; off.QuadPart = (LONGLONG)head;
    SetFilePointerEx(fh, off, NULL, FILE_BEGIN);
    size_t read_tot = 0;
    while (read_tot < (size_t)pcm_bytes) {
        DWORD chunk = ((size_t)pcm_bytes - read_tot > 65536u) ? 65536u : (DWORD)((size_t)pcm_bytes - read_tot);
        DWORD got = 0;
        if (!ReadFile(fh, src_raw + read_tot, chunk, &got, NULL) || got == 0) break;
        read_tot += got;
    }
    CloseHandle(fh);
    if (read_tot < 2) { free(src_raw); return 0; }

    // Upsample 16 kHz mono s16le -> 44.1 kHz mono s16le (standard MF AAC encoder input rate).
    size_t src_samples = read_tot / 2;
    size_t dst_samples = (size_t)(((uint64_t)src_samples * 44100ULL) / 16000ULL);
    if (dst_samples == 0) { free(src_raw); return 0; }
    int16_t *dst_pcm = (int16_t *)malloc(dst_samples * sizeof(int16_t));
    if (!dst_pcm) { free(src_raw); return 0; }
    const int16_t *src_s16 = (const int16_t *)src_raw;
    for (size_t i = 0; i < dst_samples; i++) {
        double pos = (double)i * (16000.0 / 44100.0);
        size_t i0 = (size_t)pos;
        if (i0 >= src_samples) i0 = src_samples - 1;
        size_t i1 = (i0 + 1 < src_samples) ? (i0 + 1) : i0;
        double frac = pos - (double)i0;
        dst_pcm[i] = (int16_t)((double)src_s16[i0] * (1.0 - frac) + (double)src_s16[i1] * frac);
    }
    free(src_raw);

    HRESULT com_hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(com_hr);
    bool mf_up = SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET));
    int32_t ok = 0;

    IMFAttributes *attrs = NULL;
    IMFSinkWriter *writer = NULL;
    IMFMediaType *out_type = NULL;
    IMFMediaType *in_type = NULL;
    DWORD stream_idx = 0;

    if (!mf_up) goto done;

    if (SUCCEEDED(MFCreateAttributes(&attrs, 2)) && attrs) {
        IMFAttributes_SetGUID(attrs, &MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4);
        IMFAttributes_SetUINT32(attrs, &MF_MPEG4SINK_MOOV_BEFORE_MDAT, TRUE);
    }
    if (FAILED(MFCreateSinkWriterFromURL(wto, NULL, attrs, &writer)) || !writer) goto done;

    if (FAILED(MFCreateMediaType(&out_type)) || !out_type) goto done;
    IMFMediaType_SetGUID(out_type, &MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
    IMFMediaType_SetGUID(out_type, &MF_MT_SUBTYPE, &MFAudioFormat_AAC);
    IMFMediaType_SetUINT32(out_type, &MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
    IMFMediaType_SetUINT32(out_type, &MF_MT_AUDIO_SAMPLES_PER_SECOND, 44100);
    IMFMediaType_SetUINT32(out_type, &MF_MT_AUDIO_NUM_CHANNELS, 1);
    IMFMediaType_SetUINT32(out_type, &MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 12000); // 96 kbps
    if (FAILED(IMFSinkWriter_AddStream(writer, out_type, &stream_idx))) goto done;

    if (FAILED(MFCreateMediaType(&in_type)) || !in_type) goto done;
    IMFMediaType_SetGUID(in_type, &MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
    IMFMediaType_SetGUID(in_type, &MF_MT_SUBTYPE, &MFAudioFormat_PCM);
    IMFMediaType_SetUINT32(in_type, &MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
    IMFMediaType_SetUINT32(in_type, &MF_MT_AUDIO_SAMPLES_PER_SECOND, 44100);
    IMFMediaType_SetUINT32(in_type, &MF_MT_AUDIO_NUM_CHANNELS, 1);
    IMFMediaType_SetUINT32(in_type, &MF_MT_AUDIO_BLOCK_ALIGNMENT, 2);
    IMFMediaType_SetUINT32(in_type, &MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 88200);
    if (FAILED(IMFSinkWriter_SetInputMediaType(writer, stream_idx, in_type, NULL))) goto done;

    if (FAILED(IMFSinkWriter_BeginWriting(writer))) goto done;

    size_t pos = 0;
    const size_t chunk_samples = 4410; // 100 ms chunks
    while (pos < dst_samples) {
        size_t take = (dst_samples - pos > chunk_samples) ? chunk_samples : (dst_samples - pos);
        DWORD cb = (DWORD)(take * sizeof(int16_t));
        IMFMediaBuffer *mb = NULL;
        IMFSample *sample = NULL;
        if (FAILED(MFCreateMemoryBuffer(cb, &mb)) || !mb) break;
        BYTE *ptr = NULL;
        if (SUCCEEDED(IMFMediaBuffer_Lock(mb, &ptr, NULL, NULL))) {
            memcpy(ptr, dst_pcm + pos, cb);
            IMFMediaBuffer_Unlock(mb);
            IMFMediaBuffer_SetCurrentLength(mb, cb);
        }
        if (SUCCEEDED(MFCreateSample(&sample)) && sample) {
            IMFSample_AddBuffer(sample, mb);
            LONGLONG ts = (LONGLONG)(((uint64_t)pos * 10000000ULL) / 44100ULL);
            LONGLONG dur = (LONGLONG)(((uint64_t)take * 10000000ULL) / 44100ULL);
            IMFSample_SetSampleTime(sample, ts);
            IMFSample_SetSampleDuration(sample, dur);
            IMFSinkWriter_WriteSample(writer, stream_idx, sample);
            IMFSample_Release(sample);
        }
        IMFMediaBuffer_Release(mb);
        pos += take;
    }

    if (SUCCEEDED(IMFSinkWriter_Finalize(writer))) ok = 1;

done:
    if (in_type) IMFMediaType_Release(in_type);
    if (out_type) IMFMediaType_Release(out_type);
    if (writer) IMFSinkWriter_Release(writer);
    if (attrs) IMFAttributes_Release(attrs);
    if (mf_up) MFShutdown();
    if (com_inited) CoUninitialize();
    free(dst_pcm);
    return ok;
}
