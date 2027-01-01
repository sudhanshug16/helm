// Windows 11 Fluent Quick Search overlay (`HelmSearchWindow`), mirroring apps/mac/native/Search.m.
// PerMonitorV2 DPI scaling, Light/Dark Fluent surface + owner-drawn rounded list rows, keyboard-only navigation
// (Up/Down/Enter/Escape), accessible UIA names, and real monitor work-area placement (helm_search_area).
#include "HelmWin.h"
#include "HelmCommon.h"
#include "MenuJson.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define IDC_SEARCH_EDIT 3001
#define IDC_SEARCH_NOTE 3002
#define IDC_SEARCH_LIST 3003
#define MAX_SEARCH_ROWS 256

static const wchar_t *SEARCH_CLASS = L"HelmSearchWindow";

static HWND    search_hwnd = NULL;
static HWND    search_edit = NULL;
static HWND    search_note = NULL;
static HWND    search_list = NULL;
static WNDPROC orig_edit_proc = NULL;
static bool    search_class_reg = false;
static bool    search_syncing = false;

static char    row_keys[MAX_SEARCH_ROWS][256];
static bool    row_is_hdr[MAX_SEARCH_ROWS];
static wchar_t row_title[MAX_SEARCH_ROWS][256];
static wchar_t row_sub[MAX_SEARCH_ROWS][256];
static int     row_count = 0;

static HelmWinTheme cur_theme;
static HBRUSH  bg_brush = NULL;
static HBRUSH  edit_brush = NULL;
static char   *last_json = NULL;
static size_t  last_json_len = 0;
static bool    last_dark_hint = false;

static void render_search_from_json(const char *json, size_t len);

static LRESULT CALLBACK search_edit_proc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (msg == WM_KEYDOWN) {
        if (wParam == VK_ESCAPE) { HelmWinPost("search", "close", ""); return 0; }
        if (wParam == VK_DOWN)   { HelmWinPost("search", "move", "down"); return 0; }
        if (wParam == VK_UP)     { HelmWinPost("search", "move", "up"); return 0; }
        if (wParam == VK_RETURN) { HelmWinPost("search", "enter", ""); return 0; }
    }
    return CallWindowProcW(orig_edit_proc, hwnd, msg, wParam, lParam);
}

