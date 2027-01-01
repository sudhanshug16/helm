// Linux GTK4 + gtk4-layer-shell non-focus-stealing overlays for Dictation pill, Clips recorder
// panel, Clips recording pill, camera bubble, save dialog, and clipboard (`Pills.c`).
#define _GNU_SOURCE
#include "HelmLinuxUi.h"

#include <gtk4-layer-shell.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct TextArg {
    char  *buf;
    size_t len;
} TextArg;

static TextArg *make_arg(const uint8_t *p, size_t len) {
    TextArg *a = malloc(sizeof(TextArg));
    if (!a) return NULL;
    a->buf = malloc(len + 1);
    if (!a->buf) { free(a); return NULL; }
    if (len) memcpy(a->buf, p, len);
    a->buf[len] = '\0';
    a->len = len;
    return a;
}

// ========================================================================================================================
// 1. Dictation Pill (GTK_LAYER_SHELL_KEYBOARD_MODE_NONE — never steals focus!)
// ========================================================================================================================

static GtkWindow *dict_win = NULL;
static GtkWidget *dict_root = NULL;
static GtkWidget *dict_dot = NULL;
static GtkWidget *dict_label = NULL;
static GtkWidget *dict_time = NULL;
static GtkWidget *dict_level = NULL;
static GtkWidget *dict_mic_btn = NULL;
static GtkWidget *dict_list = NULL;
static GtkWidget *dict_note = NULL;
static bool       dict_layer = false;

static void on_dict_pill_click(GtkButton *btn, gpointer data) {
    (void)btn;
    const char *act = (const char *)data;
    if (act) HelmLinuxPost("dictation", "pill", act);
}

static void ensure_dict_pill(void) {
    if (dict_win) return;
    GtkWidget *win = gtk_window_new();
    dict_win = GTK_WINDOW(win);
    gtk_window_set_title(dict_win, "Helm Dictation");
    gtk_window_set_default_size(dict_win, 360, 56);
    dict_layer = HelmLinuxUiConfigureOverlay(dict_win, false, false, true, 0, 22);

    GtkWidget *root = gtk_box_new(GTK_ORIENTATION_VERTICAL, 6);
    dict_root = root;

    GtkWidget *list = gtk_box_new(GTK_ORIENTATION_VERTICAL, 2);
    gtk_widget_add_css_class(list, "helm-card");
    gtk_widget_set_visible(list, FALSE);
    dict_list = list;
    gtk_box_append(GTK_BOX(root), list);

    GtkWidget *pill = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 10);
    gtk_widget_add_css_class(pill, "helm-pill");
    gtk_widget_set_size_request(pill, 340, 44);

    dict_dot = gtk_label_new("●");
    gtk_widget_add_css_class(dict_dot, "helm-dot-live");
    gtk_box_append(GTK_BOX(pill), dict_dot);

    dict_label = gtk_label_new("Listening…");
    gtk_widget_set_hexpand(dict_label, TRUE);
    gtk_label_set_xalign(GTK_LABEL(dict_label), 0.0f);
    gtk_box_append(GTK_BOX(pill), dict_label);

    dict_level = gtk_level_bar_new_for_interval(0.0, 1.0);
    gtk_widget_set_size_request(dict_level, 48, 8);
    gtk_widget_set_valign(dict_level, GTK_ALIGN_CENTER);
    gtk_box_append(GTK_BOX(pill), dict_level);

    dict_time = gtk_label_new("");
    gtk_widget_add_css_class(dict_time, "helm-muted");
    gtk_box_append(GTK_BOX(pill), dict_time);

    dict_mic_btn = gtk_button_new_with_label("Mic");
    gtk_button_set_has_frame(GTK_BUTTON(dict_mic_btn), FALSE);
    g_signal_connect(dict_mic_btn, "clicked", G_CALLBACK(on_dict_pill_click), (gpointer)"mics");
    gtk_box_append(GTK_BOX(pill), dict_mic_btn);

    gtk_box_append(GTK_BOX(root), pill);

    dict_note = gtk_label_new("");
    gtk_widget_add_css_class(dict_note, "helm-muted");
    gtk_widget_set_visible(dict_note, FALSE);
    gtk_box_append(GTK_BOX(root), dict_note);

    gtk_window_set_child(dict_win, root);
}

