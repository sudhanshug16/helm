// Native Windows Clips recording (ZERO ffmpeg dependency):
//   - Source enumeration: EnumDisplayMonitors, EnumWindows, WASAPI mics, Media Foundation webcams.
//   - Screen/window capture: Windows.Graphics.Capture (WGC + D3D11, borderless on Win11 21H2+) with
//     automatic GDI BitBlt fallback on headless sessions without a WGC compositor.
//   - Audio capture: WASAPI microphone (eCapture) + WASAPI system loopback (eRender, AUDCLNT_STREAMFLAGS_LOOPBACK),
//     mixed into AAC + optional 16 kHz mono audio.wav for transcript.
//   - Camera: Media Foundation webcam capture composited circularly into video & painted onto HelmClipsBubble.
//   - Encoding & trim/remux: Windows Media Foundation IMFSinkWriter (H.264 + AAC MP4, moov-before-mdat)
//     and IMFSourceReader -> IMFSinkWriter for helm_clips_remake.
#ifndef COBJMACROS
#define COBJMACROS
#endif
#include "HelmWin.h"
#include "MenuJson.h"

#include <audioclient.h>
#include <d3d11.h>
#include <dxgi.h>
#include <math.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <mmdeviceapi.h>
#include <objbase.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef LOAD_LIBRARY_SEARCH_SYSTEM32
#define LOAD_LIBRARY_SEARCH_SYSTEM32 0x00000800
#endif
#ifndef AUDCLNT_STREAMFLAGS_LOOPBACK
#define AUDCLNT_STREAMFLAGS_LOOPBACK 0x00020000
#endif

static const GUID CLIPS_SUBTYPE_IEEE_FLOAT = {
    0x00000003u, 0x0000, 0x0010, { 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71 }
};
static const CLSID CLIPS_CLSID_MMDeviceEnumerator = {
    0xbcde0395, 0xe52f, 0x467c, { 0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e }
};
static const IID CLIPS_IID_IMMDeviceEnumerator = {
    0xa95664d2, 0x9614, 0x4f35, { 0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6 }
};
static const IID CLIPS_IID_IAudioClient = {
    0x1cb9ad4c, 0xdbfa, 0x4c32, { 0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2 }
};
static const IID CLIPS_IID_IAudioCaptureClient = {
    0xc8adbd64, 0xe71e, 0x48a0, { 0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17 }
};

// --- Minimal WinRT / Windows.Graphics.Capture C ABI definitions ---------------------------------------------------------

typedef struct WgcHStringHeader { void *reserved[3]; } WgcHStringHeader;
typedef void *WgcHString;
typedef struct WgcSizeInt32 { int32_t Width; int32_t Height; } WgcSizeInt32;

typedef HRESULT (WINAPI *fn_RoInitialize)(int);
typedef void    (WINAPI *fn_RoUninitialize)(void);
typedef HRESULT (WINAPI *fn_WindowsCreateStringReference)(LPCWSTR, UINT32, WgcHStringHeader *, WgcHString *);
typedef HRESULT (WINAPI *fn_RoGetActivationFactory)(WgcHString, REFIID, void **);
typedef HRESULT (WINAPI *fn_CreateDirect3D11DeviceFromDXGIDevice)(IDXGIDevice *, IUnknown **);

static const IID HELM_IID_IGraphicsCaptureItemInterop = {
    0x3628e81b, 0x3cac, 0x4c60, { 0xb7, 0xf4, 0x23, 0xce, 0x0e, 0x0c, 0x33, 0x56 }
};
static const IID HELM_IID_IGraphicsCaptureItem = {
    0x79c3f95b, 0x31f7, 0x4ec2, { 0xa4, 0x64, 0x63, 0x2e, 0xf5, 0xd3, 0x07, 0x60 }
};
static const IID HELM_IID_IDirect3D11CaptureFramePoolStatics2 = {
    0x589b103f, 0x6bbc, 0x5df5, { 0xa9, 0x91, 0x02, 0xe2, 0x8b, 0x3b, 0x66, 0xd5 }
};
static const IID HELM_IID_IDirect3DDxgiInterfaceAccess = {
    0xa9b3d012, 0x3df2, 0x4ee3, { 0xb8, 0xd1, 0x86, 0x95, 0xf4, 0x57, 0xd3, 0xc1 }
};
static const IID HELM_IID_IGraphicsCaptureSession3 = {
    0xf2cdd966, 0x22ae, 0x5ea1, { 0x95, 0x96, 0x39, 0x28, 0x94, 0x48, 0xc7, 0x22 }
};
static const IID HELM_IID_IClosable = {
    0x30d5a829, 0x7fa4, 0x4026, { 0x83, 0xbb, 0xd7, 0x5b, 0xae, 0x4e, 0xa9, 0x9e }
};
static const IID HELM_IID_IDXGIDevice = {
    0x54ec77fa, 0x1377, 0x44e6, { 0x8c, 0x32, 0x88, 0xfd, 0x5f, 0x44, 0xc8, 0x4c }
};
static const IID HELM_IID_ID3D11Texture2D = {
    0x6f15aaf2, 0xd208, 0x4e89, { 0x9a, 0xb4, 0x48, 0x95, 0x35, 0xd3, 0x4f, 0x9c }
};

#define WGC_INSPECTABLE_METHODS \
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(void *, REFIID, void **); \
    ULONG   (STDMETHODCALLTYPE *AddRef)(void *); \
    ULONG   (STDMETHODCALLTYPE *Release)(void *); \
    HRESULT (STDMETHODCALLTYPE *GetIids)(void *, ULONG *, IID **); \
    HRESULT (STDMETHODCALLTYPE *GetRuntimeClassName)(void *, WgcHString *); \
    HRESULT (STDMETHODCALLTYPE *GetTrustLevel)(void *, int *)

typedef struct WgcInteropVtbl {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(void *, REFIID, void **);
    ULONG   (STDMETHODCALLTYPE *AddRef)(void *);
    ULONG   (STDMETHODCALLTYPE *Release)(void *);
    HRESULT (STDMETHODCALLTYPE *CreateForWindow)(void *, HWND, REFIID, void **);
    HRESULT (STDMETHODCALLTYPE *CreateForMonitor)(void *, HMONITOR, REFIID, void **);
} WgcInteropVtbl;
typedef struct WgcInterop { const WgcInteropVtbl *vt; } WgcInterop;

typedef struct WgcItemVtbl {
    WGC_INSPECTABLE_METHODS;
    HRESULT (STDMETHODCALLTYPE *get_DisplayName)(void *, WgcHString *);
    HRESULT (STDMETHODCALLTYPE *get_Size)(void *, WgcSizeInt32 *);
} WgcItemVtbl;
typedef struct WgcItem { const WgcItemVtbl *vt; } WgcItem;

typedef struct WgcPoolStatics2Vtbl {
    WGC_INSPECTABLE_METHODS;
    HRESULT (STDMETHODCALLTYPE *CreateFreeThreaded)(void *, IUnknown *, int32_t, int32_t, WgcSizeInt32, void **);
} WgcPoolStatics2Vtbl;
typedef struct WgcPoolStatics2 { const WgcPoolStatics2Vtbl *vt; } WgcPoolStatics2;

typedef struct WgcPoolVtbl {
    WGC_INSPECTABLE_METHODS;
    HRESULT (STDMETHODCALLTYPE *Recreate)(void *, IUnknown *, int32_t, int32_t, WgcSizeInt32);
    HRESULT (STDMETHODCALLTYPE *TryGetNextFrame)(void *, void **);
    HRESULT (STDMETHODCALLTYPE *add_FrameArrived)(void *, void *, int64_t *);
    HRESULT (STDMETHODCALLTYPE *remove_FrameArrived)(void *, int64_t);
    HRESULT (STDMETHODCALLTYPE *CreateCaptureSession)(void *, void *, void **);
} WgcPoolVtbl;
typedef struct WgcPool { const WgcPoolVtbl *vt; } WgcPool;

typedef struct WgcFrameVtbl {
    WGC_INSPECTABLE_METHODS;
    HRESULT (STDMETHODCALLTYPE *get_Surface)(void *, IUnknown **);
    HRESULT (STDMETHODCALLTYPE *get_SystemRelativeTime)(void *, int64_t *);
    HRESULT (STDMETHODCALLTYPE *get_ContentSize)(void *, WgcSizeInt32 *);
} WgcFrameVtbl;
typedef struct WgcFrame { const WgcFrameVtbl *vt; } WgcFrame;

typedef struct WgcSessionVtbl {
    WGC_INSPECTABLE_METHODS;
    HRESULT (STDMETHODCALLTYPE *StartCapture)(void *);
} WgcSessionVtbl;
typedef struct WgcSession { const WgcSessionVtbl *vt; } WgcSession;

typedef struct WgcSession3Vtbl {
    WGC_INSPECTABLE_METHODS;
    HRESULT (STDMETHODCALLTYPE *get_IsBorderRequired)(void *, boolean *);
    HRESULT (STDMETHODCALLTYPE *put_IsBorderRequired)(void *, boolean);
} WgcSession3Vtbl;
typedef struct WgcSession3 { const WgcSession3Vtbl *vt; } WgcSession3;

typedef struct WgcDxgiAccessVtbl {
    HRESULT (STDMETHODCALLTYPE *QueryInterface)(void *, REFIID, void **);
    ULONG   (STDMETHODCALLTYPE *AddRef)(void *);
    ULONG   (STDMETHODCALLTYPE *Release)(void *);
    HRESULT (STDMETHODCALLTYPE *GetInterface)(void *, REFIID, void **);
} WgcDxgiAccessVtbl;
typedef struct WgcDxgiAccess { const WgcDxgiAccessVtbl *vt; } WgcDxgiAccess;