static LRESULT CALLBACK search_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_ERASEBKGND: {
            HDC hdc = (HDC)wParam;
            RECT rc;
            GetClientRect(hwnd, &rc);
            int dpi = HelmWinDpiForHwnd(hwnd);
            HBRUSH b = CreateSolidBrush(cur_theme.bg);
            FillRect(hdc, &rc, b);
            DeleteObject(b);
            // Crisp hairline border + rounded search input frame.
            HPEN pen = CreatePen(PS_SOLID, 1, cur_theme.border);
            HGDIOBJ op = SelectObject(hdc, pen);
            HGDIOBJ ob = SelectObject(hdc, GetStockObject(NULL_BRUSH));
            Rectangle(hdc, rc.left, rc.top, rc.right, rc.bottom);
            SelectObject(hdc, ob);
            SelectObject(hdc, op);
            DeleteObject(pen);

            RECT in_rc = { HelmWinScale(16, dpi), HelmWinScale(14, dpi),
                           rc.right - HelmWinScale(16, dpi), HelmWinScale(52, dpi) };
            HelmWinFillRoundRect(hdc, in_rc, HelmWinScale(8, dpi), cur_theme.card, cur_theme.accent);
            return 1;
        }
        case WM_CTLCOLOREDIT: {
            HDC hdc = (HDC)wParam;
            SetTextColor(hdc, cur_theme.text);
            SetBkColor(hdc, cur_theme.card);
            return (LRESULT)(edit_brush ? edit_brush : GetStockObject(NULL_BRUSH));
        }
        case WM_CTLCOLORSTATIC:
        case WM_CTLCOLORLISTBOX: {
            HDC hdc = (HDC)wParam;
            SetTextColor(hdc, cur_theme.muted);
            SetBkColor(hdc, cur_theme.bg);
            return (LRESULT)(bg_brush ? bg_brush : GetStockObject(NULL_BRUSH));
        }
        case WM_MEASUREITEM: {
            MEASUREITEMSTRUCT *mis = (MEASUREITEMSTRUCT *)lParam;
            if (mis && mis->CtlID == IDC_SEARCH_LIST) {
                int dpi = HelmWinDpiForHwnd(hwnd);
                bool hdr = (mis->itemID < (UINT)row_count) && row_is_hdr[mis->itemID];
                mis->itemHeight = (UINT)HelmWinScale(hdr ? 26 : 44, dpi);
                return TRUE;
            }
            break;
        }
        case WM_DRAWITEM: {
            const DRAWITEMSTRUCT *dis = (const DRAWITEMSTRUCT *)lParam;
            if (dis && dis->CtlID == IDC_SEARCH_LIST && dis->itemID < (UINT)row_count) {
                HDC hdc = dis->hDC;
                RECT rc = dis->rcItem;
                int dpi = HelmWinDpiForHwnd(hwnd);
                int idx = (int)dis->itemID;

                HBRUSH bgb = CreateSolidBrush(cur_theme.bg);
                FillRect(hdc, &rc, bgb);
                DeleteObject(bgb);

                if (row_is_hdr[idx]) {
                    RECT tr = rc;
                    tr.left += HelmWinScale(10, dpi);
                    tr.top += HelmWinScale(6, dpi);
                    HGDIOBJ of = SelectObject(hdc, HelmWinUiFontDpi(3, dpi));
                    SetBkMode(hdc, TRANSPARENT);
                    SetTextColor(hdc, cur_theme.muted);
                    DrawTextW(hdc, row_title[idx], -1, &tr, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
                    SelectObject(hdc, of);
                } else {
                    bool sel = (dis->itemState & ODS_SELECTED) != 0;
                    RECT pill = rc;
                    InflateRect(&pill, -HelmWinScale(4, dpi), -HelmWinScale(2, dpi));
                    if (sel) {
                        HelmWinFillRoundRect(hdc, pill, HelmWinScale(6, dpi), cur_theme.sel_bg, cur_theme.sel_bg);
                        // Win11 Fluent left accent pill indicator
                        RECT bar = { pill.left + HelmWinScale(3, dpi), pill.top + HelmWinScale(8, dpi),
                                     pill.left + HelmWinScale(6, dpi), pill.bottom - HelmWinScale(8, dpi) };
                        HBRUSH ab = CreateSolidBrush(cur_theme.accent);
                        FillRect(hdc, &bar, ab);
                        DeleteObject(ab);
                    }
                    RECT tr = pill;
                    tr.left += HelmWinScale(14, dpi);
                    tr.right -= HelmWinScale(12, dpi);
                    SetBkMode(hdc, TRANSPARENT);
                    HGDIOBJ of = SelectObject(hdc, HelmWinUiFontDpi(sel ? 1 : 0, dpi));
                    SetTextColor(hdc, cur_theme.text);
                    if (row_sub[idx][0]) {
                        RECT top = tr; top.bottom = top.top + (tr.bottom - tr.top) * 56 / 100;
                        RECT bot = tr; bot.top = top.bottom - HelmWinScale(2, dpi);
                        DrawTextW(hdc, row_title[idx], -1, &top, DT_LEFT | DT_BOTTOM | DT_SINGLELINE | DT_END_ELLIPSIS);
                        SelectObject(hdc, HelmWinUiFontDpi(3, dpi));
                        SetTextColor(hdc, cur_theme.muted);
                        DrawTextW(hdc, row_sub[idx], -1, &bot, DT_LEFT | DT_TOP | DT_SINGLELINE | DT_END_ELLIPSIS);
                    } else {
                        DrawTextW(hdc, row_title[idx], -1, &tr, DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS);
                    }
                    SelectObject(hdc, of);
                }
                return TRUE;
            }
            break;
        }
        case WM_DPICHANGED: {
            if (last_json) render_search_from_json(last_json, last_json_len);
            return 0;
        }
        case WM_COMMAND: {
            WORD id = LOWORD(wParam);
            WORD code = HIWORD(wParam);
            if (id == IDC_SEARCH_EDIT && code == EN_CHANGE && !search_syncing) {
                wchar_t wbuf[512] = L"";
                GetWindowTextW(search_edit, wbuf, 512);
                char utf8[1024] = "";
                HelmWinWideToUtf8(wbuf, utf8, sizeof(utf8));
                HelmWinPost("search", "typed", utf8);
            } else if (id == IDC_SEARCH_LIST && (code == LBN_DBLCLK || code == LBN_SELCHANGE)) {
                int sel = (int)SendMessageW(search_list, LB_GETCURSEL, 0, 0);
                if (sel >= 0 && sel < row_count && row_keys[sel][0]) {
                    if (code == LBN_DBLCLK) HelmWinPost("search", "press", row_keys[sel]);
                    else HelmWinPost("search", "over", row_keys[sel]);
                }
            }
            return 0;
        }
        case WM_KEYDOWN:
            if (wParam == VK_ESCAPE) { HelmWinPost("search", "close", ""); return 0; }
            if (wParam == VK_DOWN)   { HelmWinPost("search", "move", "down"); return 0; }
            if (wParam == VK_UP)     { HelmWinPost("search", "move", "up"); return 0; }
            if (wParam == VK_RETURN) { HelmWinPost("search", "enter", ""); return 0; }
            break;
        case WM_CLOSE:
            HelmWinPost("search", "close", "");
            return 0;
        case WM_DESTROY:
            search_hwnd = NULL;
            if (bg_brush) { DeleteObject(bg_brush); bg_brush = NULL; }
            if (edit_brush) { DeleteObject(edit_brush); edit_brush = NULL; }
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

static void ensure_search_window(int x, int y, int w, int h) {
    if (search_hwnd && IsWindow(search_hwnd)) return;
    HINSTANCE inst = GetModuleHandleW(NULL);
    if (!search_class_reg) {
        WNDCLASSEXW wc;
        memset(&wc, 0, sizeof(wc));
        wc.cbSize = sizeof(wc);
        wc.style = CS_HREDRAW | CS_VREDRAW;
        wc.lpfnWndProc = search_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.lpszClassName = SEARCH_CLASS;
        RegisterClassExW(&wc);
        search_class_reg = true;
    }
    if (w < 300) w = 640;
    if (h < 120) h = 420;
    search_hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        SEARCH_CLASS, L"Quick Search",
        WS_POPUP,
        x, y, w, h, NULL, NULL, inst, NULL);
    if (!search_hwnd) return;
    HelmWinStyleWindow(search_hwnd, HelmWinIsDarkMode(), false, true);
    HelmWinSetAccessibleName(search_hwnd, L"Quick Search");

    search_edit = CreateWindowExW(
        0, L"EDIT", L"",
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | ES_AUTOHSCROLL,
        26, 22, w - 52, 24, search_hwnd, (HMENU)(UINT_PTR)IDC_SEARCH_EDIT, inst, NULL);
    search_note = CreateWindowExW(
        0, L"STATIC", L"",
        WS_CHILD | WS_VISIBLE | SS_LEFT,
        20, 62, w - 40, 20, search_hwnd, (HMENU)(UINT_PTR)IDC_SEARCH_NOTE, inst, NULL);
    search_list = CreateWindowExW(
        0, L"LISTBOX", L"",
        WS_CHILD | WS_VISIBLE | WS_VSCROLL | WS_TABSTOP | LBS_NOTIFY | LBS_OWNERDRAWVARIABLE | LBS_HASSTRINGS | LBS_NOINTEGRALHEIGHT,
        12, 86, w - 24, h - 98, search_hwnd, (HMENU)(UINT_PTR)IDC_SEARCH_LIST, inst, NULL);

    HelmWinSetAccessibleName(search_edit, L"Search tabs, chats, and actions");
    HelmWinSetAccessibleName(search_list, L"Search results");
    SendMessageW(search_edit, 0x1501 /* EM_SETCUEBANNER */, TRUE, (LPARAM)L"Search tabs, chats, and actions...");
    orig_edit_proc = (WNDPROC)(void *)SetWindowLongPtrW(search_edit, GWLP_WNDPROC, (LONG_PTR)(void *)search_edit_proc);
}

