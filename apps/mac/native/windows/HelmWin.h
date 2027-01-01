// Shared declarations for the Windows native backend.
// Keeps the exact same helm_* ABI as apps/mac/native/Helm.h so apps/mac/src/*.blood runs unchanged.
#ifndef HELM_WIN_H
#define HELM_WIN_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

// Custom window messages on HelmTrayWindow.
#define WM_APP_TRAY         (WM_APP + 1)
#define WM_APP_UPDATE_TRAY  (WM_APP + 2)
#define WM_APP_EXIT         (WM_APP + 3)
#define WM_APP_NOTICE_SHOW  (WM_APP + 4)
#define WM_APP_NOTICE_CLICK (WM_APP + 5)
#define WM_APP_UI_DISPATCH  (WM_APP + 6)
#define WM_APP_HOTKEY_REQ   (WM_APP + 7)

// WM_COPYDATA payload tags for second-instance handover, test click routing & screenshot capture.
#define HELM_COPYDATA_LINK         0x484C4E4Bu // "HLNK"
#define HELM_COPYDATA_REOPEN       0x4852454Fu // "HREO"
#define HELM_COPYDATA_NOTICE_CLICK 0x484E5443u // "HNTC"
#define HELM_COPYDATA_SAY          0x48534159u // "HSAY" (non-released test builds only)
#define HELM_COPYDATA_DRAW         0x48445257u // "HDRW" (non-released test builds only: render UI PNGs)

// Posts raw packed message bytes to the Blood core queue (App.c).
void helm_post(const uint8_t *message, size_t length);

// Posts a NUL-delimited message (to\0kind\0data) to the Blood core queue.
void HelmWinPost(const char *to, const char *kind, const char *data);

// Marks the instance lock as ending so a newly launched instance waits for clean shutdown.
void helm_ends(void);

// Logs an unimplemented capability plainly to stderr (once per call site) so nothing fails silently.
void HelmWinUnimplemented(const char *fn_name, const char *detail, bool *logged_flag);

// Bundle / env / security helpers (App.c).
bool HelmWinIsReleased(void);
bool HelmWinGetEnvUtf8(const wchar_t *name, char *out, size_t cap);
bool HelmWinGetExePathWide(wchar_t *out, size_t wcap);
void HelmWinSetPrivateDacl(const wchar_t *path);
void HelmWinWriteInstanceHwnd(HWND hwnd);
void HelmWinClearInstanceHwnd(void);
bool HelmWinVerifyHandoverToken(const char *token, size_t len);
void HelmWinHardenDllSearchOrder(void);

// UTF-8 <-> UTF-16 helpers (always NUL-terminate when cap > 0; return characters/bytes written excluding NUL).
size_t HelmWinUtf8ToWide(const char *utf8, size_t len, wchar_t *out, size_t wcap);
size_t HelmWinWideToUtf8(const wchar_t *wide, char *out, size_t cap);

// Creates parent directories recursively (handles drive roots like C:\ and both / and \).
void HelmWinMkdirP(const wchar_t *dir);

// Shared Win32 UI helpers & Windows 11 Fluent palette (Ui.c).
typedef struct HelmWinTheme {
    bool     dark;
    COLORREF bg;
    COLORREF card;
    COLORREF surface;
    COLORREF border;
    COLORREF text;
    COLORREF muted;
    COLORREF accent;
    COLORREF accent_text;
    COLORREF sel_bg;
    COLORREF btn_bg;
    COLORREF btn_hover;
    COLORREF btn_border;
    COLORREF danger;
    COLORREF success;
} HelmWinTheme;