typedef struct WgcClosableVtbl {
    WGC_INSPECTABLE_METHODS;
    HRESULT (STDMETHODCALLTYPE *Close)(void *);
} WgcClosableVtbl;
typedef struct WgcClosable { const WgcClosableVtbl *vt; } WgcClosable;

static void wgc_close_and_release(IUnknown *obj) {
    if (!obj) return;
    WgcClosable *cl = NULL;
    if (SUCCEEDED(IUnknown_QueryInterface(obj, &HELM_IID_IClosable, (void **)&cl)) && cl) {
        cl->vt->Close(cl);
        cl->vt->Release(cl);
    }
    IUnknown_Release(obj);
}

typedef struct WgcCtx {
    bool             active;
    HMODULE          combase;
    HMODULE          d3d11_mod;
    ID3D11Device    *dev;
    ID3D11DeviceContext *ctx;
    ID3D11Texture2D *staging;
    int              cap_w;
    int              cap_h;
    IUnknown        *d3d_winrt;
    WgcItem         *item;
    WgcPool         *pool;
    WgcSession      *session;
} WgcCtx;

static void wgc_destroy(WgcCtx *w) {
    if (!w) return;
    if (w->session) { wgc_close_and_release((IUnknown *)w->session); w->session = NULL; }
    if (w->pool) { wgc_close_and_release((IUnknown *)w->pool); w->pool = NULL; }
    if (w->item) { w->item->vt->Release(w->item); w->item = NULL; }
    if (w->d3d_winrt) { wgc_close_and_release(w->d3d_winrt); w->d3d_winrt = NULL; }
    if (w->staging) { ID3D11Texture2D_Release(w->staging); w->staging = NULL; }
    if (w->ctx) { ID3D11DeviceContext_Release(w->ctx); w->ctx = NULL; }
    if (w->dev) { ID3D11Device_Release(w->dev); w->dev = NULL; }
    if (w->d3d11_mod) { FreeLibrary(w->d3d11_mod); w->d3d11_mod = NULL; }
    if (w->combase) { FreeLibrary(w->combase); w->combase = NULL; }
    w->active = false;
}

static bool wgc_try_start(WgcCtx *w, HMONITOR mon, HWND win) {
    memset(w, 0, sizeof(*w));
    w->combase = LoadLibraryExW(L"combase.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    w->d3d11_mod = LoadLibraryExW(L"d3d11.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!w->combase || !w->d3d11_mod) { wgc_destroy(w); return false; }

    fn_WindowsCreateStringReference p_mkstr = (fn_WindowsCreateStringReference)(void *)GetProcAddress(w->combase, "WindowsCreateStringReference");
    fn_RoGetActivationFactory p_fact = (fn_RoGetActivationFactory)(void *)GetProcAddress(w->combase, "RoGetActivationFactory");
    fn_CreateDirect3D11DeviceFromDXGIDevice p_wrap =
        (fn_CreateDirect3D11DeviceFromDXGIDevice)(void *)GetProcAddress(w->d3d11_mod, "CreateDirect3D11DeviceFromDXGIDevice");
    if (!p_mkstr || !p_fact || !p_wrap) { wgc_destroy(w); return false; }

    // Create D3D11 device (hardware preferred, WARP fallback).
    D3D_FEATURE_LEVEL fl;
    HRESULT hr = D3D11CreateDevice(NULL, D3D_DRIVER_TYPE_HARDWARE, NULL, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                   NULL, 0, D3D11_SDK_VERSION, &w->dev, &fl, &w->ctx);
    if (FAILED(hr)) {
        hr = D3D11CreateDevice(NULL, D3D_DRIVER_TYPE_WARP, NULL, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                               NULL, 0, D3D11_SDK_VERSION, &w->dev, &fl, &w->ctx);
    }
    if (FAILED(hr) || !w->dev || !w->ctx) { wgc_destroy(w); return false; }

    IDXGIDevice *dxgi = NULL;
    hr = ID3D11Device_QueryInterface(w->dev, &HELM_IID_IDXGIDevice, (void **)&dxgi);
    if (FAILED(hr) || !dxgi) { wgc_destroy(w); return false; }
    hr = p_wrap(dxgi, &w->d3d_winrt);
    IDXGIDevice_Release(dxgi);
    if (FAILED(hr) || !w->d3d_winrt) { wgc_destroy(w); return false; }

    WgcHStringHeader ihdr, phdr;
    WgcHString istr = NULL, pstr = NULL;
    const wchar_t *item_cls = L"Windows.Graphics.Capture.GraphicsCaptureItem";
    const wchar_t *pool_cls = L"Windows.Graphics.Capture.Direct3D11CaptureFramePool";
    if (FAILED(p_mkstr(item_cls, (UINT32)wcslen(item_cls), &ihdr, &istr)) ||
        FAILED(p_mkstr(pool_cls, (UINT32)wcslen(pool_cls), &phdr, &pstr))) {
        wgc_destroy(w); return false;
    }

    WgcInterop *interop = NULL;
    if (FAILED(p_fact(istr, &HELM_IID_IGraphicsCaptureItemInterop, (void **)&interop)) || !interop) {
        wgc_destroy(w); return false;
    }
    if (win) hr = interop->vt->CreateForWindow(interop, win, &HELM_IID_IGraphicsCaptureItem, (void **)&w->item);
    else hr = interop->vt->CreateForMonitor(interop, mon, &HELM_IID_IGraphicsCaptureItem, (void **)&w->item);
    interop->vt->Release(interop);
    if (FAILED(hr) || !w->item) { wgc_destroy(w); return false; }

    WgcSizeInt32 sz = { 0, 0 };
    if (FAILED(w->item->vt->get_Size(w->item, &sz)) || sz.Width <= 0 || sz.Height <= 0) {
        wgc_destroy(w); return false;
    }
    w->cap_w = sz.Width;
    w->cap_h = sz.Height;

    WgcPoolStatics2 *pstat = NULL;
    if (FAILED(p_fact(pstr, &HELM_IID_IDirect3D11CaptureFramePoolStatics2, (void **)&pstat)) || !pstat) {
        wgc_destroy(w); return false;
    }
    // DirectXPixelFormat.B8G8R8A8UIntNormalized = 87
    hr = pstat->vt->CreateFreeThreaded(pstat, w->d3d_winrt, 87, 2, sz, (void **)&w->pool);
    pstat->vt->Release(pstat);
    if (FAILED(hr) || !w->pool) { wgc_destroy(w); return false; }

    hr = w->pool->vt->CreateCaptureSession(w->pool, w->item, (void **)&w->session);
    if (FAILED(hr) || !w->session) { wgc_destroy(w); return false; }

    // Hide yellow capture border on Windows 11 21H2+ when supported.
    WgcSession3 *s3 = NULL;
    if (SUCCEEDED(w->session->vt->QueryInterface(w->session, &HELM_IID_IGraphicsCaptureSession3, (void **)&s3)) && s3) {
        s3->vt->put_IsBorderRequired(s3, 0);
        s3->vt->Release(s3);
    }

    D3D11_TEXTURE2D_DESC td;
    memset(&td, 0, sizeof(td));
    td.Width = (UINT)w->cap_w;
    td.Height = (UINT)w->cap_h;
    td.MipLevels = 1;
    td.ArraySize = 1;
    td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_STAGING;
    td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (FAILED(ID3D11Device_CreateTexture2D(w->dev, &td, NULL, &w->staging)) || !w->staging) {
        wgc_destroy(w); return false;
    }

    if (FAILED(w->session->vt->StartCapture(w->session))) {
        wgc_destroy(w); return false;
    }
    w->active = true;
    return true;
}

static bool wgc_grab_frame(WgcCtx *w, uint8_t *dst_bgra, int dst_w, int dst_h) {
    if (!w || !w->active || !w->pool || !w->staging) return false;
    WgcFrame *frame = NULL;
    if (FAILED(w->pool->vt->TryGetNextFrame(w->pool, (void **)&frame)) || !frame) return false;

    bool ok = false;
    IUnknown *surf = NULL;
    if (SUCCEEDED(frame->vt->get_Surface(frame, &surf)) && surf) {
        WgcDxgiAccess *acc = NULL;
        if (SUCCEEDED(IUnknown_QueryInterface(surf, &HELM_IID_IDirect3DDxgiInterfaceAccess, (void **)&acc)) && acc) {
            ID3D11Texture2D *tex = NULL;
            if (SUCCEEDED(acc->vt->GetInterface(acc, &HELM_IID_ID3D11Texture2D, (void **)&tex)) && tex) {
                D3D11_TEXTURE2D_DESC src_desc;
                ID3D11Texture2D_GetDesc(tex, &src_desc);
                if ((int)src_desc.Width == w->cap_w && (int)src_desc.Height == w->cap_h) {
                    ID3D11DeviceContext_CopyResource(w->ctx, (ID3D11Resource *)w->staging, (ID3D11Resource *)tex);
                    D3D11_MAPPED_SUBRESOURCE map;
                    if (SUCCEEDED(ID3D11DeviceContext_Map(w->ctx, (ID3D11Resource *)w->staging, 0, D3D11_MAP_READ, 0, &map))) {
                        const uint8_t *sp = (const uint8_t *)map.pData;
                        for (int y = 0; y < dst_h; y++) {
                            int sy = (int)(((int64_t)y * w->cap_h) / dst_h);
                            if (sy >= w->cap_h) sy = w->cap_h - 1;
                            const uint8_t *srow = sp + (size_t)sy * map.RowPitch;
                            uint8_t *drow = dst_bgra + (size_t)y * (size_t)dst_w * 4u;
                            if (dst_w == w->cap_w) {
                                memcpy(drow, srow, (size_t)dst_w * 4u);
                            } else {
                                for (int x = 0; x < dst_w; x++) {
                                    int sx = (int)(((int64_t)x * w->cap_w) / dst_w);
                                    if (sx >= w->cap_w) sx = w->cap_w - 1;
                                    memcpy(drow + (size_t)x * 4u, srow + (size_t)sx * 4u, 4);
                                }
                            }
                        }
                        ID3D11DeviceContext_Unmap(w->ctx, (ID3D11Resource *)w->staging, 0);
                        ok = true;
                    }
                }
                ID3D11Texture2D_Release(tex);
            }
            acc->vt->Release(acc);
        }
        IUnknown_Release(surf);
    }
    wgc_close_and_release((IUnknown *)frame);
    return ok;
}

