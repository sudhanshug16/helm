// Native Win32 Setup window (`HelmSetupWindow`), mirroring apps/mac/native/Setup.m.
// Renders Drawn JSON (title, text, steps with ✓/●/○ status, action buttons, errors)
// and forwards button clicks to ("setup", "act", act) and user close to ("setup", "closed", "").
#include "HelmWin.h"
#include "MenuJson.h"

#include <bcrypt.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SETUP_BTN_BASE 2000u
#define SETUP_MAX_BTNS 16

static const wchar_t *SETUP_CLASS = L"HelmSetupWindow";

static HWND   setup_hwnd = NULL;
static bool   setup_class_reg = false;
static bool   programmatic_close = false;
static char   btn_acts[SETUP_MAX_BTNS][128];
static int    btn_count = 0;

static void clear_children(HWND hwnd) {
    HWND ch = GetWindow(hwnd, GW_CHILD);
    while (ch) {
        HWND next = GetWindow(ch, GW_HWNDNEXT);
        DestroyWindow(ch);
        ch = next;
    }
    btn_count = 0;
}

static LRESULT CALLBACK setup_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_COMMAND: {
            UINT id = (UINT)LOWORD(wParam);
            if (HIWORD(wParam) == BN_CLICKED && id >= SETUP_BTN_BASE && id < SETUP_BTN_BASE + (UINT)btn_count) {
                const char *act = btn_acts[id - SETUP_BTN_BASE];
                if (act[0]) HelmWinPost("setup", "act", act);
            }
            return 0;
        }
        case WM_CLOSE:
            DestroyWindow(hwnd);
            return 0;
        case WM_DESTROY:
            setup_hwnd = NULL;
            btn_count = 0;
            if (!programmatic_close) {
                HelmWinPost("setup", "closed", "");
            }
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

static void add_label(HWND parent, const char *utf8, int x, int y, int w, int h, int font_style) {
    wchar_t wide[1024];
    HelmWinUtf8ToWide(utf8, strlen(utf8), wide, 1024);
    HWND st = CreateWindowExW(0, L"STATIC", wide, WS_CHILD | WS_VISIBLE | SS_LEFT,
                              x, y, w, h, parent, NULL, GetModuleHandleW(NULL), NULL);
    if (st) SendMessageW(st, WM_SETFONT, (WPARAM)HelmWinUiFont(font_style), TRUE);
}

static void add_button(HWND parent, const char *label, const char *act, int x, int y, int w, int h, bool busy) {
    if (btn_count >= SETUP_MAX_BTNS) return;
    int idx = btn_count++;
    snprintf(btn_acts[idx], sizeof(btn_acts[idx]), "%s", act);
    wchar_t wlbl[256];
    HelmWinUtf8ToWide(label, strlen(label), wlbl, 256);
    DWORD style = WS_CHILD | WS_VISIBLE | BS_PUSHBUTTON | (busy ? WS_DISABLED : 0);
    HWND b = CreateWindowExW(0, L"BUTTON", wlbl, style, x, y, w, h, parent,
                             (HMENU)(UINT_PTR)(SETUP_BTN_BASE + (UINT)idx), GetModuleHandleW(NULL), NULL);
    if (b) SendMessageW(b, WM_SETFONT, (WPARAM)HelmWinUiFont(0), TRUE);
}

