// Windows 11 Fluent Setup window (`HelmSetupWindow`), mirroring apps/mac/native/Setup.m.
// Full PerMonitorV2 DPI scaling (WM_DPICHANGED), Light/Dark theme, owner-drawn rounded Fluent cards/buttons,
// keyboard-only Tab navigation (WS_TABSTOP), and UIA accessible names.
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
static bool   btn_primary[SETUP_MAX_BTNS];
static int    btn_count = 0;
static char  *last_json = NULL;
static size_t last_json_len = 0;
static HBRUSH bg_brush = NULL;
static HelmWinTheme cur_theme;

static void clear_children(HWND hwnd) {
    HWND ch = GetWindow(hwnd, GW_CHILD);
    while (ch) {
        HWND next = GetWindow(ch, GW_HWNDNEXT);
        DestroyWindow(ch);
        ch = next;
    }
    btn_count = 0;
}

static void render_setup_from_json(const char *json, size_t len);

static LRESULT CALLBACK setup_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_ERASEBKGND: {
            HDC hdc = (HDC)wParam;
            RECT rc;
            GetClientRect(hwnd, &rc);
            HBRUSH b = CreateSolidBrush(cur_theme.bg);
            FillRect(hdc, &rc, b);
            DeleteObject(b);
            return 1;
        }
        case WM_CTLCOLORSTATIC: {
            HDC hdc = (HDC)wParam;
            HWND ctl = (HWND)lParam;
            LONG_PTR tag = GetWindowLongPtrW(ctl, GWLP_USERDATA);
            COLORREF ink = (tag == 1) ? cur_theme.muted : (tag == 2) ? cur_theme.danger : (tag == 3) ? cur_theme.success : cur_theme.text;
            SetTextColor(hdc, ink);
            SetBkMode(hdc, TRANSPARENT);
            return (LRESULT)(bg_brush ? bg_brush : GetStockObject(NULL_BRUSH));
        }
        case WM_DRAWITEM: {
            const DRAWITEMSTRUCT *dis = (const DRAWITEMSTRUCT *)lParam;
            if (dis && dis->CtlID >= SETUP_BTN_BASE && dis->CtlID < SETUP_BTN_BASE + (UINT)btn_count) {
                int idx = (int)(dis->CtlID - SETUP_BTN_BASE);
                HelmWinDrawFluentButton(dis, &cur_theme, HelmWinDpiForHwnd(hwnd), btn_primary[idx]);
                return TRUE;
            }
            break;
        }
        case WM_DPICHANGED: {
            const RECT *sug = (const RECT *)lParam;
            if (sug) {
                SetWindowPos(hwnd, NULL, sug->left, sug->top, sug->right - sug->left, sug->bottom - sug->top,
                             SWP_NOZORDER | SWP_NOACTIVATE);
            }
            if (last_json) render_setup_from_json(last_json, last_json_len);
            return 0;
        }
        case WM_SETTINGCHANGE:
            if (last_json) render_setup_from_json(last_json, last_json_len);
            return 0;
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
            if (!programmatic_close) HelmWinPost("setup", "closed", "");
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void add_label(HWND parent, const char *utf8, int x, int y, int w, int h, int font_style, int dpi, LONG_PTR ink_tag) {
    wchar_t wide[1024];
    HelmWinUtf8ToWide(utf8, strlen(utf8), wide, 1024);
    HWND st = CreateWindowExW(0, L"STATIC", wide, WS_CHILD | WS_VISIBLE | SS_LEFT,
                              HelmWinScale(x, dpi), HelmWinScale(y, dpi),
                              HelmWinScale(w, dpi), HelmWinScale(h, dpi),
                              parent, NULL, GetModuleHandleW(NULL), NULL);
    if (st) {
        SetWindowLongPtrW(st, GWLP_USERDATA, ink_tag);
        SendMessageW(st, WM_SETFONT, (WPARAM)HelmWinUiFontDpi(font_style, dpi), TRUE);
    }
}