// --- Permissions & source enumeration (monitors, windows, WASAPI mics, MF webcams) --------------------------------------

int32_t helm_clips_right(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 1; }

void helm_clips_allow(const uint8_t *kind, size_t len) {
    char k[64] = "";
    if (kind && len < sizeof(k)) { memcpy(k, kind, len); k[len] = '\0'; }
    HelmWinPost("clips", "allowed", k);
}

static size_t esc_json(const char *s, char *out, size_t cap) {
    size_t n = 0;
    for (size_t i = 0; s && s[i] && n + 6 < cap; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '"' || c == '\\') { out[n++] = '\\'; out[n++] = (char)c; }
        else if (c >= 0x20) { out[n++] = (char)c; }
    }
    if (cap) out[n] = '\0';
    return n;
}

typedef struct MonPick {
    int      want_idx;
    int      cur_idx;
    HMONITOR found;
    RECT     bounds;
} MonPick;

static BOOL CALLBACK pick_mon_cb(HMONITOR mon, HDC hdc, LPRECT rc, LPARAM data) {
    (void)hdc; (void)rc;
    MonPick *mp = (MonPick *)data;
    if (mp->cur_idx == mp->want_idx) {
        mp->found = mon;
        MONITORINFO mi;
        memset(&mi, 0, sizeof(mi));
        mi.cbSize = sizeof(mi);
        if (GetMonitorInfoW(mon, &mi)) mp->bounds = mi.rcMonitor;
        return FALSE;
    }
    mp->cur_idx++;
    return TRUE;
}

typedef struct SrcAcc {
    char  *buf;
    size_t cap;
    size_t used;
    int    count;
    int    mon_idx;
    DWORD  own_pid;
} SrcAcc;

static BOOL CALLBACK enum_clip_mon(HMONITOR mon, HDC hdc, LPRECT lprc, LPARAM data) {
    (void)hdc; (void)lprc;
    SrcAcc *sa = (SrcAcc *)data;
    MONITORINFO mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(mon, &mi)) return TRUE;
    long w = (long)(mi.rcMonitor.right - mi.rcMonitor.left);
    long h = (long)(mi.rcMonitor.bottom - mi.rcMonitor.top);
    if (sa->count > 0 && sa->used + 2 < sa->cap) sa->buf[sa->used++] = ',';
    int n = snprintf(sa->buf + sa->used, sa->cap - sa->used,
                     "{\"id\":\"screen:%d\",\"name\":\"%s\",\"screen\":true,\"w\":%ld,\"h\":%ld}",
                     sa->mon_idx,
                     (mi.dwFlags & MONITORINFOF_PRIMARY) ? "Primary Display" : "Display",
                     w, h);
    if (n > 0 && sa->used + (size_t)n < sa->cap) sa->used += (size_t)n;
    sa->mon_idx++;
    sa->count++;
    return TRUE;
}

static BOOL CALLBACK enum_clip_win(HWND hwnd, LPARAM data) {
    SrcAcc *sa = (SrcAcc *)data;
    if (sa->count >= 12) return FALSE;
    if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return TRUE;
    if (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == sa->own_pid) return TRUE;
    wchar_t wt[128] = L"";
    if (GetWindowTextW(hwnd, wt, 128) <= 0) return TRUE;
    if (wcscmp(wt, L"Program Manager") == 0 || wcscmp(wt, L"Default IME") == 0 || wcscmp(wt, L"MSCTFIME UI") == 0) {
        return TRUE;
    }
    RECT rc;
    if (!GetWindowRect(hwnd, &rc)) return TRUE;
    long w = (long)(rc.right - rc.left), h = (long)(rc.bottom - rc.top);
    if (w < 120 || h < 80) return TRUE;

    char title[256] = "", etitle[320] = "";
    HelmWinWideToUtf8(wt, title, sizeof(title));
    esc_json(title, etitle, sizeof(etitle));
    if (!etitle[0]) return TRUE;

    if (sa->count > 0 && sa->used + 2 < sa->cap) sa->buf[sa->used++] = ',';
    int n = snprintf(sa->buf + sa->used, sa->cap - sa->used,
                     "{\"id\":\"win:%llu\",\"name\":\"%s\",\"screen\":false,\"w\":%ld,\"h\":%ld}",
                     (unsigned long long)(uintptr_t)hwnd, etitle, w, h);
    if (n > 0 && sa->used + (size_t)n < sa->cap) sa->used += (size_t)n;
    sa->count++;
    return TRUE;
}

static void enum_mf_webcams(char *out, size_t cap) {
    snprintf(out, cap, "[]");
    HRESULT chr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(chr);
    bool mf_up = SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET));
    if (!mf_up) { if (com_inited) CoUninitialize(); return; }

    IMFAttributes *attrs = NULL;
    IMFActivate **devs = NULL;
    UINT32 count = 0;
    if (SUCCEEDED(MFCreateAttributes(&attrs, 1)) && attrs &&
        SUCCEEDED(IMFAttributes_SetGUID(attrs, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID)) &&
        SUCCEEDED(MFEnumDeviceSources(attrs, &devs, &count)) && count > 0) {
        size_t u = (size_t)snprintf(out, cap, "[");
        UINT32 added = 0;
        for (UINT32 i = 0; i < count; i++) {
            if (added < 8) {
                LPWSTR wname = NULL, wlink = NULL;
                UINT32 nl = 0, ll = 0;
                IMFActivate_GetAllocatedString(devs[i], &MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME, &wname, &nl);
                IMFActivate_GetAllocatedString(devs[i], &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK, &wlink, &ll);
                char name[256] = "Camera", id[512] = "", ename[320] = "", eid[640] = "";
                if (wname) { HelmWinWideToUtf8(wname, name, sizeof(name)); CoTaskMemFree(wname); }
                if (wlink) { HelmWinWideToUtf8(wlink, id, sizeof(id)); CoTaskMemFree(wlink); }
                if (!id[0]) snprintf(id, sizeof(id), "cam:%u", i);
                esc_json(name, ename, sizeof(ename));
                esc_json(id, eid, sizeof(eid));
                if (added > 0 && u + 2 < cap) out[u++] = ',';
                int k = snprintf(out + u, cap - u, "{\"id\":\"%s\",\"name\":\"%s\"}", eid, ename);
                if (k > 0 && u + (size_t)k < cap) u += (size_t)k;
                added++;
            }
            IMFActivate_Release(devs[i]);
        }
        CoTaskMemFree(devs);
        if (u + 2 < cap) { out[u++] = ']'; out[u] = '\0'; }
    }
    if (attrs) IMFAttributes_Release(attrs);
    MFShutdown();
    if (com_inited) CoUninitialize();
}

void helm_clips_look(void) {
    char srcs[4096] = "";
    SrcAcc sa;
    sa.buf = srcs; sa.cap = sizeof(srcs); sa.used = 0; sa.count = 0; sa.mon_idx = 0;
    sa.own_pid = GetCurrentProcessId();
    EnumDisplayMonitors(NULL, NULL, enum_clip_mon, (LPARAM)&sa);
    EnumWindows(enum_clip_win, (LPARAM)&sa);
    if (sa.count == 0) {
        RECT b;
        HelmWinPrimaryMonitorWork(&b, NULL);
        snprintf(srcs, sizeof(srcs), "{\"id\":\"screen:0\",\"name\":\"Primary Display\",\"screen\":true,\"w\":%ld,\"h\":%ld}",
                 (long)(b.right - b.left), (long)(b.bottom - b.top));
    }

    char mics[4096] = "[]";
    HelmWinEnumMics(mics, sizeof(mics), true);
    char cams[2048] = "[]";
    enum_mf_webcams(cams, sizeof(cams));

    char json[11264];
    snprintf(json, sizeof(json), "{\"screen\":true,\"sources\":[%s],\"mics\":%s,\"cams\":%s}", srcs, mics, cams);
    HelmWinPost("clips", "seen", json);
}

// --- WASAPI Audio Helper (Mic + Loopback -> 44.1 kHz stereo s16le ring + 16 kHz mono WAV) -------------------------------

#define AUDIO_RING_SAMPLES (44100u * 4u * 2u) // 4 seconds stereo

typedef struct WasapiStream {
    HANDLE        thread;
    volatile LONG stop_flag;
    volatile LONG refs;
    bool          loopback;
    char          dev_id[512];
    SRWLOCK       mu;
    int16_t      *ring;
    size_t        ring_len; // in int16 samples (L, R pairs)
    volatile LONG level;    // 0..100
    // Optional 16kHz mono transcript WAV writer (mic only)
    HANDLE        wav_fh;
    uint32_t      wav_bytes;
} WasapiStream;