static void render_search_from_json(const char *json, size_t len) {
    if (!json || len == 0) return;

    bool is_open = true;
    HelmParseJsonBool(json, len, "open", &is_open);
    if (!is_open) {
        if (search_hwnd && IsWindow(search_hwnd)) ShowWindow(search_hwnd, SW_HIDE);
        return;
    }

    bool dark = last_dark_hint;
    HelmParseJsonBool(json, len, "dark", &dark);
    last_dark_hint = dark;
    HelmWinGetTheme(&cur_theme, false);
    if (bg_brush) DeleteObject(bg_brush);
    if (edit_brush) DeleteObject(edit_brush);
    bg_brush = CreateSolidBrush(cur_theme.bg);
    edit_brush = CreateSolidBrush(cur_theme.card);

    int x = (int)HelmParseJsonNumber(json, len, "x", 200);
    int y = (int)HelmParseJsonNumber(json, len, "y", 120);
    int w = (int)HelmParseJsonNumber(json, len, "w", 640);
    int h = (int)HelmParseJsonNumber(json, len, "h", 420);
    if (w < 300 || w > 2400) w = 640;
    if (h < 160 || h > 1600) h = 420;
    ensure_search_window(x, y, w, h);
    if (!search_hwnd) return;

    int dpi = HelmWinDpiForHwnd(search_hwnd);
    int sw = HelmWinScale(w, dpi);
    int sh = HelmWinScale(h, dpi);
    if (sw < HelmWinScale(360, dpi)) sw = HelmWinScale(640, dpi);
    if (sh < HelmWinScale(160, dpi)) sh = HelmWinScale(420, dpi);

    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    int work_w = work.right - work.left, work_h = work.bottom - work.top;
    if (sw > work_w - 16 && work_w > 320) sw = work_w - 16;
    if (sh > work_h - 16 && work_h > 200) sh = work_h - 16;
    if (x + sw > work.right) x = work.right - sw;
    if (y + sh > work.bottom) y = work.bottom - sh;
    if (x < work.left) x = work.left;
    if (y < work.top) y = work.top;

    HelmWinStyleWindow(search_hwnd, cur_theme.dark, false, true);
    SetWindowPos(search_hwnd, HWND_TOPMOST, x, y, sw, sh, SWP_NOACTIVATE | SWP_FRAMECHANGED);

    SendMessageW(search_edit, WM_SETFONT, (WPARAM)HelmWinUiFontDpi(0, dpi), TRUE);
    SendMessageW(search_note, WM_SETFONT, (WPARAM)HelmWinUiFontDpi(3, dpi), TRUE);
    SendMessageW(search_list, WM_SETFONT, (WPARAM)HelmWinUiFontDpi(0, dpi), TRUE);

    MoveWindow(search_edit, HelmWinScale(26, dpi), HelmWinScale(22, dpi), sw - HelmWinScale(52, dpi), HelmWinScale(24, dpi), TRUE);
    MoveWindow(search_note, HelmWinScale(20, dpi), HelmWinScale(60, dpi), sw - HelmWinScale(40, dpi), HelmWinScale(18, dpi), TRUE);
    MoveWindow(search_list, HelmWinScale(12, dpi), HelmWinScale(82, dpi), sw - HelmWinScale(24, dpi), sh - HelmWinScale(94, dpi), TRUE);

    char selected[256] = "", note[256] = "";
    HelmParseJsonString(json, len, "at", selected, sizeof(selected));
    HelmParseJsonString(json, len, "note", note, sizeof(note));

    wchar_t wnote[256];
    HelmWinUtf8ToWide(note[0] ? note : "Use Up/Down to navigate, Enter to open, Esc to close",
                      strlen(note[0] ? note : "Use Up/Down to navigate, Enter to open, Esc to close"), wnote, 256);
    SetWindowTextW(search_note, wnote);

    SendMessageW(search_list, LB_RESETCONTENT, 0, 0);
    row_count = 0;
    int sel_index = -1;

    const char *gs = NULL; size_t gl = 0;
    if (HelmParseJsonSlice(json, len, "sections", &gs, &gl) && gl >= 2 && *gs == '[') {
        const char *gcur = gs + 1, *gend = gs + gl, *ge = NULL; size_t gel = 0;
        while (HelmJsonNextArrayElem(&gcur, gend, &ge, &gel) && row_count < MAX_SEARCH_ROWS) {
            char gtitle[128] = "";
            HelmParseJsonString(ge, gel, "title", gtitle, sizeof(gtitle));
            if (gtitle[0] && row_count < MAX_SEARCH_ROWS) {
                int idx = row_count++;
                row_keys[idx][0] = '\0';
                row_is_hdr[idx] = true;
                HelmWinUtf8ToWide(gtitle, strlen(gtitle), row_title[idx], 256);
                row_sub[idx][0] = L'\0';
                SendMessageW(search_list, LB_ADDSTRING, 0, (LPARAM)row_title[idx]);
            }
            const char *rs = NULL; size_t rl = 0;
            if (HelmParseJsonSlice(ge, gel, "rows", &rs, &rl) && rl >= 2 && *rs == '[') {
                const char *rcur = rs + 1, *rend = rs + rl, *re = NULL; size_t rel = 0;
                while (HelmJsonNextArrayElem(&rcur, rend, &re, &rel) && row_count < MAX_SEARCH_ROWS) {
                    char key[256] = "", title[256] = "", sub[256] = "";
                    HelmParseJsonString(re, rel, "key", key, sizeof(key));
                    HelmParseJsonString(re, rel, "title", title, sizeof(title));
                    HelmParseJsonString(re, rel, "detail", sub, sizeof(sub));
                    int idx = row_count++;
                    snprintf(row_keys[idx], sizeof(row_keys[idx]), "%s", key);
                    row_is_hdr[idx] = false;
                    HelmWinUtf8ToWide(title, strlen(title), row_title[idx], 256);
                    HelmWinUtf8ToWide(sub, strlen(sub), row_sub[idx], 256);
                    SendMessageW(search_list, LB_ADDSTRING, 0, (LPARAM)row_title[idx]);
                    if (selected[0] && strcmp(key, selected) == 0) sel_index = idx;
                }
            }
        }
    }
    if (sel_index >= 0) SendMessageW(search_list, LB_SETCURSEL, (WPARAM)sel_index, 0);

    bool was_vis = IsWindowVisible(search_hwnd) ? true : false;
    if (!was_vis) {
        search_syncing = true;
        SetWindowTextW(search_edit, L"");
        search_syncing = false;
    }
    ShowWindow(search_hwnd, SW_SHOW);
    if (!was_vis) {
        SetForegroundWindow(search_hwnd);
        SetFocus(search_edit);
    }
    RedrawWindow(search_hwnd, NULL, NULL, RDW_ERASE | RDW_FRAME | RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
}

typedef struct SearchArg { char *json; size_t len; } SearchArg;

static void render_search_ui(void *raw) {
    SearchArg *a = (SearchArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        free(last_json); last_json = NULL; last_json_len = 0;
        if (search_hwnd && IsWindow(search_hwnd)) ShowWindow(search_hwnd, SW_HIDE);
        free(a->json); free(a);
        return;
    }
    free(last_json);
    last_json = a->json;
    last_json_len = a->len;
    free(a);
    render_search_from_json(last_json, last_json_len);
}

void HelmWinSearchRefreshTheme(void) {
    if (search_hwnd && IsWindow(search_hwnd) && IsWindowVisible(search_hwnd) && last_json) {
        render_search_from_json(last_json, last_json_len);
    }
}

void helm_search_show(const uint8_t *json, size_t length) {
    if (length > 4u * 1024u * 1024u) return;
    SearchArg *a = (SearchArg *)malloc(sizeof(SearchArg));
    if (!a) return;
    a->json = (char *)malloc(length + 1);
    if (!a->json) { free(a); return; }
    if (length > 0 && json) memcpy(a->json, json, length);
    a->json[length] = '\0';
    a->len = length;
    HelmWinUiDispatch(render_search_ui, a);
}

int64_t helm_search_area(const uint8_t *app, size_t app_len, uint8_t *out, size_t room) {
    (void)app; (void)app_len;
    RECT work;
    HelmWinPrimaryMonitorWork(NULL, &work);
    HWND fg = GetForegroundWindow();
    if (fg && IsWindow(fg)) {
        HMONITOR mon = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);
        MONITORINFO mi;
        memset(&mi, 0, sizeof(mi));
        mi.cbSize = sizeof(mi);
        if (mon && GetMonitorInfoW(mon, &mi)) work = mi.rcWork;
    }
    char json[256];
    int n = snprintf(json, sizeof(json), "{\"x\":%ld,\"y\":%ld,\"w\":%ld,\"h\":%ld}",
                     (long)work.left, (long)work.top,
                     (long)(work.right - work.left), (long)(work.bottom - work.top));
    return HelmGiveBytes(json, n > 0 ? (size_t)n : 0, out, room);
}