static void render_dict_pill_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (dict_win) gtk_widget_set_visible(GTK_WIDGET(dict_win), FALSE);
        HelmLinuxUiNoteWindow("dictation_pill", false, dict_layer, "none", "");
        free(a->buf); free(a);
        return;
    }
    if (!HelmLinuxUiReady()) {
        HelmLinuxUiNoteWindow("dictation_pill", false, false, "none", "headless");
        free(a->buf); free(a);
        return;
    }

    ensure_dict_pill();
    char phase[32] = "", label[128] = "", time_s[32] = "", mic[128] = "", note[256] = "";
    HelmJsonFieldStr(a->buf, a->len, "phase", phase, sizeof(phase));
    HelmJsonFieldStr(a->buf, a->len, "label", label, sizeof(label));
    HelmJsonFieldStr(a->buf, a->len, "time", time_s, sizeof(time_s));
    HelmJsonFieldStr(a->buf, a->len, "mic", mic, sizeof(mic));
    HelmJsonFieldStr(a->buf, a->len, "note", note, sizeof(note));
    double level = HelmJsonFieldNum(a->buf, a->len, "level", 0.0);
    if (level < 0.0) level = 0.0;
    if (level > 1.0) level = 1.0;

    gtk_widget_remove_css_class(dict_dot, "helm-dot-live");
    gtk_widget_remove_css_class(dict_dot, "helm-dot-done");
    gtk_widget_remove_css_class(dict_dot, "helm-error");
    if (strcmp(phase, "done") == 0) gtk_widget_add_css_class(dict_dot, "helm-dot-done");
    else if (strcmp(phase, "error") == 0) gtk_widget_add_css_class(dict_dot, "helm-error");
    else gtk_widget_add_css_class(dict_dot, "helm-dot-live");

    gtk_label_set_text(GTK_LABEL(dict_label), label[0] ? label : phase);
    gtk_label_set_text(GTK_LABEL(dict_time), time_s);
    gtk_level_bar_set_value(GTK_LEVEL_BAR(dict_level), level);
    gtk_widget_set_visible(dict_level, strcmp(phase, "listening") == 0 ? TRUE : FALSE);
    gtk_widget_set_visible(dict_mic_btn, mic[0] ? TRUE : FALSE);
    if (mic[0]) gtk_widget_set_tooltip_text(dict_mic_btn, mic);
    gtk_label_set_text(GTK_LABEL(dict_note), note);
    gtk_widget_set_visible(dict_note, note[0] ? TRUE : FALSE);

    GtkWidget *ch;
    while ((ch = gtk_widget_get_first_child(dict_list)) != NULL) gtk_box_remove(GTK_BOX(dict_list), ch);
    int rows = 0;
    const char *rs = NULL;
    size_t rl = 0;
    if (HelmJsonFieldRaw(a->buf, a->len, "rows", &rs, &rl) && rl >= 2 && *rs == '[') {
        const char *p = rs + 1, *end = rs + rl;
        while (p < end) {
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p == ']') break;
            if (*p == ',') { p++; continue; }
            const char *is = NULL;
            size_t il = 0;
            p = HelmJsonRawVal(p, end, &is, &il);
            if (!p) break;
            char id[128] = "", rlbl[128] = "";
            HelmJsonFieldStr(is, il, "id", id, sizeof(id));
            HelmJsonFieldStr(is, il, "label", rlbl, sizeof(rlbl));
            bool on = HelmJsonFieldBool(is, il, "on", false);
            char text[160];
            snprintf(text, sizeof(text), "%s %s", on ? "✓" : " ", rlbl);
            GtkWidget *b = gtk_button_new_with_label(text);
            gtk_button_set_has_frame(GTK_BUTTON(b), FALSE);
            char cmd[160];
            snprintf(cmd, sizeof(cmd), "pick %s", id);
            g_signal_connect_data(b, "clicked", G_CALLBACK(on_dict_pill_click), strdup(cmd), HelmLinuxClosureFree, 0);
            gtk_box_append(GTK_BOX(dict_list), b);
            rows++;
        }
    }
    gtk_widget_set_visible(dict_list, rows > 0 ? TRUE : FALSE);

    gtk_widget_set_visible(GTK_WIDGET(dict_win), TRUE);
    char detail[128];
    snprintf(detail, sizeof(detail), "phase=%s label=%s", phase, label);
    HelmLinuxUiNoteWindow("dictation_pill", true, dict_layer, "none", detail);
    free(a->buf); free(a);
}

