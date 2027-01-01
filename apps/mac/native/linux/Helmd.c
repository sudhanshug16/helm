// Linux port-holder inspection via /proc/net/tcp{,6} + /proc/<pid>/fd (no external tools).
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <ctype.h>
#include <dirent.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_INODES 64

static int collect_listen_inodes(const char *proc_file, bool ipv6, int64_t port, unsigned long *inodes, int count) {
    FILE *f = fopen(proc_file, "r");
    if (!f) return count;
    char line[512];
    if (!fgets(line, sizeof(line), f)) { fclose(f); return count; }
    while (fgets(line, sizeof(line), f) && count < MAX_INODES) {
        char local_addr[64] = "";
        unsigned int local_port = 0, state = 0;
        unsigned long inode = 0;
        int matched = sscanf(line, " %*d: %63[^:]:%X %*[^ ] %X %*s %*s %*s %*u %*d %lu",
                             local_addr, &local_port, &state, &inode);
        if (matched < 4) continue;
        if (state != 0x0A) continue; // TCP_LISTEN
        if ((int64_t)local_port != port) continue;
        bool takes_loopback = false;
        if (!ipv6) {
            // /proc/net/tcp stores IPv4 in host byte order (little-endian on x86_64/arm64):
            // 0.0.0.0 -> 00000000, 127.0.0.1 -> 0100007F
            takes_loopback = (strcmp(local_addr, "00000000") == 0 ||
                              strcasecmp(local_addr, "0100007F") == 0 ||
                              strcasecmp(local_addr, "7F000001") == 0);
        } else {
            // :: -> all zeros, ::ffff:127.0.0.1 or ::1
            takes_loopback = (strcmp(local_addr, "00000000000000000000000000000000") == 0 ||
                              strcasecmp(local_addr, "00000000000000000000000001000000") == 0 ||
                              strcasecmp(local_addr, "00000000000000000000000000000001") == 0 ||
                              strcasecmp(local_addr, "0000000000000000FFFF00000100007F") == 0);
        }
        if (takes_loopback && inode > 0) {
            bool dup = false;
            for (int i = 0; i < count; i++) if (inodes[i] == inode) { dup = true; break; }
            if (!dup) inodes[count++] = inode;
        }
    }
    fclose(f);
    return count;
}

static bool has_inode(const unsigned long *inodes, int count, unsigned long target) {
    for (int i = 0; i < count; i++) if (inodes[i] == target) return true;
    return false;
}

static pid_t read_ppid(pid_t pid) {
    char p[64], buf[512];
    snprintf(p, sizeof(p), "/proc/%d/stat", pid);
    FILE *f = fopen(p, "r");
    if (!f) return -1;
    size_t n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    buf[n] = '\0';
    char *rp = strrchr(buf, ')');
    if (!rp) return -1;
    int ppid = -1;
    if (sscanf(rp + 2, "%*c %d", &ppid) == 1) return (pid_t)ppid;
    return -1;
}

static void read_program(pid_t pid, char *out, size_t cap) {
    char p[64];
    snprintf(p, sizeof(p), "/proc/%d/exe", pid);
    ssize_t n = readlink(p, out, cap - 1);
    if (n > 0) {
        out[n] = '\0';
        // Strip " (deleted)" suffix if binary was replaced.
        char *del = strstr(out, " (deleted)");
        if (del) *del = '\0';
        return;
    }
    snprintf(p, sizeof(p), "/proc/%d/comm", pid);
    FILE *f = fopen(p, "r");
    if (f) {
        if (fgets(out, (int)cap, f)) {
            size_t len = strlen(out);
            while (len > 0 && (out[len - 1] == '\n' || out[len - 1] == '\r')) out[--len] = '\0';
        }
        fclose(f);
    } else {
        out[0] = '\0';
    }
}

int64_t helm_helmd_listeners(int64_t port, uint8_t *out, size_t room) {
    unsigned long inodes[MAX_INODES];
    int n_inodes = 0;
    n_inodes = collect_listen_inodes("/proc/net/tcp", false, port, inodes, n_inodes);
    n_inodes = collect_listen_inodes("/proc/net/tcp6", true, port, inodes, n_inodes);
    if (n_inodes == 0) return 0;

    DIR *proc = opendir("/proc");
    if (!proc) return 0;

    uid_t me = geteuid();
    pid_t self = getpid();
    char lines[16384];
    size_t used = 0;
    lines[0] = '\0';

    struct dirent *ent;
    while ((ent = readdir(proc)) != NULL) {
        if (!isdigit((unsigned char)ent->d_name[0])) continue;
        pid_t pid = (pid_t)atoi(ent->d_name);
        if (pid <= 0) continue;

        char pdir[64];
        snprintf(pdir, sizeof(pdir), "/proc/%d", pid);
        struct stat st;
        if (stat(pdir, &st) != 0 || st.st_uid != me) continue;

        char fddir[96];
        snprintf(fddir, sizeof(fddir), "/proc/%d/fd", pid);
        DIR *fds = opendir(fddir);
        if (!fds) continue;

        bool matched = false;
        struct dirent *fe;
        while ((fe = readdir(fds)) != NULL) {
            if (fe->d_name[0] == '.') continue;
            char linkpath[128], target[128];
            snprintf(linkpath, sizeof(linkpath), "/proc/%d/fd/%s", pid, fe->d_name);
            ssize_t ln = readlink(linkpath, target, sizeof(target) - 1);
            if (ln <= 0) continue;
            target[ln] = '\0';
            unsigned long inode = 0;
            if (sscanf(target, "socket:[%lu]", &inode) == 1 && has_inode(inodes, n_inodes, inode)) {
                matched = true;
                break;
            }
        }
        closedir(fds);

        if (matched) {
            pid_t ppid = read_ppid(pid);
            char prog[PATH_MAX] = "";
            read_program(pid, prog, sizeof(prog));
            int wrote = snprintf(lines + used, sizeof(lines) - used, "%d %s %s\n",
                                 pid, ppid == self ? "yes" : "no", prog);
            if (wrote > 0 && used + (size_t)wrote < sizeof(lines)) used += (size_t)wrote;
        }
    }
    closedir(proc);
    return HelmLinuxGive(lines, used, out, room);
}
