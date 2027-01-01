// Windows system tray icon (Shell_NotifyIconW) + Win32 popup menu (CreatePopupMenu / TrackPopupMenuEx).
// Uses a hidden top-level window ("HelmTrayWindow") so WM_QUERYENDSESSION, TaskbarCreated, and programmatic Win32
// inspection (FindWindowW + GetMenu + GetSubMenu + GetMenuStringW + WM_COMMAND) all work natively.
#include "HelmWin.h"
#include "MenuJson.h"

#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define WM_MENU_BASE       1000u
#ifndef NIN_BALLOONUSERCLICK
#define NIN_BALLOONUSERCLICK (WM_USER + 5)
#endif
#ifndef NIIF_RESPECT_QUIET_TIME
#define NIIF_RESPECT_QUIET_TIME 0x00000080
#endif

static const wchar_t *TRAY_CLASS = L"HelmTrayWindow";

static SRWLOCK      tray_mu = SRWLOCK_INIT;
static HWND         tray_hwnd = NULL;
static HICON        tray_icon = NULL;
static bool         tray_icon_owned = false;
static bool         tray_added = false;
static HMENU        tray_menubar = NULL;
static HMENU        tray_popup = NULL;
static UINT         wm_taskbar_created = 0;

static HelmMenuItem items[HELM_MAX_MENU_ITEMS];
static int          item_count = 0;
static char         tray_title[128] = "";
static char         tray_tip[256] = "Helm";
static bool         dirty_menu = false;
static bool         dirty_title = false;

// --- Programmatic 16x16 tray icon (no .rc resource compiler needed) -----------------------------------------------------

static HICON create_helm_icon(void) {
    // Prefer the multi-resolution Helm icon embedded into helm.exe (resource ID 1).
    HICON embedded = (HICON)LoadImageW(
        GetModuleHandleW(NULL), MAKEINTRESOURCEW(1), IMAGE_ICON,
        GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_DEFAULTCOLOR);
    if (embedded) {
        tray_icon_owned = true;
        return embedded;
    }
    const int W = 16, H = 16;
    BITMAPV5HEADER bi;
    memset(&bi, 0, sizeof(bi));
    bi.bV5Size = sizeof(bi);
    bi.bV5Width = W;
    bi.bV5Height = -H; // top-down
    bi.bV5Planes = 1;
    bi.bV5BitCount = 32;
    bi.bV5Compression = BI_BITFIELDS;
    bi.bV5RedMask   = 0x00FF0000;
    bi.bV5GreenMask = 0x0000FF00;
    bi.bV5BlueMask  = 0x000000FF;
    bi.bV5AlphaMask = 0xFF000000;

    void *bits = NULL;
    HDC hdc = GetDC(NULL);
    HBITMAP color_bmp = hdc ? CreateDIBSection(hdc, (const BITMAPINFO *)&bi, DIB_RGB_COLORS, &bits, NULL, 0) : NULL;
    if (hdc) ReleaseDC(NULL, hdc);
    if (!color_bmp || !bits) {
        if (color_bmp) DeleteObject(color_bmp);
        return LoadIconW(NULL, IDI_APPLICATION);
    }

    uint32_t *px = (uint32_t *)bits;
    const uint32_t bg = 0xFF1F242D; // dark slate tile
    const uint32_t fg = 0xFFFFFFFF; // white "H"
    for (int y = 0; y < H; y++) {
        for (int x = 0; x < W; x++) {
            bool corner = (x == 0 || x == W - 1) && (y == 0 || y == H - 1);
            if (corner) {
                px[y * W + x] = 0x00000000;
                continue;
            }
            bool left_bar = (x >= 3 && x <= 5 && y >= 3 && y <= 12);
            bool right_bar = (x >= 10 && x <= 12 && y >= 3 && y <= 12);
            bool cross = (x >= 5 && x <= 10 && y >= 7 && y <= 8);
            px[y * W + x] = (left_bar || right_bar || cross) ? fg : bg;
        }
    }

    HBITMAP mask_bmp = CreateBitmap(W, H, 1, 1, NULL);
    if (!mask_bmp) {
        DeleteObject(color_bmp);
        return LoadIconW(NULL, IDI_APPLICATION);
    }
    ICONINFO ii;
    memset(&ii, 0, sizeof(ii));
    ii.fIcon = TRUE;
    ii.hbmMask = mask_bmp;
    ii.hbmColor = color_bmp;
    HICON icon = CreateIconIndirect(&ii);
    DeleteObject(color_bmp);
    DeleteObject(mask_bmp);
    if (icon) {
        tray_icon_owned = true;
        return icon;
    }
    return LoadIconW(NULL, IDI_APPLICATION);
}

