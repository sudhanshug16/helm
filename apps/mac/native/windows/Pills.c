// Native Win32 non-activating floating pills & panels:
//   - HelmDictationPill (WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW, WDA_EXCLUDEFROMCAPTURE)
//   - HelmClipsPanel (recorder setup window)
//   - HelmClipsPill (non-activating recording bar)
//   - HelmClipsBubble (non-activating circular camera overlay)
//   - helm_dictation_screens, helm_clips_copy, helm_clips_place (GetSaveFileNameW)
#include "HelmWin.h"
#include "HelmCommon.h"
#include "MenuJson.h"

#include <commdlg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct TextArg {
    char  *buf;
    size_t len;
} TextArg;

static TextArg *make_arg(const uint8_t *p, size_t len) {
    TextArg *a = (TextArg *)malloc(sizeof(TextArg));
    if (!a) return NULL;
    a->buf = (char *)malloc(len + 1);
    if (!a->buf) { free(a); return NULL; }
    if (len && p) memcpy(a->buf, p, len);
    a->buf[len] = '\0';
    a->len = len;
    return a;
}

// ========================================================================================================================
// 1. Dictation Pill (never steals focus: WS_EX_NOACTIVATE + WM_MOUSEACTIVATE -> MA_NOACTIVATE)
// ========================================================================================================================

#define IDC_DP_LBL  5001
#define IDC_DP_TIME 5002
#define IDC_DP_MIC  5003

static const wchar_t *DP_CLASS = L"HelmDictationPill";
static HWND dp_hwnd = NULL;
static HWND dp_lbl = NULL;
static HWND dp_time = NULL;
static HWND dp_mic = NULL;
static bool dp_class_reg = false;

static LRESULT CALLBACK dp_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_MOUSEACTIVATE:
            return MA_NOACTIVATE;
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED && LOWORD(wParam) == IDC_DP_MIC) {
                HelmWinPost("dictation", "pill", "mics");
            }
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

static void ensure_dp_window(void) {
    if (dp_hwnd && IsWindow(dp_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!dp_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = dp_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
        wc.lpszClassName = DP_CLASS;
        RegisterClassExW(&wc);
        dp_class_reg = true;
    }
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int w = 360, h = 48;
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.bottom - h - 24;
    dp_hwnd = CreateWindowExW(
        WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        DP_CLASS, L"Helm Dictation",
        WS_POPUP | WS_BORDER,
        x, y, w, h, NULL, NULL, inst, NULL);
    if (!dp_hwnd) return;
    HelmWinStyleWindow(dp_hwnd, true, true, true);

    HFONT f = HelmWinUiFont(0);
    dp_lbl = CreateWindowExW(0, L"STATIC", L"Listening...", WS_CHILD | WS_VISIBLE | SS_LEFT,
                             14, 14, 200, 20, dp_hwnd, (HMENU)(UINT_PTR)IDC_DP_LBL, inst, NULL);
    dp_time = CreateWindowExW(0, L"STATIC", L"", WS_CHILD | WS_VISIBLE | SS_RIGHT,
                              220, 14, 60, 20, dp_hwnd, (HMENU)(UINT_PTR)IDC_DP_TIME, inst, NULL);
    dp_mic = CreateWindowExW(0, L"BUTTON", L"Mic", WS_CHILD | BS_PUSHBUTTON,
                             290, 10, 56, 28, dp_hwnd, (HMENU)(UINT_PTR)IDC_DP_MIC, inst, NULL);
    SendMessageW(dp_lbl, WM_SETFONT, (WPARAM)f, TRUE);
    SendMessageW(dp_time, WM_SETFONT, (WPARAM)f, TRUE);
    SendMessageW(dp_mic, WM_SETFONT, (WPARAM)f, TRUE);
}

static void render_dp_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (dp_hwnd && IsWindow(dp_hwnd)) ShowWindow(dp_hwnd, SW_HIDE);
        free(a->buf); free(a);
        return;
    }
    ensure_dp_window();
    if (dp_hwnd) {
        char phase[32] = "", label[128] = "", time_s[32] = "", mic[128] = "";
        HelmParseJsonString(a->buf, a->len, "phase", phase, sizeof(phase));
        HelmParseJsonString(a->buf, a->len, "label", label, sizeof(label));
        HelmParseJsonString(a->buf, a->len, "time", time_s, sizeof(time_s));
        HelmParseJsonString(a->buf, a->len, "mic", mic, sizeof(mic));
        wchar_t wl[128], wt[32];
        const char *txt = label[0] ? label : phase;
        HelmWinUtf8ToWide(txt, strlen(txt), wl, 128);
        HelmWinUtf8ToWide(time_s, strlen(time_s), wt, 32);
        SetWindowTextW(dp_lbl, wl);
        SetWindowTextW(dp_time, wt);
        ShowWindow(dp_mic, mic[0] ? SW_SHOW : SW_HIDE);
        ShowWindow(dp_hwnd, SW_SHOWNOACTIVATE);
    }
    free(a->buf); free(a);
}