static void ensure_setup_window(void) {
    if (setup_hwnd && IsWindow(setup_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!setup_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = setup_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
        wc.lpszClassName = SETUP_CLASS;
        RegisterClassExW(&wc);
        setup_class_reg = true;
    }
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int w = 440, h = 440;
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.top + ((work.bottom - work.top) - h) / 2;
    setup_hwnd = CreateWindowExW(
        0, SETUP_CLASS, L"Helm Setup",
        WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
        x, y, w, h, NULL, NULL, inst, NULL);
    HelmWinStyleWindow(setup_hwnd, HelmWinIsDarkMode(), false, true);
}

typedef struct BufArg {
    char  *buf;
    size_t len;
} BufArg;

static void render_setup_ui(void *raw) {
    BufArg *a = (BufArg *)raw;
    if (!a) return;

    ensure_setup_window();
    if (!setup_hwnd) { free(a->buf); free(a); return; }
    clear_children(setup_hwnd);

    const char *view_s = a->buf;
    size_t view_l = a->len;
    HelmParseJsonSlice(a->buf, a->len, "view", &view_s, &view_l);

    char busy[64] = "", err[512] = "";
    bool front = false;
    HelmParseJsonString(a->buf, a->len, "busy", busy, sizeof(busy));
    HelmParseJsonString(a->buf, a->len, "error", err, sizeof(err));
    HelmParseJsonBool(a->buf, a->len, "front", &front);

    char title[256] = "Set up Helm", text[512] = "";
    bool done = false;
    HelmParseJsonBool(view_s, view_l, "done", &done);
    HelmParseJsonString(view_s, view_l, "title", title, sizeof(title));
    HelmParseJsonString(view_s, view_l, "text", text, sizeof(text));

    wchar_t wtitle[256];
    HelmWinUtf8ToWide(title[0] ? title : "Helm Setup", strlen(title[0] ? title : "Helm Setup"), wtitle, 256);
    SetWindowTextW(setup_hwnd, wtitle);

    int y = 20;
    const int x = 22, cw = 380;
    add_label(setup_hwnd, title[0] ? title : "Set up Helm", x, y, cw, 28, 2);
    y += 34;

    if (text[0]) {
        add_label(setup_hwnd, text, x, y, cw, 44, 0);
        y += 50;
    }

    const char *btn_s = NULL;
    size_t btn_l = 0;
    if (HelmParseJsonSlice(view_s, view_l, "button", &btn_s, &btn_l)) {
        char bl[128] = "", ba[128] = "";
        HelmParseJsonString(btn_s, btn_l, "label", bl, sizeof(bl));
        HelmParseJsonString(btn_s, btn_l, "act", ba, sizeof(ba));
        if (bl[0] && ba[0]) {
            add_button(setup_hwnd, bl, ba, x, y, 200, 32, busy[0] && strcmp(busy, ba) == 0);
            y += 42;
        }
    }

    const char *steps_s = NULL;
    size_t steps_l = 0;
    if (!done && HelmParseJsonSlice(view_s, view_l, "steps", &steps_s, &steps_l) && steps_l >= 2 && *steps_s == '[') {
        const char *cur = steps_s + 1;
        const char *end = steps_s + steps_l;
        const char *it_s = NULL;
        size_t it_l = 0;
        while (HelmJsonNextArrayElem(&cur, end, &it_s, &it_l)) {
            char stitle[128] = "", sstate[32] = "", stext[512] = "";
            HelmParseJsonString(it_s, it_l, "title", stitle, sizeof(stitle));
            HelmParseJsonString(it_s, it_l, "state", sstate, sizeof(sstate));
            HelmParseJsonString(it_s, it_l, "text", stext, sizeof(stext));

            const char *mark = strcmp(sstate, "done") == 0 ? "[v]" : (strcmp(sstate, "now") == 0 ? "[*]" : "[ ]");
            char line[192];
            snprintf(line, sizeof(line), "%s  %s", mark, stitle);
            add_label(setup_hwnd, line, x, y, cw, 22, strcmp(sstate, "now") == 0 ? 1 : 0);
            y += 26;

            if (strcmp(sstate, "now") == 0) {
                if (stext[0]) {
                    add_label(setup_hwnd, stext, x + 22, y, cw - 22, 42, 0);
                    y += 46;
                }
                const char *sb_s = NULL;
                size_t sb_l = 0;
                if (HelmParseJsonSlice(it_s, it_l, "button", &sb_s, &sb_l)) {
                    char sbl[128] = "", sba[128] = "";
                    HelmParseJsonString(sb_s, sb_l, "label", sbl, sizeof(sbl));
                    HelmParseJsonString(sb_s, sb_l, "act", sba, sizeof(sba));
                    if (sbl[0] && sba[0]) {
                        add_button(setup_hwnd, sbl, sba, x + 22, y, 200, 32, busy[0] && strcmp(busy, sba) == 0);
                        y += 42;
                    }
                }
            }
        }
    }

    if (err[0]) {
        add_label(setup_hwnd, err, x, y, cw, 44, 0);
        y += 48;
    }

    int target_h = y + 54;
    if (target_h < 280) target_h = 280;
    if (target_h > 560) target_h = 560;
    SetWindowPos(setup_hwnd, NULL, 0, 0, 440, target_h, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);

    if (front) {
        ShowWindow(setup_hwnd, SW_SHOW);
        SetForegroundWindow(setup_hwnd);
    } else if (!IsWindowVisible(setup_hwnd)) {
        ShowWindow(setup_hwnd, SW_SHOWNOACTIVATE);
    }

    free(a->buf);
    free(a);
}

static void front_setup_ui(void *ctx) {
    (void)ctx;
    if (setup_hwnd && IsWindow(setup_hwnd)) {
        ShowWindow(setup_hwnd, SW_SHOW);
        SetForegroundWindow(setup_hwnd);
    }
}

static void close_setup_ui(void *ctx) {
    (void)ctx;
    if (setup_hwnd && IsWindow(setup_hwnd)) {
        programmatic_close = true;
        DestroyWindow(setup_hwnd);
        programmatic_close = false;
    }
}

void helm_setup_show(const uint8_t *view, size_t len) {
    BufArg *a = (BufArg *)malloc(sizeof(BufArg));
    if (!a) return;
    a->buf = (char *)malloc(len + 1);
    if (!a->buf) { free(a); return; }
    if (len) memcpy(a->buf, view, len);
    a->buf[len] = '\0';
    a->len = len;
    HelmWinUiDispatch(render_setup_ui, a);
}

void helm_setup_front(void) { HelmWinUiDispatch(front_setup_ui, NULL); }
void helm_setup_close(void) { HelmWinUiDispatch(close_setup_ui, NULL); }

void helm_setup_random(uint8_t *out, size_t len) {
    if (!out || len == 0) return;
    if (BCryptGenRandom(NULL, out, (ULONG)len, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        fprintf(stderr, "[helm-win] BCryptGenRandom failed\n");
        fflush(stderr);
    }
}