// --- Shell_NotifyIconW helpers ------------------------------------------------------------------------------------------

static void fill_nid(NOTIFYICONDATAW *nid, const char *tip_utf8) {
    memset(nid, 0, sizeof(*nid));
    nid->cbSize = sizeof(*nid);
    nid->hWnd = tray_hwnd;
    nid->uID = 1;
    nid->uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    nid->uCallbackMessage = WM_APP_TRAY;
    nid->hIcon = tray_icon;
    const char *t = (tip_utf8 && tip_utf8[0]) ? tip_utf8 : "Helm";
    HelmWinUtf8ToWide(t, strlen(t), nid->szTip, sizeof(nid->szTip) / sizeof(nid->szTip[0]));
}

static void add_tray_icon(void) {
    if (!tray_hwnd) return;
    char tip[256];
    AcquireSRWLockShared(&tray_mu);
    snprintf(tip, sizeof(tip), "%s", tray_tip);
    ReleaseSRWLockShared(&tray_mu);

    NOTIFYICONDATAW nid;
    fill_nid(&nid, tip);
    if (Shell_NotifyIconW(NIM_ADD, &nid)) {
        tray_added = true;
    } else {
        tray_added = false;
        fprintf(stderr, "[helm-win] Shell_NotifyIconW(NIM_ADD) returned FALSE (error=%lu; no taskbar shell?)\n",
                (unsigned long)GetLastError());
        fflush(stderr);
    }
}

// Escape '&' -> '&&' for Win32 menu labels so '&' renders literally rather than as a mnemonic underline.
static void escape_menu_label(const wchar_t *src, wchar_t *dst, size_t cap) {
    size_t j = 0;
    for (size_t i = 0; src[i] != L'\0' && j + 1 < cap; i++) {
        if (src[i] == L'&') {
            if (j + 2 < cap) {
                dst[j++] = L'&';
                dst[j++] = L'&';
            }
        } else {
            dst[j++] = src[i];
        }
    }
    dst[j] = L'\0';
}

static void rebuild_menu_ui(void) {
    if (!tray_hwnd) return;
    HelmMenuItem copy[HELM_MAX_MENU_ITEMS];
    int n = 0;
    AcquireSRWLockShared(&tray_mu);
    n = item_count;
    if (n < 0) n = 0;
    if (n > HELM_MAX_MENU_ITEMS) n = HELM_MAX_MENU_ITEMS;
    if (n > 0) memcpy(copy, items, (size_t)n * sizeof(HelmMenuItem));
    ReleaseSRWLockShared(&tray_mu);

    HMENU bar = CreateMenu();
    HMENU popup = CreatePopupMenu();
    if (!bar || !popup) {
        if (popup) DestroyMenu(popup);
        if (bar) DestroyMenu(bar);
        return;
    }

    for (int i = 0; i < n; i++) {
        if (copy[i].label[0] == '\0') {
            AppendMenuW(popup, MF_SEPARATOR, 0, NULL);
            continue;
        }
        wchar_t wraw[256];
        wchar_t wlabel[512];
        HelmWinUtf8ToWide(copy[i].label, strlen(copy[i].label), wraw, 256);
        escape_menu_label(wraw, wlabel, 512);
        if (copy[i].to[0] == '\0' || copy[i].id[0] == '\0') {
            AppendMenuW(popup, MF_STRING | MF_GRAYED | MF_DISABLED, 0, wlabel);
        } else {
            UINT flags = MF_STRING | (copy[i].on ? MF_CHECKED : MF_UNCHECKED);
            AppendMenuW(popup, flags, (UINT_PTR)(WM_MENU_BASE + (UINT)i), wlabel);
        }
    }

    AppendMenuW(bar, MF_POPUP, (UINT_PTR)popup, L"Helm");
    HMENU old_bar = tray_menubar;
    SetMenu(tray_hwnd, bar);
    tray_menubar = bar;
    tray_popup = popup;
    if (old_bar) DestroyMenu(old_bar);
}

static void apply_title_ui(void) {
    if (!tray_hwnd) return;
    char tip[256];
    AcquireSRWLockShared(&tray_mu);
    snprintf(tip, sizeof(tip), "%s", tray_tip);
    ReleaseSRWLockShared(&tray_mu);

    wchar_t wtip[256];
    HelmWinUtf8ToWide(tip, strlen(tip), wtip, 256);
    SetWindowTextW(tray_hwnd, wtip[0] ? wtip : L"Helm");

    if (tray_added) {
        NOTIFYICONDATAW nid;
        fill_nid(&nid, tip);
        Shell_NotifyIconW(NIM_MODIFY, &nid);
    }
}