void helm_dictation_pill(const uint8_t *view, size_t len) {
    TextArg *a = make_arg(view, len);
    if (a) HelmWinUiDispatch(render_dp_ui, a);
}

typedef struct ScreenAcc {
    char  *buf;
    size_t cap;
    size_t used;
    int    count;
} ScreenAcc;

static BOOL CALLBACK enum_dict_mon(HMONITOR mon, HDC hdc, LPRECT lprc, LPARAM data) {
    (void)hdc; (void)lprc;
    ScreenAcc *sa = (ScreenAcc *)data;
    MONITORINFO mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(mon, &mi)) return TRUE;
    if (sa->count > 0 && sa->used + 2 < sa->cap) sa->buf[sa->used++] = ',';
    int n = snprintf(sa->buf + sa->used, sa->cap - sa->used,
                     "{\"id\":%d,\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}",
                     sa->count + 1,
                     (long)mi.rcMonitor.left, (long)mi.rcMonitor.top,
                     (long)(mi.rcMonitor.right - mi.rcMonitor.left),
                     (long)(mi.rcMonitor.bottom - mi.rcMonitor.top));
    if (n > 0 && sa->used + (size_t)n < sa->cap) sa->used += (size_t)n;
    sa->count++;
    return TRUE;
}

int64_t helm_dictation_screens(uint8_t *out, size_t room) {
    char list[1024] = "";
    ScreenAcc sa;
    sa.buf = list; sa.cap = sizeof(list); sa.used = 0; sa.count = 0;
    EnumDisplayMonitors(NULL, NULL, enum_dict_mon, (LPARAM)&sa);
    if (sa.count == 0) {
        RECT b;
        HelmWinPrimaryMonitorWork(&b, NULL);
        snprintf(list, sizeof(list), "{\"id\":1,\"x\":%ld,\"y\":%ld,\"width\":%ld,\"height\":%ld}",
                 (long)b.left, (long)b.top, (long)(b.right - b.left), (long)(b.bottom - b.top));
    }
    char resp[1200];
    int n = snprintf(resp, sizeof(resp), "{\"all\":[%s],\"here\":0}", list);
    return HelmGiveBytes(resp, n > 0 ? (size_t)n : 0, out, room);
}

// ========================================================================================================================
// 2. Clips Recorder Panel, Clips Pill (non-activating), Camera Bubble, Save Dialog, Clipboard
// ========================================================================================================================

#define CP_BTN_BASE 6000u
#define CP_MAX_BTNS 32
#define IDC_CP_REC  6100
#define IDC_CP_ALL  6101

static const wchar_t *CP_CLASS = L"HelmClipsPanel";
static HWND cp_hwnd = NULL;
static bool cp_class_reg = false;
static bool cp_prog_close = false;
static char cp_btn_id[CP_MAX_BTNS][64];
static char cp_btn_val[CP_MAX_BTNS][128];
static int  cp_btn_count = 0;

static void post_clip_pick(const char *id, const char *val) {
    char json[384];
    snprintf(json, sizeof(json), "{\"id\":\"%s\",\"value\":\"%s\"}", id ? id : "", val ? val : "");
    HelmWinPost("clips", "pick", json);
}

