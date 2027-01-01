// Windows port-holder inspection via IP Helper API (GetExtendedTcpTable) + Toolhelp32 + QueryFullProcessImageNameW.
// Zero external tools (no netstat/PowerShell).
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>
#include <tlhelp32.h>

#include "HelmWin.h"
#include "HelmCommon.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_MATCHING_PIDS 64

static void add_unique_pid(DWORD *pids, int *count, DWORD pid) {
    if (pid == 0 || *count >= MAX_MATCHING_PIDS) return;
    for (int i = 0; i < *count; i++) {
        if (pids[i] == pid) return;
    }
    pids[(*count)++] = pid;
}

static bool ipv4_takes_loopback(DWORD addr_net) {
    return addr_net == 0 || addr_net == htonl(INADDR_LOOPBACK);
}

static bool ipv6_takes_loopback(const UCHAR addr[16]) {
    // :: (all zeros)
    bool all_zero = true;
    for (int i = 0; i < 16; i++) {
        if (addr[i] != 0) { all_zero = false; break; }
    }
    if (all_zero) return true;
    // ::1
    bool is_lo = (addr[15] == 1);
    for (int i = 0; i < 15 && is_lo; i++) {
        if (addr[i] != 0) is_lo = false;
    }
    if (is_lo) return true;
    // ::ffff:127.0.0.1
    bool is_v4mapped = (addr[10] == 0xFF && addr[11] == 0xFF &&
                        addr[12] == 127 && addr[13] == 0 && addr[14] == 0 && addr[15] == 1);
    for (int i = 0; i < 10 && is_v4mapped; i++) {
        if (addr[i] != 0) is_v4mapped = false;
    }
    return is_v4mapped;
}

static void collect_tcp_v4(u_short target_port, DWORD *pids, int *count) {
    DWORD size = 0;
    DWORD rc = GetExtendedTcpTable(NULL, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0);
    if (rc != ERROR_INSUFFICIENT_BUFFER || size < sizeof(MIB_TCPTABLE_OWNER_PID)) return;
    PMIB_TCPTABLE_OWNER_PID table = NULL;
    for (int attempt = 0; attempt < 3; attempt++) {
        if (size < sizeof(MIB_TCPTABLE_OWNER_PID)) return;
        table = (PMIB_TCPTABLE_OWNER_PID)malloc(size);
        if (!table) return;
        rc = GetExtendedTcpTable(table, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0);
        if (rc == NO_ERROR) break;
        free(table);
        table = NULL;
        if (rc != ERROR_INSUFFICIENT_BUFFER) return;
    }
    if (!table) return;
    for (DWORD i = 0; i < table->dwNumEntries; i++) {
        const MIB_TCPROW_OWNER_PID *row = &table->table[i];
        u_short lport = ntohs((u_short)(row->dwLocalPort & 0xFFFF));
        if (lport == target_port && ipv4_takes_loopback(row->dwLocalAddr)) {
            add_unique_pid(pids, count, row->dwOwningPid);
        }
    }
    free(table);
}

static void collect_tcp_v6(u_short target_port, DWORD *pids, int *count) {
    DWORD size = 0;
    DWORD rc = GetExtendedTcpTable(NULL, &size, FALSE, AF_INET6, TCP_TABLE_OWNER_PID_LISTENER, 0);
    if (rc != ERROR_INSUFFICIENT_BUFFER || size < sizeof(MIB_TCP6TABLE_OWNER_PID)) return;
    PMIB_TCP6TABLE_OWNER_PID table = NULL;
    for (int attempt = 0; attempt < 3; attempt++) {
        if (size < sizeof(MIB_TCP6TABLE_OWNER_PID)) return;
        table = (PMIB_TCP6TABLE_OWNER_PID)malloc(size);
        if (!table) return;
        rc = GetExtendedTcpTable(table, &size, FALSE, AF_INET6, TCP_TABLE_OWNER_PID_LISTENER, 0);
        if (rc == NO_ERROR) break;
        free(table);
        table = NULL;
        if (rc != ERROR_INSUFFICIENT_BUFFER) return;
    }
    if (!table) return;
    for (DWORD i = 0; i < table->dwNumEntries; i++) {
        const MIB_TCP6ROW_OWNER_PID *row = &table->table[i];
        u_short lport = ntohs((u_short)(row->dwLocalPort & 0xFFFF));
        if (lport == target_port && ipv6_takes_loopback(row->ucLocalAddr)) {
            add_unique_pid(pids, count, row->dwOwningPid);
        }
    }
    free(table);
}

static DWORD find_parent_pid(DWORD target_pid) {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W pe;
    memset(&pe, 0, sizeof(pe));
    pe.dwSize = sizeof(pe);
    DWORD ppid = 0;
    if (Process32FirstW(snap, &pe)) {
        do {
            if (pe.th32ProcessID == target_pid) {
                ppid = pe.th32ParentProcessID;
                break;
            }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return ppid;
}

static bool read_process_path(DWORD pid, char *out, size_t cap) {
    HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!proc) return false;
    wchar_t wpath[4096];
    DWORD wlen = 4096;
    BOOL ok = QueryFullProcessImageNameW(proc, 0, wpath, &wlen);
    CloseHandle(proc);
    if (!ok || wlen == 0) return false;
    return HelmWinWideToUtf8(wpath, out, cap) > 0;
}

int64_t helm_helmd_listeners(int64_t port, uint8_t *out, size_t room) {
    if (port <= 0 || port > 65535) return 0;
    DWORD pids[MAX_MATCHING_PIDS];
    int n_pids = 0;
    collect_tcp_v4((u_short)port, pids, &n_pids);
    collect_tcp_v6((u_short)port, pids, &n_pids);
    if (n_pids == 0) return 0;

    DWORD self = GetCurrentProcessId();
    char lines[16384];
    size_t used = 0;
    lines[0] = '\0';

    for (int i = 0; i < n_pids; i++) {
        char prog[4096] = "";
        // Processes owned by other users / SYSTEM fail OpenProcess -> skipped, matching macOS/Linux behavior.
        if (!read_process_path(pids[i], prog, sizeof(prog))) continue;
        DWORD ppid = find_parent_pid(pids[i]);
        int wrote = snprintf(lines + used, sizeof(lines) - used, "%lu %s %s\n",
                             (unsigned long)pids[i], ppid == self ? "yes" : "no", prog);
        if (wrote > 0 && used + (size_t)wrote < sizeof(lines)) {
            used += (size_t)wrote;
        }
    }
    return HelmGiveBytes(lines, used, out, room);
}