void helm_dictation_pill(const uint8_t *view, size_t len) {
    TextArg *a = make_arg(view, len);
    if (a) HelmLinuxUiDispatch(render_dict_pill_ui, a);
}

int64_t helm_dictation_screens(uint8_t *out, size_t room) {
    int x = 0, y = 0, w = 1280, h = 720;
    HelmLinuxUiPrimaryMonitor(&x, &y, &w, &h);
    char buf[160];
    int n = snprintf(buf, sizeof(buf), "{\"all\":[{\"id\":1,\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d}],\"here\":0}", x, y, w, h);
    if (n <= 0) return 0;
    return HelmLinuxGive(buf, (size_t)n, out, room);
}

// ========================================================================================================================
// 2. Clips Recorder Panel, Recording Pill (non-focus-stealing), Camera Bubble, Save Dialog, Copy
// ========================================================================================================================

static GtkWindow *clips_panel_win = NULL;
static GtkWidget *clips_panel_box = NULL;
static GtkWindow *clips_pill_win = NULL;
static GtkWidget *clips_pill_lbl = NULL;
static GtkWidget *clips_pill_time = NULL;
static GtkWidget *clips_pill_pause = NULL;
static GtkWidget *clips_pill_restart = NULL;
static GtkWidget *clips_pill_discard = NULL;
static GtkWidget *clips_pill_stop = NULL;
static bool       clips_pill_layer = false;
static GtkWindow *clips_bubble_win = NULL;
static bool       clips_bubble_layer = false;

static void post_clip_pick(const char *id, const char *value) {
    char json[512];
    snprintf(json, sizeof(json), "{\"id\":\"%s\",\"value\":\"%s\"}", id ? id : "", value ? value : "");
    HelmLinuxPost("clips", "pick", json);
}

static void on_clips_panel_close(GtkWindow *w, gpointer data) {
    (void)w; (void)data;
    clips_panel_win = NULL;
    clips_panel_box = NULL;
    HelmLinuxUiNoteWindow("clips_panel", false, false, "normal", "");
    HelmLinuxPost("clips", "closed", "");
}

static void on_clips_record(GtkButton *b, gpointer d) { (void)b; (void)d; HelmLinuxPost("clips", "record", ""); }
static void on_clips_allow(GtkButton *b, gpointer d)  { (void)b; (void)d; HelmLinuxPost("clips", "allow", ""); }
static void on_clips_more(GtkButton *b, gpointer d)   { (void)b; (void)d; post_clip_pick("more", "1"); }

typedef struct PickPair { char id[64]; char val[128]; } PickPair;
static void on_clips_pick_btn(GtkButton *b, gpointer d) {
    (void)b;
    PickPair *p = (PickPair *)d;
    if (p) post_clip_pick(p->id, p->val);
}

