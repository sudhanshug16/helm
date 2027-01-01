// Windows global hotkeys (`helm_hotkeys_*`, `helm_clips_key`):
//   1. Key combinations via Win32 `RegisterHotKey` / `UnregisterHotKey` on HelmTrayWindow (MOD_NOREPEAT),
//      dispatched from WM_HOTKEY -> ("hotkeys", "pressed", id) or ("clips", "key", "").
//   2. Lone-modifier push-to-talk via a dedicated low-level keyboard & mouse hook thread
//      (`SetWindowsHookExW(WH_KEYBOARD_LL)` + `WH_MOUSE_LL`), zero blocking inside callbacks,
//      translating Win32 VK_L*/VK_R* modifier state into the exact Carbon code + CGEventFlags mask
//      expected by `apps/mac/src/hotkeys.blood` (`Tap.flags`).
#include "HelmWin.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CLIPS_HK_ID 999999u
#define MAX_HOTKEYS 32

typedef struct HkSlot {
    bool     used;
    uint32_t id;
    UINT     mods;
    UINT     vk;
} HkSlot;

static SRWLOCK hk_mu = SRWLOCK_INIT;
static HkSlot  hk_slots[MAX_HOTKEYS];

// --- Carbon keycode -> Win32 VK translation (matches apps/mac/src/hotkeys.blood) ----------------------------------------

typedef struct KeyEntry {
    uint32_t carbon;
    UINT     vk;
} KeyEntry;

static const KeyEntry KEY_TABLE[] = {
    { 0, 'A' }, { 1, 'S' }, { 2, 'D' }, { 3, 'F' }, { 4, 'H' }, { 5, 'G' }, { 6, 'Z' }, { 7, 'X' },
    { 8, 'C' }, { 9, 'V' }, { 11, 'B' }, { 12, 'Q' }, { 13, 'W' }, { 14, 'E' }, { 15, 'R' }, { 16, 'Y' },
    { 17, 'T' }, { 31, 'O' }, { 32, 'U' }, { 34, 'I' }, { 35, 'P' }, { 37, 'L' }, { 38, 'J' }, { 40, 'K' },
    { 45, 'N' }, { 46, 'M' },
    { 18, '1' }, { 19, '2' }, { 20, '3' }, { 21, '4' }, { 23, '5' }, { 22, '6' }, { 26, '7' }, { 28, '8' },
    { 25, '9' }, { 29, '0' },
    { 24, VK_OEM_PLUS }, { 27, VK_OEM_MINUS }, { 30, VK_OEM_6 }, { 33, VK_OEM_4 }, { 39, VK_OEM_7 },
    { 41, VK_OEM_1 }, { 42, VK_OEM_5 }, { 43, VK_OEM_COMMA }, { 44, VK_OEM_2 }, { 47, VK_OEM_PERIOD }, { 50, VK_OEM_3 },
    { 49, VK_SPACE }, { 48, VK_TAB }, { 36, VK_RETURN }, { 51, VK_BACK }, { 117, VK_DELETE }, { 53, VK_ESCAPE },
    { 126, VK_UP }, { 125, VK_DOWN }, { 123, VK_LEFT }, { 124, VK_RIGHT },
    { 115, VK_HOME }, { 119, VK_END }, { 116, VK_PRIOR }, { 121, VK_NEXT }, { 114, VK_INSERT },
    { 82, VK_NUMPAD0 }, { 83, VK_NUMPAD1 }, { 84, VK_NUMPAD2 }, { 85, VK_NUMPAD3 }, { 86, VK_NUMPAD4 },
    { 87, VK_NUMPAD5 }, { 88, VK_NUMPAD6 }, { 89, VK_NUMPAD7 }, { 91, VK_NUMPAD8 }, { 92, VK_NUMPAD9 },
    { 65, VK_DECIMAL }, { 67, VK_MULTIPLY }, { 69, VK_ADD }, { 75, VK_DIVIDE }, { 78, VK_SUBTRACT },
    { 122, VK_F1 }, { 120, VK_F2 }, { 99, VK_F3 }, { 118, VK_F4 }, { 96, VK_F5 }, { 97, VK_F6 },
    { 98, VK_F7 }, { 100, VK_F8 }, { 101, VK_F9 }, { 109, VK_F10 }, { 103, VK_F11 }, { 111, VK_F12 },
    { 105, VK_F13 }, { 107, VK_F14 }, { 113, VK_F15 }, { 106, VK_F16 }, { 64, VK_F17 }, { 79, VK_F18 },
    { 80, VK_F19 }, { 90, VK_F20 },
};

