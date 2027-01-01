// Shared declarations for the Windows native backend (trial).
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

// Posts a NUL-delimited message (to\0kind\0data) to the Blood core queue.
void HelmWinPost(const char *to, const char *kind, const char *data);

// Logs an unimplemented capability plainly to stderr (once per call site) so nothing fails silently.
void HelmWinUnimplemented(const char *fn_name, const char *detail, bool *logged_flag);

// UTF-8 <-> UTF-16 helpers (always NUL-terminate when cap > 0; return characters/bytes written excluding NUL).
size_t HelmWinUtf8ToWide(const char *utf8, size_t len, wchar_t *out, size_t wcap);
size_t HelmWinWideToUtf8(const wchar_t *wide, char *out, size_t cap);

// Creates parent directories recursively (handles drive roots like C:\ and both / and \).
void HelmWinMkdirP(const wchar_t *dir);

// Marks the instance lock as ending so a newly launched instance waits for clean shutdown.
void helm_ends(void);

// Win32 tray window + Shell_NotifyIconW + HMENU (Tray.c).
void HelmWinTrayStart(void);
void HelmWinTrayStop(void);
void HelmWinTrayWakeExit(void);
void HelmWinTrayApplyMenu(const char *json, size_t len);
void HelmWinTrayApplyTitle(const char *title, size_t title_len, const char *tip, size_t tip_len);

#endif