static void on_clips_switch(GtkSwitch *sw, GParamSpec *ps, gpointer d) {
    (void)ps;
    const char *id = (const char *)d;
    if (id) post_clip_pick(id, gtk_switch_get_active(sw) ? "1" : "");
}

static void on_clips_title_changed(GtkEditable *ed, gpointer d) {
    (void)d;
    const char *t = gtk_editable_get_text(ed);
    post_clip_pick("title", t ? t : "");
}

static void find_panel_value(const char *json, size_t len, const char *id, char *out, size_t cap) {
    out[0] = '\0';
    const char *vs = NULL;
    size_t vl = 0;
    if (!HelmJsonFieldRaw(json, len, "values", &vs, &vl) || vl < 2 || *vs != '[') return;
    const char *p = vs + 1, *end = vs + vl;
    while (p < end) {
        p = HelmJsonSkipWs(p, end);
        if (p >= end || *p == ']') break;
        if (*p == ',') { p++; continue; }
        const char *is = NULL; size_t il = 0;
        p = HelmJsonRawVal(p, end, &is, &il);
        if (!p) break;
        char k[64] = "";
        HelmJsonFieldStr(is, il, "id", k, sizeof(k));
        if (strcmp(k, id) == 0) {
            HelmJsonFieldStr(is, il, "value", out, cap);
            return;
        }
    }
}