static UINT carbon_to_vk(uint32_t code) {
    for (size_t i = 0; i < sizeof(KEY_TABLE) / sizeof(KEY_TABLE[0]); i++) {
        if (KEY_TABLE[i].carbon == code) return KEY_TABLE[i].vk;
    }
    return 0;
}

static UINT carbon_to_mods(uint32_t mods) {
    // Carbon bits: COMMAND=0x100, SHIFT=0x200, OPTION=0x800, CONTROL=0x1000.
    // On Windows, CommandOrControl (0x100 alone) maps to Ctrl; if both COMMAND and CONTROL are set, COMMAND maps to Win.
    UINT out = MOD_NOREPEAT;
    bool has_cmd = (mods & 0x100u) != 0;
    bool has_ctl = (mods & 0x1000u) != 0;
    if (has_ctl || has_cmd) out |= MOD_CONTROL;
    if (has_cmd && has_ctl) out |= MOD_WIN;
    if (mods & 0x800u) out |= MOD_ALT;
    if (mods & 0x200u) out |= MOD_SHIFT;
    return out;
}

// --- RegisterHotKey / UnregisterHotKey dispatched synchronously on Tray UI thread ---------------------------------------

typedef struct HkReq {
    bool     reg;
    uint32_t id;
    UINT     mods;
    UINT     vk;
    int32_t  result;
} HkReq;

void HelmWinHotkeysHandleReq(LPARAM lParam) {
    HkReq *req = (HkReq *)lParam;
    if (!req) return;
    HWND hwnd = HelmWinTrayHwnd();
    if (!hwnd) {
        req->result = -1;
        return;
    }
    if (req->reg) {
        UnregisterHotKey(hwnd, (int)req->id);
        if (RegisterHotKey(hwnd, (int)req->id, req->mods, req->vk)) {
            req->result = 0;
        } else {
            req->result = -1;
        }
    } else {
        UnregisterHotKey(hwnd, (int)req->id);
        req->result = 0;
    }
}

void HelmWinHotkeysOnWmHotkey(WPARAM wParam) {
    uint32_t id = (uint32_t)wParam;
    if (id == CLIPS_HK_ID) {
        HelmWinPost("clips", "key", "");
        return;
    }
    if (id > 0) {
        char buf[32];
        snprintf(buf, sizeof(buf), "%u", id);
        HelmWinPost("hotkeys", "pressed", buf);
    }
}

int32_t helm_hotkeys_on(uint32_t id, uint32_t code, uint32_t mods) {
    UINT vk = carbon_to_vk(code);
    if (vk == 0) return -2;
    UINT win_mods = (mods == 0) ? MOD_NOREPEAT : carbon_to_mods(mods);

    HWND hwnd = HelmWinTrayHwnd();
    if (!hwnd) return -1;

    HkReq req;
    req.reg = true;
    req.id = id;
    req.mods = win_mods;
    req.vk = vk;
    req.result = -1;

    if (GetWindowThreadProcessId(hwnd, NULL) == GetCurrentThreadId()) {
        HelmWinHotkeysHandleReq((LPARAM)&req);
    } else {
        DWORD_PTR res = 0;
        if (!SendMessageTimeoutW(hwnd, WM_APP_HOTKEY_REQ, 0, (LPARAM)&req, SMTO_NORMAL, 2000, &res)) {
            return -1;
        }
    }

    if (req.result == 0) {
        AcquireSRWLockExclusive(&hk_mu);
        HkSlot *slot = NULL;
        for (int i = 0; i < MAX_HOTKEYS; i++) {
            if (hk_slots[i].used && hk_slots[i].id == id) { slot = &hk_slots[i]; break; }
            if (!hk_slots[i].used && !slot) slot = &hk_slots[i];
        }
        if (slot) {
            slot->used = true;
            slot->id = id;
            slot->mods = win_mods;
            slot->vk = vk;
        }
        ReleaseSRWLockExclusive(&hk_mu);
    }
    return req.result;
}

