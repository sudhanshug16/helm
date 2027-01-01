// Bounded-timeout Windows UI Automation (IUIAutomation) reader for Ask Helm.
// Reads element name, role, bounds, value/text, and browser address bar URL on a worker thread
// with a hard deadline (and hung-window pre-check via SendMessageTimeoutW SMTO_ABORTIFHUNG),
// so an unresponsive program can NEVER hang Ask Helm or Helm's message loop.
#ifndef COBJMACROS
#define COBJMACROS
#endif
#include "HelmWin.h"

#include <objbase.h>
#include <oleauto.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <uiautomation.h>

static const char *control_type_role(CONTROLTYPEID ct) {
    switch (ct) {
        case UIA_ButtonControlTypeId:      return "button";
        case UIA_CheckBoxControlTypeId:    return "check box";
        case UIA_ComboBoxControlTypeId:    return "combo box";
        case UIA_EditControlTypeId:        return "text field";
        case UIA_HyperlinkControlTypeId:   return "link";
        case UIA_ImageControlTypeId:       return "image";
        case UIA_ListItemControlTypeId:    return "list item";
        case UIA_ListControlTypeId:        return "list";
        case UIA_MenuControlTypeId:        return "menu";
        case UIA_MenuBarControlTypeId:     return "menu bar";
        case UIA_MenuItemControlTypeId:    return "menu item";
        case UIA_RadioButtonControlTypeId: return "radio button";
        case UIA_SliderControlTypeId:      return "slider";
        case UIA_TabControlTypeId:         return "tab group";
        case UIA_TabItemControlTypeId:     return "tab";
        case UIA_TextControlTypeId:        return "static text";
        case UIA_ToolBarControlTypeId:     return "toolbar";
        case UIA_TreeControlTypeId:        return "outline";
        case UIA_TreeItemControlTypeId:    return "outline row";
        case UIA_DocumentControlTypeId:    return "document";
        case UIA_WindowControlTypeId:      return "window";
        case UIA_PaneControlTypeId:        return "pane";
        case UIA_GroupControlTypeId:       return "group";
        case UIA_DataItemControlTypeId:    return "row";
        case UIA_TableControlTypeId:       return "table";
        default:                           return "element";
    }
}

static bool bstr_to_utf8(BSTR b, char *out, size_t cap) {
    if (!out || cap == 0) return false;
    out[0] = '\0';
    if (!b || !b[0]) return false;
    return HelmWinWideToUtf8(b, out, cap) > 0;
}

static void describe_hwnd_basic(HWND target, HelmUiaResult *out) {
    if (!target || !IsWindow(target)) return;
    DWORD pid = 0;
    GetWindowThreadProcessId(target, &pid);
    out->pid = pid;
    GetWindowRect(target, &out->bounds);
    wchar_t wt[256] = L"";
    if (GetWindowTextW(target, wt, 256) > 0) {
        HelmWinWideToUtf8(wt, out->window, sizeof(out->window));
    }
    if (pid) {
        HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (proc) {
            wchar_t wp[4096] = L"";
            DWORD wl = 4096;
            if (QueryFullProcessImageNameW(proc, 0, wp, &wl) && wl > 0) {
                const wchar_t *sep = wcsrchr(wp, L'\\');
                HelmWinWideToUtf8(sep ? sep + 1 : wp, out->app, sizeof(out->app));
            }
            CloseHandle(proc);
        }
    }
}

static bool is_url_like(const char *s) {
    if (!s) return false;
    return _strnicmp(s, "https://", 8) == 0 || _strnicmp(s, "http://", 7) == 0;
}

static bool read_element_value(IUIAutomationElement *el, char *out, size_t cap) {
    if (!el || !out || cap == 0) return false;
    out[0] = '\0';
    IUnknown *unk = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPattern(el, UIA_ValuePatternId, &unk)) && unk) {
        IUIAutomationValuePattern *vp = NULL;
        if (SUCCEEDED(IUnknown_QueryInterface(unk, &IID_IUIAutomationValuePattern, (void **)&vp)) && vp) {
            BSTR val = NULL;
            if (SUCCEEDED(IUIAutomationValuePattern_get_CurrentValue(vp, &val)) && val) {
                bstr_to_utf8(val, out, cap);
                SysFreeString(val);
            }
            IUIAutomationValuePattern_Release(vp);
        }
        IUnknown_Release(unk);
    }
    return out[0] != '\0';
}

