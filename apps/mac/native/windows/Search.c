// Native Win32 Quick Search overlay (`HelmSearchWindow`), mirroring apps/mac/native/Search.m.
// Topmost borderless popup with search EDIT box, keyboard navigation (Up/Down/Enter/Escape),
// Win32 LISTBOX of sections & rows, and real monitor work-area placement (helm_search_area).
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
static int     row_count = 0;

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
        wc.lpfnWndProc = search_wndproc;
        wc.hInstance = inst;
        wc.hCursor = LoadCursorW(NULL, IDC_ARROW);
        wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
        wc.lpszClassName = SEARCH_CLASS;
        RegisterClassExW(&wc);
        search_class_reg = true;
    }
    if (w < 300) w = 640;
    if (h < 200) h = 480;
    search_hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        SEARCH_CLASS, L"Helm Search",
        WS_POPUP | WS_BORDER,
        x, y, w, h, NULL, NULL, inst, NULL);
    if (!search_hwnd) return;

    search_edit = CreateWindowExW(
        WS_EX_CLIENTEDGE, L"EDIT", L"",
        WS_CHILD | WS_VISIBLE | ES_AUTOHSCROLL,
        12, 12, w - 24, 30, search_hwnd, (HMENU)(UINT_PTR)IDC_SEARCH_EDIT, inst, NULL);
    SendMessageW(search_edit, WM_SETFONT, (WPARAM)HelmWinUiFont(0), TRUE);
    orig_edit_proc = (WNDPROC)(void *)SetWindowLongPtrW(search_edit, GWLP_WNDPROC, (LONG_PTR)(void *)search_edit_proc);

    search_note = CreateWindowExW(
        0, L"STATIC", L"",
        WS_CHILD | SS_LEFT,
        14, 46, w - 28, 20, search_hwnd, (HMENU)(UINT_PTR)IDC_SEARCH_NOTE, inst, NULL);
    SendMessageW(search_note, WM_SETFONT, (WPARAM)HelmWinUiFont(0), TRUE);

    search_list = CreateWindowExW(
        0, L"LISTBOX", L"",
        WS_CHILD | WS_VISIBLE | WS_VSCROLL | LBS_NOTIFY | LBS_NOINTEGRALHEIGHT,
        12, 50, w - 24, h - 62, search_hwnd, (HMENU)(UINT_PTR)IDC_SEARCH_LIST, inst, NULL);
    SendMessageW(search_list, WM_SETFONT, (WPARAM)HelmWinUiFont(0), TRUE);
}

typedef struct SearchArg {
    char  *buf;
    size_t len;
} SearchArg;