void helm_hotkeys_off(uint32_t id) {
    HWND hwnd = HelmWinTrayHwnd();
    if (hwnd) {
        HkReq req;
        req.reg = false;
        req.id = id;
        req.mods = 0;
        req.vk = 0;
        req.result = 0;
        if (GetWindowThreadProcessId(hwnd, NULL) == GetCurrentThreadId()) {
            HelmWinHotkeysHandleReq((LPARAM)&req);
        } else {
            DWORD_PTR res = 0;
            SendMessageTimeoutW(hwnd, WM_APP_HOTKEY_REQ, 0, (LPARAM)&req, SMTO_NORMAL, 2000, &res);
        }
    }
    AcquireSRWLockExclusive(&hk_mu);
    for (int i = 0; i < MAX_HOTKEYS; i++) {
        if (hk_slots[i].used && hk_slots[i].id == id) hk_slots[i].used = false;
    }
    ReleaseSRWLockExclusive(&hk_mu);
}

int32_t helm_clips_key(void) {
    // Ctrl+Shift+2 (Carbon code 19, mods COMMAND|SHIFT = 0x300).
    return helm_hotkeys_on(CLIPS_HK_ID, 19, 0x300u) == 0 ? 1 : 0;
}

// --- Lone-modifier push-to-talk via WH_KEYBOARD_LL + WH_MOUSE_LL on a dedicated hook thread -----------------------------

typedef struct LoneStartCtx {
    HANDLE        ready_ev;
    volatile LONG refs;
    volatile LONG start_rc;
} LoneStartCtx;

static void lone_ctx_release(LoneStartCtx *ctx) {
    if (!ctx) return;
    if (InterlockedDecrement(&ctx->refs) == 0) {
        if (ctx->ready_ev) CloseHandle(ctx->ready_ev);
        free(ctx);
    }
}

static SRWLOCK  lone_mu = SRWLOCK_INIT;
static HANDLE   lone_thread = NULL;
static DWORD    lone_tid = 0;
static HHOOK    kb_hook = NULL;
static HHOOK    mouse_hook = NULL;
static uint32_t lone_target_carbon = 0;
static uint64_t lone_flags_mask = 0;

// Maps Win32 modifier VK -> (Carbon code, family bit, side bit) matching hotkeys.blood Tap.flags.
static bool vk_modifier_info(DWORD vk, uint32_t *carbon, uint64_t *family, uint64_t *side) {
    switch (vk) {
        case VK_LCONTROL: *carbon = 59; *family = 0x40000ULL;  *side = 0x01ULL;   return true;
        case VK_RCONTROL: *carbon = 62; *family = 0x40000ULL;  *side = 0x2000ULL; return true;
        case VK_LSHIFT:   *carbon = 56; *family = 0x20000ULL;  *side = 0x02ULL;   return true;
        case VK_RSHIFT:   *carbon = 60; *family = 0x20000ULL;  *side = 0x04ULL;   return true;
        case VK_LWIN:     *carbon = 55; *family = 0x100000ULL; *side = 0x08ULL;   return true;
        case VK_RWIN:     *carbon = 54; *family = 0x100000ULL; *side = 0x10ULL;   return true;
        case VK_LMENU:    *carbon = 58; *family = 0x80000ULL;  *side = 0x20ULL;   return true;
        case VK_RMENU:    *carbon = 61; *family = 0x80000ULL;  *side = 0x40ULL;   return true;
        default: return false;
    }
}

static uint64_t recompute_families(uint64_t sides) {
    uint64_t f = sides & 0x207FULL;
    if (sides & 0x2001ULL) f |= 0x40000ULL;
    if (sides & 0x0006ULL) f |= 0x20000ULL;
    if (sides & 0x0018ULL) f |= 0x100000ULL;
    if (sides & 0x0060ULL) f |= 0x80000ULL;
    return f;
}

static LRESULT CALLBACK low_level_kb_proc(int nCode, WPARAM wParam, LPARAM lParam) {
    if (nCode == HC_ACTION && lParam) {
        const KBDLLHOOKSTRUCT *kb = (const KBDLLHOOKSTRUCT *)lParam;
        bool is_down = (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN);
        bool is_up = (wParam == WM_KEYUP || wParam == WM_SYSKEYUP);
        uint32_t carbon = 0;
        uint64_t family = 0, side = 0;
        if (vk_modifier_info(kb->vkCode, &carbon, &family, &side)) {
            if (is_down) lone_flags_mask |= side;
            else if (is_up) lone_flags_mask &= ~side;
            uint64_t flags = recompute_families(lone_flags_mask);
            char buf[64];
            snprintf(buf, sizeof(buf), "%u %llu", carbon, (unsigned long long)flags);
            HelmWinPost("hotkeys", "flags", buf);
        } else if (is_down && (lone_flags_mask != 0)) {
            HelmWinPost("hotkeys", "other", "");
        }
    }
    return CallNextHookEx(NULL, nCode, wParam, lParam);
}