static bool read_element_text(IUIAutomationElement *el, char *out, size_t cap) {
    if (!el || !out || cap == 0) return false;
    out[0] = '\0';
    IUnknown *unk = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPattern(el, UIA_TextPatternId, &unk)) && unk) {
        IUIAutomationTextPattern *tp = NULL;
        if (SUCCEEDED(IUnknown_QueryInterface(unk, &IID_IUIAutomationTextPattern, (void **)&tp)) && tp) {
            IUIAutomationTextRange *range = NULL;
            // Prefer current selection if any; else fall back to document range.
            IUIAutomationTextRangeArray *sels = NULL;
            if (SUCCEEDED(IUIAutomationTextPattern_GetSelection(tp, &sels)) && sels) {
                int len = 0;
                if (SUCCEEDED(IUIAutomationTextRangeArray_get_Length(sels, &len)) && len > 0) {
                    IUIAutomationTextRangeArray_GetElement(sels, 0, &range);
                }
                IUIAutomationTextRangeArray_Release(sels);
            }
            if (!range) {
                IUIAutomationTextPattern_get_DocumentRange(tp, &range);
            }
            if (range) {
                BSTR txt = NULL;
                if (SUCCEEDED(IUIAutomationTextRange_GetText(range, 2000, &txt)) && txt) {
                    bstr_to_utf8(txt, out, cap);
                    SysFreeString(txt);
                }
                IUIAutomationTextRange_Release(range);
            }
            IUIAutomationTextPattern_Release(tp);
        }
        IUnknown_Release(unk);
    }
    return out[0] != '\0';
}

// Walks Edit controls inside `root_el` to locate a browser address bar URL (Chromium, Edge, Ardia, Firefox, etc.).
static void find_window_url(IUIAutomation *uia, IUIAutomationElement *root_el, char *url_out, size_t url_cap) {
    if (!uia || !root_el || !url_out || url_cap == 0) return;
    url_out[0] = '\0';

    VARIANT v_edit;
    VariantInit(&v_edit);
    v_edit.vt = VT_I4;
    v_edit.lVal = UIA_EditControlTypeId;
    IUIAutomationCondition *cond = NULL;
    if (FAILED(IUIAutomation_CreatePropertyCondition(uia, UIA_ControlTypePropertyId, v_edit, &cond)) || !cond) return;

    IUIAutomationElementArray *arr = NULL;
    if (SUCCEEDED(IUIAutomationElement_FindAll(root_el, TreeScope_Descendants, cond, &arr)) && arr) {
        int count = 0;
        IUIAutomationElementArray_get_Length(arr, &count);
        if (count > 24) count = 24; // cap traversal cost on huge pages
        for (int i = 0; i < count; i++) {
            IUIAutomationElement *ed = NULL;
            if (FAILED(IUIAutomationElementArray_GetElement(arr, i, &ed)) || !ed) continue;
            char val[2048] = "";
            if (read_element_value(ed, val, sizeof(val)) && is_url_like(val)) {
                snprintf(url_out, url_cap, "%s", val);
                IUIAutomationElement_Release(ed);
                break;
            }
            IUIAutomationElement_Release(ed);
        }
        IUIAutomationElementArray_Release(arr);
    }
    IUIAutomationCondition_Release(cond);
}

static void extract_element_fields(IUIAutomationElement *el, HelmUiaResult *out) {
    if (!el || !out) return;
    CONTROLTYPEID ct = 0;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentControlType(el, &ct))) {
        snprintf(out->role, sizeof(out->role), "%s", control_type_role(ct));
    }
    BSTR bname = NULL;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentName(el, &bname)) && bname) {
        bstr_to_utf8(bname, out->title, sizeof(out->title));
        SysFreeString(bname);
    }
    RECT rc;
    if (SUCCEEDED(IUIAutomationElement_get_CurrentBoundingRectangle(el, &rc)) &&
        rc.right > rc.left && rc.bottom > rc.top) {
        out->bounds = rc;
    }
    read_element_value(el, out->value, sizeof(out->value));
    if (!read_element_text(el, out->text, sizeof(out->text))) {
        if (out->value[0]) snprintf(out->text, sizeof(out->text), "%s", out->value);
        else if (out->title[0]) snprintf(out->text, sizeof(out->text), "%s", out->title);
    }
    if (out->text[0]) {
        snprintf(out->snippet, sizeof(out->snippet), "%.119s", out->text);
    } else if (out->title[0]) {
        snprintf(out->snippet, sizeof(out->snippet), "%.119s", out->title);
    }
    if (is_url_like(out->value) && !out->url[0]) {
        snprintf(out->url, sizeof(out->url), "%s", out->value);
    }
}

// Finds the topmost visible non-Helm top-level window containing `pt` (so Ask Helm pointing
// sees right through Helm's own full-screen overlay without flickering).
typedef struct UnderHit {
    POINT pt;
    DWORD self_pid;
    HWND  found;
} UnderHit;

