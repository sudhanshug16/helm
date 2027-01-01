// Linux GTK4 Setup window (`helm_setup_*`), mirroring apps/mac/native/Setup.m.
#define _GNU_SOURCE
#include "HelmLinuxUi.h"

#include <gtk/gtk.h>

#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <unistd.h>

static GtkWindow *setup_win = NULL;
static GtkWidget *setup_box = NULL;
static bool       programmatic_close = false;

static void on_setup_btn(GtkButton *btn, gpointer data) {
    (void)btn;
    const char *act = (const char *)data;
    if (act && *act) HelmLinuxPost("setup", "act", act);
}

static gboolean on_setup_close_req(GtkWindow *win, gpointer data) {
    (void)win; (void)data;
    setup_win = NULL;
    setup_box = NULL;
    HelmLinuxUiNoteWindow("setup", false, false, "normal", "");
    if (!programmatic_close) HelmLinuxPost("setup", "closed", "");
    return FALSE;
}

static GtkWidget *make_action_button(const char *label, const char *act, bool busy, bool primary) {
    GtkWidget *b = gtk_button_new_with_label(label);
    if (primary) gtk_widget_add_css_class(b, "suggested-action");
    gtk_widget_set_sensitive(b, busy ? FALSE : TRUE);
    char *copy = strdup(act);
    g_signal_connect_data(b, "clicked", G_CALLBACK(on_setup_btn), copy, HelmLinuxClosureFree, 0);
    return b;
}

static void render_setup_json(const char *json, size_t len) {
    if (!HelmLinuxUiReady()) return;
    if (!setup_win) {
        GtkWidget *w = gtk_window_new();
        setup_win = GTK_WINDOW(w);
        gtk_window_set_title(setup_win, "Helm Setup");
        gtk_window_set_default_size(setup_win, 440, 420);
        gtk_window_set_resizable(setup_win, FALSE);

        GtkWidget *outer = gtk_box_new(GTK_ORIENTATION_VERTICAL, 12);
        gtk_widget_set_margin_top(outer, 20);
        gtk_widget_set_margin_bottom(outer, 20);
        gtk_widget_set_margin_start(outer, 22);
        gtk_widget_set_margin_end(outer, 22);
        setup_box = outer;
        gtk_window_set_child(setup_win, outer);
        g_signal_connect(setup_win, "close-request", G_CALLBACK(on_setup_close_req), NULL);
    }

    // Clear previous children cleanly.
    GtkWidget *child;
    while ((child = gtk_widget_get_first_child(setup_box)) != NULL) {
        gtk_box_remove(GTK_BOX(setup_box), child);
    }

    const char *view_s = NULL;
    size_t view_l = 0;
    if (!HelmJsonFieldRaw(json, len, "view", &view_s, &view_l)) {
        view_s = json;
        view_l = len;
    }
    char busy[64] = "", err[512] = "";
    HelmJsonFieldStr(json, len, "busy", busy, sizeof(busy));
    HelmJsonFieldStr(json, len, "error", err, sizeof(err));
    bool front = HelmJsonFieldBool(json, len, "front", false);

    char title[256] = "", text[512] = "";
    bool done = HelmJsonFieldBool(view_s, view_l, "done", false);
    HelmJsonFieldStr(view_s, view_l, "title", title, sizeof(title));
    HelmJsonFieldStr(view_s, view_l, "text", text, sizeof(text));

    // Header
    GtkWidget *hdr = gtk_label_new(title[0] ? title : "Set up Helm");
    gtk_widget_add_css_class(hdr, "helm-title");
    gtk_label_set_xalign(GTK_LABEL(hdr), 0.0f);
    gtk_box_append(GTK_BOX(setup_box), hdr);

    if (text[0]) {
        GtkWidget *sub = gtk_label_new(text);
        gtk_label_set_wrap(GTK_LABEL(sub), TRUE);
        gtk_label_set_xalign(GTK_LABEL(sub), 0.0f);
        gtk_box_append(GTK_BOX(setup_box), sub);
    }

    // Top-level button (problem or done)
    const char *btn_s = NULL;
    size_t btn_l = 0;
    if (HelmJsonFieldRaw(view_s, view_l, "button", &btn_s, &btn_l)) {
        char blabel[128] = "", bact[128] = "";
        HelmJsonFieldStr(btn_s, btn_l, "label", blabel, sizeof(blabel));
        HelmJsonFieldStr(btn_s, btn_l, "act", bact, sizeof(bact));
        if (blabel[0] && bact[0]) {
            GtkWidget *b = make_action_button(blabel, bact, busy[0] && strcmp(busy, bact) == 0, true);
            gtk_widget_set_halign(b, GTK_ALIGN_START);
            gtk_box_append(GTK_BOX(setup_box), b);
        }
    }

    // Steps list
    const char *steps_s = NULL;
    size_t steps_l = 0;
    if (!done && HelmJsonFieldRaw(view_s, view_l, "steps", &steps_s, &steps_l) && steps_l >= 2 && *steps_s == '[') {
        const char *p = steps_s + 1, *end = steps_s + steps_l;
        while (p < end) {
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p == ']') break;
            if (*p == ',') { p++; continue; }
            const char *it_s = NULL;
            size_t it_l = 0;
            p = HelmJsonRawVal(p, end, &it_s, &it_l);
            if (!p) break;

            char stitle[128] = "", sstate[32] = "", stext[512] = "";
            HelmJsonFieldStr(it_s, it_l, "title", stitle, sizeof(stitle));
            HelmJsonFieldStr(it_s, it_l, "state", sstate, sizeof(sstate));
            HelmJsonFieldStr(it_s, it_l, "text", stext, sizeof(stext));

            GtkWidget *row = gtk_box_new(GTK_ORIENTATION_VERTICAL, 4);
            char line[192];
            const char *mark = strcmp(sstate, "done") == 0 ? "✓" : (strcmp(sstate, "now") == 0 ? "●" : "○");
            snprintf(line, sizeof(line), "%s  %s", mark, stitle);
            GtkWidget *lbl = gtk_label_new(line);
            gtk_label_set_xalign(GTK_LABEL(lbl), 0.0f);
            if (strcmp(sstate, "done") == 0) gtk_widget_add_css_class(lbl, "helm-dot-done");
            else if (strcmp(sstate, "later") == 0) gtk_widget_add_css_class(lbl, "helm-muted");
            gtk_box_append(GTK_BOX(row), lbl);

            if (strcmp(sstate, "now") == 0) {
                if (stext[0]) {
                    GtkWidget *dl = gtk_label_new(stext);
                    gtk_label_set_wrap(GTK_LABEL(dl), TRUE);
                    gtk_label_set_xalign(GTK_LABEL(dl), 0.0f);
                    gtk_widget_add_css_class(dl, "helm-muted");
                    gtk_widget_set_margin_start(dl, 20);
                    gtk_box_append(GTK_BOX(row), dl);
                }
                const char *sb_s = NULL;
                size_t sb_l = 0;
                if (HelmJsonFieldRaw(it_s, it_l, "button", &sb_s, &sb_l)) {
                    char sbl[128] = "", sba[128] = "";
                    HelmJsonFieldStr(sb_s, sb_l, "label", sbl, sizeof(sbl));
                    HelmJsonFieldStr(sb_s, sb_l, "act", sba, sizeof(sba));
                    if (sbl[0] && sba[0]) {
                        GtkWidget *b = make_action_button(sbl, sba, busy[0] && strcmp(busy, sba) == 0, true);
                        gtk_widget_set_halign(b, GTK_ALIGN_START);
                        gtk_widget_set_margin_start(b, 20);
                        gtk_box_append(GTK_BOX(row), b);
                    }
                }
            }
            gtk_box_append(GTK_BOX(setup_box), row);
        }
    }

    if (err[0]) {
        GtkWidget *el = gtk_label_new(err);
        gtk_label_set_wrap(GTK_LABEL(el), TRUE);
        gtk_label_set_xalign(GTK_LABEL(el), 0.0f);
        gtk_widget_add_css_class(el, "helm-error");
        gtk_box_append(GTK_BOX(setup_box), el);
    }

    if (front || !gtk_widget_get_visible(GTK_WIDGET(setup_win))) {
        gtk_window_present(setup_win);
    }
    HelmLinuxUiNoteWindow("setup", true, false, "normal", title[0] ? title : "Set up Helm");
}