static void dispatch_menu_cmd(UINT cmd) {
    if (cmd < WM_MENU_BASE) return;
    int idx = (int)(cmd - WM_MENU_BASE);
    char to[64] = "", id[128] = "";
    AcquireSRWLockShared(&tray_mu);
    if (idx >= 0 && idx < item_count && items[idx].to[0] && items[idx].id[0]) {
        snprintf(to, sizeof(to), "%s", items[idx].to);
        snprintf(id, sizeof(id), "%s", items[idx].id);
    }
    ReleaseSRWLockShared(&tray_mu);
    if (to[0] && id[0]) {
        HelmWinPost(to, "menu", id);
    }
}

static void show_popup_menu(HWND hwnd) {
    if (!tray_popup) return;
    POINT pt;
    if (!GetCursorPos(&pt)) { pt.x = 0; pt.y = 0; }
    SetForegroundWindow(hwnd);
    UINT cmd = (UINT)TrackPopupMenuEx(
        tray_popup,
        TPM_RIGHTALIGN | TPM_BOTTOMALIGN | TPM_RETURNCMD | TPM_NONOTIFY,
        pt.x, pt.y, hwnd, NULL);
    PostMessageW(hwnd, WM_NULL, 0, 0);
    if (cmd >= WM_MENU_BASE) {
        dispatch_menu_cmd(cmd);
    }
}

static LRESULT CALLBACK tray_wndproc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    if (wm_taskbar_created != 0 && msg == wm_taskbar_created) {
        add_tray_icon();
        return 0;
    }
    switch (msg) {
        case WM_APP_TRAY:
            if (lParam == WM_RBUTTONUP || lParam == WM_CONTEXTMENU) {
                HelmWinPost("tray", "open", "");
                show_popup_menu(hwnd);
            } else if (lParam == WM_LBUTTONUP || lParam == WM_LBUTTONDBLCLK) {
                HelmWinPost("ardia", "menu", "open");
            } else if (lParam == NIN_BALLOONUSERCLICK) {
                HelmWinNoticesOnBalloonClick();
            }
            return 0;

        case WM_APP_NOTICE_SHOW:
            HelmWinNoticesPumpUi();
            return 0;

        case WM_APP_NOTICE_CLICK:
            HelmWinNoticesOnBalloonClick();
            return 0;

        case WM_APP_UI_DISPATCH:
            HelmWinUiHandleDispatch(lParam);
            return 0;

        case WM_APP_HOTKEY_REQ:
            HelmWinHotkeysHandleReq(lParam);
            return 0;

        case WM_HOTKEY:
            HelmWinHotkeysOnWmHotkey(wParam);
            return 0;

        case WM_COPYDATA:
            return HelmWinLinksHandleCopyData(wParam, (const COPYDATASTRUCT *)lParam) ? TRUE : FALSE;

        case WM_POWERBROADCAST:
            return HelmWinPowerOnBroadcast(wParam, lParam);

        case WM_APP_UPDATE_TRAY: {
            bool do_menu = false, do_title = false;
            AcquireSRWLockExclusive(&tray_mu);
            if (dirty_menu) { do_menu = true; dirty_menu = false; }
            if (dirty_title) { do_title = true; dirty_title = false; }
            ReleaseSRWLockExclusive(&tray_mu);
            if (do_menu) rebuild_menu_ui();
            if (do_title) apply_title_ui();
            return 0;
        }

        case WM_COMMAND:
            // In release builds, tray menu clicks are dispatched synchronously via TrackPopupMenuEx(TPM_RETURNCMD);
            // external WM_COMMAND is only accepted in non-released test builds.
            if (!HelmWinIsReleased()) dispatch_menu_cmd((UINT)LOWORD(wParam));
            return 0;

        case WM_APP_EXIT:
            PostQuitMessage(0);
            return 0;

        case WM_QUERYENDSESSION:
            return TRUE;

        case WM_ENDSESSION:
            if (wParam) {
                helm_ends();
                HelmWinPost("app", "ending", "");
            }
            return 0;

        case WM_CLOSE:
            helm_ends();
            HelmWinPost("app", "ending", "");
            return 0;

        default:
            return DefWindowProcW(hwnd, msg, wParam, lParam);
    }
}

// --- Lifecycle & thread-safe entrypoints from Blood's core thread -------------------------------------------------------