static LRESULT CALLBACK cp_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED) {
                UINT id = LOWORD(wParam);
                if (id == IDC_CP_REC) HelmWinPost("clips", "record", "");
                else if (id == IDC_CP_ALL) HelmWinPost("clips", "allow", "");
                else if (id >= CP_BTN_BASE && id < CP_BTN_BASE + (UINT)cp_btn_count) {
                    int idx = (int)(id - CP_BTN_BASE);
                    post_clip_pick(cp_btn_id[idx], cp_btn_val[idx]);
                }
            }
            return 0;
        case WM_CLOSE:
            DestroyWindow(hwnd);
            return 0;
        case WM_DESTROY:
            cp_hwnd = NULL;
            cp_btn_count = 0;
            if (!cp_prog_close) HelmWinPost("clips", "closed", "");
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

static void find_panel_val(const char *json, size_t len, const char *id, char *out, size_t cap) {
    out[0] = '\0';
    const char *vs = NULL; size_t vl = 0;
    if (!HelmParseJsonSlice(json, len, "values", &vs, &vl) || vl < 2 || *vs != '[') return;
    const char *cur = vs + 1, *end = vs + vl;
    const char *is = NULL; size_t il = 0;
    while (HelmJsonNextArrayElem(&cur, end, &is, &il)) {
        char k[64] = "";
        HelmParseJsonString(is, il, "id", k, sizeof(k));
        if (strcmp(k, id) == 0) {
            HelmParseJsonString(is, il, "value", out, cap);
            return;
        }
    }
}

