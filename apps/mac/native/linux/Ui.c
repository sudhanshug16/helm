// GTK4 + gtk4-layer-shell runtime, GLib main loop integration, CSS theme, monitor queries,
// test window introspection, clipboard, and confirmation dialog (`helm_ask`).
#define _GNU_SOURCE
#include "HelmLinuxUi.h"

#include <glib-unix.h>
#include <gtk/gtk.h>
#include <gtk4-layer-shell.h>

#include <ctype.h>
#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static bool       ui_ready = false;
static bool       ui_layer_shell = false;
static GMainLoop *ui_loop = NULL;
static pthread_mutex_t mon_mu = PTHREAD_MUTEX_INITIALIZER;
static int        mon_x = 0, mon_y = 0, mon_w = 1280, mon_h = 720;

static void refresh_primary_monitor(void) {
    GdkDisplay *display = gdk_display_get_default();
    if (!display) return;
    GListModel *monitors = gdk_display_get_monitors(display);
    if (!monitors || g_list_model_get_n_items(monitors) == 0) return;
    GdkMonitor *mon = GDK_MONITOR(g_list_model_get_item(monitors, 0));
    if (!mon) return;
    GdkRectangle geom;
    gdk_monitor_get_geometry(mon, &geom);
    g_object_unref(mon);
    pthread_mutex_lock(&mon_mu);
    mon_x = geom.x; mon_y = geom.y; mon_w = geom.width; mon_h = geom.height;
    pthread_mutex_unlock(&mon_mu);
}

static void on_monitors_changed(GListModel *model, guint pos, guint removed, guint added, gpointer user) {
    (void)model; (void)pos; (void)removed; (void)added; (void)user;
    refresh_primary_monitor();
}

// --- Shared JSON object field helpers -----------------------------------------------------------------------------------

bool HelmJsonFieldRaw(const char *obj, size_t len, const char *key, const char **start_out, size_t *len_out) {
    if (!obj || len == 0 || !key) return false;
    const char *p = obj, *end = obj + len;
    p = HelmJsonSkipWs(p, end);
    if (p >= end || *p != '{') return false;
    p++;
    while (p < end) {
        p = HelmJsonSkipWs(p, end);
        if (p >= end || *p == '}') break;
        if (*p == ',') { p++; continue; }
        char k[128] = "";
        p = HelmJsonParseStr(p, end, k, sizeof(k));
        if (!p) break;
        p = HelmJsonSkipWs(p, end);
        if (p >= end || *p != ':') break;
        p = HelmJsonSkipWs(p + 1, end);
        const char *vs = NULL;
        size_t vl = 0;
        const char *next = HelmJsonRawVal(p, end, &vs, &vl);
        if (!next) break;
        if (strcmp(k, key) == 0) {
            if (start_out) *start_out = vs;
            if (len_out) *len_out = vl;
            return true;
        }
        p = next;
    }
    return false;
}

bool HelmJsonFieldStr(const char *obj, size_t len, const char *key, char *out, size_t cap) {
    if (out && cap) out[0] = '\0';
    const char *vs = NULL;
    size_t vl = 0;
    if (!HelmJsonFieldRaw(obj, len, key, &vs, &vl) || vl == 0 || *vs != '"') return false;
    return HelmJsonParseStr(vs, vs + vl, out, cap) != NULL;
}

bool HelmJsonFieldBool(const char *obj, size_t len, const char *key, bool fallback) {
    const char *vs = NULL;
    size_t vl = 0;
    if (!HelmJsonFieldRaw(obj, len, key, &vs, &vl) || vl == 0) return fallback;
    if (vl >= 4 && strncmp(vs, "true", 4) == 0) return true;
    if (vl >= 5 && strncmp(vs, "false", 5) == 0) return false;
    return fallback;
}

double HelmJsonFieldNum(const char *obj, size_t len, const char *key, double fallback) {
    const char *vs = NULL;
    size_t vl = 0;
    if (!HelmJsonFieldRaw(obj, len, key, &vs, &vl) || vl == 0) return fallback;
    char tmp[64];
    size_t n = vl < sizeof(tmp) - 1 ? vl : sizeof(tmp) - 1;
    memcpy(tmp, vs, n);
    tmp[n] = '\0';
    char *ep = NULL;
    double v = strtod(tmp, &ep);
    return (ep && ep != tmp) ? v : fallback;
}