static LRESULT CALLBACK low_level_mouse_proc(int nCode, WPARAM wParam, LPARAM lParam) {
    if (nCode == HC_ACTION && lone_flags_mask != 0) {
        if (wParam == WM_LBUTTONDOWN || wParam == WM_RBUTTONDOWN || wParam == WM_MBUTTONDOWN) {
            HelmWinPost("hotkeys", "other", "");
        }
    }
    return CallNextHookEx(NULL, nCode, wParam, lParam);
}

static DWORD WINAPI lone_hook_thread(LPVOID arg) {
    LoneStartCtx *ctx = (LoneStartCtx *)arg;
    MSG dummy;
    PeekMessageW(&dummy, NULL, 0, 0, PM_NOREMOVE);

    HINSTANCE mod = GetModuleHandleW(NULL);
    lone_flags_mask = 0;
    kb_hook = SetWindowsHookExW(WH_KEYBOARD_LL, low_level_kb_proc, mod, 0);
    mouse_hook = SetWindowsHookExW(WH_MOUSE_LL, low_level_mouse_proc, mod, 0);
    if (ctx) {
        InterlockedExchange(&ctx->start_rc, (kb_hook != NULL) ? 0 : 2);
        if (ctx->ready_ev) SetEvent(ctx->ready_ev);
        lone_ctx_release(ctx);
    }

    if (kb_hook) {
        MSG msg;
        while (GetMessageW(&msg, NULL, 0, 0) > 0) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    if (kb_hook) { UnhookWindowsHookEx(kb_hook); kb_hook = NULL; }
    if (mouse_hook) { UnhookWindowsHookEx(mouse_hook); mouse_hook = NULL; }
    lone_flags_mask = 0;
    return 0;
}

void helm_hotkeys_deaf(void) {
    AcquireSRWLockExclusive(&lone_mu);
    HANDLE t = lone_thread;
    DWORD tid = lone_tid;
    lone_thread = NULL;
    lone_tid = 0;
    lone_target_carbon = 0;
    ReleaseSRWLockExclusive(&lone_mu);

    if (t) {
        if (tid) PostThreadMessageW(tid, WM_QUIT, 0, 0);
        WaitForSingleObject(t, 2000);
        CloseHandle(t);
    }
}

void HelmWinHotkeysStop(void) {
    HWND hwnd = HelmWinTrayHwnd();
    AcquireSRWLockExclusive(&hk_mu);
    for (int i = 0; i < MAX_HOTKEYS; i++) {
        if (hk_slots[i].used) {
            if (hwnd) UnregisterHotKey(hwnd, (int)hk_slots[i].id);
            hk_slots[i].used = false;
        }
    }
    ReleaseSRWLockExclusive(&hk_mu);
    helm_hotkeys_deaf();
}

int32_t helm_hotkeys_listen(uint32_t code) {
    // Fn key (Carbon 63) is hardware-handled on Windows laptops and not exposed via WH_KEYBOARD_LL.
    if (code == 63) return 3;
    helm_hotkeys_deaf();

    LoneStartCtx *ctx = (LoneStartCtx *)calloc(1, sizeof(LoneStartCtx));
    if (!ctx) return 2;
    ctx->ready_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ctx->ready_ev) { free(ctx); return 2; }
    ctx->refs = 2; // 1 for caller, 1 for lone_hook_thread
    ctx->start_rc = 2;

    AcquireSRWLockExclusive(&lone_mu);
    lone_target_carbon = code;
    HANDLE t = CreateThread(NULL, 0, lone_hook_thread, ctx, 0, &lone_tid);
    lone_thread = t;
    ReleaseSRWLockExclusive(&lone_mu);

    if (!t) {
        CloseHandle(ctx->ready_ev);
        free(ctx);
        return 2;
    }
    DWORD wrc = WaitForSingleObject(ctx->ready_ev, 2000);
    int32_t rc = (wrc == WAIT_OBJECT_0) ? (int32_t)InterlockedCompareExchange(&ctx->start_rc, 0, 0) : 2;
    lone_ctx_release(ctx);
    if (rc != 0) helm_hotkeys_deaf();
    return rc;
}