static void render_cp_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (cp_hwnd && IsWindow(cp_hwnd)) {
            cp_prog_close = true;
            DestroyWindow(cp_hwnd);
            cp_prog_close = false;
        }
        free(a->buf); free(a);
        return;
    }
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!cp_hwnd || !IsWindow(cp_hwnd)) {
        if (!cp_class_reg) {
            WNDCLASSEXW wc;
            memset(&wc, 0, sizeof(wc));
            wc.cbSize = sizeof(wc);
            wc.lpfnWndProc = cp_wndproc;
            wc.hInstance = inst;
            wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
            wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
            wc.lpszClassName = CP_CLASS;
            RegisterClassExW(&wc);
            cp_class_reg = true;
        }
        RECT work;
        HelmWinPrimaryMonitorWork(NULL, &work);
        cp_hwnd = CreateWindowExW(
            0, CP_CLASS, L"Record a Clip",
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
            work.left + 120, work.top + 120, 420, 360, NULL, NULL, inst, NULL);
        HelmWinStyleWindow(cp_hwnd, HelmWinIsDarkMode(), true, true);
    }
    if (!cp_hwnd) { free(a->buf); free(a); return; }

    HWND ch = GetWindow(cp_hwnd, GW_CHILD);
    while (ch) { HWND nx = GetWindow(ch, GW_HWNDNEXT); DestroyWindow(ch); ch = nx; }
    cp_btn_count = 0;

    HFONT f = HelmWinUiFont(0);
    char rec_lbl[64] = "Record", ready_s[8] = "", note[256] = "", note_btn[64] = "";
    find_panel_val(a->buf, a->len, "record", rec_lbl, sizeof(rec_lbl));
    find_panel_val(a->buf, a->len, "ready", ready_s, sizeof(ready_s));
    HelmParseJsonString(a->buf, a->len, "note", note, sizeof(note));
    HelmParseJsonString(a->buf, a->len, "button", note_btn, sizeof(note_btn));

    int y = 16;
    const char *ms = NULL; size_t ml = 0;
    if (HelmParseJsonSlice(a->buf, a->len, "modes", &ms, &ml) && ml >= 2 && *ms == '[') {
        const char *cur = ms + 1, *end = ms + ml, *is = NULL; size_t il = 0;
        int mx = 16;
        while (HelmJsonNextArrayElem(&cur, end, &is, &il) && cp_btn_count < CP_MAX_BTNS) {
            char mid[64] = "", mname[64] = "";
            HelmParseJsonString(is, il, "id", mid, sizeof(mid));
            HelmParseJsonString(is, il, "name", mname, sizeof(mname));
            int idx = cp_btn_count++;
            snprintf(cp_btn_id[idx], sizeof(cp_btn_id[idx]), "mode");
            snprintf(cp_btn_val[idx], sizeof(cp_btn_val[idx]), "%s", mid);
            wchar_t wn[64];
            HelmWinUtf8ToWide(mname, strlen(mname), wn, 64);
            HWND b = CreateWindowExW(0, L"BUTTON", wn, WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
                                     mx, y, 116, 28, cp_hwnd, (HMENU)(UINT_PTR)(CP_BTN_BASE + (UINT)idx), inst, NULL);
            SendMessageW(b, WM_SETFONT, (WPARAM)f, TRUE);
            mx += 124;
        }
        y += 38;
    }

    if (note[0]) {
        wchar_t wn[256];
        HelmWinUtf8ToWide(note, strlen(note), wn, 256);
        HWND st = CreateWindowExW(0, L"STATIC", wn, WS_CHILD | WS_VISIBLE | SS_LEFT, 16, y, 376, 44, cp_hwnd, NULL, inst, NULL);
        SendMessageW(st, WM_SETFONT, (WPARAM)f, TRUE);
        y += 50;
        if (note_btn[0]) {
            wchar_t wb[64];
            HelmWinUtf8ToWide(note_btn, strlen(note_btn), wb, 64);
            HWND ab = CreateWindowExW(0, L"BUTTON", wb, WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
                                      16, y, 180, 30, cp_hwnd, (HMENU)(UINT_PTR)IDC_CP_ALL, inst, NULL);
            SendMessageW(ab, WM_SETFONT, (WPARAM)f, TRUE);
            y += 38;
        }
    } else {
        const char *ss = NULL; size_t sl = 0;
        if (HelmParseJsonSlice(a->buf, a->len, "sources", &ss, &sl) && sl >= 2 && *ss == '[') {
            const char *cur = ss + 1, *end = ss + sl, *is = NULL; size_t il = 0;
            int shown = 0;
            while (HelmJsonNextArrayElem(&cur, end, &is, &il) && cp_btn_count < CP_MAX_BTNS && shown < 6) {
                char sid[128] = "", sname[128] = "";
                HelmParseJsonString(is, il, "id", sid, sizeof(sid));
                HelmParseJsonString(is, il, "name", sname, sizeof(sname));
                int idx = cp_btn_count++;
                snprintf(cp_btn_id[idx], sizeof(cp_btn_id[idx]), "source");
                snprintf(cp_btn_val[idx], sizeof(cp_btn_val[idx]), "%s", sid);
                wchar_t wn[128];
                HelmWinUtf8ToWide(sname[0] ? sname : sid, strlen(sname[0] ? sname : sid), wn, 128);
                HWND b = CreateWindowExW(0, L"BUTTON", wn, WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON,
                                         16, y, 376, 28, cp_hwnd, (HMENU)(UINT_PTR)(CP_BTN_BASE + (UINT)idx), inst, NULL);
                SendMessageW(b, WM_SETFONT, (WPARAM)f, TRUE);
                y += 34;
                shown++;
            }
        }
    }

    wchar_t wr[64];
    HelmWinUtf8ToWide(rec_lbl[0] ? rec_lbl : "Record", strlen(rec_lbl[0] ? rec_lbl : "Record"), wr, 64);
    DWORD rstyle = WS_CHILD | WS_VISIBLE | BS_DEFPUSHBUTTON | (strcmp(ready_s, "1") == 0 ? 0 : WS_DISABLED);
    HWND rb = CreateWindowExW(0, L"BUTTON", wr, rstyle, 268, y + 8, 124, 32, cp_hwnd, (HMENU)(UINT_PTR)IDC_CP_REC, inst, NULL);
    SendMessageW(rb, WM_SETFONT, (WPARAM)f, TRUE);

    SetWindowPos(cp_hwnd, NULL, 0, 0, 420, y + 92, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
    ShowWindow(cp_hwnd, SW_SHOW);
    free(a->buf); free(a);
}

void helm_clips_panel(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmWinUiDispatch(render_cp_ui, a);
}

static void front_cp_ui(void *ctx) {
    (void)ctx;
    if (cp_hwnd && IsWindow(cp_hwnd)) {
        ShowWindow(cp_hwnd, SW_SHOW);
        SetForegroundWindow(cp_hwnd);
    }
}
void helm_clips_front(void) { HelmWinUiDispatch(front_cp_ui, NULL); }

// --- Clips Recording Pill (non-activating) ------------------------------------------------------------------------------