// --- Shared CSS theme ---------------------------------------------------------------------------------------------------

static const char *HELM_CSS =
    "window.helm-transparent { background: transparent; }\n"
    ".helm-card {\n"
    "  background-color: rgba(24, 24, 28, 0.94);\n"
    "  color: #f3f4f6;\n"
    "  border-radius: 14px;\n"
    "  border: 1px solid rgba(255, 255, 255, 0.14);\n"
    "  padding: 14px;\n"
    "}\n"
    ".helm-card.helm-light {\n"
    "  background-color: rgba(250, 250, 252, 0.96);\n"
    "  color: #18181b;\n"
    "  border: 1px solid rgba(0, 0, 0, 0.12);\n"
    "}\n"
    ".helm-pill {\n"
    "  background-color: rgba(20, 20, 24, 0.94);\n"
    "  color: #f3f4f6;\n"
    "  border-radius: 999px;\n"
    "  border: 1px solid rgba(255, 255, 255, 0.16);\n"
    "  padding: 8px 14px;\n"
    "}\n"
    ".helm-title { font-weight: 700; font-size: 16px; }\n"
    ".helm-muted { opacity: 0.72; font-size: 12px; }\n"
    ".helm-section { opacity: 0.62; font-weight: 600; font-size: 11px; margin-top: 6px; margin-bottom: 2px; }\n"
    ".helm-row { padding: 7px 10px; border-radius: 8px; }\n"
    ".helm-row-active { background-color: rgba(99, 102, 241, 0.35); }\n"
    ".helm-error { color: #f87171; font-size: 12px; }\n"
    ".helm-badge { background-color: rgba(255, 255, 255, 0.10); border-radius: 8px; padding: 4px 8px; font-size: 12px; }\n"
    ".helm-dot-live { color: #ef4444; font-weight: 700; }\n"
    ".helm-dot-done { color: #22c55e; font-weight: 700; }\n"
    ".helm-bubble {\n"
    "  background-color: rgba(24, 24, 28, 0.92);\n"
    "  border: 2px solid rgba(255, 255, 255, 0.35);\n"
    "  border-radius: 999px;\n"
    "}\n";

