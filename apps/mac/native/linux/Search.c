// Linux GTK4 + gtk4-layer-shell Quick Search overlay (`helm_search_*`), mirroring apps/mac/native/Search.m.
#define _GNU_SOURCE
#include "HelmLinuxUi.h"

#include <gtk4-layer-shell.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static GtkWindow *search_win = NULL;
static GtkWidget *search_card = NULL;
static GtkWidget *search_entry = NULL;
static GtkWidget *search_list = NULL;
static GtkWidget *search_note = NULL;
static bool       search_layer = false;
static bool       search_syncing = false;

static void on_search_changed(GtkEditable *editable, gpointer data) {
    (void)data;
    if (search_syncing) return;
    const char *text = gtk_editable_get_text(editable);
    HelmLinuxPost("search", "typed", text ? text : "");
}

static gboolean on_search_key(GtkEventControllerKey *ctrl, guint keyval, guint keycode, GdkModifierType state, gpointer data) {
    (void)ctrl; (void)keycode; (void)state; (void)data;
    if (keyval == GDK_KEY_Escape) { HelmLinuxPost("search", "close", ""); return TRUE; }
    if (keyval == GDK_KEY_Down)   { HelmLinuxPost("search", "move", "down"); return TRUE; }
    if (keyval == GDK_KEY_Up)     { HelmLinuxPost("search", "move", "up"); return TRUE; }
    if (keyval == GDK_KEY_Return || keyval == GDK_KEY_KP_Enter) { HelmLinuxPost("search", "enter", ""); return TRUE; }
    return FALSE;
}

static void on_row_clicked(GtkButton *btn, gpointer data) {
    (void)btn;
    const char *key = (const char *)data;
    if (key && *key) HelmLinuxPost("search", "press", key);
}

static gboolean on_search_close_req(GtkWindow *w, gpointer data) {
    (void)w; (void)data;
    HelmLinuxPost("search", "close", "");
    return TRUE;
}

static void ensure_search_window(int w, int h, int margin_top) {
    if (search_win) return;
    GtkWidget *win = gtk_window_new();
    search_win = GTK_WINDOW(win);
    gtk_window_set_title(search_win, "Helm Search");
    gtk_window_set_default_size(search_win, w > 200 ? w : 640, h > 200 ? h : 480);
    search_layer = HelmLinuxUiConfigureOverlay(search_win, true, true, false, margin_top > 0 ? margin_top : 96, 0);

    GtkEventController *keys = gtk_event_controller_key_new();
    gtk_event_controller_set_propagation_phase(keys, GTK_PHASE_CAPTURE);
    g_signal_connect(keys, "key-pressed", G_CALLBACK(on_search_key), NULL);
    gtk_widget_add_controller(win, keys);
    g_signal_connect(win, "close-request", G_CALLBACK(on_search_close_req), NULL);

    GtkWidget *card = gtk_box_new(GTK_ORIENTATION_VERTICAL, 8);
    gtk_widget_add_css_class(card, "helm-card");
    gtk_widget_set_size_request(card, w > 200 ? w : 640, h > 200 ? h : 480);
    search_card = card;

    GtkWidget *entry = gtk_entry_new();
    gtk_entry_set_placeholder_text(GTK_ENTRY(entry), "Search chats, tabs, bookmarks, and settings…");
    g_signal_connect(entry, "changed", G_CALLBACK(on_search_changed), NULL);
    search_entry = entry;
    gtk_box_append(GTK_BOX(card), entry);

    GtkWidget *note = gtk_label_new("");
    gtk_widget_add_css_class(note, "helm-muted");
    gtk_widget_set_visible(note, FALSE);
    search_note = note;
    gtk_box_append(GTK_BOX(card), note);

    GtkWidget *scroll = gtk_scrolled_window_new();
    gtk_widget_set_vexpand(scroll, TRUE);
    gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll), GTK_POLICY_NEVER, GTK_POLICY_AUTOMATIC);
    GtkWidget *list = gtk_box_new(GTK_ORIENTATION_VERTICAL, 2);
    search_list = list;
    gtk_scrolled_window_set_child(GTK_SCROLLED_WINDOW(scroll), list);
    gtk_box_append(GTK_BOX(card), scroll);

    gtk_window_set_child(search_win, card);
}