typedef void (*HelmWinUiFn)(void *ctx);
void  HelmWinUiDispatch(HelmWinUiFn fn, void *ctx);
void  HelmWinUiHandleDispatch(LPARAM lParam);
bool  HelmWinIsDarkMode(void);
void  HelmWinSetDarkOverride(int mode); // -1 = system, 0 = light, 1 = dark (test builds)
void  HelmWinSetDpiOverride(int dpi);   // 0 = system, 96/144/192 (test builds)
void  HelmWinGetTheme(HelmWinTheme *out, bool force_dark);
int   HelmWinDpiForHwnd(HWND hwnd);
int   HelmWinScale(int px, int dpi);
void  HelmWinStyleWindow(HWND hwnd, bool dark, bool exclude_capture, bool rounded);
HFONT HelmWinUiFont(int style);
HFONT HelmWinUiFontDpi(int style, int dpi);
void  HelmWinFillRoundRect(HDC hdc, RECT rc, int radius, COLORREF fill, COLORREF border);
void  HelmWinDrawFluentButton(const DRAWITEMSTRUCT *dis, const HelmWinTheme *th, int dpi, bool primary);
void  HelmWinSetAccessibleName(HWND hwnd, const wchar_t *name);
bool  HelmWinIsDialogHwnd(HWND hwnd);
void  HelmWinPrimaryMonitorWork(RECT *bounds_out, RECT *work_out);
bool  HelmWinCopyTextClipboard(const char *utf8, size_t len);
bool  HelmWinWritePngBgra(const char *path_utf8, const uint8_t *bgra, int width, int height);
bool  HelmWinCaptureHwndPng(HWND hwnd, const char *path_utf8);
void  HelmWinDrawRequest(const char *spec_utf8);

// Live camera preview feed into HelmClipsBubble (Pills.c).
void  HelmWinClipsBubbleSetFrame(const uint8_t *bgra, int w, int h);
// Theme/DPI refresh hooks for screenshot & WM_SETTINGCHANGE support.
void  HelmWinSetupRefreshTheme(void);
void  HelmWinSearchRefreshTheme(void);
void  HelmWinPointRefreshTheme(void);
void  HelmWinPillsRefreshTheme(void);

// Bounded-timeout UI Automation inspection for Ask Helm (Uia.c).
typedef struct HelmUiaResult {
    bool  ok;
    bool  is_helm;
    bool  timed_out;
    DWORD pid;
    RECT  bounds;
    char  app[256];
    char  window[512];
    char  role[64];
    char  title[512];
    char  value[1024];
    char  snippet[256];
    char  text[2048];
    char  url[2048];
} HelmUiaResult;
void HelmWinUiaFront(HWND fg, HelmUiaResult *out, DWORD timeout_ms);
void HelmWinUiaHit(POINT pt, HelmUiaResult *out, DWORD timeout_ms);

// Win32 tray window + Shell_NotifyIconW + HMENU (Tray.c).
void HelmWinTrayStart(void);
void HelmWinTrayStop(void);
void HelmWinTrayWakeExit(void);
HWND HelmWinTrayHwnd(void);
void HelmWinTrayApplyMenu(const char *json, size_t len);
void HelmWinTrayApplyTitle(const char *title, size_t title_len, const char *tip, size_t tip_len);
void HelmWinTrayShowBalloon(const wchar_t *title, const wchar_t *body);

// Notifications with click routing (Notices.c).
void HelmWinNoticesPumpUi(void);
void HelmWinNoticesOnBalloonClick(void);
bool HelmWinNoticesOnClickById(const char *id_or_empty);

// Sleep & wake power notifications (Power.c).
void    HelmWinPowerStart(HWND hwnd);
void    HelmWinPowerStop(void);
LRESULT HelmWinPowerOnBroadcast(WPARAM wParam, LPARAM lParam);

// Links, Ardia launch, and authenticated second-instance handover (Links.c).
bool HelmWinLinksHandleCopyData(WPARAM wParam, const COPYDATASTRUCT *cds);

// Global hotkeys (Hotkeys.c), UI cleanup (Ui.c) & mic enumeration/cleanup (Dictation.c).
void    HelmWinHotkeysHandleReq(LPARAM lParam);
void    HelmWinHotkeysOnWmHotkey(WPARAM wParam);
void    HelmWinHotkeysStop(void);
void    HelmWinDictationStop(void);
void    HelmWinUiCleanup(void);
int64_t HelmWinEnumMics(char *out, size_t cap, bool clips_format);

#endif