static void render_clips_panel_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (clips_panel_win) {
            GtkWindow *w = clips_panel_win;
            clips_panel_win = NULL;
            clips_panel_box = NULL;
            gtk_window_destroy(w);
        }
        HelmLinuxUiNoteWindow("clips_panel", false, false, "normal", "");
        free(a->buf); free(a);
        return;
    }
    if (!HelmLinuxUiReady()) {
        HelmLinuxUiNoteWindow("clips_panel", false, false, "normal", "headless");
        free(a->buf); free(a);
        return;
    }

    if (!clips_panel_win) {
        GtkWidget *w = gtk_window_new();
        clips_panel_win = GTK_WINDOW(w);
        gtk_window_set_title(clips_panel_win, "Record a Clip");
        gtk_window_set_default_size(clips_panel_win, 400, -1);
        gtk_window_set_resizable(clips_panel_win, FALSE);
        GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 10);
        gtk_widget_set_margin_top(box, 16);
        gtk_widget_set_margin_bottom(box, 16);
        gtk_widget_set_margin_start(box, 16);
        gtk_widget_set_margin_end(box, 16);
        clips_panel_box = box;
        gtk_window_set_child(clips_panel_win, box);
        g_signal_connect(clips_panel_win, "close-request", G_CALLBACK(on_clips_panel_close), NULL);
    }

    GtkWidget *ch;
    while ((ch = gtk_widget_get_first_child(clips_panel_box)) != NULL) gtk_box_remove(GTK_BOX(clips_panel_box), ch);

    char cur_mode[32] = "", cur_src[128] = "", rec_lbl[64] = "", ready_s[8] = "";
    find_panel_value(a->buf, a->len, "mode", cur_mode, sizeof(cur_mode));
    find_panel_value(a->buf, a->len, "source", cur_src, sizeof(cur_src));
    find_panel_value(a->buf, a->len, "record", rec_lbl, sizeof(rec_lbl));
    find_panel_value(a->buf, a->len, "ready", ready_s, sizeof(ready_s));

    // Mode buttons
    GtkWidget *modes_box = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 6);
    const char *ms = NULL; size_t ml = 0;
    if (HelmJsonFieldRaw(a->buf, a->len, "modes", &ms, &ml) && ml >= 2 && *ms == '[') {
        const char *p = ms + 1, *end = ms + ml;
        while (p < end) {
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p == ']') break;
            if (*p == ',') { p++; continue; }
            const char *is = NULL; size_t il = 0;
            p = HelmJsonRawVal(p, end, &is, &il);
            if (!p) break;
            PickPair *pp = calloc(1, sizeof(PickPair));
            char name[64] = "";
            snprintf(pp->id, sizeof(pp->id), "mode");
            HelmJsonFieldStr(is, il, "id", pp->val, sizeof(pp->val));
            HelmJsonFieldStr(is, il, "name", name, sizeof(name));
            GtkWidget *b = gtk_button_new_with_label(name);
            if (strcmp(cur_mode, pp->val) == 0) gtk_widget_add_css_class(b, "suggested-action");
            g_signal_connect_data(b, "clicked", G_CALLBACK(on_clips_pick_btn), pp, HelmLinuxClosureFree, 0);
            gtk_box_append(GTK_BOX(modes_box), b);
        }
    }
    gtk_box_append(GTK_BOX(clips_panel_box), modes_box);

    // Note or sources
    char note[256] = "", note_btn[64] = "";
    HelmJsonFieldStr(a->buf, a->len, "note", note, sizeof(note));
    HelmJsonFieldStr(a->buf, a->len, "button", note_btn, sizeof(note_btn));
    if (note[0]) {
        GtkWidget *nl = gtk_label_new(note);
        gtk_label_set_wrap(GTK_LABEL(nl), TRUE);
        gtk_label_set_xalign(GTK_LABEL(nl), 0.0f);
        gtk_box_append(GTK_BOX(clips_panel_box), nl);
        if (note_btn[0]) {
            GtkWidget *ab = gtk_button_new_with_label(note_btn);
            g_signal_connect(ab, "clicked", G_CALLBACK(on_clips_allow), NULL);
            gtk_box_append(GTK_BOX(clips_panel_box), ab);
        }
    } else {
        const char *ss = NULL; size_t sl = 0;
        if (HelmJsonFieldRaw(a->buf, a->len, "sources", &ss, &sl) && sl >= 2 && *ss == '[') {
            const char *p = ss + 1, *end = ss + sl;
            while (p < end) {
                p = HelmJsonSkipWs(p, end);
                if (p >= end || *p == ']') break;
                if (*p == ',') { p++; continue; }
                const char *is = NULL; size_t il = 0;
                p = HelmJsonRawVal(p, end, &is, &il);
                if (!p) break;
                PickPair *pp = calloc(1, sizeof(PickPair));
                char name[128] = "";
                snprintf(pp->id, sizeof(pp->id), "source");
                HelmJsonFieldStr(is, il, "id", pp->val, sizeof(pp->val));
                HelmJsonFieldStr(is, il, "name", name, sizeof(name));
                GtkWidget *b = gtk_button_new_with_label(name[0] ? name : pp->val);
                if (strcmp(cur_src, pp->val) == 0) gtk_widget_add_css_class(b, "helm-row-active");
                g_signal_connect_data(b, "clicked", G_CALLBACK(on_clips_pick_btn), pp, HelmLinuxClosureFree, 0);
                gtk_box_append(GTK_BOX(clips_panel_box), b);
            }
        }
    }

    // Option rows (switches + text)
    const char *rs = NULL; size_t rl = 0;
    if (HelmJsonFieldRaw(a->buf, a->len, "rows", &rs, &rl) && rl >= 2 && *rs == '[') {
        const char *p = rs + 1, *end = rs + rl;
        while (p < end) {
            p = HelmJsonSkipWs(p, end);
            if (p >= end || *p == ']') break;
            if (*p == ',') { p++; continue; }
            const char *is = NULL; size_t il = 0;
            p = HelmJsonRawVal(p, end, &is, &il);
            if (!p) break;
            char rid[64] = "", rlbl[64] = "", rkind[32] = "", rval[128] = "";
            HelmJsonFieldStr(is, il, "id", rid, sizeof(rid));
            HelmJsonFieldStr(is, il, "label", rlbl, sizeof(rlbl));
            HelmJsonFieldStr(is, il, "kind", rkind, sizeof(rkind));
            find_panel_value(a->buf, a->len, rid, rval, sizeof(rval));

            GtkWidget *rb = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
            GtkWidget *l = gtk_label_new(rlbl);
            gtk_widget_set_hexpand(l, TRUE);
            gtk_label_set_xalign(GTK_LABEL(l), 0.0f);
            gtk_box_append(GTK_BOX(rb), l);
            if (strcmp(rkind, "switch") == 0) {
                GtkWidget *sw = gtk_switch_new();
                gtk_switch_set_active(GTK_SWITCH(sw), strcmp(rval, "1") == 0 ? TRUE : FALSE);
                g_signal_connect_data(sw, "notify::active", G_CALLBACK(on_clips_switch), strdup(rid), HelmLinuxClosureFree, 0);
                gtk_box_append(GTK_BOX(rb), sw);
            } else if (strcmp(rkind, "text") == 0) {
                GtkWidget *ed = gtk_entry_new();
                gtk_editable_set_text(GTK_EDITABLE(ed), rval);
                g_signal_connect(ed, "changed", G_CALLBACK(on_clips_title_changed), NULL);
                gtk_box_append(GTK_BOX(rb), ed);
            } else {
                GtkWidget *vl = gtk_label_new(rval[0] ? rval : "System default");
                gtk_widget_add_css_class(vl, "helm-muted");
                gtk_box_append(GTK_BOX(rb), vl);
            }
            gtk_box_append(GTK_BOX(clips_panel_box), rb);
        }
    }

    char err[256] = "";
    HelmJsonFieldStr(a->buf, a->len, "error", err, sizeof(err));
    if (err[0]) {
        GtkWidget *el = gtk_label_new(err);
        gtk_widget_add_css_class(el, "helm-error");
        gtk_label_set_wrap(GTK_LABEL(el), TRUE);
        gtk_box_append(GTK_BOX(clips_panel_box), el);
    }

    // Footer: More + Record
    GtkWidget *foot = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
    bool more = HelmJsonFieldBool(a->buf, a->len, "more", false);
    GtkWidget *more_btn = gtk_button_new_with_label(more ? "Less" : "More…");
    g_signal_connect(more_btn, "clicked", G_CALLBACK(on_clips_more), NULL);
    gtk_box_append(GTK_BOX(foot), more_btn);

    GtkWidget *sp = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 0);
    gtk_widget_set_hexpand(sp, TRUE);
    gtk_box_append(GTK_BOX(foot), sp);

    GtkWidget *rec = gtk_button_new_with_label(rec_lbl[0] ? rec_lbl : "Record");
    gtk_widget_add_css_class(rec, "suggested-action");
    gtk_widget_set_sensitive(rec, strcmp(ready_s, "1") == 0 ? TRUE : FALSE);
    g_signal_connect(rec, "clicked", G_CALLBACK(on_clips_record), NULL);
    gtk_box_append(GTK_BOX(foot), rec);
    gtk_box_append(GTK_BOX(clips_panel_box), foot);

    gtk_window_present(clips_panel_win);
    HelmLinuxUiNoteWindow("clips_panel", true, false, "normal", cur_mode);
    free(a->buf); free(a);
}

