// Linux links, FileManager1 folder opening, helm:// scheme registration, and Ardia discovery (/proc).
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

// --- URI percent-encoding for file:// paths -----------------------------------------------------------------------------

static void path_to_file_uri(const char *path, char *out, size_t cap) {
    static const char hex[] = "0123456789ABCDEF";
    size_t n = 0;
    const char *prefix = "file://";
    for (size_t i = 0; prefix[i] && n + 1 < cap; i++) out[n++] = prefix[i];
    for (size_t i = 0; path[i] && n + 4 < cap; i++) {
        unsigned char c = (unsigned char)path[i];
        bool safe = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
                    c == '/' || c == '-' || c == '_' || c == '.' || c == '~';
        if (safe) {
            out[n++] = (char)c;
        } else {
            out[n++] = '%';
            out[n++] = hex[c >> 4];
            out[n++] = hex[c & 15];
        }
    }
    out[n] = '\0';
}

// --- Executable lookup & /proc running check ----------------------------------------------------------------------------

bool HelmLinuxFindExecutable(const char *name, char *out, size_t cap) {
    if (!name || !*name) return false;
    if (name[0] == '/') {
        if (access(name, X_OK) == 0) { snprintf(out, cap, "%s", name); return true; }
        return false;
    }
    const char *path_env = getenv("PATH");
    if (path_env && *path_env) {
        char copy[8192];
        snprintf(copy, sizeof(copy), "%s", path_env);
        char *save = NULL;
        for (char *dir = strtok_r(copy, ":", &save); dir; dir = strtok_r(NULL, ":", &save)) {
            char cand[PATH_MAX];
            if (snprintf(cand, sizeof(cand), "%s/%s", dir, name) < (int)sizeof(cand) && access(cand, X_OK) == 0) {
                snprintf(out, cap, "%s", cand);
                return true;
            }
        }
    }
    const char *home = getenv("HOME");
    const char *extras[4];
    char home_bin[PATH_MAX] = "";
    int n = 0;
    if (home && home[0] == '/') {
        snprintf(home_bin, sizeof(home_bin), "%s/.local/bin/%s", home, name);
        extras[n++] = home_bin;
    }
    char usr_bin[PATH_MAX], usr_local[PATH_MAX], opt_ardia[PATH_MAX];
    snprintf(usr_bin, sizeof(usr_bin), "/usr/bin/%s", name);
    snprintf(usr_local, sizeof(usr_local), "/usr/local/bin/%s", name);
    snprintf(opt_ardia, sizeof(opt_ardia), "/opt/Ardia/%s", name);
    extras[n++] = usr_bin;
    extras[n++] = usr_local;
    extras[n++] = opt_ardia;
    for (int i = 0; i < n; i++) {
        if (access(extras[i], X_OK) == 0) { snprintf(out, cap, "%s", extras[i]); return true; }
    }
    return false;
}

static bool proc_running_name(const char *wanted_base) {
    DIR *proc = opendir("/proc");
    if (!proc) return false;
    uid_t me = geteuid();
    bool found = false;
    struct dirent *ent;
    while ((ent = readdir(proc)) != NULL) {
        if (!isdigit((unsigned char)ent->d_name[0])) continue;
        char p[96];
        snprintf(p, sizeof(p), "/proc/%s", ent->d_name);
        struct stat st;
        if (stat(p, &st) != 0 || st.st_uid != me) continue;
        snprintf(p, sizeof(p), "/proc/%s/comm", ent->d_name);
        FILE *f = fopen(p, "r");
        if (!f) continue;
        char comm[128] = "";
        if (fgets(comm, sizeof(comm), f)) {
            size_t len = strlen(comm);
            while (len > 0 && (comm[len - 1] == '\n' || comm[len - 1] == '\r')) comm[--len] = '\0';
            if (strcmp(comm, wanted_base) == 0) found = true;
        }
        fclose(f);
        if (found) break;
    }
    closedir(proc);
    return found;
}

// --- org.freedesktop.FileManager1 over D-Bus (with xdg-open fallback) ---------------------------------------------------