static BOOL CALLBACK enum_under_point(HWND hwnd, LPARAM lParam) {
    UnderHit *u = (UnderHit *)lParam;
    if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0 || pid == u->self_pid) return TRUE;
    LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if (ex & WS_EX_TRANSPARENT) return TRUE;
    RECT rc;
    if (!GetWindowRect(hwnd, &rc)) return TRUE;
    if (rc.right <= rc.left || rc.bottom <= rc.top) return TRUE;
    if (PtInRect(&rc, u->pt)) {
        u->found = hwnd;
        return FALSE;
    }
    return TRUE;
}

static HWND find_non_helm_window_at(POINT pt) {
    UnderHit u = { pt, GetCurrentProcessId(), NULL };
    EnumWindows(enum_under_point, (LPARAM)&u);
    return u.found;
}

// Walks UIA descendants of `root` to find the smallest visible element containing `pt`.
static IUIAutomationElement *find_deepest_at_point(IUIAutomation *uia, IUIAutomationElement *root, POINT pt) {
    if (!uia || !root) return NULL;
    IUIAutomationCondition *true_cond = NULL;
    if (FAILED(IUIAutomation_CreateTrueCondition(uia, &true_cond)) || !true_cond) return NULL;

    IUIAutomationElement *best = NULL;
    long long best_area = -1;
    IUIAutomationElementArray *arr = NULL;
    if (SUCCEEDED(IUIAutomationElement_FindAll(root, TreeScope_Descendants, true_cond, &arr)) && arr) {
        int count = 0;
        IUIAutomationElementArray_get_Length(arr, &count);
        if (count > 96) count = 96; // cap traversal cost on dense trees
        for (int i = 0; i < count; i++) {
            IUIAutomationElement *el = NULL;
            if (FAILED(IUIAutomationElementArray_GetElement(arr, i, &el)) || !el) continue;
            RECT rc;
            if (SUCCEEDED(IUIAutomationElement_get_CurrentBoundingRectangle(el, &rc)) &&
                rc.right > rc.left && rc.bottom > rc.top && PtInRect(&rc, pt)) {
                long long area = (long long)(rc.right - rc.left) * (long long)(rc.bottom - rc.top);
                if (best_area < 0 || area <= best_area) {
                    if (best) IUIAutomationElement_Release(best);
                    best = el;
                    best_area = area;
                    continue;
                }
            }
            IUIAutomationElement_Release(el);
        }
        IUIAutomationElementArray_Release(arr);
    }
    IUIAutomationCondition_Release(true_cond);
    return best;
}

typedef struct UiaJob {
    bool           is_hit;
    HWND           hwnd;
    POINT          pt;
    DWORD          timeout_ms;
    HANDLE         done_ev;
    volatile LONG  abandoned;
    HelmUiaResult  res;
} UiaJob;

static DWORD WINAPI uia_worker_fn(LPVOID raw) {
    UiaJob *j = (UiaJob *)raw;
    HRESULT chr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    bool com_inited = SUCCEEDED(chr);

    IUIAutomation *uia = NULL;
    HRESULT hr = CoCreateInstance(&CLSID_CUIAutomation8, NULL, CLSCTX_INPROC_SERVER, &IID_IUIAutomation, (void **)&uia);
    if (FAILED(hr) || !uia) {
        hr = CoCreateInstance(&CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER, &IID_IUIAutomation, (void **)&uia);
    }
    if (SUCCEEDED(hr) && uia) {
        IUIAutomation2 *uia2 = NULL;
        if (SUCCEEDED(IUIAutomation_QueryInterface(uia, &IID_IUIAutomation2, (void **)&uia2)) && uia2) {
            IUIAutomation2_put_ConnectionTimeout(uia2, j->timeout_ms > 200 ? 200 : j->timeout_ms);
            IUIAutomation2_put_TransactionTimeout(uia2, j->timeout_ms);
            IUIAutomation2_Release(uia2);
        }

        if (j->is_hit) {
            bool got_el = false;
            IUIAutomationElement *el = NULL;
            if (SUCCEEDED(IUIAutomation_ElementFromPoint(uia, j->pt, &el)) && el) {
                int pid = 0;
                IUIAutomationElement_get_CurrentProcessId(el, &pid);
                if (pid > 0 && (DWORD)pid != GetCurrentProcessId()) {
                    j->res.pid = (DWORD)pid;
                    extract_element_fields(el, &j->res);
                    j->res.ok = true;
                    got_el = true;
                }
                IUIAutomationElement_Release(el);
            }
            if (j->hwnd) {
                IUIAutomationElement *root = NULL;
                if (SUCCEEDED(IUIAutomation_ElementFromHandle(uia, j->hwnd, &root)) && root) {
                    if (!got_el) {
                        IUIAutomationElement *deep = find_deepest_at_point(uia, root, j->pt);
                        extract_element_fields(deep ? deep : root, &j->res);
                        j->res.ok = true;
                        if (deep) IUIAutomationElement_Release(deep);
                    }
                    if (!j->res.url[0]) {
                        find_window_url(uia, root, j->res.url, sizeof(j->res.url));
                    }
                    IUIAutomationElement_Release(root);
                }
            }
        } else if (j->hwnd) {
            IUIAutomationElement *root = NULL;
            if (SUCCEEDED(IUIAutomation_ElementFromHandle(uia, j->hwnd, &root)) && root) {
                find_window_url(uia, root, j->res.url, sizeof(j->res.url));
                IUIAutomationElement *foc = NULL;
                if (SUCCEEDED(IUIAutomation_GetFocusedElement(uia, &foc)) && foc) {
                    int fpid = 0;
                    IUIAutomationElement_get_CurrentProcessId(foc, &fpid);
                    if ((DWORD)fpid == j->res.pid) {
                        char txt[2048] = "";
                        if (read_element_text(foc, txt, sizeof(txt)) || read_element_value(foc, txt, sizeof(txt))) {
                            snprintf(j->res.text, sizeof(j->res.text), "%s", txt);
                            snprintf(j->res.snippet, sizeof(j->res.snippet), "%.119s", txt);
                        }
                    }
                    IUIAutomationElement_Release(foc);
                }
                if (!j->res.text[0]) {
                    read_element_text(root, j->res.text, sizeof(j->res.text));
                }
                j->res.ok = true;
                IUIAutomationElement_Release(root);
            }
        }
        IUIAutomation_Release(uia);
    }

    if (com_inited) CoUninitialize();

    if (InterlockedExchange(&j->abandoned, 1) != 0) {
        // Caller already timed out and detached; free job safely on our way out.
        CloseHandle(j->done_ev);
        free(j);
        return 0;
    }
    SetEvent(j->done_ev);
    return 0;
}