static void ws_release(WasapiStream *ws) {
    if (!ws) return;
    if (InterlockedDecrement(&ws->refs) == 0) {
        if (ws->wav_fh != INVALID_HANDLE_VALUE) CloseHandle(ws->wav_fh);
        free(ws->ring);
        free(ws);
    }
}

static bool ws_is_float(const WAVEFORMATEX *wf) {
    if (wf->wFormatTag == WAVE_FORMAT_IEEE_FLOAT) return true;
    if (wf->wFormatTag == WAVE_FORMAT_EXTENSIBLE && wf->cbSize >= 22) {
        const WAVEFORMATEXTENSIBLE *ex = (const WAVEFORMATEXTENSIBLE *)wf;
        return IsEqualGUID(&ex->SubFormat, &CLIPS_SUBTYPE_IEEE_FLOAT) ? true : false;
    }
    return false;
}

static void ws_read_lr(const uint8_t *frame, const WAVEFORMATEX *wf, bool is_float, float *l, float *r) {
    int ch = wf->nChannels > 0 ? wf->nChannels : 1;
    float c0 = 0.0f, c1 = 0.0f;
    if (is_float && wf->wBitsPerSample == 32) {
        const float *fp = (const float *)frame;
        c0 = fp[0];
        c1 = (ch > 1) ? fp[1] : c0;
    } else if (wf->wBitsPerSample == 16) {
        const int16_t *sp = (const int16_t *)frame;
        c0 = (float)sp[0] / 32768.0f;
        c1 = (ch > 1) ? ((float)sp[1] / 32768.0f) : c0;
    } else if (wf->wBitsPerSample == 32) {
        const int32_t *ip = (const int32_t *)frame;
        c0 = (float)ip[0] / 2147483648.0f;
        c1 = (ch > 1) ? ((float)ip[1] / 2147483648.0f) : c0;
    }
    *l = c0; *r = c1;
}