typedef struct BufArg {
    char  *buf;
    size_t len;
} BufArg;

static void show_setup_ui(void *ctx) {
    BufArg *a = (BufArg *)ctx;
    if (a) {
        render_setup_json(a->buf, a->len);
        free(a->buf);
        free(a);
    }
}

static void front_setup_ui(void *ctx) {
    (void)ctx;
    if (setup_win) gtk_window_present(setup_win);
}

static void close_setup_ui(void *ctx) {
    (void)ctx;
    if (setup_win) {
        programmatic_close = true;
        GtkWindow *w = setup_win;
        setup_win = NULL;
        setup_box = NULL;
        gtk_window_destroy(w);
        programmatic_close = false;
    }
    HelmLinuxUiNoteWindow("setup", false, false, "normal", "");
}

void helm_setup_show(const uint8_t *view, size_t len) {
    BufArg *a = malloc(sizeof(BufArg));
    if (!a) return;
    a->buf = malloc(len + 1);
    if (!a->buf) { free(a); return; }
    if (len) memcpy(a->buf, view, len);
    a->buf[len] = '\0';
    a->len = len;
    HelmLinuxUiDispatch(show_setup_ui, a);
}

void helm_setup_front(void) { HelmLinuxUiDispatch(front_setup_ui, NULL); }
void helm_setup_close(void) { HelmLinuxUiDispatch(close_setup_ui, NULL); }

void helm_setup_random(uint8_t *out, size_t len) {
    if (!out || len == 0) return;
    ssize_t got = getrandom(out, len, 0);
    if (got != (ssize_t)len) {
        int fd = open("/dev/urandom", O_RDONLY);
        if (fd >= 0) { ssize_t _r = read(fd, out, len); (void)_r; close(fd); }
    }
}
