// Windows 11 Fluent Setup window (`HelmSetupWindow`), mirroring apps/mac/native/Setup.m.
// Parses the exact `Drawn { view, busy, error, front }` JSON from src/setup.blood & src/setup_view.blood,
// renders active step inside an elevated Windows 11 rounded Fluent card, supports PerMonitorV2 DPI scaling,
// Light/Dark themes, keyboard-only Tab navigation (WS_TABSTOP), and UIA accessible names.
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
static HBRUSH card_brush = NULL;
static HelmWinTheme cur_theme;
static bool   has_now_card = false;
static RECT   now_card_rc = { 0, 0, 0, 0 };

static void clear_children(HWND hwnd) {
    HWND ch = GetWindow(hwnd, GW_CHILD);
    while (ch) {
        HWND next = GetWindow(ch, GW_HWNDNEXT);
        DestroyWindow(ch);
        ch = next;
    }
    btn_count = 0;
    has_now_card = false;
}

static void render_setup_from_json(const char *json, size_t len);

static LRESULT CALLBACK setup_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_ERASEBKGND: {
            HDC hdc = (HDC)wParam;
            RECT rc;
            GetClientRect(hwnd, &rc);
            int dpi = HelmWinDpiForHwnd(hwnd);
            HBRUSH b = CreateSolidBrush(cur_theme.bg);
            FillRect(hdc, &rc, b);
            DeleteObject(b);
            if (has_now_card) {
                HelmWinFillRoundRect(hdc, now_card_rc, HelmWinScale(12, dpi), cur_theme.card, cur_theme.border);
            }
            return 1;
        }
        case WM_CTLCOLORSTATIC: {
            HDC hdc = (HDC)wParam;
            HWND ctl = (HWND)lParam;
            LONG_PTR tag = GetWindowLongPtrW(ctl, GWLP_USERDATA);
            bool on_card = (tag & 0x10) != 0;
            LONG_PTR kind = tag & 0x0F;
            COLORREF ink = (kind == 1) ? cur_theme.muted
                         : (kind == 2) ? cur_theme.danger
                         : (kind == 3) ? cur_theme.success
                         : cur_theme.text;
            SetTextColor(hdc, ink);
            SetBkMode(hdc, TRANSPARENT);
            HBRUSH br = on_card ? card_brush : bg_brush;
            return (LRESULT)(br ? br : GetStockObject(NULL_BRUSH));
        }
        case WM_DRAWITEM: {
            const DRAWITEMSTRUCT *dis = (const DRAWITEMSTRUCT *)lParam;
            if (dis && dis->CtlID >= SETUP_BTN_BASE && btn_count > 0) {
                UINT idx = dis->CtlID - SETUP_BTN_BASE;
                if (idx < (UINT)btn_count && idx < SETUP_MAX_BTNS) {
                    HelmWinTheme btn_th = cur_theme;
                    if (has_now_card) btn_th.bg = cur_theme.card;
                    HelmWinDrawFluentButton(dis, &btn_th, HelmWinDpiForHwnd(hwnd), btn_primary[idx]);
                    return TRUE;
                }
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
            if (HIWORD(wParam) == BN_CLICKED && id >= SETUP_BTN_BASE && btn_count > 0) {
                UINT idx = id - SETUP_BTN_BASE;
                if (idx < (UINT)btn_count && idx < SETUP_MAX_BTNS) {
                    const char *act = btn_acts[idx];
                    if (act[0]) HelmWinPost("setup", "act", act);
                }
            }
            return 0;
        }
        case WM_CLOSE:
            DestroyWindow(hwnd);
            return 0;
        case WM_DESTROY:
            setup_hwnd = NULL;
            btn_count = 0;
            if (bg_brush) { DeleteObject(bg_brush); bg_brush = NULL; }
            if (card_brush) { DeleteObject(card_brush); card_brush = NULL; }
            if (!programmatic_close) HelmWinPost("setup", "closed", "");
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void add_label(HWND parent, const char *utf8, int x, int y, int w, int h, int font_style, int dpi, LONG_PTR tag) {
    wchar_t wide[1024];
    HelmWinUtf8ToWide(utf8, strlen(utf8), wide, 1024);
    HWND st = CreateWindowExW(0, L"STATIC", wide, WS_CHILD | WS_VISIBLE | SS_LEFT,
                              HelmWinScale(x, dpi), HelmWinScale(y, dpi),
                              HelmWinScale(w, dpi), HelmWinScale(h, dpi),
                              parent, NULL, GetModuleHandleW(NULL), NULL);
    if (st) {
        SetWindowLongPtrW(st, GWLP_USERDATA, tag);
        SendMessageW(st, WM_SETFONT, (WPARAM)HelmWinUiFontDpi(font_style, dpi), TRUE);
    }
}

static void add_button(HWND parent, const char *label, const char *act, const char *a11y,
                       int x, int y, int w, int h, bool busy, bool primary, int dpi) {
    if (btn_count >= SETUP_MAX_BTNS || !label || !label[0] || !act || !act[0]) return;
    int idx = btn_count++;
    snprintf(btn_acts[idx], sizeof(btn_acts[idx]), "%s", act);
    btn_primary[idx] = primary;
    wchar_t wlbl[256], wa11y[256];
    const char *shown = busy ? "..." : label;
    HelmWinUtf8ToWide(shown, strlen(shown), wlbl, 256);
    HelmWinUtf8ToWide((a11y && a11y[0]) ? a11y : label, strlen((a11y && a11y[0]) ? a11y : label), wa11y, 256);
    DWORD style = WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW | (busy ? WS_DISABLED : 0);
    HWND b = CreateWindowExW(0, L"BUTTON", wlbl, style,
                             HelmWinScale(x, dpi), HelmWinScale(y, dpi),
                             HelmWinScale(w, dpi), HelmWinScale(h, dpi),
                             parent, (HMENU)(UINT_PTR)(SETUP_BTN_BASE + (UINT)idx), GetModuleHandleW(NULL), NULL);
    if (b) {
        SendMessageW(b, WM_SETFONT, (WPARAM)HelmWinUiFontDpi(primary ? 1 : 0, dpi), TRUE);
        HelmWinSetAccessibleName(b, wa11y);
    }
}

static void parse_button_obj(const char *parent_json, size_t parent_len, const char *key,
                             char *label_out, size_t label_cap, char *act_out, size_t act_cap) {
    label_out[0] = '\0';
    act_out[0] = '\0';
    const char *bs = NULL;
    size_t bl = 0;
    if (HelmParseJsonSlice(parent_json, parent_len, key, &bs, &bl) && bl >= 2 && *bs == '{') {
        HelmParseJsonString(bs, bl, "label", label_out, label_cap);
        HelmParseJsonString(bs, bl, "act", act_out, act_cap);
    }
}

static void ensure_setup_window(void) {
    if (setup_hwnd && IsWindow(setup_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!setup_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.style = CS_HREDRAW | CS_VREDRAW;
        wc.lpfnWndProc = setup_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.hIcon = (HICON)LoadImageW(inst, MAKEINTRESOURCEW(1), IMAGE_ICON, 32, 32, LR_DEFAULTCOLOR | LR_SHARED);
        wc.lpszClassName = SETUP_CLASS;
        RegisterClassExW(&wc);
        setup_class_reg = true;
    }
    HelmWinGetTheme(&cur_theme, false);
    if (bg_brush) DeleteObject(bg_brush);
    if (card_brush) DeleteObject(card_brush);
    bg_brush = CreateSolidBrush(cur_theme.bg);
    card_brush = CreateSolidBrush(cur_theme.card);

    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int w = 460, h = 420;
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
    if (card_brush) DeleteObject(card_brush);
    bg_brush = CreateSolidBrush(cur_theme.bg);
    card_brush = CreateSolidBrush(cur_theme.card);
    HelmWinStyleWindow(setup_hwnd, cur_theme.dark, false, true);

    int dpi = HelmWinDpiForHwnd(setup_hwnd);
    clear_children(setup_hwnd);

    // Drawn { view: View, busy: str, error: str, front: bool }
    char busy_act[128] = "", top_error[512] = "";
    HelmParseJsonString(json, len, "busy", busy_act, sizeof(busy_act));
    HelmParseJsonString(json, len, "error", top_error, sizeof(top_error));

    const char *vjson = json;
    size_t vlen = len;
    const char *vs = NULL;
    size_t vl = 0;
    if (HelmParseJsonSlice(json, len, "view", &vs, &vl) && vl >= 2 && *vs == '{') {
        vjson = vs;
        vlen = vl;
    }

    char vtitle[256] = "", vtext[512] = "";
    char vbtn_lbl[128] = "", vbtn_act[128] = "";
    char skip_lbl[128] = "", skip_act[128] = "";
    HelmParseJsonString(vjson, vlen, "title", vtitle, sizeof(vtitle));
    HelmParseJsonString(vjson, vlen, "text", vtext, sizeof(vtext));
    parse_button_obj(vjson, vlen, "button", vbtn_lbl, sizeof(vbtn_lbl), vbtn_act, sizeof(vbtn_act));
    parse_button_obj(vjson, vlen, "skip", skip_lbl, sizeof(skip_lbl), skip_act, sizeof(skip_act));

    int y = 24;

    if (vtitle[0]) {
        // Notice mode: either a problem or "all is ready"
        add_label(setup_hwnd, vtitle, 28, y, 396, 30, 2, dpi, 0);
        y += 38;
        const char *body = top_error[0] ? top_error : vtext;
        if (body[0]) {
            add_label(setup_hwnd, body, 28, y, 396, 52, 0, dpi, top_error[0] ? 2 : 1);
            y += 58;
        }
        if (vbtn_lbl[0] && vbtn_act[0]) {
            bool is_busy = (busy_act[0] && strcmp(busy_act, vbtn_act) == 0);
            add_button(setup_hwnd, vbtn_lbl, vbtn_act, vbtn_lbl, 28, y, 176, 34, is_busy, true, dpi);
            y += 46;
        }
    } else {
        // Steps mode (mirrors native/Setup.m)
        add_label(setup_hwnd, "Set up Helm", 24, y, 404, 30, 2, dpi, 0);
        y += 44;

        const char *steps_s = NULL;
        size_t steps_len = 0;
        int step_num = 0;
        if (HelmParseJsonSlice(vjson, vlen, "steps", &steps_s, &steps_len) && steps_len >= 2 && *steps_s == '[') {
            const char *cur = steps_s + 1;
            const char *end = steps_s + steps_len;
            const char *elem = NULL;
            size_t elen = 0;
            while (HelmJsonNextArrayElem(&cur, end, &elem, &elen)) {
                step_num++;
                char state[32] = "", stitle[256] = "", stext[512] = "";
                char sbtn_lbl[128] = "", sbtn_act[128] = "";
                HelmParseJsonString(elem, elen, "state", state, sizeof(state));
                HelmParseJsonString(elem, elen, "title", stitle, sizeof(stitle));
                HelmParseJsonString(elem, elen, "text", stext, sizeof(stext));
                parse_button_obj(elem, elen, "button", sbtn_lbl, sizeof(sbtn_lbl), sbtn_act, sizeof(sbtn_act));

                bool is_done = (strcmp(state, "done") == 0);
                bool is_now  = (strcmp(state, "now") == 0);

                if (is_now) {
                    int card_top = y;
                    y += 14;
                    char head[300];
                    snprintf(head, sizeof(head), "%d.  %s", step_num, stitle);
                    int head_w = (skip_lbl[0] && skip_act[0]) ? 276 : 368;
                    add_label(setup_hwnd, head, 40, y, head_w, 24, 1, dpi, 0x10 | 0);
                    if (skip_lbl[0] && skip_act[0]) {
                        add_button(setup_hwnd, skip_lbl, skip_act, skip_lbl, 326, y - 3, 84, 28, false, false, dpi);
                    }
                    y += 28;

                    const char *body = top_error[0] ? top_error : stext;
                    if (body[0]) {
                        add_label(setup_hwnd, body, 60, y, 348, 36, 0, dpi, 0x10 | (top_error[0] ? 2 : 1));
                        y += 40;
                    }
                    if (sbtn_lbl[0] && sbtn_act[0]) {
                        bool is_busy = (busy_act[0] && strcmp(busy_act, sbtn_act) == 0);
                        add_button(setup_hwnd, sbtn_lbl, sbtn_act, sbtn_lbl, 60, y, 160, 34, is_busy, true, dpi);
                        y += 44;
                    }

                    // Optional permission rows inside the active step card
                    const char *rows_s = NULL;
                    size_t rows_len = 0;
                    if (HelmParseJsonSlice(vjson, vlen, "rows", &rows_s, &rows_len) && rows_len >= 2 && *rows_s == '[') {
                        const char *rcur = rows_s + 1, *rend = rows_s + rows_len, *re = NULL;
                        size_t rel = 0;
                        while (HelmJsonNextArrayElem(&rcur, rend, &re, &rel)) {
                            char rtitle[128] = "", rtext[256] = "", rbtn_lbl[64] = "", rbtn_act[64] = "";
                            bool granted = false;
                            HelmParseJsonString(re, rel, "title", rtitle, sizeof(rtitle));
                            HelmParseJsonString(re, rel, "text", rtext, sizeof(rtext));
                            HelmParseJsonBool(re, rel, "granted", &granted);
                            parse_button_obj(re, rel, "button", rbtn_lbl, sizeof(rbtn_lbl), rbtn_act, sizeof(rbtn_act));

                            add_label(setup_hwnd, rtitle, 60, y, 250, 20, 1, dpi, 0x10 | 0);
                            if (rtext[0]) add_label(setup_hwnd, rtext, 60, y + 20, 250, 18, 3, dpi, 0x10 | 1);
                            if (granted) {
                                add_label(setup_hwnd, "\xE2\x9C\x93 Allowed", 322, y + 4, 88, 22, 3, dpi, 0x10 | 3);
                            } else if (rbtn_lbl[0] && rbtn_act[0]) {
                                char a11y[192];
                                snprintf(a11y, sizeof(a11y), "Allow %s", rtitle);
                                add_button(setup_hwnd, rbtn_lbl, rbtn_act, a11y, 322, y + 2, 88, 30, false, true, dpi);
                            }
                            y += 44;
                        }
                    }

                    y += 8;
                    has_now_card = true;
                    now_card_rc.left   = HelmWinScale(20, dpi);
                    now_card_rc.top    = HelmWinScale(card_top, dpi);
                    now_card_rc.right  = HelmWinScale(432, dpi);
                    now_card_rc.bottom = HelmWinScale(y, dpi);
                    y += 14;
                } else {
                    char line[300];
                    if (is_done) snprintf(line, sizeof(line), "\xE2\x9C\x93  %s", stitle);
                    else snprintf(line, sizeof(line), "%d.  %s", step_num, stitle);
                    add_label(setup_hwnd, line, 40, y, 376, 24, 0, dpi, is_done ? 3 : 1);
                    y += 32;
                }
            }
        }
    }

    int client_w = HelmWinScale(452, dpi);
    int client_h = HelmWinScale(y + 18, dpi);
    if (client_h < HelmWinScale(220, dpi)) client_h = HelmWinScale(220, dpi);
    RECT adj = { 0, 0, client_w, client_h };
    AdjustWindowRectEx(&adj, (DWORD)GetWindowLongPtrW(setup_hwnd, GWL_STYLE), FALSE, (DWORD)GetWindowLongPtrW(setup_hwnd, GWL_EXSTYLE));
    int win_w = adj.right - adj.left, win_h = adj.bottom - adj.top;
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    RECT cur_rc;
    GetWindowRect(setup_hwnd, &cur_rc);
    int nx = cur_rc.left, ny = cur_rc.top;
    if (nx + win_w > work.right) nx = work.right - win_w;
    if (ny + win_h > work.bottom) ny = work.bottom - win_h;
    if (nx < work.left) nx = work.left;
    if (ny < work.top) ny = work.top;
    SetWindowPos(setup_hwnd, NULL, nx, ny, win_w, win_h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
    ShowWindow(setup_hwnd, SW_SHOW);
    RedrawWindow(setup_hwnd, NULL, NULL, RDW_ERASE | RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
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
    if (length > 512u * 1024u) return;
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