void HelmWinTrayStart(void) {
    HINSTANCE inst = GetModuleHandleW(NULL);
    wm_taskbar_created = RegisterWindowMessageW(L"TaskbarCreated");

    WNDCLASSEXW wc;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = tray_wndproc;
    wc.hInstance = inst;
    wc.lpszClassName = TRAY_CLASS;
    RegisterClassExW(&wc);

    tray_icon = create_helm_icon();

    // Hidden top-level window (not HWND_MESSAGE) so TaskbarCreated, WM_ENDSESSION, and FindWindowW work.
    tray_hwnd = CreateWindowExW(
        WS_EX_TOOLWINDOW,
        TRAY_CLASS,
        L"Helm",
        WS_OVERLAPPED,
        0, 0, 0, 0,
        NULL, NULL, inst, NULL);

    if (!tray_hwnd) {
        fprintf(stderr, "[helm-win] CreateWindowExW failed (error=%lu)\n", (unsigned long)GetLastError());
        fflush(stderr);
        return;
    }

    add_tray_icon();
    rebuild_menu_ui();
    apply_title_ui();
    HelmWinWriteInstanceHwnd(tray_hwnd);
    HelmWinPowerStart(tray_hwnd);
    fprintf(stderr, "[helm-win] tray ready hwnd=0x%p added=%d\n", (void *)tray_hwnd, tray_added ? 1 : 0);
    fflush(stderr);
}

HWND HelmWinTrayHwnd(void) {
    return tray_hwnd;
}

void HelmWinTrayShowBalloon(const wchar_t *title, const wchar_t *body) {
    if (!tray_hwnd || !tray_added) return;
    NOTIFYICONDATAW nid;
    memset(&nid, 0, sizeof(nid));
    nid.cbSize = sizeof(nid);
    nid.hWnd = tray_hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_INFO;
    nid.dwInfoFlags = NIIF_INFO | NIIF_RESPECT_QUIET_TIME;
    if (title) {
        wcsncpy(nid.szInfoTitle, title, (sizeof(nid.szInfoTitle) / sizeof(nid.szInfoTitle[0])) - 1);
    }
    if (body) {
        wcsncpy(nid.szInfo, body, (sizeof(nid.szInfo) / sizeof(nid.szInfo[0])) - 1);
    }
    Shell_NotifyIconW(NIM_MODIFY, &nid);
}

void HelmWinTrayStop(void) {
    HelmWinHotkeysStop();
    HelmWinPowerStop();
    HelmWinClearInstanceHwnd();
    if (tray_hwnd) {
        if (tray_added) {
            NOTIFYICONDATAW nid;
            memset(&nid, 0, sizeof(nid));
            nid.cbSize = sizeof(nid);
            nid.hWnd = tray_hwnd;
            nid.uID = 1;
            Shell_NotifyIconW(NIM_DELETE, &nid);
            tray_added = false;
        }
        SetMenu(tray_hwnd, NULL);
        if (tray_menubar) {
            DestroyMenu(tray_menubar);
            tray_menubar = NULL;
            tray_popup = NULL;
        }
        DestroyWindow(tray_hwnd);
        tray_hwnd = NULL;
    }
    if (tray_icon && tray_icon_owned) {
        DestroyIcon(tray_icon);
        tray_icon = NULL;
        tray_icon_owned = false;
    }
    UnregisterClassW(TRAY_CLASS, GetModuleHandleW(NULL));
}

void HelmWinTrayWakeExit(void) {
    if (tray_hwnd) {
        PostMessageW(tray_hwnd, WM_APP_EXIT, 0, 0);
    }
}

void HelmWinTrayApplyMenu(const char *json, size_t len) {
    AcquireSRWLockExclusive(&tray_mu);
    item_count = HelmParseMenuJson(json, len, items, HELM_MAX_MENU_ITEMS);
    dirty_menu = true;
    ReleaseSRWLockExclusive(&tray_mu);
    if (tray_hwnd) {
        PostMessageW(tray_hwnd, WM_APP_UPDATE_TRAY, 0, 0);
    }
}

void HelmWinTrayApplyTitle(const char *title, size_t title_len, const char *tip, size_t tip_len) {
    AcquireSRWLockExclusive(&tray_mu);
    size_t tl = title_len < sizeof(tray_title) - 1 ? title_len : sizeof(tray_title) - 1;
    if (title && tl) memcpy(tray_title, title, tl);
    tray_title[tl] = '\0';
    size_t pl = tip_len < sizeof(tray_tip) - 1 ? tip_len : sizeof(tray_tip) - 1;
    if (tip && pl) memcpy(tray_tip, tip, pl);
    tray_tip[pl] = '\0';
    dirty_title = true;
    ReleaseSRWLockExclusive(&tray_mu);
    if (tray_hwnd) {
        PostMessageW(tray_hwnd, WM_APP_UPDATE_TRAY, 0, 0);
    }
}