#define IDC_CLP_LBL  6201
#define IDC_CLP_TIME 6202
#define IDC_CLP_PAUS 6203
#define IDC_CLP_RSTR 6204
#define IDC_CLP_DISC 6205
#define IDC_CLP_STOP 6206

static const wchar_t *CLP_CLASS = L"HelmClipsPill";
static HWND clp_hwnd = NULL;
static HWND clp_lbl = NULL, clp_time = NULL, clp_pause = NULL, clp_restart = NULL, clp_discard = NULL, clp_stop = NULL;
static bool clp_class_reg = false;

static LRESULT CALLBACK clp_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_MOUSEACTIVATE:
            return MA_NOACTIVATE;
        case WM_COMMAND:
            if (HIWORD(wParam) == BN_CLICKED) {
                switch (LOWORD(wParam)) {
                    case IDC_CLP_PAUS: HelmWinPost("clips", "pill", "pause"); break;
                    case IDC_CLP_RSTR: HelmWinPost("clips", "pill", "restart"); break;
                    case IDC_CLP_DISC: HelmWinPost("clips", "pill", "discard"); break;
                    case IDC_CLP_STOP: HelmWinPost("clips", "pill", "stop"); break;
                    default: break;
                }
            }
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

static void ensure_clp_window(void) {
    if (clp_hwnd && IsWindow(clp_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!clp_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = clp_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
        wc.lpszClassName = CLP_CLASS;
        RegisterClassExW(&wc);
        clp_class_reg = true;
    }
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int w = 440, h = 48;
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.bottom - h - 24;
    clp_hwnd = CreateWindowExW(
        WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        CLP_CLASS, L"Helm Recording",
        WS_POPUP | WS_BORDER,
        x, y, w, h, NULL, NULL, inst, NULL);
    if (!clp_hwnd) return;
    HelmWinStyleWindow(clp_hwnd, true, true, true);

    HFONT f = HelmWinUiFont(0);
    clp_lbl     = CreateWindowExW(0, L"STATIC", L"Recording", WS_CHILD | WS_VISIBLE | SS_LEFT, 12, 14, 96, 20, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_LBL, inst, NULL);
    clp_time    = CreateWindowExW(0, L"STATIC", L"0:00",      WS_CHILD | WS_VISIBLE | SS_LEFT, 112, 14, 48, 20, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_TIME, inst, NULL);
    clp_pause   = CreateWindowExW(0, L"BUTTON", L"Pause",     WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 166, 10, 62, 28, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_PAUS, inst, NULL);
    clp_restart = CreateWindowExW(0, L"BUTTON", L"Restart",   WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 232, 10, 64, 28, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_RSTR, inst, NULL);
    clp_discard = CreateWindowExW(0, L"BUTTON", L"Discard",   WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 300, 10, 64, 28, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_DISC, inst, NULL);
    clp_stop    = CreateWindowExW(0, L"BUTTON", L"Stop",      WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON, 368, 10, 60, 28, clp_hwnd, (HMENU)(UINT_PTR)IDC_CLP_STOP, inst, NULL);
    HWND all[] = { clp_lbl, clp_time, clp_pause, clp_restart, clp_discard, clp_stop };
    for (size_t i = 0; i < sizeof(all) / sizeof(all[0]); i++) SendMessageW(all[i], WM_SETFONT, (WPARAM)f, TRUE);
}

static void render_clp_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (clp_hwnd && IsWindow(clp_hwnd)) ShowWindow(clp_hwnd, SW_HIDE);
        free(a->buf); free(a);
        return;
    }
    ensure_clp_window();
    if (clp_hwnd) {
        bool counting = false, paused = false;
        char label[64] = "Recording", time_s[32] = "";
        HelmParseJsonBool(a->buf, a->len, "counting", &counting);
        HelmParseJsonBool(a->buf, a->len, "paused", &paused);
        HelmParseJsonString(a->buf, a->len, "label", label, sizeof(label));
        HelmParseJsonString(a->buf, a->len, "time", time_s, sizeof(time_s));
        wchar_t wl[64], wt[32];
        HelmWinUtf8ToWide(label[0] ? label : "Recording", strlen(label[0] ? label : "Recording"), wl, 64);
        HelmWinUtf8ToWide(time_s, strlen(time_s), wt, 32);
        SetWindowTextW(clp_lbl, wl);
        SetWindowTextW(clp_time, wt);
        SetWindowTextW(clp_pause, paused ? L"Resume" : L"Pause");
        SetWindowTextW(clp_discard, counting ? L"Cancel" : L"Discard");
        ShowWindow(clp_pause, counting ? SW_HIDE : SW_SHOW);
        ShowWindow(clp_restart, counting ? SW_HIDE : SW_SHOW);
        ShowWindow(clp_stop, counting ? SW_HIDE : SW_SHOW);
        ShowWindow(clp_hwnd, SW_SHOWNOACTIVATE);
    }
    free(a->buf); free(a);
}