bool HelmLinuxOpenFolderDbus(const char *path, bool reveal_item) {
    char uri[PATH_MAX * 3];
    path_to_file_uri(path, uri, sizeof(uri));

    DBusConnection *conn = HelmLinuxSessionBus();
    if (conn) {
        const char *method = reveal_item ? "ShowItems" : "ShowFolders";
        DBusMessage *call = dbus_message_new_method_call(
            "org.freedesktop.FileManager1", "/org/freedesktop/FileManager1",
            "org.freedesktop.FileManager1", method);
        if (call) {
            DBusMessageIter it, arr;
            const char *u = uri, *startup = "";
            dbus_message_iter_init_append(call, &it);
            dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "s", &arr);
            dbus_message_iter_append_basic(&arr, DBUS_TYPE_STRING, &u);
            dbus_message_iter_close_container(&it, &arr);
            dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &startup);
            DBusError err;
            dbus_error_init(&err);
            DBusMessage *reply = dbus_connection_send_with_reply_and_block(conn, call, 1500, &err);
            dbus_message_unref(call);
            if (reply) {
                bool ok = dbus_message_get_type(reply) == DBUS_MESSAGE_TYPE_METHOD_RETURN;
                dbus_message_unref(reply);
                dbus_error_free(&err);
                if (ok) return true;
            } else {
                dbus_error_free(&err);
            }
        }
    }

    char xdg[PATH_MAX];
    if (HelmLinuxFindExecutable("xdg-open", xdg, sizeof(xdg))) {
        char target[PATH_MAX];
        snprintf(target, sizeof(target), "%s", path);
        if (reveal_item) {
            struct stat st;
            if (stat(target, &st) == 0 && !S_ISDIR(st.st_mode)) {
                char *slash = strrchr(target, '/');
                if (slash && slash > target) *slash = '\0';
            }
        }
        char *argv[] = { xdg, target, NULL };
        HelmLinuxSpawnDetached(xdg, argv);
        return true;
    }
    return false;
}

// --- helm:// protocol registration (XDG desktop entry + mimeapps.list) --------------------------------------------------

static bool update_mimeapps(const char *desktop_id) {
    const char *xdg = getenv("XDG_CONFIG_HOME");
    const char *home = getenv("HOME");
    char dir[PATH_MAX], path[PATH_MAX], tmp[PATH_MAX];
    if (xdg && xdg[0] == '/') snprintf(dir, sizeof(dir), "%s", xdg);
    else if (home && home[0] == '/') snprintf(dir, sizeof(dir), "%s/.config", home);
    else return false;
    HelmLinuxMkdirP(dir, 0755);
    snprintf(path, sizeof(path), "%s/mimeapps.list", dir);
    snprintf(tmp, sizeof(tmp), "%s/mimeapps.list.%d.tmp", dir, (int)getpid());

    FILE *in = fopen(path, "r");
    FILE *out = fopen(tmp, "w");
    if (!out) { if (in) fclose(in); return false; }

    bool in_default = false, wrote = false;
    char line[1024];
    if (in) {
        while (fgets(line, sizeof(line), in)) {
            if (line[0] == '[') {
                if (in_default && !wrote) {
                    fprintf(out, "x-scheme-handler/helm=%s\n", desktop_id);
                    wrote = true;
                }
                in_default = (strncmp(line, "[Default Applications]", 22) == 0);
            } else if (in_default && strncmp(line, "x-scheme-handler/helm=", 22) == 0) {
                fprintf(out, "x-scheme-handler/helm=%s\n", desktop_id);
                wrote = true;
                continue;
            }
            fputs(line, out);
        }
        fclose(in);
    }
    if (!wrote) {
        if (!in_default) fprintf(out, "\n[Default Applications]\n");
        fprintf(out, "x-scheme-handler/helm=%s\n", desktop_id);
    }
    fclose(out);
    return rename(tmp, path) == 0;
}