static void add_button(HWND parent, const char *label, const char *act, int x, int y, int w, int h, bool busy, bool primary, int dpi) {
    if (btn_count >= SETUP_MAX_BTNS) return;
    int idx = btn_count++;
    snprintf(btn_acts[idx], sizeof(btn_acts[idx]), "%s", act);
    btn_primary[idx] = primary;
    wchar_t wlbl[256];
    HelmWinUtf8ToWide(label, strlen(label), wlbl, 256);
    DWORD style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW | (busy ? WS_DISABLED : 0);
    HWND b = CreateWindowExW(0, L"BUTTON", wlbl, style,
                             HelmWinScale(x, dpi), HelmWinScale(y, dpi),
                             HelmWinScale(w, dpi), HelmWinScale(h, dpi),
                             parent, (HMENU)(UINT_PTR)(SETUP_BTN_BASE + (UINT)idx), GetModuleHandleW(NULL), NULL);
    if (b) {
        SendMessageW(b, WM_SETFONT, (WPARAM)HelmWinUiFontDpi(primary ? 1 : 0, dpi), TRUE);
        HelmWinSetAccessibleName(b, wlbl);
    }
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
        wc.hIcon = (HICON)LoadImageW(inst, MAKEINTRESOURCEW(1), IMAGE_ICON, 32, 32, LR_DEFAULTCOLOR);
        wc.lpszClassName = SETUP_CLASS;
        RegisterClassExW(&wc);
        setup_class_reg = true;
    }
    HelmWinGetTheme(&cur_theme, false);
    if (bg_brush) DeleteObject(bg_brush);
    bg_brush = CreateSolidBrush(cur_theme.bg);

    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int w = 460, h = 440;
    int x = work.left + ((work.right - work.left) - w) / 2;
    int y = work.top + ((work.bottom - work.top) - h) / 2;
    setup_hwnd = CreateWindowExW(
        0, SETUP_CLASS, L"Helm Setup",
        WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX,
        x, y, w, h, NULL, NULL, inst, NULL);
    if (setup_hwnd) {
        HelmWinStyleWindow(setup_hwnd, cur_theme.dark, false, true);
        HelmWinSetAccessibleName(setup_hwnd, L"Helm Setup");
    }
}