void helm_clips_panel(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmLinuxUiDispatch(render_clips_panel_ui, a);
}

static void front_clips_panel_ui(void *ctx) {
    (void)ctx;
    if (clips_panel_win) gtk_window_present(clips_panel_win);
}
void helm_clips_front(void) { HelmLinuxUiDispatch(front_clips_panel_ui, NULL); }

// --- Clips Recording Pill (non-focus-stealing layer-shell overlay) ------------------------------------------------------

static void on_clips_pill_btn(GtkButton *b, gpointer d) {
    (void)b;
    const char *act = (const char *)d;
    if (act) HelmLinuxPost("clips", "pill", act);
}

static void ensure_clips_pill(void) {
    if (clips_pill_win) return;
    GtkWidget *w = gtk_window_new();
    clips_pill_win = GTK_WINDOW(w);
    gtk_window_set_title(clips_pill_win, "Helm Recording");
    gtk_window_set_default_size(clips_pill_win, 380, 48);
    clips_pill_layer = HelmLinuxUiConfigureOverlay(clips_pill_win, false, false, true, 0, 22);

    GtkWidget *pill = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 10);
    gtk_widget_add_css_class(pill, "helm-pill");

    GtkWidget *dot = gtk_label_new("●");
    gtk_widget_add_css_class(dot, "helm-dot-live");
    gtk_box_append(GTK_BOX(pill), dot);

    clips_pill_lbl = gtk_label_new("Recording");
    gtk_box_append(GTK_BOX(pill), clips_pill_lbl);

    clips_pill_time = gtk_label_new("0:00");
    gtk_widget_add_css_class(clips_pill_time, "helm-muted");
    gtk_box_append(GTK_BOX(pill), clips_pill_time);

    clips_pill_pause = gtk_button_new_with_label("Pause");
    g_signal_connect(clips_pill_pause, "clicked", G_CALLBACK(on_clips_pill_btn), (gpointer)"pause");
    gtk_box_append(GTK_BOX(pill), clips_pill_pause);

    clips_pill_restart = gtk_button_new_with_label("Restart");
    g_signal_connect(clips_pill_restart, "clicked", G_CALLBACK(on_clips_pill_btn), (gpointer)"restart");
    gtk_box_append(GTK_BOX(pill), clips_pill_restart);

    clips_pill_discard = gtk_button_new_with_label("Discard");
    g_signal_connect(clips_pill_discard, "clicked", G_CALLBACK(on_clips_pill_btn), (gpointer)"discard");
    gtk_box_append(GTK_BOX(pill), clips_pill_discard);

    clips_pill_stop = gtk_button_new_with_label("Stop");
    gtk_widget_add_css_class(clips_pill_stop, "destructive-action");
    g_signal_connect(clips_pill_stop, "clicked", G_CALLBACK(on_clips_pill_btn), (gpointer)"stop");
    gtk_box_append(GTK_BOX(pill), clips_pill_stop);

    gtk_window_set_child(clips_pill_win, pill);
}