static DWORD WINAPI ws_thread_fn(LPVOID raw) {
    WasapiStream *ws = (WasapiStream *)raw;
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(hr);

    IMMDeviceEnumerator *en = NULL;
    IMMDevice *dev = NULL;
    IAudioClient *ac = NULL;
    IAudioCaptureClient *cc = NULL;
    WAVEFORMATEX *wf = NULL;

    if (FAILED(CoCreateInstance(&CLIPS_CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL, &CLIPS_IID_IMMDeviceEnumerator, (void **)&en)) || !en) goto done;
    if (!ws->loopback && ws->dev_id[0]) {
        wchar_t wid[512];
        HelmWinUtf8ToWide(ws->dev_id, strlen(ws->dev_id), wid, 512);
        IMMDeviceEnumerator_GetDevice(en, wid, &dev);
    }
    if (!dev) {
        IMMDeviceEnumerator_GetDefaultAudioEndpoint(en, ws->loopback ? eRender : eCapture, eConsole, &dev);
    }
    if (!dev) goto done;
    if (FAILED(IMMDevice_Activate(dev, &CLIPS_IID_IAudioClient, CLSCTX_ALL, NULL, (void **)&ac)) || !ac) goto done;
    if (FAILED(IAudioClient_GetMixFormat(ac, &wf)) || !wf) goto done;

    DWORD flags = ws->loopback ? AUDCLNT_STREAMFLAGS_LOOPBACK : 0;
    if (FAILED(IAudioClient_Initialize(ac, AUDCLNT_SHAREMODE_SHARED, flags, 1000000, 0, wf, NULL))) goto done;
    if (FAILED(IAudioClient_GetService(ac, &CLIPS_IID_IAudioCaptureClient, (void **)&cc)) || !cc) goto done;
    if (FAILED(IAudioClient_Start(ac))) goto done;

    bool is_float = ws_is_float(wf);
    size_t fbytes = wf->nBlockAlign > 0 ? wf->nBlockAlign : (size_t)(wf->nChannels * (wf->wBitsPerSample / 8));
    double step44 = (double)wf->nSamplesPerSec / 44100.0;
    double step16 = (double)wf->nSamplesPerSec / 16000.0;
    double phase44 = 0.0, phase16 = 0.0;

    while (!InterlockedCompareExchange(&ws->stop_flag, 0, 0)) {
        Sleep(15);
        for (;;) {
            UINT32 pkt = 0;
            if (FAILED(IAudioCaptureClient_GetNextPacketSize(cc, &pkt)) || pkt == 0) break;
            BYTE *data = NULL;
            UINT32 frames = 0;
            DWORD bflags = 0;
            if (FAILED(IAudioCaptureClient_GetBuffer(cc, &data, &frames, &bflags, NULL, NULL))) break;
            bool sil = (bflags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;

            float peak = 0.0f;
            int16_t tmp44[4096];
            size_t n44 = 0;
            int16_t tmp16[2048];
            size_t n16 = 0;

            for (UINT32 i = 0; i < frames; i++) {
                float l = 0.0f, r = 0.0f;
                if (!sil) ws_read_lr(data + (size_t)i * fbytes, wf, is_float, &l, &r);
                float a = fabsf(0.5f * (l + r));
                if (a > peak) peak = a;

                phase44 += 1.0;
                while (phase44 >= step44) {
                    phase44 -= step44;
                    if (l > 1.0f) l = 1.0f; if (l < -1.0f) l = -1.0f;
                    if (r > 1.0f) r = 1.0f; if (r < -1.0f) r = -1.0f;
                    if (n44 + 2 <= 4096) {
                        tmp44[n44++] = (int16_t)(l * 32767.0f);
                        tmp44[n44++] = (int16_t)(r * 32767.0f);
                    }
                }
                if (ws->wav_fh != INVALID_HANDLE_VALUE) {
                    phase16 += 1.0;
                    while (phase16 >= step16) {
                        phase16 -= step16;
                        float m = 0.5f * (l + r);
                        if (m > 1.0f) m = 1.0f; if (m < -1.0f) m = -1.0f;
                        if (n16 < 2048) tmp16[n16++] = (int16_t)(m * 32767.0f);
                    }
                }
            }
            IAudioCaptureClient_ReleaseBuffer(cc, frames);

            LONG lvl = (LONG)(peak * 100.0f);
            if (lvl > 100) lvl = 100;
            InterlockedExchange(&ws->level, lvl);

            if (n44 > 0 && ws->ring) {
                AcquireSRWLockExclusive(&ws->mu);
                if (ws->ring_len + n44 > AUDIO_RING_SAMPLES) {
                    size_t drop = (ws->ring_len + n44) - AUDIO_RING_SAMPLES;
                    if (drop >= ws->ring_len) ws->ring_len = 0;
                    else { memmove(ws->ring, ws->ring + drop, (ws->ring_len - drop) * sizeof(int16_t)); ws->ring_len -= drop; }
                }
                if (n44 <= AUDIO_RING_SAMPLES - ws->ring_len) {
                    memcpy(ws->ring + ws->ring_len, tmp44, n44 * sizeof(int16_t));
                    ws->ring_len += n44;
                }
                ReleaseSRWLockExclusive(&ws->mu);
            }
            if (n16 > 0 && ws->wav_fh != INVALID_HANDLE_VALUE) {
                DWORD wr = 0;
                if (WriteFile(ws->wav_fh, tmp16, (DWORD)(n16 * sizeof(int16_t)), &wr, NULL)) {
                    ws->wav_bytes += wr;
                }
            }
        }
    }
    IAudioClient_Stop(ac);

done:
    if (cc) IAudioCaptureClient_Release(cc);
    if (ac) IAudioClient_Release(ac);
    if (wf) CoTaskMemFree(wf);
    if (dev) IMMDevice_Release(dev);
    if (en) IMMDeviceEnumerator_Release(en);
    if (ws->wav_fh != INVALID_HANDLE_VALUE) {
        // Patch RIFF WAV header (16 kHz mono s16le) on thread exit so owner never races on wav_fh.
        uint8_t hdr[44] = { 0 };
        uint32_t data_sz = ws->wav_bytes;
        uint32_t riff_sz = 36u + data_sz;
        memcpy(hdr + 0, "RIFF", 4); memcpy(hdr + 4, &riff_sz, 4);
        memcpy(hdr + 8, "WAVEfmt ", 8);
        uint32_t fmt_sz = 16, rate = 16000, bps = 32000;
        uint16_t tag = 1, ch = 1, align = 2, bits = 16;
        memcpy(hdr + 16, &fmt_sz, 4); memcpy(hdr + 20, &tag, 2); memcpy(hdr + 22, &ch, 2);
        memcpy(hdr + 24, &rate, 4); memcpy(hdr + 28, &bps, 4); memcpy(hdr + 32, &align, 2);
        memcpy(hdr + 34, &bits, 2); memcpy(hdr + 36, "data", 4); memcpy(hdr + 40, &data_sz, 4);
        LARGE_INTEGER zero; zero.QuadPart = 0;
        SetFilePointerEx(ws->wav_fh, zero, NULL, FILE_BEGIN);
        DWORD wr = 0;
        WriteFile(ws->wav_fh, hdr, 44, &wr, NULL);
        CloseHandle(ws->wav_fh);
        ws->wav_fh = INVALID_HANDLE_VALUE;
    }
    if (com_inited) CoUninitialize();
    ws_release(ws);
    return 0;
}

static WasapiStream *ws_start(bool loopback, const char *dev_id, const char *wav_path) {
    WasapiStream *ws = (WasapiStream *)calloc(1, sizeof(WasapiStream));
    if (!ws) return NULL;
    InitializeSRWLock(&ws->mu);
    ws->loopback = loopback;
    ws->wav_fh = INVALID_HANDLE_VALUE;
    ws->refs = 2; // 1 for owner, 1 for ws_thread_fn
    if (dev_id) snprintf(ws->dev_id, sizeof(ws->dev_id), "%s", dev_id);
    ws->ring = (int16_t *)malloc(AUDIO_RING_SAMPLES * sizeof(int16_t));
    if (!ws->ring) { free(ws); return NULL; }

    if (wav_path && wav_path[0]) {
        wchar_t wp[4096];
        HelmWinUtf8ToWide(wav_path, strlen(wav_path), wp, 4096);
        for (size_t i = 0; wp[i]; i++) if (wp[i] == L'/') wp[i] = L'\\';
        ws->wav_fh = CreateFileW(wp, GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
        if (ws->wav_fh != INVALID_HANDLE_VALUE) {
            uint8_t hdr[44] = { 0 };
            DWORD wr = 0;
            WriteFile(ws->wav_fh, hdr, 44, &wr, NULL);
        }
    }
    ws->thread = CreateThread(NULL, 0, ws_thread_fn, ws, 0, NULL);
    if (!ws->thread) {
        if (ws->wav_fh != INVALID_HANDLE_VALUE) CloseHandle(ws->wav_fh);
        free(ws->ring);
        free(ws);
        return NULL;
    }
    return ws;
}

static void ws_stop(WasapiStream *ws) {
    if (!ws) return;
    InterlockedExchange(&ws->stop_flag, 1);
    if (ws->thread) {
        WaitForSingleObject(ws->thread, 3000);
        CloseHandle(ws->thread);
        ws->thread = NULL;
    }
    ws_release(ws);
}

static size_t ws_pop(WasapiStream *ws, int16_t *out, size_t max_samples) {
    if (!ws || !ws->ring) return 0;
    AcquireSRWLockExclusive(&ws->mu);
    size_t n = ws->ring_len < max_samples ? ws->ring_len : max_samples;
    if (n > 0) {
        memcpy(out, ws->ring, n * sizeof(int16_t));
        if (n < ws->ring_len) memmove(ws->ring, ws->ring + n, (ws->ring_len - n) * sizeof(int16_t));
        ws->ring_len -= n;
    }
    ReleaseSRWLockExclusive(&ws->mu);
    return n;
}

// --- Media Foundation Webcam Reader (live circular camera bubble + video composite) -------------------------------------

typedef struct CamReader {
    HANDLE        thread;
    volatile LONG stop_flag;
    volatile LONG refs;
    char          cam_id[512];
    SRWLOCK       mu;
    uint8_t      *bgra;
    int           w;
    int           h;
} CamReader;

static void cam_release(CamReader *cr) {
    if (!cr) return;
    if (InterlockedDecrement(&cr->refs) == 0) {
        free(cr->bgra);
        free(cr);
    }
}

static DWORD WINAPI cam_thread_fn(LPVOID raw) {
    CamReader *cr = (CamReader *)raw;
    HRESULT chr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(chr);
    bool mf_up = SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET));
    if (!mf_up) { if (com_inited) CoUninitialize(); cam_release(cr); return 0; }

    IMFAttributes *attrs = NULL;
    IMFActivate **devs = NULL;
    UINT32 count = 0;
    IMFMediaSource *src = NULL;
    IMFSourceReader *reader = NULL;
    IMFMediaType *mt = NULL;

    if (FAILED(MFCreateAttributes(&attrs, 1)) || !attrs) goto done;
    IMFAttributes_SetGUID(attrs, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE, &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID);
    if (FAILED(MFEnumDeviceSources(attrs, &devs, &count)) || count == 0) goto done;

    UINT32 pick = 0;
    if (cr->cam_id[0]) {
        wchar_t want[512];
        HelmWinUtf8ToWide(cr->cam_id, strlen(cr->cam_id), want, 512);
        for (UINT32 i = 0; i < count; i++) {
            LPWSTR link = NULL; UINT32 ll = 0;
            if (SUCCEEDED(IMFActivate_GetAllocatedString(devs[i], &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK, &link, &ll)) && link) {
                if (_wcsicmp(link, want) == 0) pick = i;
                CoTaskMemFree(link);
            }
        }
    }
    if (SUCCEEDED(IMFActivate_ActivateObject(devs[pick], &IID_IMFMediaSource, (void **)&src)) && src) {
        IMFAttributes *rattrs = NULL;
        if (SUCCEEDED(MFCreateAttributes(&rattrs, 1)) && rattrs) {
            IMFAttributes_SetUINT32(rattrs, &MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, TRUE);
        }
        if (SUCCEEDED(MFCreateSourceReaderFromMediaSource(src, rattrs, &reader)) && reader) {
            if (SUCCEEDED(MFCreateMediaType(&mt)) && mt) {
                IMFMediaType_SetGUID(mt, &MF_MT_MAJOR_TYPE, &MFMediaType_Video);
                IMFMediaType_SetGUID(mt, &MF_MT_SUBTYPE, &MFVideoFormat_RGB32);
                IMFSourceReader_SetCurrentMediaType(reader, (DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, NULL, mt);
                IMFMediaType_Release(mt);
                mt = NULL;
            }
            if (SUCCEEDED(IMFSourceReader_GetCurrentMediaType(reader, (DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, &mt)) && mt) {
                UINT64 fsize = 0;
                if (SUCCEEDED(IMFMediaType_GetUINT64(mt, &MF_MT_FRAME_SIZE, &fsize))) {
                    int cw = (int)(fsize >> 32), ch = (int)(fsize & 0xFFFFFFFFu);
                    if (cw > 0 && ch > 0 && cw <= 3840 && ch <= 2160) {
                        while (!InterlockedCompareExchange(&cr->stop_flag, 0, 0)) {
                            DWORD sflags = 0;
                            IMFSample *samp = NULL;
                            HRESULT rhr = IMFSourceReader_ReadSample(reader, (DWORD)MF_SOURCE_READER_FIRST_VIDEO_STREAM, 0, NULL, &sflags, NULL, &samp);
                            if (FAILED(rhr) || (sflags & MF_SOURCE_READERF_ENDOFSTREAM)) {
                                if (samp) IMFSample_Release(samp);
                                break;
                            }
                            if (samp) {
                                IMFMediaBuffer *mb = NULL;
                                if (SUCCEEDED(IMFSample_ConvertToContiguousBuffer(samp, &mb)) && mb) {
                                    BYTE *ptr = NULL; DWORD cur_len = 0;
                                    if (SUCCEEDED(IMFMediaBuffer_Lock(mb, &ptr, NULL, &cur_len))) {
                                        if (cur_len >= (DWORD)(cw * ch * 4)) {
                                            AcquireSRWLockExclusive(&cr->mu);
                                            if (cr->w != cw || cr->h != ch) {
                                                free(cr->bgra);
                                                cr->bgra = (uint8_t *)malloc((size_t)cw * (size_t)ch * 4u);
                                                cr->w = cw; cr->h = ch;
                                            }
                                            if (cr->bgra) memcpy(cr->bgra, ptr, (size_t)cw * (size_t)ch * 4u);
                                            ReleaseSRWLockExclusive(&cr->mu);
                                            HelmWinClipsBubbleSetFrame(ptr, cw, ch);
                                        }
                                        IMFMediaBuffer_Unlock(mb);
                                    }
                                    IMFMediaBuffer_Release(mb);
                                }
                                IMFSample_Release(samp);
                            }
                        }
                    }
                }
            }
        }
        if (rattrs) IMFAttributes_Release(rattrs);
    }

done:
    if (mt) IMFMediaType_Release(mt);
    if (reader) IMFSourceReader_Release(reader);
    if (src) IMFMediaSource_Release(src);
    if (devs) {
        for (UINT32 i = 0; i < count; i++) IMFActivate_Release(devs[i]);
        CoTaskMemFree(devs);
    }
    if (attrs) IMFAttributes_Release(attrs);
    MFShutdown();
    if (com_inited) CoUninitialize();
    cam_release(cr);
    return 0;
}

static CamReader *cam_start(const char *cam_id) {
    CamReader *cr = (CamReader *)calloc(1, sizeof(CamReader));
    if (!cr) return NULL;
    InitializeSRWLock(&cr->mu);
    cr->refs = 2; // 1 for owner, 1 for cam_thread_fn
    if (cam_id) snprintf(cr->cam_id, sizeof(cr->cam_id), "%s", cam_id);
    cr->thread = CreateThread(NULL, 0, cam_thread_fn, cr, 0, NULL);
    if (!cr->thread) { free(cr); return NULL; }
    return cr;
}

static void cam_stop(CamReader *cr) {
    if (!cr) return;
    InterlockedExchange(&cr->stop_flag, 1);
    if (cr->thread) { WaitForSingleObject(cr->thread, 3000); CloseHandle(cr->thread); cr->thread = NULL; }
    cam_release(cr);
}

static void composite_circle(uint8_t *dst, int dw, int dh, CamReader *cr, int cx, int cy, int r) {
    if (!cr || r < 8) return;
    AcquireSRWLockShared(&cr->mu);
    if (!cr->bgra || cr->w <= 0 || cr->h <= 0) { ReleaseSRWLockShared(&cr->mu); return; }
    int cw = cr->w, ch = cr->h;
    int side = cw < ch ? cw : ch;
    int sx0 = (cw - side) / 2, sy0 = (ch - side) / 2;
    int y0 = cy - r; if (y0 < 0) y0 = 0;
    int y1 = cy + r; if (y1 > dh) y1 = dh;
    int x0 = cx - r; if (x0 < 0) x0 = 0;
    int x1 = cx + r; if (x1 > dw) x1 = dw;
    int r2 = r * r;
    for (int y = y0; y < y1; y++) {
        int dy = y - cy;
        int sy = sy0 + ((y - (cy - r)) * side) / (2 * r);
        if (sy < 0) sy = 0; if (sy >= ch) sy = ch - 1;
        for (int x = x0; x < x1; x++) {
            int dx = x - cx;
            if (dx * dx + dy * dy > r2) continue;
            int sx = sx0 + ((x - (cx - r)) * side) / (2 * r);
            if (sx < 0) sx = 0; if (sx >= cw) sx = cw - 1;
            memcpy(dst + ((size_t)y * (size_t)dw + (size_t)x) * 4u,
                   cr->bgra + ((size_t)sy * (size_t)cw + (size_t)sx) * 4u, 4);
        }
    }
    ReleaseSRWLockShared(&cr->mu);
}

// --- Active recording state & Media Foundation H.264/AAC worker ---------------------------------------------------------

static SRWLOCK       rec_mu = SRWLOCK_INIT;
static char          rec_id[128] = "";
static char          rec_source[128] = "";
static HMONITOR      rec_mon = NULL;
static HWND          rec_win = NULL;
static int           rec_x = 0, rec_y = 0, rec_w = 1280, rec_h = 720;
static bool          rec_camera = false, rec_mic = false, rec_sound = false;
static char          rec_cam_id[512] = "", rec_mic_id[512] = "";
static char          rec_video[4096] = "", rec_audio_wav[4096] = "", rec_thumb[4096] = "";
static int           rec_cx = 0, rec_cy = 0, rec_cr = 0;
static uint32_t      rec_rate = 2800000;
static HANDLE        rec_thread = NULL;
static volatile LONG rec_stop_flag = 0;
static volatile LONG rec_paused_flag = 0;

static uint64_t file_size_utf8(const char *path) {
    if (!path || !path[0]) return 0;
    wchar_t wp[4096];
    HelmWinUtf8ToWide(path, strlen(path), wp, 4096);
    for (size_t i = 0; wp[i]; i++) if (wp[i] == L'/') wp[i] = L'\\';
    WIN32_FILE_ATTRIBUTE_DATA fad;
    if (!GetFileAttributesExW(wp, GetFileExInfoStandard, &fad)) return 0;
    return ((uint64_t)fad.nFileSizeHigh << 32) | (uint64_t)fad.nFileSizeLow;
}

static bool gdi_grab_frame(uint8_t *dst_bgra, int x, int y, int w, int h) {
    HDC screen = GetDC(NULL);
    HDC mem = screen ? CreateCompatibleDC(screen) : NULL;
    BITMAPINFO bi;
    memset(&bi, 0, sizeof(bi));
    bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bi.bmiHeader.biWidth = w;
    bi.bmiHeader.biHeight = -h; // top-down BGRA
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB;
    void *bits = NULL;
    HBITMAP dib = (screen && mem) ? CreateDIBSection(screen, &bi, DIB_RGB_COLORS, &bits, NULL, 0) : NULL;
    bool ok = false;
    if (dib && bits) {
        HGDIOBJ old = SelectObject(mem, dib);
        BitBlt(mem, 0, 0, w, h, screen, x, y, SRCCOPY | CAPTUREBLT);
        SelectObject(mem, old);
        memcpy(dst_bgra, bits, (size_t)w * (size_t)h * 4u);
        ok = true;
    }
    if (dib) DeleteObject(dib);
    if (mem) DeleteDC(mem);
    if (screen) ReleaseDC(NULL, screen);
    return ok;
}

void helm_clips_open(const uint8_t *json, size_t len) {
    if (!json || len == 0 || len > 512u * 1024u) return;
    char id[128] = "", source[128] = "", cam_id[512] = "", mic_id[512] = "";
    bool camera = false, mic = false, sound = false;
    HelmParseJsonString((const char *)json, len, "id", id, sizeof(id));
    HelmParseJsonString((const char *)json, len, "source", source, sizeof(source));
    HelmParseJsonString((const char *)json, len, "cam", cam_id, sizeof(cam_id));
    HelmParseJsonString((const char *)json, len, "micId", mic_id, sizeof(mic_id));
    HelmParseJsonBool((const char *)json, len, "camera", &camera);
    HelmParseJsonBool((const char *)json, len, "mic", &mic);
    HelmParseJsonBool((const char *)json, len, "sound", &sound);

    RECT b;
    HelmWinPrimaryMonitorWork(&b, NULL);
    HMONITOR mon = MonitorFromPoint((POINT){ b.left, b.top }, MONITOR_DEFAULTTOPRIMARY);
    HWND win = NULL;

    if (strncmp(source, "screen:", 7) == 0) {
        MonPick mp = { atoi(source + 7), 0, NULL, b };
        EnumDisplayMonitors(NULL, NULL, pick_mon_cb, (LPARAM)&mp);
        if (mp.found) { mon = mp.found; b = mp.bounds; }
    } else if (strncmp(source, "win:", 4) == 0) {
        HWND target = (HWND)(uintptr_t)strtoull(source + 4, NULL, 10);
        RECT wr;
        if (target && IsWindow(target) && GetWindowRect(target, &wr)) {
            win = target;
            b = wr;
        }
    }

    int x = (int)b.left, y = (int)b.top;
    int w = (int)(b.right - b.left), h = (int)(b.bottom - b.top);
    int req_w = (int)HelmParseJsonNumber((const char *)json, len, "w", 0);
    int req_h = (int)HelmParseJsonNumber((const char *)json, len, "h", 0);
    if (req_w >= 320 && req_h >= 180) { w = req_w; h = req_h; }
    w &= ~1; h &= ~1;
    if (w < 320) w = 640;
    if (h < 180) h = 360;
    if (w > 1920) w = 1920;
    if (h > 1080) h = 1080;

    AcquireSRWLockExclusive(&rec_mu);
    snprintf(rec_id, sizeof(rec_id), "%s", id);
    snprintf(rec_source, sizeof(rec_source), "%s", source);
    snprintf(rec_cam_id, sizeof(rec_cam_id), "%s", cam_id);
    snprintf(rec_mic_id, sizeof(rec_mic_id), "%s", mic_id);
    rec_mon = mon; rec_win = win;
    rec_x = x; rec_y = y; rec_w = w; rec_h = h;
    rec_camera = camera; rec_mic = mic; rec_sound = sound;
    ReleaseSRWLockExclusive(&rec_mu);

    char eid[192], opened[448];
    esc_json(id, eid, sizeof(eid));
    snprintf(opened, sizeof(opened),
             "{\"id\":\"%s\",\"w\":%d,\"h\":%d,\"area\":{\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d},\"silent\":false}",
             eid, w, h, x, y, w, h);
    HelmWinPost("clips", "opened", opened);
}

static DWORD WINAPI clips_roll_thread(LPVOID arg) {
    (void)arg;
    ULONGLONG started = GetTickCount64();
    ULONGLONG last_tick = started, last_piece = started;

    char id[128], video[4096], audio_wav[4096], thumb[4096], cam_id[512], mic_id[512];
    HMONITOR mon; HWND win;
    int x, y, w, h, cx, cy, cr;
    bool use_cam, use_mic, use_sound;
    uint32_t rate;

    AcquireSRWLockShared(&rec_mu);
    snprintf(id, sizeof(id), "%s", rec_id);
    snprintf(video, sizeof(video), "%s", rec_video);
    snprintf(audio_wav, sizeof(audio_wav), "%s", rec_audio_wav);
    snprintf(thumb, sizeof(thumb), "%s", rec_thumb);
    snprintf(cam_id, sizeof(cam_id), "%s", rec_cam_id);
    snprintf(mic_id, sizeof(mic_id), "%s", rec_mic_id);
    mon = rec_mon; win = rec_win;
    x = rec_x; y = rec_y; w = rec_w; h = rec_h;
    cx = rec_cx; cy = rec_cy; cr = rec_cr;
    use_cam = rec_camera; use_mic = rec_mic; use_sound = rec_sound;
    rate = rec_rate ? rec_rate : 2800000u;
    ReleaseSRWLockShared(&rec_mu);

    wchar_t wvid[4096];
    HelmWinUtf8ToWide(video, strlen(video), wvid, 4096);
    for (size_t i = 0; wvid[i]; i++) if (wvid[i] == L'/') wvid[i] = L'\\';
    wchar_t *sep = wcsrchr(wvid, L'\\');
    if (sep && sep > wvid) { *sep = L'\0'; HelmWinMkdirP(wvid); *sep = L'\\'; }

    HRESULT chr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(chr);
    bool mf_up = SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET));

    // Open optional WASAPI mic & loopback before configuring MF sink so we only add an audio stream when audio is available.
    WasapiStream *mic_ws = use_mic ? ws_start(false, mic_id, audio_wav) : NULL;
    WasapiStream *sys_ws = use_sound ? ws_start(true, "", "") : NULL;
    bool want_audio_stream = (mic_ws != NULL || sys_ws != NULL);

    IMFAttributes *attrs = NULL;
    IMFSinkWriter *writer = NULL;
    IMFMediaType *vout = NULL, *vin = NULL, *aout = NULL, *ain = NULL;
    DWORD vstream = 0, astream = 0;
    bool has_audio = false;
    bool writer_ok = false;

    if (mf_up) {
        if (SUCCEEDED(MFCreateAttributes(&attrs, 3)) && attrs) {
            IMFAttributes_SetUINT32(attrs, &MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
            IMFAttributes_SetGUID(attrs, &MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4);
            IMFAttributes_SetUINT32(attrs, &MF_MPEG4SINK_MOOV_BEFORE_MDAT, TRUE);
        }
        if (SUCCEEDED(MFCreateSinkWriterFromURL(wvid, NULL, attrs, &writer)) && writer) {
            const UINT32 fps = 24;
            if (SUCCEEDED(MFCreateMediaType(&vout)) && vout) {
                IMFMediaType_SetGUID(vout, &MF_MT_MAJOR_TYPE, &MFMediaType_Video);
                IMFMediaType_SetGUID(vout, &MF_MT_SUBTYPE, &MFVideoFormat_H264);
                IMFMediaType_SetUINT32(vout, &MF_MT_AVG_BITRATE, rate);
                IMFMediaType_SetUINT32(vout, &MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
                IMFMediaType_SetUINT64(vout, &MF_MT_FRAME_SIZE, ((UINT64)(UINT32)w << 32) | (UINT32)h);
                IMFMediaType_SetUINT64(vout, &MF_MT_FRAME_RATE, ((UINT64)fps << 32) | 1u);
                IMFMediaType_SetUINT64(vout, &MF_MT_PIXEL_ASPECT_RATIO, ((UINT64)1u << 32) | 1u);
                if (SUCCEEDED(IMFSinkWriter_AddStream(writer, vout, &vstream))) {
                    if (SUCCEEDED(MFCreateMediaType(&vin)) && vin) {
                        IMFMediaType_SetGUID(vin, &MF_MT_MAJOR_TYPE, &MFMediaType_Video);
                        IMFMediaType_SetGUID(vin, &MF_MT_SUBTYPE, &MFVideoFormat_RGB32);
                        IMFMediaType_SetUINT32(vin, &MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
                        IMFMediaType_SetUINT64(vin, &MF_MT_FRAME_SIZE, ((UINT64)(UINT32)w << 32) | (UINT32)h);
                        IMFMediaType_SetUINT64(vin, &MF_MT_FRAME_RATE, ((UINT64)fps << 32) | 1u);
                        IMFMediaType_SetUINT64(vin, &MF_MT_PIXEL_ASPECT_RATIO, ((UINT64)1u << 32) | 1u);
                        IMFMediaType_SetUINT32(vin, &MF_MT_DEFAULT_STRIDE, (UINT32)(w * 4));
                        if (SUCCEEDED(IMFSinkWriter_SetInputMediaType(writer, vstream, vin, NULL))) {
                            writer_ok = true;
                        }
                    }
                }
            }
            if (writer_ok && want_audio_stream) {
                if (SUCCEEDED(MFCreateMediaType(&aout)) && aout && SUCCEEDED(MFCreateMediaType(&ain)) && ain) {
                    IMFMediaType_SetGUID(aout, &MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
                    IMFMediaType_SetGUID(aout, &MF_MT_SUBTYPE, &MFAudioFormat_AAC);
                    IMFMediaType_SetUINT32(aout, &MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
                    IMFMediaType_SetUINT32(aout, &MF_MT_AUDIO_SAMPLES_PER_SECOND, 44100);
                    IMFMediaType_SetUINT32(aout, &MF_MT_AUDIO_NUM_CHANNELS, 2);
                    IMFMediaType_SetUINT32(aout, &MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 16000);

                    IMFMediaType_SetGUID(ain, &MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
                    IMFMediaType_SetGUID(ain, &MF_MT_SUBTYPE, &MFAudioFormat_PCM);
                    IMFMediaType_SetUINT32(ain, &MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
                    IMFMediaType_SetUINT32(ain, &MF_MT_AUDIO_SAMPLES_PER_SECOND, 44100);
                    IMFMediaType_SetUINT32(ain, &MF_MT_AUDIO_NUM_CHANNELS, 2);
                    IMFMediaType_SetUINT32(ain, &MF_MT_AUDIO_BLOCK_ALIGNMENT, 4);
                    IMFMediaType_SetUINT32(ain, &MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 176400);

                    if (SUCCEEDED(IMFSinkWriter_AddStream(writer, aout, &astream)) &&
                        SUCCEEDED(IMFSinkWriter_SetInputMediaType(writer, astream, ain, NULL))) {
                        has_audio = true;
                    }
                }
            }
            if (writer_ok && FAILED(IMFSinkWriter_BeginWriting(writer))) {
                writer_ok = false;
            }
        }
    }

    char eid[192];
    esc_json(id, eid, sizeof(eid));

    if (!writer_ok) {
        ws_stop(mic_ws);
        ws_stop(sys_ws);
        char broken[384];
        snprintf(broken, sizeof(broken),
                 "{\"id\":\"%s\",\"why\":\"Windows Media Foundation H.264 encoder could not be initialized.\"}", eid);
        HelmWinPost("clips", "broken", broken);
        if (ain) IMFMediaType_Release(ain);
        if (aout) IMFMediaType_Release(aout);
        if (vin) IMFMediaType_Release(vin);
        if (vout) IMFMediaType_Release(vout);
        if (writer) IMFSinkWriter_Release(writer);
        if (attrs) IMFAttributes_Release(attrs);
        if (mf_up) MFShutdown();
        if (com_inited) CoUninitialize();
        return 0;
    }

    // Try Windows.Graphics.Capture first (falls back cleanly to GDI BitBlt on headless sessions).
    WgcCtx wgc;
    bool use_wgc = wgc_try_start(&wgc, mon, win);

    CamReader *cam = use_cam ? cam_start(cam_id) : NULL;

    size_t frame_bytes = (size_t)w * (size_t)h * 4u;
    uint8_t *frame_bgra = (uint8_t *)calloc(1, frame_bytes);
    bool thumb_written = false;

    const LONGLONG frame_dur = 10000000LL / 24LL; // 24 fps in 100ns units
    LONGLONG video_ts = 0;
    LONGLONG audio_samples_written = 0;
    int16_t mix_a[4096], mix_b[4096];

    while (!InterlockedCompareExchange(&rec_stop_flag, 0, 0)) {
        ULONGLONG loop_t0 = GetTickCount64();
        if (InterlockedCompareExchange(&rec_paused_flag, 0, 0)) {
            Sleep(50);
            continue;
        }

        bool got = false;
        if (use_wgc) got = wgc_grab_frame(&wgc, frame_bgra, w, h);
        if (!got) got = gdi_grab_frame(frame_bgra, x, y, w, h);

        if (got && frame_bgra) {
            if (cam && cr > 0) composite_circle(frame_bgra, w, h, cam, cx, cy, cr);
            if (!thumb_written && thumb[0]) {
                HelmWinWritePngBgra(thumb, frame_bgra, w, h);
                thumb_written = true;
            }

            IMFMediaBuffer *mb = NULL;
            IMFSample *samp = NULL;
            if (SUCCEEDED(MFCreateMemoryBuffer((DWORD)frame_bytes, &mb)) && mb) {
                BYTE *ptr = NULL;
                if (SUCCEEDED(IMFMediaBuffer_Lock(mb, &ptr, NULL, NULL))) {
                    memcpy(ptr, frame_bgra, frame_bytes);
                    IMFMediaBuffer_Unlock(mb);
                    IMFMediaBuffer_SetCurrentLength(mb, (DWORD)frame_bytes);
                }
                if (SUCCEEDED(MFCreateSample(&samp)) && samp) {
                    IMFSample_AddBuffer(samp, mb);
                    IMFSample_SetSampleTime(samp, video_ts);
                    IMFSample_SetSampleDuration(samp, frame_dur);
                    IMFSinkWriter_WriteSample(writer, vstream, samp);
                    IMFSample_Release(samp);
                    video_ts += frame_dur;
                }
                IMFMediaBuffer_Release(mb);
            }
        }

        if (has_audio) {
            size_t na = mic_ws ? ws_pop(mic_ws, mix_a, 4096) : 0;
            size_t nb = sys_ws ? ws_pop(sys_ws, mix_b, 4096) : 0;
            size_t nm = na > nb ? na : nb;
            if (nm > 0) {
                for (size_t i = 0; i < nm; i++) {
                    int32_t s = (i < na ? (int32_t)mix_a[i] : 0) + (i < nb ? (int32_t)mix_b[i] : 0);
                    if (s > 32767) s = 32767; if (s < -32768) s = -32768;
                    mix_a[i] = (int16_t)s;
                }
                DWORD cb = (DWORD)(nm * sizeof(int16_t));
                IMFMediaBuffer *ab = NULL;
                IMFSample *asamp = NULL;
                if (SUCCEEDED(MFCreateMemoryBuffer(cb, &ab)) && ab) {
                    BYTE *aptr = NULL;
                    if (SUCCEEDED(IMFMediaBuffer_Lock(ab, &aptr, NULL, NULL))) {
                        memcpy(aptr, mix_a, cb);
                        IMFMediaBuffer_Unlock(ab);
                        IMFMediaBuffer_SetCurrentLength(ab, cb);
                    }
                    if (SUCCEEDED(MFCreateSample(&asamp)) && asamp) {
                        size_t frames = nm / 2;
                        LONGLONG ats = (LONGLONG)(((uint64_t)audio_samples_written * 10000000ULL) / 44100ULL);
                        LONGLONG adur = (LONGLONG)(((uint64_t)frames * 10000000ULL) / 44100ULL);
                        IMFSample_AddBuffer(asamp, ab);
                        IMFSample_SetSampleTime(asamp, ats);
                        IMFSample_SetSampleDuration(asamp, adur);
                        IMFSinkWriter_WriteSample(writer, astream, asamp);
                        IMFSample_Release(asamp);
                        audio_samples_written += (LONGLONG)frames;
                    }
                    IMFMediaBuffer_Release(ab);
                }
            }
        }

        ULONGLONG now = GetTickCount64();
        ULONGLONG elapsed = now - started;
        if (now - last_tick >= 200) {
            last_tick = now;
            LONG lvl = mic_ws ? InterlockedCompareExchange(&mic_ws->level, 0, 0) : 0;
            char tick[256];
            snprintf(tick, sizeof(tick), "{\"id\":\"%s\",\"ms\":%llu,\"level\":%ld}", eid, (unsigned long long)elapsed, (long)lvl);
            HelmWinPost("clips", "tick", tick);
        }
        if (now - last_piece >= 2000) {
            last_piece = now;
            char piece[320];
            snprintf(piece, sizeof(piece), "{\"id\":\"%s\",\"ms\":%llu,\"bytes\":%llu}",
                     eid, (unsigned long long)elapsed, (unsigned long long)file_size_utf8(video));
            HelmWinPost("clips", "piece", piece);
        }

        ULONGLONG spent = GetTickCount64() - loop_t0;
        if (spent < 41) Sleep((DWORD)(41 - spent));
    }

    IMFSinkWriter_Finalize(writer);

    ws_stop(mic_ws);
    ws_stop(sys_ws);
    cam_stop(cam);
    wgc_destroy(&wgc);
    free(frame_bgra);
    if (ain) IMFMediaType_Release(ain);
    if (aout) IMFMediaType_Release(aout);
    if (vin) IMFMediaType_Release(vin);
    if (vout) IMFMediaType_Release(vout);
    IMFSinkWriter_Release(writer);
    if (attrs) IMFAttributes_Release(attrs);
    if (mf_up) MFShutdown();
    if (com_inited) CoUninitialize();

    ULONGLONG elapsed = GetTickCount64() - started;
    if (elapsed == 0) elapsed = 100;
    char stopped[320];
    snprintf(stopped, sizeof(stopped), "{\"id\":\"%s\",\"ms\":%llu,\"bytes\":%llu}",
             eid, (unsigned long long)elapsed, (unsigned long long)file_size_utf8(video));
    HelmWinPost("clips", "stopped", stopped);
    return 0;
}

void helm_clips_stop(int32_t save);

void helm_clips_roll(const uint8_t *json, size_t len) {
    if (!json || len == 0 || len > 512u * 1024u) return;
    helm_clips_stop(0);
    AcquireSRWLockExclusive(&rec_mu);
    HelmParseJsonString((const char *)json, len, "video", rec_video, sizeof(rec_video));
    HelmParseJsonString((const char *)json, len, "sound", rec_audio_wav, sizeof(rec_audio_wav));
    HelmParseJsonString((const char *)json, len, "picture", rec_thumb, sizeof(rec_thumb));
    double raw_rate = HelmParseJsonNumber((const char *)json, len, "rate", 2800000);
    if (raw_rate < 250000.0) raw_rate = 250000.0;
    if (raw_rate > 20000000.0) raw_rate = 20000000.0;
    rec_rate = (uint32_t)raw_rate;
    rec_cx = rec_cy = rec_cr = 0;
    const char *cs = NULL; size_t cl = 0;
    if (HelmParseJsonSlice((const char *)json, len, "circle", &cs, &cl)) {
        rec_cx = (int)HelmParseJsonNumber(cs, cl, "x", 0);
        rec_cy = (int)HelmParseJsonNumber(cs, cl, "y", 0);
        rec_cr = (int)HelmParseJsonNumber(cs, cl, "r", 0);
        if (rec_cr < 0) rec_cr = 0;
        if (rec_cr > 300) rec_cr = 300;
    }
    InterlockedExchange(&rec_stop_flag, 0);
    InterlockedExchange(&rec_paused_flag, 0);
    rec_thread = CreateThread(NULL, 0, clips_roll_thread, NULL, 0, NULL);
    ReleaseSRWLockExclusive(&rec_mu);
}

void helm_clips_pause(int32_t on) {
    InterlockedExchange(&rec_paused_flag, on ? 1 : 0);
}

void helm_clips_stop(int32_t save) {
    (void)save;
    HANDLE t = NULL;
    AcquireSRWLockExclusive(&rec_mu);
    t = rec_thread;
    rec_thread = NULL;
    ReleaseSRWLockExclusive(&rec_mu);
    if (t) {
        InterlockedExchange(&rec_stop_flag, 1);
        WaitForSingleObject(t, 10000);
        CloseHandle(t);
    }
}

// --- Native Media Foundation MP4 Remux / Trim (ZERO ffmpeg!) ------------------------------------------------------------

int32_t helm_clips_remake(const uint8_t *from, size_t from_len, const uint8_t *to, size_t to_len, uint64_t start_ms, uint64_t end_ms) {
    if (!from || from_len == 0 || !to || to_len == 0) return 0;
    wchar_t wfrom[4096], wto[4096];
    if (HelmWinUtf8ToWide((const char *)from, from_len, wfrom, 4096) == 0) return 0;
    if (HelmWinUtf8ToWide((const char *)to, to_len, wto, 4096) == 0) return 0;
    for (size_t i = 0; wfrom[i]; i++) if (wfrom[i] == L'/') wfrom[i] = L'\\';
    for (size_t i = 0; wto[i]; i++) if (wto[i] == L'/') wto[i] = L'\\';

    HRESULT chr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(chr);
    bool mf_up = SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET));
    int32_t ok = 0;

    IMFSourceReader *reader = NULL;
    IMFSinkWriter *writer = NULL;
    IMFAttributes *wattrs = NULL;
    DWORD stream_map[8];
    for (int i = 0; i < 8; i++) stream_map[i] = (DWORD)-1;

    if (!mf_up) goto done;
    if (FAILED(MFCreateSourceReaderFromURL(wfrom, NULL, &reader)) || !reader) goto done;
    if (SUCCEEDED(MFCreateAttributes(&wattrs, 2)) && wattrs) {
        IMFAttributes_SetGUID(wattrs, &MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4);
        IMFAttributes_SetUINT32(wattrs, &MF_MPEG4SINK_MOOV_BEFORE_MDAT, TRUE);
    }
    if (FAILED(MFCreateSinkWriterFromURL(wto, NULL, wattrs, &writer)) || !writer) goto done;

    int mapped = 0;
    for (DWORD s = 0; s < 8; s++) {
        IMFMediaType *mt = NULL;
        if (FAILED(IMFSourceReader_GetNativeMediaType(reader, s, 0, &mt)) || !mt) break;
        IMFSourceReader_SetCurrentMediaType(reader, s, NULL, mt);
        DWORD out_idx = 0;
        if (SUCCEEDED(IMFSinkWriter_AddStream(writer, mt, &out_idx)) &&
            SUCCEEDED(IMFSinkWriter_SetInputMediaType(writer, out_idx, mt, NULL))) {
            stream_map[s] = out_idx;
            mapped++;
        }
        IMFMediaType_Release(mt);
    }
    if (mapped == 0 || FAILED(IMFSinkWriter_BeginWriting(writer))) goto done;

    LONGLONG start_hns = (LONGLONG)start_ms * 10000LL;
    LONGLONG end_hns = (end_ms > start_ms) ? ((LONGLONG)end_ms * 10000LL) : 0;
    if (start_hns > 0) {
        PROPVARIANT pos;
        PropVariantInit(&pos);
        pos.vt = VT_I8;
        pos.hVal.QuadPart = start_hns;
        IMFSourceReader_SetCurrentPosition(reader, &GUID_NULL, &pos);
        PropVariantClear(&pos);
    }

    LONGLONG base_ts = -1;
    for (;;) {
        DWORD sidx = 0, flags = 0;
        LONGLONG ts = 0;
        IMFSample *samp = NULL;
        HRESULT rhr = IMFSourceReader_ReadSample(reader, (DWORD)MF_SOURCE_READER_ANY_STREAM, 0, &sidx, &flags, &ts, &samp);
        if (FAILED(rhr)) { if (samp) IMFSample_Release(samp); break; }
        if (flags & MF_SOURCE_READERF_ENDOFSTREAM) { if (samp) IMFSample_Release(samp); break; }
        if (!samp || sidx >= 8 || stream_map[sidx] == (DWORD)-1) { if (samp) IMFSample_Release(samp); continue; }
        if (end_hns > 0 && ts > end_hns) { IMFSample_Release(samp); break; }
        if (ts < start_hns) { IMFSample_Release(samp); continue; }
        if (base_ts < 0) base_ts = ts;
        IMFSample_SetSampleTime(samp, ts - base_ts);
        IMFSinkWriter_WriteSample(writer, stream_map[sidx], samp);
        IMFSample_Release(samp);
    }

    if (SUCCEEDED(IMFSinkWriter_Finalize(writer))) ok = 1;

done:
    if (writer) IMFSinkWriter_Release(writer);
    if (wattrs) IMFAttributes_Release(wattrs);
    if (reader) IMFSourceReader_Release(reader);
    if (mf_up) MFShutdown();
    if (com_inited) CoUninitialize();
    return ok;
}