static void install_css(void) {
    GdkDisplay *display = gdk_display_get_default();
    if (!display) return;
    GtkCssProvider *provider = gtk_css_provider_new();
    gtk_css_provider_load_from_string(provider, HELM_CSS);
    gtk_style_context_add_provider_for_display(display, GTK_STYLE_PROVIDER(provider), GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
    g_object_unref(provider);
}

// --- Test window state introspection (`ui-windows.json` in non-released builds) -----------------------------------------

typedef struct WinState {
    char name[32];
    bool visible;
    bool layer_shell;
    char kb_mode[24];
    char detail[256];
} WinState;

static pthread_mutex_t win_mu = PTHREAD_MUTEX_INITIALIZER;
static WinState win_states[12];
static size_t   win_count = 0;

static void write_json_escaped(FILE *f, const char *s) {
    fputc('"', f);
    for (const unsigned char *p = (const unsigned char *)s; p && *p; p++) {
        if (*p == '"' || *p == '\\') { fputc('\\', f); fputc(*p, f); }
        else if (*p == '\n') fputs("\\n", f);
        else if (*p == '\r') fputs("\\r", f);
        else if (*p == '\t') fputs("\\t", f);
        else if (*p >= 0x20) fputc(*p, f);
    }
    fputc('"', f);
}

void HelmLinuxUiNoteWindow(const char *name, bool visible, bool layer_shell, const char *kb_mode, const char *detail) {
    if (HelmLinuxIsReleased() || !name) return;
    char dir[4096] = "";
    if (!HelmLinuxAppDir(dir, sizeof(dir)) || !dir[0]) return;

    pthread_mutex_lock(&win_mu);
    WinState *slot = NULL;
    for (size_t i = 0; i < win_count; i++) {
        if (strcmp(win_states[i].name, name) == 0) { slot = &win_states[i]; break; }
    }
    if (!slot && win_count < 12) {
        slot = &win_states[win_count++];
        memset(slot, 0, sizeof(*slot));
        snprintf(slot->name, sizeof(slot->name), "%s", name);
    }
    if (slot) {
        slot->visible = visible;
        slot->layer_shell = layer_shell;
        snprintf(slot->kb_mode, sizeof(slot->kb_mode), "%s", kb_mode ? kb_mode : "normal");
        snprintf(slot->detail, sizeof(slot->detail), "%s", detail ? detail : "");
    }

    char tmp[4200], dst[4200];
    snprintf(tmp, sizeof(tmp), "%s/ui-windows.json.tmp", dir);
    snprintf(dst, sizeof(dst), "%s/ui-windows.json", dir);
    FILE *f = fopen(tmp, "w");
    if (f) {
        fprintf(f, "{\"uiReady\":%s,\"layerShell\":%s,\"windows\":{",
                ui_ready ? "true" : "false", ui_layer_shell ? "true" : "false");
        for (size_t i = 0; i < win_count; i++) {
            if (i > 0) fputc(',', f);
            write_json_escaped(f, win_states[i].name);
            fprintf(f, ":{\"visible\":%s,\"layerShell\":%s,\"keyboard\":",
                    win_states[i].visible ? "true" : "false",
                    win_states[i].layer_shell ? "true" : "false");
            write_json_escaped(f, win_states[i].kb_mode);
            fputs(",\"detail\":", f);
            write_json_escaped(f, win_states[i].detail);
            fputc('}', f);
        }
        fputs("}}\n", f);
        fclose(f);
        rename(tmp, dst);
    }
    pthread_mutex_unlock(&win_mu);
}

// --- GTK4 initialization & GLib main loop -------------------------------------------------------------------------------

bool HelmLinuxUiInit(void) {
    const char *wl = getenv("WAYLAND_DISPLAY");
    const char *x11 = getenv("DISPLAY");
    if ((!wl || !*wl) && (!x11 || !*x11)) {
        ui_ready = false;
        ui_layer_shell = false;
        return false;
    }
    ui_ready = gtk_init_check() ? true : false;
    if (ui_ready) {
        ui_layer_shell = gtk_layer_is_supported() ? true : false;
        install_css();
        refresh_primary_monitor();
        GdkDisplay *display = gdk_display_get_default();
        if (display) {
            GListModel *monitors = gdk_display_get_monitors(display);
            if (monitors) g_signal_connect(monitors, "items-changed", G_CALLBACK(on_monitors_changed), NULL);
        }
        HelmLinuxUiNoteWindow("runtime", false, ui_layer_shell, "none", wl && *wl ? "wayland" : "x11");
    }
    return ui_ready;
}

bool HelmLinuxUiReady(void) { return ui_ready; }
bool HelmLinuxUiLayerShellSupported(void) { return ui_ready && ui_layer_shell; }

static gboolean on_wake_fd(gint fd, GIOCondition cond, gpointer user) {
    (void)fd; (void)cond; (void)user;
    HelmLinuxHandleWakeFd();
    return G_SOURCE_CONTINUE;
}

static gboolean on_sig_fd(gint fd, GIOCondition cond, gpointer user) {
    (void)fd; (void)cond; (void)user;
    HelmLinuxHandleSignalFd();
    return G_SOURCE_CONTINUE;
}

static gboolean on_inst_fd(gint fd, GIOCondition cond, gpointer user) {
    (void)fd; (void)cond; (void)user;
    HelmLinuxHandleInstanceFd();
    return G_SOURCE_CONTINUE;
}

static gboolean on_dbus_fd(gint fd, GIOCondition cond, gpointer user) {
    (void)fd; (void)cond; (void)user;
    HelmLinuxTrayPump();
    HelmLinuxNoticesPump(HelmLinuxSessionBus());
    return G_SOURCE_CONTINUE;
}

static gboolean on_power_fd(gint fd, GIOCondition cond, gpointer user) {
    (void)fd; (void)cond; (void)user;
    HelmLinuxPowerPump();
    return G_SOURCE_CONTINUE;
}

static gboolean on_pump_tick(gpointer user) {
    (void)user;
    HelmLinuxTrayPump();
    HelmLinuxNoticesPump(HelmLinuxSessionBus());
    HelmLinuxPowerPump();
    return G_SOURCE_CONTINUE;
}

void HelmLinuxUiRunLoop(int wake_fd, int sig_fd, int inst_fd, int dbus_fd, int power_fd) {
    ui_loop = g_main_loop_new(NULL, FALSE);
    if (wake_fd >= 0)  g_unix_fd_add(wake_fd,  G_IO_IN, on_wake_fd,  NULL);
    if (sig_fd >= 0)   g_unix_fd_add(sig_fd,   G_IO_IN, on_sig_fd,   NULL);
    if (inst_fd >= 0)  g_unix_fd_add(inst_fd,  G_IO_IN, on_inst_fd,  NULL);
    if (dbus_fd >= 0)  g_unix_fd_add(dbus_fd,  G_IO_IN, on_dbus_fd,  NULL);
    if (power_fd >= 0) g_unix_fd_add(power_fd, G_IO_IN, on_power_fd, NULL);
    g_timeout_add(50, on_pump_tick, NULL);
    g_main_loop_run(ui_loop);
    g_main_loop_unref(ui_loop);
    ui_loop = NULL;
}

static gboolean stop_loop_idle(gpointer user) {
    (void)user;
    if (ui_loop && g_main_loop_is_running(ui_loop)) g_main_loop_quit(ui_loop);
    return G_SOURCE_REMOVE;
}

void HelmLinuxUiStopLoop(void) {
    if (ui_loop) g_idle_add(stop_loop_idle, NULL);
}

typedef struct UiJob {
    HelmUiFn fn;
    void    *ctx;
} UiJob;

static gboolean run_ui_job(gpointer data) {
    UiJob *job = (UiJob *)data;
    if (job && job->fn) job->fn(job->ctx);
    free(job);
    return G_SOURCE_REMOVE;
}

void HelmLinuxUiDispatch(HelmUiFn fn, void *ctx) {
    if (!fn) return;
    if (!ui_ready) {
        fn(ctx);
        return;
    }
    UiJob *job = malloc(sizeof(UiJob));
    if (!job) return;
    job->fn = fn;
    job->ctx = ctx;
    g_idle_add(run_ui_job, job);
}

// --- Monitor geometry (GDK4 monitors, works on Hyprland/Sway/GNOME/X11) -------------------------------------------------

void HelmLinuxUiPrimaryMonitor(int *x, int *y, int *w, int *h) {
    pthread_mutex_lock(&mon_mu);
    int rx = mon_x, ry = mon_y, rw = mon_w, rh = mon_h;
    pthread_mutex_unlock(&mon_mu);
    if (x) *x = rx;
    if (y) *y = ry;
    if (w) *w = rw;
    if (h) *h = rh;
}

void HelmLinuxClosureFree(gpointer data, GClosure *closure) {
    (void)closure;
    free(data);
}

// --- Overlay helper shared by Search, Ask Helm, Dictation pill, Clips pill & bubble ------------------------------------

bool HelmLinuxUiConfigureOverlay(GtkWindow *win, bool keyboard_exclusive, bool anchor_top, bool anchor_bottom, int margin_top, int margin_bottom) {
    gtk_window_set_decorated(win, FALSE);
    gtk_window_set_resizable(win, FALSE);
    gtk_widget_add_css_class(GTK_WIDGET(win), "helm-transparent");
    if (ui_layer_shell) {
        gtk_layer_init_for_window(win);
        gtk_layer_set_layer(win, GTK_LAYER_SHELL_LAYER_OVERLAY);
        gtk_layer_set_namespace(win, "helm");
        gtk_layer_set_keyboard_mode(win, keyboard_exclusive ? GTK_LAYER_SHELL_KEYBOARD_MODE_EXCLUSIVE : GTK_LAYER_SHELL_KEYBOARD_MODE_NONE);
        gtk_layer_set_anchor(win, GTK_LAYER_SHELL_EDGE_TOP, anchor_top ? TRUE : FALSE);
        gtk_layer_set_anchor(win, GTK_LAYER_SHELL_EDGE_BOTTOM, anchor_bottom ? TRUE : FALSE);
        gtk_layer_set_anchor(win, GTK_LAYER_SHELL_EDGE_LEFT, FALSE);
        gtk_layer_set_anchor(win, GTK_LAYER_SHELL_EDGE_RIGHT, FALSE);
        if (anchor_top && margin_top > 0) gtk_layer_set_margin(win, GTK_LAYER_SHELL_EDGE_TOP, margin_top);
        if (anchor_bottom && margin_bottom > 0) gtk_layer_set_margin(win, GTK_LAYER_SHELL_EDGE_BOTTOM, margin_bottom);
        return true;
    }
    if (!keyboard_exclusive) gtk_widget_set_can_focus(GTK_WIDGET(win), FALSE);
    return false;
}

bool HelmLinuxUiConfigureFullscreenOverlay(GtkWindow *win, bool keyboard_exclusive) {
    gtk_window_set_decorated(win, FALSE);
    gtk_widget_add_css_class(GTK_WIDGET(win), "helm-transparent");
    if (ui_layer_shell) {
        gtk_layer_init_for_window(win);
        gtk_layer_set_layer(win, GTK_LAYER_SHELL_LAYER_OVERLAY);
        gtk_layer_set_namespace(win, "helm-point");
        gtk_layer_set_keyboard_mode(win, keyboard_exclusive ? GTK_LAYER_SHELL_KEYBOARD_MODE_EXCLUSIVE : GTK_LAYER_SHELL_KEYBOARD_MODE_NONE);
        gtk_layer_set_anchor(win, GTK_LAYER_SHELL_EDGE_TOP, TRUE);
        gtk_layer_set_anchor(win, GTK_LAYER_SHELL_EDGE_BOTTOM, TRUE);
        gtk_layer_set_anchor(win, GTK_LAYER_SHELL_EDGE_LEFT, TRUE);
        gtk_layer_set_anchor(win, GTK_LAYER_SHELL_EDGE_RIGHT, TRUE);
        gtk_layer_set_exclusive_zone(win, -1);
        return true;
    }
    gtk_window_fullscreen(win);
    return false;
}

// --- Clipboard helper (GdkClipboard with wl-copy fallback) --------------------------------------------------------------

static void copy_on_ui(void *ctx) {
    char *text = (char *)ctx;
    if (!text) return;
    if (ui_ready) {
        GdkDisplay *d = gdk_display_get_default();
        if (d) {
            GdkClipboard *cb = gdk_display_get_clipboard(d);
            if (cb) gdk_clipboard_set_text(cb, text);
        }
    }
    free(text);
}

void HelmLinuxUiCopyText(const char *text) {
    if (!text) return;
    if (ui_ready) {
        HelmLinuxUiDispatch(copy_on_ui, strdup(text));
        return;
    }
    char wlcopy[512] = "";
    if (HelmLinuxFindExecutable("wl-copy", wlcopy, sizeof(wlcopy))) {
        char *argv[] = { wlcopy, "--", (char *)text, NULL };
        HelmLinuxSpawnDetached(wlcopy, argv);
    }
}

// --- Confirmation dialog (`helm_ask`) -----------------------------------------------------------------------------------

typedef struct AskCtx {
    char to[64];
    char kind[64];
    char title[256];
    char text[1024];
    char yes_label[64];
    char no_label[64];
    bool answered;
    GtkWindow *win;
} AskCtx;

static void ask_finish(AskCtx *ctx, bool yes) {
    if (ctx->answered) return;
    ctx->answered = true;
    HelmLinuxPost(ctx->to, ctx->kind, yes ? "yes" : "no");
    HelmLinuxUiNoteWindow("ask", false, false, "normal", yes ? "yes" : "no");
    if (ctx->win) {
        GtkWindow *w = ctx->win;
        ctx->win = NULL;
        gtk_window_destroy(w);
    }
}

static void on_ask_yes(GtkButton *btn, gpointer data) { (void)btn; ask_finish((AskCtx *)data, true); }
static void on_ask_no(GtkButton *btn, gpointer data)  { (void)btn; ask_finish((AskCtx *)data, false); }
static gboolean on_ask_close(GtkWindow *w, gpointer data) { (void)w; ask_finish((AskCtx *)data, false); return FALSE; }
static void on_ask_destroy(GtkWidget *w, gpointer data) { (void)w; free(data); }

static void show_ask_ui(void *raw) {
    AskCtx *ctx = (AskCtx *)raw;
    if (!ui_ready) {
        HelmLinuxPost(ctx->to, ctx->kind, "yes");
        free(ctx);
        return;
    }
    GtkWidget *win = gtk_window_new();
    ctx->win = GTK_WINDOW(win);
    gtk_window_set_title(GTK_WINDOW(win), ctx->title[0] ? ctx->title : "Helm");
    gtk_window_set_default_size(GTK_WINDOW(win), 380, -1);
    gtk_window_set_resizable(GTK_WINDOW(win), FALSE);

    GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 12);
    gtk_widget_set_margin_top(box, 18);
    gtk_widget_set_margin_bottom(box, 18);
    gtk_widget_set_margin_start(box, 18);
    gtk_widget_set_margin_end(box, 18);

    GtkWidget *title = gtk_label_new(ctx->title[0] ? ctx->title : "Helm");
    gtk_widget_add_css_class(title, "helm-title");
    gtk_label_set_xalign(GTK_LABEL(title), 0.0f);
    gtk_box_append(GTK_BOX(box), title);

    if (ctx->text[0]) {
        GtkWidget *body = gtk_label_new(ctx->text);
        gtk_label_set_wrap(GTK_LABEL(body), TRUE);
        gtk_label_set_xalign(GTK_LABEL(body), 0.0f);
        gtk_box_append(GTK_BOX(box), body);
    }

    GtkWidget *btns = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
    gtk_widget_set_halign(btns, GTK_ALIGN_END);
    GtkWidget *no_btn = gtk_button_new_with_label(ctx->no_label[0] ? ctx->no_label : "Cancel");
    GtkWidget *yes_btn = gtk_button_new_with_label(ctx->yes_label[0] ? ctx->yes_label : "Continue");
    gtk_widget_add_css_class(yes_btn, "suggested-action");
    g_signal_connect(no_btn, "clicked", G_CALLBACK(on_ask_no), ctx);
    g_signal_connect(yes_btn, "clicked", G_CALLBACK(on_ask_yes), ctx);
    gtk_box_append(GTK_BOX(btns), no_btn);
    gtk_box_append(GTK_BOX(btns), yes_btn);
    gtk_box_append(GTK_BOX(box), btns);

    gtk_window_set_child(GTK_WINDOW(win), box);
    g_signal_connect(win, "close-request", G_CALLBACK(on_ask_close), ctx);
    g_signal_connect(win, "destroy", G_CALLBACK(on_ask_destroy), ctx);
    gtk_window_present(GTK_WINDOW(win));
    HelmLinuxUiNoteWindow("ask", true, false, "normal", ctx->title);
}

void helm_ask(const uint8_t *json, size_t length) {
    AskCtx *ctx = calloc(1, sizeof(AskCtx));
    if (!ctx) return;
    snprintf(ctx->to, sizeof(ctx->to), "quit");
    snprintf(ctx->kind, sizeof(ctx->kind), "answer");
    if (json && length > 0) {
        const char *s = (const char *)json;
        HelmJsonFieldStr(s, length, "to", ctx->to, sizeof(ctx->to));
        HelmJsonFieldStr(s, length, "kind", ctx->kind, sizeof(ctx->kind));
        HelmJsonFieldStr(s, length, "title", ctx->title, sizeof(ctx->title));
        HelmJsonFieldStr(s, length, "text", ctx->text, sizeof(ctx->text));
        HelmJsonFieldStr(s, length, "yes", ctx->yes_label, sizeof(ctx->yes_label));
        HelmJsonFieldStr(s, length, "no", ctx->no_label, sizeof(ctx->no_label));
    }
    HelmLinuxUiDispatch(show_ask_ui, ctx);
}