void helm_clips_pill(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmWinUiDispatch(render_clp_ui, a);
}

// --- Clips Camera Bubble (circular non-activating overlay) --------------------------------------------------------------

static const wchar_t *CB_CLASS = L"HelmClipsBubble";
static HWND cb_hwnd = NULL;
static bool cb_class_reg = false;

static LRESULT CALLBACK cb_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void render_cb_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (cb_hwnd && IsWindow(cb_hwnd)) ShowWindow(cb_hwnd, SW_HIDE);
        free(a->buf); free(a);
        return;
    }
    int r = (int)HelmParseJsonNumber(a->buf, a->len, "r", 64);
    if (r < 24) r = 64;
    if (!cb_hwnd || !IsWindow(cb_hwnd)) {
        HINSTANCE inst = GetModuleHandleW(NULL);
        if (!cb_class_reg) {
            WNDCLASSEXW wc;
            memset(&wc, 0, sizeof(wc));
            wc.cbSize = sizeof(wc);
            wc.lpfnWndProc = cb_wndproc;
            wc.hInstance = inst;
            wc.hbrBackground = (HBRUSH)GetStockObject(BLACK_BRUSH);
            wc.lpszClassName = CB_CLASS;
            RegisterClassExW(&wc);
            cb_class_reg = true;
        }
        RECT work;
        HelmWinPrimaryMonitorWork(NULL, &work);
        cb_hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
            CB_CLASS, L"Helm Camera",
            WS_POPUP,
            work.left + 24, work.bottom - r * 2 - 24, r * 2, r * 2, NULL, NULL, inst, NULL);
        if (cb_hwnd) {
            HRGN rgn = CreateEllipticRgn(0, 0, r * 2, r * 2);
            if (rgn) SetWindowRgn(cb_hwnd, rgn, TRUE);
        }
    }
    if (cb_hwnd) ShowWindow(cb_hwnd, SW_SHOWNOACTIVATE);
    free(a->buf); free(a);
}

void helm_clips_bubble(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmWinUiDispatch(render_cb_ui, a);
}

// --- Save dialog (GetSaveFileNameW) & clipboard -------------------------------------------------------------------------

static DWORD WINAPI save_dialog_thread(LPVOID raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return 0;
    char name[256] = "clip.mp4";
    HelmParseJsonString(a->buf, a->len, "name", name, sizeof(name));
    free(a->buf); free(a);

    wchar_t wfile[4096] = L"";
    HelmWinUtf8ToWide(name, strlen(name), wfile, 4096);
    OPENFILENAMEW ofn;
    memset(&ofn, 0, sizeof(ofn));
    ofn.lStructSize = sizeof(ofn);
    ofn.lpstrFilter = L"MP4 Video (*.mp4)\0*.mp4\0All Files (*.*)\0*.*\0";
    ofn.lpstrFile = wfile;
    ofn.nMaxFile = 4096;
    ofn.lpstrDefExt = L"mp4";
    ofn.Flags = OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST;
    if (GetSaveFileNameW(&ofn)) {
        char out[4096] = "";
        HelmWinWideToUtf8(wfile, out, sizeof(out));
        HelmWinPost("clips", "place", out);
    } else {
        HelmWinPost("clips", "place", "");
    }
    return 0;
}

void helm_clips_place(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (!a) return;
    HANDLE t = CreateThread(NULL, 0, save_dialog_thread, a, 0, NULL);
    if (t) CloseHandle(t);
    else { HelmWinPost("clips", "place", ""); free(a->buf); free(a); }
}

void helm_clips_copy(const uint8_t *text, size_t len) {
    if (!text || len == 0) return;
    HelmWinCopyTextClipboard((const char *)text, len);
}