static void render_clips_pill_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (clips_pill_win) gtk_widget_set_visible(GTK_WIDGET(clips_pill_win), FALSE);
        HelmLinuxUiNoteWindow("clips_pill", false, clips_pill_layer, "none", "");
        free(a->buf); free(a);
        return;
    }
    if (!HelmLinuxUiReady()) {
        HelmLinuxUiNoteWindow("clips_pill", false, false, "none", "headless");
        free(a->buf); free(a);
        return;
    }
    ensure_clips_pill();
    bool counting = HelmJsonFieldBool(a->buf, a->len, "counting", false);
    bool paused = HelmJsonFieldBool(a->buf, a->len, "paused", false);
    char label[64] = "", time_s[32] = "";
    HelmJsonFieldStr(a->buf, a->len, "label", label, sizeof(label));
    HelmJsonFieldStr(a->buf, a->len, "time", time_s, sizeof(time_s));

    gtk_label_set_text(GTK_LABEL(clips_pill_lbl), label[0] ? label : "Recording");
    gtk_label_set_text(GTK_LABEL(clips_pill_time), time_s);
    gtk_button_set_label(GTK_BUTTON(clips_pill_pause), paused ? "Resume" : "Pause");
    gtk_widget_set_visible(clips_pill_pause, counting ? FALSE : TRUE);
    gtk_widget_set_visible(clips_pill_restart, counting ? FALSE : TRUE);
    gtk_widget_set_visible(clips_pill_stop, counting ? FALSE : TRUE);
    gtk_button_set_label(GTK_BUTTON(clips_pill_discard), counting ? "Cancel" : "Discard");

    gtk_widget_set_visible(GTK_WIDGET(clips_pill_win), TRUE);
    HelmLinuxUiNoteWindow("clips_pill", true, clips_pill_layer, "none", label);
    free(a->buf); free(a);
}