static bool is_window_hung_quick(HWND hwnd, DWORD ms) {
    if (!hwnd || !IsWindow(hwnd)) return false;
    DWORD_PTR res = 0;
    if (SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK, ms, &res) == 0) {
        return true;
    }
    return false;
}

static void run_uia_bounded(bool is_hit, HWND hwnd, POINT pt, HelmUiaResult *out, DWORD timeout_ms) {
    memset(out, 0, sizeof(*out));
    if (!hwnd && is_hit) {
        HWND w = WindowFromPoint(pt);
        if (w) hwnd = GetAncestor(w, GA_ROOT);
        DWORD pid = 0;
        if (hwnd) GetWindowThreadProcessId(hwnd, &pid);
        if (!hwnd || pid == GetCurrentProcessId()) {
            HWND under = find_non_helm_window_at(pt);
            if (under) hwnd = under;
        }
    }
    if (hwnd) {
        describe_hwnd_basic(hwnd, out);
        if (out->pid == GetCurrentProcessId()) {
            out->is_helm = true;
            return;
        }
        // Fast pre-check: if target window refuses to pump messages, report slow immediately.
        if (is_window_hung_quick(hwnd, timeout_ms > 150 ? 150 : timeout_ms)) {
            out->timed_out = true;
            return;
        }
    }

    UiaJob *j = (UiaJob *)calloc(1, sizeof(UiaJob));
    if (!j) return;
    j->is_hit = is_hit;
    j->hwnd = hwnd;
    j->pt = pt;
    j->timeout_ms = timeout_ms;
    j->res = *out;
    j->done_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!j->done_ev) { free(j); return; }

    HANDLE t = CreateThread(NULL, 0, uia_worker_fn, j, 0, NULL);
    if (!t) {
        CloseHandle(j->done_ev);
        free(j);
        return;
    }
    CloseHandle(t);

    DWORD wait_rc = WaitForSingleObject(j->done_ev, timeout_ms);
    if (wait_rc == WAIT_OBJECT_0) {
        *out = j->res;
        CloseHandle(j->done_ev);
        free(j);
    } else {
        // Worker exceeded deadline; race-free handoff via InterlockedExchange.
        if (InterlockedExchange(&j->abandoned, 1) != 0) {
            // Worker already completed and signaled done_ev; read its result and free.
            WaitForSingleObject(j->done_ev, INFINITE);
            *out = j->res;
            CloseHandle(j->done_ev);
            free(j);
        } else {
            out->timed_out = true;
        }
    }
}

void HelmWinUiaFront(HWND fg, HelmUiaResult *out, DWORD timeout_ms) {
    POINT zero = { 0, 0 };
    run_uia_bounded(false, fg, zero, out, timeout_ms);
}

void HelmWinUiaHit(POINT pt, HelmUiaResult *out, DWORD timeout_ms) {
    run_uia_bounded(true, NULL, pt, out, timeout_ms);
}