static void render_search_json(const char *json, size_t len) {
    bool open = HelmJsonFieldBool(json, len, "open", false);
    if (!open) {
        if (search_win) {
            gtk_widget_set_visible(GTK_WIDGET(search_win), FALSE);
            search_syncing = true;
            gtk_editable_set_text(GTK_EDITABLE(search_entry), "");
            search_syncing = false;
        }
        HelmLinuxUiNoteWindow("search", false, search_layer, "exclusive", "");
        return;
    }
    if (!HelmLinuxUiReady()) {
        HelmLinuxUiNoteWindow("search", false, false, "exclusive", "headless");
        return;
    }

    int w = (int)HelmJsonFieldNum(json, len, "w", 640);
    int h = (int)HelmJsonFieldNum(json, len, "h", 480);
    int y = (int)HelmJsonFieldNum(json, len, "y", 96);
    bool dark = HelmJsonFieldBool(json, len, "dark", true);
    char active_key[256] = "", note_text[256] = "";
    HelmJsonFieldStr(json, len, "at", active_key, sizeof(active_key));
    HelmJsonFieldStr(json, len, "note", note_text, sizeof(note_text));

    ensure_search_window(w, h, y);
    if (dark) gtk_widget_remove_css_class(search_card, "helm-light");
    else gtk_widget_add_css_class(search_card, "helm-light");

    gtk_label_set_text(GTK_LABEL(search_note), note_text);
    gtk_widget_set_visible(search_note, note_text[0] ? TRUE : FALSE);

    GtkWidget *child;
    while ((child = gtk_widget_get_first_child(search_list)) != NULL) {
        gtk_box_remove(GTK_BOX(search_list), child);
    }

    int row_count = 0;
    const char *secs_s = NULL;
    size_t secs_l = 0;
    if (HelmJsonFieldRaw(json, len, "sections", &secs_s, &secs_l) && secs_l >= 2 && *secs_s == '[') {
        const char *p = secs_s + 1, *end = secs_s + secs_l;
        while (p < end) {
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p == ']') break;
            if (*p == ',') { p++; continue; }
            const char *sec_s = NULL;
            size_t sec_l = 0;
            p = HelmJsonRawVal(p, end, &sec_s, &sec_l);
            if (!p) break;

            char stitle[128] = "";
            HelmJsonFieldStr(sec_s, sec_l, "title", stitle, sizeof(stitle));
            if (stitle[0]) {
                GtkWidget *sl = gtk_label_new(stitle);
                gtk_widget_add_css_class(sl, "helm-section");
                gtk_label_set_xalign(GTK_LABEL(sl), 0.0f);
                gtk_box_append(GTK_BOX(search_list), sl);
            }

            const char *rows_s = NULL;
            size_t rows_l = 0;
            if (HelmJsonFieldRaw(sec_s, sec_l, "rows", &rows_s, &rows_l) && rows_l >= 2 && *rows_s == '[') {
                const char *rp = rows_s + 1, *rend = rows_s + rows_l;
                while (rp < rend) {
                    rp = HelmJsonSkipWs(rp, rend);
                    if (rp >= rend || *rp == ']') break;
                    if (*rp == ',') { rp++; continue; }
                    const char *r_s = NULL;
                    size_t r_l = 0;
                    rp = HelmJsonRawVal(rp, rend, &r_s, &r_l);
                    if (!rp) break;

                    char rkey[256] = "", rtitle[256] = "", rdetail[256] = "";
                    HelmJsonFieldStr(r_s, r_l, "key", rkey, sizeof(rkey));
                    HelmJsonFieldStr(r_s, r_l, "title", rtitle, sizeof(rtitle));
                    HelmJsonFieldStr(r_s, r_l, "detail", rdetail, sizeof(rdetail));

                    GtkWidget *btn = gtk_button_new();
                    gtk_button_set_has_frame(GTK_BUTTON(btn), FALSE);
                    gtk_widget_add_css_class(btn, "helm-row");
                    if (active_key[0] && strcmp(active_key, rkey) == 0) {
                        gtk_widget_add_css_class(btn, "helm-row-active");
                    }
                    GtkWidget *rbox = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
                    GtkWidget *tl = gtk_label_new(rtitle);
                    gtk_label_set_xalign(GTK_LABEL(tl), 0.0f);
                    gtk_label_set_ellipsize(GTK_LABEL(tl), PANGO_ELLIPSIZE_END);
                    gtk_widget_set_hexpand(tl, TRUE);
                    gtk_box_append(GTK_BOX(rbox), tl);
                    if (rdetail[0]) {
                        GtkWidget *dl = gtk_label_new(rdetail);
                        gtk_widget_add_css_class(dl, "helm-muted");
                        gtk_label_set_ellipsize(GTK_LABEL(dl), PANGO_ELLIPSIZE_END);
                        gtk_box_append(GTK_BOX(rbox), dl);
                    }
                    gtk_button_set_child(GTK_BUTTON(btn), rbox);
                    g_signal_connect_data(btn, "clicked", G_CALLBACK(on_row_clicked), strdup(rkey), HelmLinuxClosureFree, 0);
                    gtk_box_append(GTK_BOX(search_list), btn);
                    row_count++;
                }
            }
        }
    }

    if (!gtk_widget_get_visible(GTK_WIDGET(search_win))) {
        gtk_window_present(search_win);
        gtk_widget_grab_focus(search_entry);
    }
    char detail[128];
    snprintf(detail, sizeof(detail), "rows=%d at=%s", row_count, active_key);
    HelmLinuxUiNoteWindow("search", true, search_layer, "exclusive", detail);
}

typedef struct SearchArg {
    char  *buf;
    size_t len;
} SearchArg;

static void show_search_ui(void *ctx) {
    SearchArg *a = (SearchArg *)ctx;
    if (a) {
        render_search_json(a->buf, a->len);
        free(a->buf);
        free(a);
    }
}

void helm_search_show(const uint8_t *json, size_t len) {
    SearchArg *a = malloc(sizeof(SearchArg));
    if (!a) return;
    a->buf = malloc(len + 1);
    if (!a->buf) { free(a); return; }
    if (len) memcpy(a->buf, json, len);
    a->buf[len] = '\0';
    a->len = len;
    HelmLinuxUiDispatch(show_search_ui, a);
}

int64_t helm_search_area(const uint8_t *frame, size_t len, uint8_t *out, size_t room) {
    (void)frame; (void)len;
    int x = 0, y = 0, w = 1280, h = 720;
    HelmLinuxUiPrimaryMonitor(&x, &y, &w, &h);
    char buf[128];
    int n = snprintf(buf, sizeof(buf), "{\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d}", x, y, w, h);
    if (n <= 0) return 0;
    return HelmLinuxGive(buf, (size_t)n, out, room);
}