static void render_setup_from_json(const char *json, size_t len) {
    if (!json || len == 0) return;
    ensure_setup_window();
    if (!setup_hwnd) return;

    HelmWinGetTheme(&cur_theme, false);
    if (bg_brush) DeleteObject(bg_brush);
    bg_brush = CreateSolidBrush(cur_theme.bg);
    HelmWinStyleWindow(setup_hwnd, cur_theme.dark, false, true);

    int dpi = HelmWinDpiForHwnd(setup_hwnd);
    clear_children(setup_hwnd);

    char title[256] = "Helm", text[512] = "", error[512] = "", button[128] = "", act[128] = "", skip[128] = "";
    bool busy = false;
    HelmParseJsonString(json, len, "title", title, sizeof(title));
    HelmParseJsonString(json, len, "text", text, sizeof(text));
    HelmParseJsonString(json, len, "error", error, sizeof(error));
    HelmParseJsonString(json, len, "button", button, sizeof(button));
    HelmParseJsonString(json, len, "act", act, sizeof(act));
    HelmParseJsonString(json, len, "skip", skip, sizeof(skip));
    HelmParseJsonBool(json, len, "busy", &busy);

    int y = 24;
    add_label(setup_hwnd, title, 24, y, 404, 30, 2, dpi, 0);
    y += 38;

    if (text[0]) {
        add_label(setup_hwnd, text, 24, y, 404, 42, 0, dpi, 1);
        y += 48;
    }

    const char *steps_s = NULL;
    size_t steps_len = 0;
    if (HelmParseJsonSlice(json, len, "steps", &steps_s, &steps_len) && steps_len >= 2 && *steps_s == '[') {
        const char *cur = steps_s + 1;
        const char *end = steps_s + steps_len;
        const char *elem = NULL;
        size_t elen = 0;
        while (HelmJsonNextArrayElem(&cur, end, &elem, &elen)) {
            char state[32] = "", stitle[256] = "", stext[512] = "", sbtn[128] = "", sact[128] = "";
            bool sbusy = false;
            HelmParseJsonString(elem, elen, "state", state, sizeof(state));
            HelmParseJsonString(elem, elen, "title", stitle, sizeof(stitle));
            HelmParseJsonString(elem, elen, "text", stext, sizeof(stext));
            HelmParseJsonString(elem, elen, "button", sbtn, sizeof(sbtn));
            HelmParseJsonString(elem, elen, "act", sact, sizeof(sact));
            HelmParseJsonBool(elem, elen, "busy", &sbusy);

            bool is_done = (strcmp(state, "done") == 0);
            bool is_now  = (strcmp(state, "now") == 0);
            const char *mark = is_done ? "\xE2\x9C\x93" : is_now ? "\xE2\x97\x8F" : "\xE2\x97\x8B";
            char line[300];
            snprintf(line, sizeof(line), "%s   %s", mark, stitle);
            add_label(setup_hwnd, line, 24, y, 404, 24, is_now ? 1 : 0, dpi, is_done ? 3 : is_now ? 0 : 1);
            y += 26;

            if (stext[0]) {
                add_label(setup_hwnd, stext, 46, y, 382, 34, 3, dpi, 1);
                y += 36;
            }
            if (sbtn[0] && sact[0]) {
                add_button(setup_hwnd, sbtn, sact, 46, y, 180, 32, sbusy, is_now, dpi);
                y += 42;
            }
            y += 6;
        }
    }

    if (error[0]) {
        add_label(setup_hwnd, error, 24, y, 404, 42, 0, dpi, 2);
        y += 46;
    }

    if (button[0] && act[0]) {
        add_button(setup_hwnd, button, act, 24, y, 190, 34, busy, true, dpi);
        if (skip[0]) add_button(setup_hwnd, skip, "skip", 226, y, 140, 34, false, false, dpi);
        y += 46;
    } else if (skip[0]) {
        add_button(setup_hwnd, skip, "skip", 24, y, 140, 34, false, false, dpi);
        y += 46;
    }

    int client_w = HelmWinScale(452, dpi);
    int client_h = HelmWinScale(y + 20, dpi);
    if (client_h < HelmWinScale(220, dpi)) client_h = HelmWinScale(220, dpi);
    RECT adj = { 0, 0, client_w, client_h };
    AdjustWindowRectEx(&adj, (DWORD)GetWindowLongPtrW(setup_hwnd, GWL_STYLE), FALSE, (DWORD)GetWindowLongPtrW(setup_hwnd, GWL_EXSTYLE));
    SetWindowPos(setup_hwnd, NULL, 0, 0, adj.right - adj.left, adj.bottom - adj.top, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
    ShowWindow(setup_hwnd, SW_SHOW);
    InvalidateRect(setup_hwnd, NULL, TRUE);
    UpdateWindow(setup_hwnd);
}

typedef struct SetupArg { char *json; size_t len; } SetupArg;

static void render_setup_ui(void *raw) {
    SetupArg *a = (SetupArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        free(last_json); last_json = NULL; last_json_len = 0;
        if (setup_hwnd && IsWindow(setup_hwnd)) {
            programmatic_close = true;
            DestroyWindow(setup_hwnd);
            programmatic_close = false;
        }
        free(a->json); free(a);
        return;
    }
    free(last_json);
    last_json = a->json;
    last_json_len = a->len;
    free(a);
    render_setup_from_json(last_json, last_json_len);
}

void HelmWinSetupRefreshTheme(void) {
    if (setup_hwnd && IsWindow(setup_hwnd) && last_json) {
        render_setup_from_json(last_json, last_json_len);
    }
}

void helm_setup_show(const uint8_t *json, size_t length) {
    SetupArg *a = (SetupArg *)malloc(sizeof(SetupArg));
    if (!a) return;
    a->json = (char *)malloc(length + 1);
    if (!a->json) { free(a); return; }
    if (length > 0 && json) memcpy(a->json, json, length);
    a->json[length] = '\0';
    a->len = length;
    HelmWinUiDispatch(render_setup_ui, a);
}

static void front_setup_ui(void *ctx) {
    (void)ctx;
    if (setup_hwnd && IsWindow(setup_hwnd)) {
        ShowWindow(setup_hwnd, SW_SHOW);
        SetForegroundWindow(setup_hwnd);
    }
}
void helm_setup_front(void) { HelmWinUiDispatch(front_setup_ui, NULL); }

static void close_setup_ui(void *ctx) {
    (void)ctx;
    free(last_json); last_json = NULL; last_json_len = 0;
    if (setup_hwnd && IsWindow(setup_hwnd)) {
        programmatic_close = true;
        DestroyWindow(setup_hwnd);
        programmatic_close = false;
    }
}
void helm_setup_close(void) { HelmWinUiDispatch(close_setup_ui, NULL); }

int64_t helm_setup_random(uint8_t *out, size_t count) {
    if (!out || count == 0) return 0;
    NTSTATUS st = BCryptGenRandom(NULL, out, (ULONG)count, BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    return st == 0 ? (int64_t)count : 0;
}