static void render_search_ui(void *raw) {
    SearchArg *a = (SearchArg *)raw;
    if (!a) return;

    bool open = false;
    HelmParseJsonBool(a->buf, a->len, "open", &open);
    if (!open) {
        if (search_hwnd && IsWindow(search_hwnd)) {
            ShowWindow(search_hwnd, SW_HIDE);
            search_syncing = true;
            SetWindowTextW(search_edit, L"");
            search_syncing = false;
        }
        free(a->buf);
        free(a);
        return;
    }

    int x = (int)HelmParseJsonNumber(a->buf, a->len, "x", 200);
    int y = (int)HelmParseJsonNumber(a->buf, a->len, "y", 96);
    int w = (int)HelmParseJsonNumber(a->buf, a->len, "w", 640);
    int h = (int)HelmParseJsonNumber(a->buf, a->len, "h", 480);
    bool dark = true;
    HelmParseJsonBool(a->buf, a->len, "dark", &dark);
    char active_key[256] = "", note[256] = "";
    HelmParseJsonString(a->buf, a->len, "at", active_key, sizeof(active_key));
    HelmParseJsonString(a->buf, a->len, "note", note, sizeof(note));

    ensure_search_window(x, y, w, h);
    if (!search_hwnd) { free(a->buf); free(a); return; }

    HelmWinStyleWindow(search_hwnd, dark, false, true);
    SetWindowPos(search_hwnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE);

    if (note[0]) {
        wchar_t wn[256];
        HelmWinUtf8ToWide(note, strlen(note), wn, 256);
        SetWindowTextW(search_note, wn);
        ShowWindow(search_note, SW_SHOW);
        MoveWindow(search_list, 12, 72, w - 24, h - 84, TRUE);
    } else {
        ShowWindow(search_note, SW_HIDE);
        MoveWindow(search_list, 12, 50, w - 24, h - 62, TRUE);
    }

    SendMessageW(search_list, LB_RESETCONTENT, 0, 0);
    row_count = 0;
    int active_idx = -1;

    const char *secs_s = NULL;
    size_t secs_l = 0;
    if (HelmParseJsonSlice(a->buf, a->len, "sections", &secs_s, &secs_l) && secs_l >= 2 && *secs_s == '[') {
        const char *scur = secs_s + 1, *send = secs_s + secs_l;
        const char *sec_s = NULL;
        size_t sec_l = 0;
        while (HelmJsonNextArrayElem(&scur, send, &sec_s, &sec_l) && row_count < MAX_SEARCH_ROWS) {
            char stitle[128] = "";
            HelmParseJsonString(sec_s, sec_l, "title", stitle, sizeof(stitle));
            if (stitle[0] && row_count < MAX_SEARCH_ROWS) {
                char hdr[160];
                snprintf(hdr, sizeof(hdr), "-- %s --", stitle);
                wchar_t wh[160];
                HelmWinUtf8ToWide(hdr, strlen(hdr), wh, 160);
                row_keys[row_count][0] = '\0';
                SendMessageW(search_list, LB_ADDSTRING, 0, (LPARAM)wh);
                row_count++;
            }
            const char *rows_s = NULL;
            size_t rows_l = 0;
            if (HelmParseJsonSlice(sec_s, sec_l, "rows", &rows_s, &rows_l) && rows_l >= 2 && *rows_s == '[') {
                const char *rcur = rows_s + 1, *rend = rows_s + rows_l;
                const char *r_s = NULL;
                size_t r_l = 0;
                while (HelmJsonNextArrayElem(&rcur, rend, &r_s, &r_l) && row_count < MAX_SEARCH_ROWS) {
                    char rkey[256] = "", rtitle[256] = "", rdetail[256] = "";
                    HelmParseJsonString(r_s, r_l, "key", rkey, sizeof(rkey));
                    HelmParseJsonString(r_s, r_l, "title", rtitle, sizeof(rtitle));
                    HelmParseJsonString(r_s, r_l, "detail", rdetail, sizeof(rdetail));

                    char line[560];
                    if (rdetail[0]) snprintf(line, sizeof(line), "  %s  —  %s", rtitle, rdetail);
                    else snprintf(line, sizeof(line), "  %s", rtitle);
                    wchar_t wl[560];
                    HelmWinUtf8ToWide(line, strlen(line), wl, 560);

                    snprintf(row_keys[row_count], sizeof(row_keys[row_count]), "%s", rkey);
                    SendMessageW(search_list, LB_ADDSTRING, 0, (LPARAM)wl);
                    if (active_key[0] && strcmp(active_key, rkey) == 0) active_idx = row_count;
                    row_count++;
                }
            }
        }
    }
    if (active_idx >= 0) {
        SendMessageW(search_list, LB_SETCURSEL, (WPARAM)active_idx, 0);
    }

    if (!IsWindowVisible(search_hwnd)) {
        ShowWindow(search_hwnd, SW_SHOW);
        SetForegroundWindow(search_hwnd);
        SetFocus(search_edit);
    }

    free(a->buf);
    free(a);
}

void helm_search_show(const uint8_t *json, size_t len) {
    SearchArg *a = (SearchArg *)malloc(sizeof(SearchArg));
    if (!a) return;
    a->buf = (char *)malloc(len + 1);
    if (!a->buf) { free(a); return; }
    if (len) memcpy(a->buf, json, len);
    a->buf[len] = '\0';
    a->len = len;
    HelmWinUiDispatch(render_search_ui, a);
}

int64_t helm_search_area(const uint8_t *frame, size_t len, uint8_t *out, size_t room) {
    HMONITOR mon = NULL;
    if (frame && len > 2) {
        RECT r;
        r.left = (LONG)HelmParseJsonNumber((const char *)frame, len, "x", 0);
        r.top = (LONG)HelmParseJsonNumber((const char *)frame, len, "y", 0);
        r.right = r.left + (LONG)HelmParseJsonNumber((const char *)frame, len, "w", 0);
        r.bottom = r.top + (LONG)HelmParseJsonNumber((const char *)frame, len, "h", 0);
        if (r.right > r.left && r.bottom > r.top) {
            mon = MonitorFromRect(&r, MONITOR_DEFAULTTONEAREST);
        }
    }
    if (!mon) {
        POINT pt;
        if (!GetCursorPos(&pt)) { pt.x = 0; pt.y = 0; }
        mon = MonitorFromPoint(pt, MONITOR_DEFAULTTOPRIMARY);
    }
    RECT work;
    MONITORINFO mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    if (mon && GetMonitorInfoW(mon, &mi)) {
        work = mi.rcWork;
    } else {
        HelmWinPrimaryMonitorWork(NULL, &work);
    }
    char buf[160];
    int n = snprintf(buf, sizeof(buf), "{\"x\":%ld,\"y\":%ld,\"w\":%ld,\"h\":%ld}",
                     (long)work.left, (long)work.top,
                     (long)(work.right - work.left), (long)(work.bottom - work.top));
    return HelmGiveBytes(buf, n > 0 ? (size_t)n : 0, out, room);
}
