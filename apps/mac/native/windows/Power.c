// Windows sleep & wake notifications via RegisterSuspendResumeNotification + WM_POWERBROADCAST.
// On PBT_APMSUSPEND, posts ("power", "sleep", "") and waits up to 2 seconds for helm_power_told()
// (pumping non-quit Win32 messages meanwhile) so helmd can finish `power.sleeping` before suspend.
// On PBT_APMRESUMEAUTOMATIC / PBT_APMRESUMESUSPEND, posts ("power", "wake", "") once per cycle.
#include "HelmWin.h"

#include <stdio.h>

#ifndef PBT_APMSUSPEND
#define PBT_APMSUSPEND 0x0004
#endif
#ifndef PBT_APMRESUMESUSPEND
#define PBT_APMRESUMESUSPEND 0x0007
#endif
#ifndef PBT_APMRESUMEAUTOMATIC
#define PBT_APMRESUMEAUTOMATIC 0x0012
#endif
#ifndef DEVICE_NOTIFY_WINDOW_HANDLE
#define DEVICE_NOTIFY_WINDOW_HANDLE 0x00000000
#endif

typedef HPOWERNOTIFY (WINAPI *fn_RegisterSuspendResumeNotification)(HANDLE, DWORD);
typedef BOOL (WINAPI *fn_UnregisterSuspendResumeNotification)(HPOWERNOTIFY);

static HANDLE       sleep_done_ev = NULL;
static HPOWERNOTIFY suspend_notify = NULL;
static fn_UnregisterSuspendResumeNotification p_unregister = NULL;
static bool         in_sleep = false;

void HelmWinPowerStart(HWND hwnd) {
    if (!sleep_done_ev) {
        sleep_done_ev = CreateEventW(NULL, TRUE, TRUE, NULL);
    }
    if (!hwnd) return;
    HMODULE user32 = GetModuleHandleW(L"user32.dll");
    if (!user32) return;
    fn_RegisterSuspendResumeNotification p_reg =
        (fn_RegisterSuspendResumeNotification)(void *)GetProcAddress(user32, "RegisterSuspendResumeNotification");
    p_unregister =
        (fn_UnregisterSuspendResumeNotification)(void *)GetProcAddress(user32, "UnregisterSuspendResumeNotification");
    if (p_reg) {
        suspend_notify = p_reg((HANDLE)hwnd, DEVICE_NOTIFY_WINDOW_HANDLE);
    }
}

void HelmWinPowerStop(void) {
    if (suspend_notify && p_unregister) {
        p_unregister(suspend_notify);
        suspend_notify = NULL;
    }
    if (sleep_done_ev) {
        SetEvent(sleep_done_ev);
        CloseHandle(sleep_done_ev);
        sleep_done_ev = NULL;
    }
}

LRESULT HelmWinPowerOnBroadcast(WPARAM wParam, LPARAM lParam) {
    (void)lParam;
    if (wParam == PBT_APMSUSPEND) {
        if (sleep_done_ev) ResetEvent(sleep_done_ev);
        in_sleep = true;
        HelmWinPost("power", "sleep", "");

        if (sleep_done_ev) {
            ULONGLONG deadline = GetTickCount64() + 2000ULL;
            for (;;) {
                ULONGLONG now = GetTickCount64();
                if (now >= deadline) break;
                DWORD rem = (DWORD)(deadline - now);
                DWORD rc = MsgWaitForMultipleObjects(1, &sleep_done_ev, FALSE, rem, QS_ALLINPUT);
                if (rc == WAIT_OBJECT_0 || rc == WAIT_TIMEOUT || rc == WAIT_FAILED) break;
                MSG msg;
                while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
                    if (msg.message == WM_QUIT) {
                        PostQuitMessage((int)msg.wParam);
                        return TRUE;
                    }
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }
        return TRUE;
    }
    if (wParam == PBT_APMRESUMEAUTOMATIC || wParam == PBT_APMRESUMESUSPEND) {
        if (in_sleep || wParam == PBT_APMRESUMEAUTOMATIC) {
            in_sleep = false;
            HelmWinPost("power", "wake", "");
        }
        return TRUE;
    }
    return TRUE;
}

void helm_power_told(void) {
    if (sleep_done_ev) {
        SetEvent(sleep_done_ev);
    }
}