void helm_clips_pill(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmLinuxUiDispatch(render_clips_pill_ui, a);
}

// --- Camera bubble (non-focus-stealing circular overlay) ----------------------------------------------------------------

static void render_clips_bubble_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (a->len == 0) {
        if (clips_bubble_win) gtk_widget_set_visible(GTK_WIDGET(clips_bubble_win), FALSE);
        HelmLinuxUiNoteWindow("clips_bubble", false, clips_bubble_layer, "none", "");
        free(a->buf); free(a);
        return;
    }
    if (!HelmLinuxUiReady()) { free(a->buf); free(a); return; }
    int r = (int)HelmJsonFieldNum(a->buf, a->len, "r", 64);
    if (r < 24) r = 64;
    if (!clips_bubble_win) {
        GtkWidget *w = gtk_window_new();
        clips_bubble_win = GTK_WINDOW(w);
        gtk_window_set_title(clips_bubble_win, "Helm Camera");
        gtk_window_set_default_size(clips_bubble_win, r * 2, r * 2);
        clips_bubble_layer = HelmLinuxUiConfigureOverlay(clips_bubble_win, false, false, true, 0, 24);
        GtkWidget *b = gtk_box_new(GTK_ORIENTATION_VERTICAL, 0);
        gtk_widget_add_css_class(b, "helm-bubble");
        gtk_widget_set_size_request(b, r * 2, r * 2);
        gtk_window_set_child(clips_bubble_win, b);
    }
    gtk_widget_set_visible(GTK_WIDGET(clips_bubble_win), TRUE);
    HelmLinuxUiNoteWindow("clips_bubble", true, clips_bubble_layer, "none", "camera");
    free(a->buf); free(a);
}

void helm_clips_bubble(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmLinuxUiDispatch(render_clips_bubble_ui, a);
}

// --- Save dialog (`helm_clips_place`) & clipboard (`helm_clips_copy`) ---------------------------------------------------

static void on_save_done(GObject *src, GAsyncResult *res, gpointer user) {
    (void)user;
    GFile *f = gtk_file_dialog_save_finish(GTK_FILE_DIALOG(src), res, NULL);
    if (f) {
        char *path = g_file_get_path(f);
        HelmLinuxPost("clips", "place", path ? path : "");
        g_free(path);
        g_object_unref(f);
    } else {
        HelmLinuxPost("clips", "place", "");
    }
}

static void show_place_ui(void *raw) {
    TextArg *a = (TextArg *)raw;
    if (!a) return;
    if (!HelmLinuxUiReady()) {
        HelmLinuxPost("clips", "place", "");
        free(a->buf); free(a);
        return;
    }
    char name[256] = "clip.mp4";
    HelmJsonFieldStr(a->buf, a->len, "name", name, sizeof(name));
    GtkFileDialog *dlg = gtk_file_dialog_new();
    gtk_file_dialog_set_title(dlg, "Export Clip");
    gtk_file_dialog_set_initial_name(dlg, name);
    gtk_file_dialog_save(dlg, clips_panel_win, NULL, on_save_done, NULL);
    g_object_unref(dlg);
    free(a->buf); free(a);
}

void helm_clips_place(const uint8_t *json, size_t len) {
    TextArg *a = make_arg(json, len);
    if (a) HelmLinuxUiDispatch(show_place_ui, a);
}

void helm_clips_copy(const uint8_t *text, size_t len) {
    if (!text || len == 0) return;
    char *copy = malloc(len + 1);
    if (!copy) return;
    memcpy(copy, text, len);
    copy[len] = '\0';
    HelmLinuxUiCopyText(copy);
    free(copy);
}