void helm_links_register(void) {
    char kind[64] = "";
    HelmLinuxBundleValue("install", kind, sizeof(kind));
    if (strcmp(kind, "deb") == 0) {
        if (!update_mimeapps("helm.desktop")) {
            HelmLinuxPost("links", "refused", "Could not update mimeapps.list.");
        }
        return;
    }

    char exec_path[PATH_MAX] = "";
    if (!HelmLinuxBundleValue("path", exec_path, sizeof(exec_path)) || !exec_path[0]) return;
    const char *xdg_data = getenv("XDG_DATA_HOME");
    const char *home = getenv("HOME");
    char app_dir[PATH_MAX], desktop_path[PATH_MAX];
    if (xdg_data && xdg_data[0] == '/') snprintf(app_dir, sizeof(app_dir), "%s/applications", xdg_data);
    else if (home && home[0] == '/') snprintf(app_dir, sizeof(app_dir), "%s/.local/share/applications", home);
    else return;
    HelmLinuxMkdirP(app_dir, 0755);
    snprintf(desktop_path, sizeof(desktop_path), "%s/dev.helm.desktop.desktop", app_dir);

    FILE *f = fopen(desktop_path, "w");
    if (!f) {
        HelmLinuxPost("links", "refused", "Could not write desktop entry.");
        return;
    }
    fprintf(f,
            "[Desktop Entry]\n"
            "Type=Application\n"
            "Name=Helm\n"
            "Exec=\"%s\" %%u\n"
            "Icon=helm\n"
            "NoDisplay=true\n"
            "MimeType=x-scheme-handler/helm;\n"
            "Categories=Network;Utility;\n",
            exec_path);
    fclose(f);
    if (!update_mimeapps("dev.helm.desktop.desktop")) {
        HelmLinuxPost("links", "refused", "Could not update mimeapps.list.");
    }
}

int32_t helm_links_folder(const uint8_t *path, size_t length) {
    char p[PATH_MAX];
    if (length == 0 || length >= sizeof(p)) return 0;
    memcpy(p, path, length);
    p[length] = '\0';
    return HelmLinuxOpenFolderDbus(p, false) ? 1 : 0;
}

// --- Setup helpers: find Ardia + open URL -------------------------------------------------------------------------------

int32_t helm_setup_find(const uint8_t *app, size_t len) {
    char name[PATH_MAX] = "";
    if (len > 0 && len < sizeof(name)) { memcpy(name, app, len); name[len] = '\0'; }
    char exe[PATH_MAX] = "";
    bool found = false;
    const char *base = "ardia";
    if (name[0] == '/') {
        found = access(name, X_OK) == 0;
        const char *slash = strrchr(name, '/');
        if (slash && slash[1]) base = slash + 1;
    } else if (strcmp(name, "dev.ardia.browser") == 0 || strcmp(name, "ardia") == 0) {
        found = HelmLinuxFindExecutable("ardia", exe, sizeof(exe));
    } else if (name[0]) {
        found = HelmLinuxFindExecutable(name, exe, sizeof(exe));
        base = name;
    }
    bool runs = found && proc_running_name(base);
    return (found ? 1 : 0) | (runs ? 2 : 0);
}

void helm_setup_web(const uint8_t *url, size_t len) {
    char address[8192];
    if (len == 0 || len >= sizeof(address)) return;
    memcpy(address, url, len);
    address[len] = '\0';

    DBusConnection *conn = HelmLinuxSessionBus();
    if (conn) {
        DBusMessage *call = dbus_message_new_method_call(
            "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.OpenURI", "OpenURI");
        if (call) {
            const char *parent = "", *u = address;
            DBusMessageIter it, opts;
            dbus_message_iter_init_append(call, &it);
            dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &parent);
            dbus_message_iter_append_basic(&it, DBUS_TYPE_STRING, &u);
            dbus_message_iter_open_container(&it, DBUS_TYPE_ARRAY, "{sv}", &opts);
            dbus_message_iter_close_container(&it, &opts);
            DBusError err;
            dbus_error_init(&err);
            DBusMessage *reply = dbus_connection_send_with_reply_and_block(conn, call, 1500, &err);
            dbus_message_unref(call);
            if (reply) {
                bool ok = dbus_message_get_type(reply) == DBUS_MESSAGE_TYPE_METHOD_RETURN;
                dbus_message_unref(reply);
                dbus_error_free(&err);
                if (ok) return;
            } else {
                dbus_error_free(&err);
            }
        }
    }

    char xdg[PATH_MAX];
    if (HelmLinuxFindExecutable("xdg-open", xdg, sizeof(xdg))) {
        char *argv[] = { xdg, address, NULL };
        HelmLinuxSpawnDetached(xdg, argv);
    }
}
