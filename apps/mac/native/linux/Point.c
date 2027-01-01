// Linux GTK4 + gtk4-layer-shell Ask Helm composer and full-screen pointing/region overlay (`helm_point_do`).
// Mirrors apps/mac/native/Point.m. Screen capture & active-window inspection are hooked in Step 5.
#define _GNU_SOURCE
#include "HelmLinuxUi.h"

#include <gtk4-layer-shell.h>

#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <time.h>

// Composer widgets
static GtkWindow *point_win = NULL;
static GtkWidget *point_ctx_box = NULL;
static GtkWidget *point_ctx_lbl = NULL;
static GtkWidget *point_drop_btn = NULL;
static GtkWidget *point_pick_btn = NULL;
static GtkWidget *point_entry = NULL;
static GtkWidget *point_mic_btn = NULL;
static GtkWidget *point_send_btn = NULL;
static GtkWidget *point_open_btn = NULL;
static GtkWidget *point_err_lbl = NULL;
static bool       point_layer = false;

// Full-screen pointing / region selection overlay
static GtkWindow *mark_win = NULL;
static GtkWidget *mark_area = NULL;
static bool       mark_layer = false;
static bool       mark_fixed = false;
static double     mark_bx = 0, mark_by = 0, mark_bw = 0, mark_bh = 0;
static bool       dragging = false;
static double     drag_sx = 0, drag_sy = 0, drag_cx = 0, drag_cy = 0;

static void send_question(void) {
    if (!point_entry) return;
    const char *text = gtk_editable_get_text(GTK_EDITABLE(point_entry));
    if (text && *text) HelmLinuxPost("point", "ask", text);
}

static void on_point_btn(GtkButton *btn, gpointer data) {
    (void)btn;
    const char *kind = (const char *)data;
    if (!kind) return;
    if (strcmp(kind, "ask") == 0) send_question();
    else HelmLinuxPost("point", kind, "");
}

static gboolean on_point_key(GtkEventControllerKey *ctrl, guint keyval, guint keycode, GdkModifierType state, gpointer data) {
    (void)ctrl; (void)keycode; (void)state; (void)data;
    if (keyval == GDK_KEY_Escape) { HelmLinuxPost("point", "close", ""); return TRUE; }
    if (keyval == GDK_KEY_Return || keyval == GDK_KEY_KP_Enter) { send_question(); return TRUE; }
    return FALSE;
}

static gboolean on_point_close_req(GtkWindow *w, gpointer data) {
    (void)w; (void)data;
    HelmLinuxPost("point", "close", "");
    return TRUE;
}

static void ensure_point_window(void) {
    if (point_win) return;
    GtkWidget *win = gtk_window_new();
    point_win = GTK_WINDOW(win);
    gtk_window_set_title(point_win, "Ask Helm");
    gtk_window_set_default_size(point_win, 540, 120);
    point_layer = HelmLinuxUiConfigureOverlay(point_win, true, true, false, 140, 0);

    GtkEventController *keys = gtk_event_controller_key_new();
    gtk_event_controller_set_propagation_phase(keys, GTK_PHASE_CAPTURE);
    g_signal_connect(keys, "key-pressed", G_CALLBACK(on_point_key), NULL);
    gtk_widget_add_controller(win, keys);
    g_signal_connect(win, "close-request", G_CALLBACK(on_point_close_req), NULL);

    GtkWidget *card = gtk_box_new(GTK_ORIENTATION_VERTICAL, 10);
    gtk_widget_add_css_class(card, "helm-card");
    gtk_widget_set_size_request(card, 540, 110);

    // Top bar: context badge + Point at screen + Close
    GtkWidget *top = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
    GtkWidget *ctx_box = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 6);
    gtk_widget_add_css_class(ctx_box, "helm-badge");
    GtkWidget *ctx_lbl = gtk_label_new("");
    gtk_label_set_ellipsize(GTK_LABEL(ctx_lbl), PANGO_ELLIPSIZE_END);
    gtk_box_append(GTK_BOX(ctx_box), ctx_lbl);
    GtkWidget *drop = gtk_button_new_with_label("×");
    gtk_button_set_has_frame(GTK_BUTTON(drop), FALSE);
    g_signal_connect(drop, "clicked", G_CALLBACK(on_point_btn), (gpointer)"drop");
    gtk_box_append(GTK_BOX(ctx_box), drop);
    point_ctx_box = ctx_box;
    point_ctx_lbl = ctx_lbl;
    point_drop_btn = drop;
    gtk_box_append(GTK_BOX(top), ctx_box);

    GtkWidget *spacer = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 0);
    gtk_widget_set_hexpand(spacer, TRUE);
    gtk_box_append(GTK_BOX(top), spacer);

    GtkWidget *pick = gtk_button_new_with_label("Point at screen");
    g_signal_connect(pick, "clicked", G_CALLBACK(on_point_btn), (gpointer)"point");
    point_pick_btn = pick;
    gtk_box_append(GTK_BOX(top), pick);

    GtkWidget *close = gtk_button_new_with_label("×");
    gtk_button_set_has_frame(GTK_BUTTON(close), FALSE);
    g_signal_connect(close, "clicked", G_CALLBACK(on_point_btn), (gpointer)"close");
    gtk_box_append(GTK_BOX(top), close);
    gtk_box_append(GTK_BOX(card), top);

    // Input row
    GtkWidget *inrow = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
    GtkWidget *entry = gtk_entry_new();
    gtk_entry_set_placeholder_text(GTK_ENTRY(entry), "Ask Helm about what's on screen…");
    gtk_widget_set_hexpand(entry, TRUE);
    point_entry = entry;
    gtk_box_append(GTK_BOX(inrow), entry);

    GtkWidget *mic = gtk_button_new_with_label("Mic");
    g_signal_connect(mic, "clicked", G_CALLBACK(on_point_btn), (gpointer)"mic");
    point_mic_btn = mic;
    gtk_box_append(GTK_BOX(inrow), mic);

    GtkWidget *send = gtk_button_new_with_label("Ask");
    gtk_widget_add_css_class(send, "suggested-action");
    g_signal_connect(send, "clicked", G_CALLBACK(on_point_btn), (gpointer)"ask");
    point_send_btn = send;
    gtk_box_append(GTK_BOX(inrow), send);
    gtk_box_append(GTK_BOX(card), inrow);

    // Footer: error + Open in Ardia
    GtkWidget *foot = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
    GtkWidget *err = gtk_label_new("");
    gtk_widget_add_css_class(err, "helm-error");
    gtk_widget_set_hexpand(err, TRUE);
    gtk_label_set_xalign(GTK_LABEL(err), 0.0f);
    gtk_label_set_wrap(GTK_LABEL(err), TRUE);
    point_err_lbl = err;
    gtk_box_append(GTK_BOX(foot), err);

    GtkWidget *open = gtk_button_new_with_label("Open in Ardia");
    g_signal_connect(open, "clicked", G_CALLBACK(on_point_btn), (gpointer)"open");
    point_open_btn = open;
    gtk_box_append(GTK_BOX(foot), open);
    gtk_box_append(GTK_BOX(card), foot);

    gtk_window_set_child(point_win, card);
}

// --- Full-screen pointing / region selection overlay --------------------------------------------------------------------

static void draw_mark(GtkDrawingArea *area, cairo_t *cr, int width, int height, gpointer data) {
    (void)area; (void)data;
    // Slight dimming when selecting; clear when fixed.
    if (!mark_fixed) {
        cairo_set_source_rgba(cr, 0.0, 0.0, 0.0, 0.16);
        cairo_rectangle(cr, 0, 0, width, height);
        cairo_fill(cr);
    }
    double rx = mark_bx, ry = mark_by, rw = mark_bw, rh = mark_bh;
    if (dragging) {
        rx = fmin(drag_sx, drag_cx);
        ry = fmin(drag_sy, drag_cy);
        rw = fabs(drag_cx - drag_sx);
        rh = fabs(drag_cy - drag_sy);
    }
    if (rw >= 4 && rh >= 4) {
        cairo_set_source_rgba(cr, 0.39, 0.40, 0.95, 0.18);
        cairo_rectangle(cr, rx, ry, rw, rh);
        cairo_fill(cr);
        cairo_set_source_rgba(cr, 0.50, 0.55, 1.0, 0.95);
        cairo_set_line_width(cr, 2.0);
        cairo_rectangle(cr, rx + 1.0, ry + 1.0, rw - 2.0, rh - 2.0);
        cairo_stroke(cr);
    }
}

static gboolean on_mark_key(GtkEventControllerKey *ctrl, guint keyval, guint keycode, GdkModifierType state, gpointer data) {
    (void)ctrl; (void)keycode; (void)state; (void)data;
    if (keyval == GDK_KEY_Escape) { HelmLinuxPost("point", "cancel", ""); return TRUE; }
    return FALSE;
}

static void on_mark_motion(GtkEventControllerMotion *ctrl, double x, double y, gpointer data) {
    (void)ctrl; (void)data;
    if (mark_fixed) return;
    if (dragging) {
        drag_cx = x; drag_cy = y;
        if (mark_area) gtk_widget_queue_draw(mark_area);
        return;
    }
    char buf[96];
    snprintf(buf, sizeof(buf), "{\"x\":%.0f,\"y\":%.0f}", x, y);
    HelmLinuxPost("point", "at", buf);
}

static void on_mark_pressed(GtkGestureClick *g, int n_press, double x, double y, gpointer data) {
    (void)n_press; (void)data;
    if (mark_fixed) return;
    guint btn = gtk_gesture_single_get_current_button(GTK_GESTURE_SINGLE(g));
    if (btn == 3) { HelmLinuxPost("point", "cancel", ""); return; }
    if (btn == 1) {
        dragging = true;
        drag_sx = drag_cx = x;
        drag_sy = drag_cy = y;
        HelmLinuxPost("point", "drag", "");
    }
}

static void on_mark_released(GtkGestureClick *g, int n_press, double x, double y, gpointer data) {
    (void)g; (void)n_press; (void)data;
    if (mark_fixed || !dragging) return;
    dragging = false;
    drag_cx = x; drag_cy = y;
    double rw = fabs(drag_cx - drag_sx), rh = fabs(drag_cy - drag_sy);
    if (rw >= 6 && rh >= 6) {
        char buf[160];
        snprintf(buf, sizeof(buf), "{\"x\":%.0f,\"y\":%.0f,\"width\":%.0f,\"height\":%.0f}",
                 fmin(drag_sx, drag_cx), fmin(drag_sy, drag_cy), rw, rh);
        HelmLinuxPost("point", "region", buf);
    } else {
        HelmLinuxPost("point", "pick", "");
    }
    if (mark_area) gtk_widget_queue_draw(mark_area);
}

static void ensure_mark_window(void) {
    if (mark_win) return;
    GtkWidget *win = gtk_window_new();
    mark_win = GTK_WINDOW(win);
    gtk_window_set_title(mark_win, "Point at screen");
    mark_layer = HelmLinuxUiConfigureFullscreenOverlay(mark_win, true);

    GtkWidget *da = gtk_drawing_area_new();
    gtk_drawing_area_set_draw_func(GTK_DRAWING_AREA(da), draw_mark, NULL, NULL);
    mark_area = da;
    gtk_window_set_child(mark_win, da);

    GtkEventController *keys = gtk_event_controller_key_new();
    g_signal_connect(keys, "key-pressed", G_CALLBACK(on_mark_key), NULL);
    gtk_widget_add_controller(win, keys);

    GtkEventController *motion = gtk_event_controller_motion_new();
    g_signal_connect(motion, "motion", G_CALLBACK(on_mark_motion), NULL);
    gtk_widget_add_controller(da, motion);

    GtkGesture *click = gtk_gesture_click_new();
    gtk_gesture_single_set_button(GTK_GESTURE_SINGLE(click), 0);
    g_signal_connect(click, "pressed", G_CALLBACK(on_mark_pressed), NULL);
    g_signal_connect(click, "released", G_CALLBACK(on_mark_released), NULL);
    gtk_widget_add_controller(da, GTK_EVENT_CONTROLLER(click));
}

// --- Command dispatcher -------------------------------------------------------------------------------------------------

typedef struct PointArg {
    char  *what;
    char  *data;
    size_t data_len;
} PointArg;

typedef struct ShootArg {
    int  no;
    int  x, y, w, h;
    char path[4096];
} ShootArg;

static void *shoot_thread(void *raw) {
    ShootArg *s = (ShootArg *)raw;
    bool ok = HelmLinuxTakeScreenshot(s->path, s->x, s->y, s->w, s->h);
    struct stat st;
    if (ok && stat(s->path, &st) == 0 && st.st_size > 0) {
        char resp[4352];
        snprintf(resp, sizeof(resp),
                 "{\"no\":%d,\"picture\":{\"path\":\"%s\",\"width\":%d,\"height\":%d,\"size\":%llu}}",
                 s->no, s->path, s->w > 0 ? s->w : 1280, s->h > 0 ? s->h : 720, (unsigned long long)st.st_size);
        HelmLinuxPost("point", "shot", resp);
    } else {
        char resp[64];
        snprintf(resp, sizeof(resp), "{\"no\":%d}", s->no);
        HelmLinuxPost("point", "shot", resp);
    }
    free(s);
    return NULL;
}

static void point_do_ui(void *raw) {
    PointArg *a = (PointArg *)raw;
    if (!a) return;

    if (strcmp(a->what, "look") == 0) {
        int x = 0, y = 0, w = 1280, h = 720;
        HelmLinuxUiPrimaryMonitor(&x, &y, &w, &h);
        uint8_t rnd[8];
        if (getrandom(rnd, sizeof(rnd), 0) != (ssize_t)sizeof(rnd)) memset(rnd, 0x42, sizeof(rnd));
        char luck[17];
        for (int i = 0; i < 8; i++) snprintf(luck + i * 2, 3, "%02x", rnd[i]);
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        unsigned long long at_ms = (unsigned long long)ts.tv_sec * 1000ULL + (unsigned long long)(ts.tv_nsec / 1000000L);
        char json[512];
        snprintf(json, sizeof(json),
                 "{\"screens\":[{\"bounds\":{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d},\"work\":{\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d}}],\"x\":%d,\"y\":%d,\"own\":false,\"at\":%llu,\"luck\":\"%s\"}",
                 x, y, w, h, x, y, w, h, x + w / 2, y + h / 2, at_ms, luck);
        HelmLinuxPost("point", "looked", json);
    } else if (strcmp(a->what, "show") == 0) {
        if (!HelmLinuxUiReady()) {
            HelmLinuxUiNoteWindow("point", false, false, "exclusive", "headless");
        } else {
            ensure_point_window();
            char kind[32] = "plain", app[128] = "", detail[256] = "", hint[128] = "", err[512] = "";
            HelmJsonFieldStr(a->data, a->data_len, "kind", kind, sizeof(kind));
            HelmJsonFieldStr(a->data, a->data_len, "app", app, sizeof(app));
            HelmJsonFieldStr(a->data, a->data_len, "detail", detail, sizeof(detail));
            HelmJsonFieldStr(a->data, a->data_len, "hint", hint, sizeof(hint));
            HelmJsonFieldStr(a->data, a->data_len, "error", err, sizeof(err));
            bool reading = HelmJsonFieldBool(a->data, a->data_len, "reading", false);
            bool can_drop = HelmJsonFieldBool(a->data, a->data_len, "can_drop", false);
            bool can_point = HelmJsonFieldBool(a->data, a->data_len, "can_point", false);
            bool can_dictate = HelmJsonFieldBool(a->data, a->data_len, "can_dictate", false);
            bool busy = HelmJsonFieldBool(a->data, a->data_len, "busy", false);
            bool can_open = HelmJsonFieldBool(a->data, a->data_len, "can_open", false);

            char badge[384] = "";
            if (reading) snprintf(badge, sizeof(badge), "Reading screen…");
            else if (app[0] && detail[0]) snprintf(badge, sizeof(badge), "%s · %s", app, detail);
            else if (app[0]) snprintf(badge, sizeof(badge), "%s", app);
            else if (detail[0]) snprintf(badge, sizeof(badge), "%s", detail);
            gtk_label_set_text(GTK_LABEL(point_ctx_lbl), badge);
            gtk_widget_set_visible(point_ctx_box, badge[0] ? TRUE : FALSE);
            gtk_widget_set_visible(point_drop_btn, can_drop ? TRUE : FALSE);
            gtk_widget_set_visible(point_pick_btn, can_point ? TRUE : FALSE);
            gtk_widget_set_visible(point_mic_btn, can_dictate ? TRUE : FALSE);
            gtk_widget_set_visible(point_open_btn, can_open ? TRUE : FALSE);
            gtk_widget_set_sensitive(point_send_btn, busy ? FALSE : TRUE);
            gtk_widget_set_sensitive(point_entry, busy ? FALSE : TRUE);
            if (hint[0]) gtk_entry_set_placeholder_text(GTK_ENTRY(point_entry), hint);
            gtk_label_set_text(GTK_LABEL(point_err_lbl), err);
            gtk_widget_set_visible(point_err_lbl, err[0] ? TRUE : FALSE);

            if (!gtk_widget_get_visible(GTK_WIDGET(point_win))) {
                gtk_window_present(point_win);
                gtk_widget_grab_focus(point_entry);
            }
            HelmLinuxUiNoteWindow("point", true, point_layer, "exclusive", kind);
        }
    } else if (strcmp(a->what, "insert") == 0) {
        if (point_entry && a->data && a->data[0]) {
            const char *cur = gtk_editable_get_text(GTK_EDITABLE(point_entry));
            size_t cl = cur ? strlen(cur) : 0;
            char *joined = malloc(cl + a->data_len + 3);
            if (joined) {
                if (cl > 0) snprintf(joined, cl + a->data_len + 3, "%s %s", cur, a->data);
                else snprintf(joined, cl + a->data_len + 3, "%s", a->data);
                gtk_editable_set_text(GTK_EDITABLE(point_entry), joined);
                free(joined);
            }
        }
    } else if (strcmp(a->what, "focus") == 0) {
        if (point_win) {
            gtk_window_present(point_win);
            if (point_entry) gtk_widget_grab_focus(point_entry);
        }
    } else if (strcmp(a->what, "mark") == 0) {
        if (HelmLinuxUiReady()) {
            ensure_mark_window();
            mark_fixed = HelmJsonFieldBool(a->data, a->data_len, "fixed", false);
            const char *bs = NULL;
            size_t bl = 0;
            mark_bx = mark_by = mark_bw = mark_bh = 0;
            if (HelmJsonFieldRaw(a->data, a->data_len, "bounds", &bs, &bl)) {
                mark_bx = HelmJsonFieldNum(bs, bl, "x", 0);
                mark_by = HelmJsonFieldNum(bs, bl, "y", 0);
                mark_bw = HelmJsonFieldNum(bs, bl, "width", 0);
                mark_bh = HelmJsonFieldNum(bs, bl, "height", 0);
            }
            if (mark_layer) {
                gtk_layer_set_keyboard_mode(mark_win, mark_fixed ? GTK_LAYER_SHELL_KEYBOARD_MODE_NONE : GTK_LAYER_SHELL_KEYBOARD_MODE_EXCLUSIVE);
            }
            gtk_window_present(mark_win);
            if (mark_area) gtk_widget_queue_draw(mark_area);
            HelmLinuxUiNoteWindow("point_mark", true, mark_layer, mark_fixed ? "none" : "exclusive", mark_fixed ? "fixed" : "selecting");
        }
    } else if (strcmp(a->what, "unmark") == 0) {
        dragging = false;
        if (mark_win) gtk_widget_set_visible(GTK_WIDGET(mark_win), FALSE);
        HelmLinuxUiNoteWindow("point_mark", false, mark_layer, "none", "");
    } else if (strcmp(a->what, "close") == 0) {
        dragging = false;
        if (mark_win) gtk_widget_set_visible(GTK_WIDGET(mark_win), FALSE);
        if (point_win) {
            gtk_widget_set_visible(GTK_WIDGET(point_win), FALSE);
            if (point_entry) gtk_editable_set_text(GTK_EDITABLE(point_entry), "");
        }
        HelmLinuxUiNoteWindow("point_mark", false, mark_layer, "none", "");
        HelmLinuxUiNoteWindow("point", false, point_layer, "exclusive", "");
    } else if (strcmp(a->what, "front") == 0) {
        char resp[4096] = "";
        if (HelmLinuxHyprIpc("j/activewindow", resp, sizeof(resp)) && resp[0] == '{') {
            char cls[128] = "", title[256] = "";
            HelmJsonFieldStr(resp, strlen(resp), "class", cls, sizeof(cls));
            HelmJsonFieldStr(resp, strlen(resp), "title", title, sizeof(title));
            if (cls[0] || title[0]) {
                char msg[1024];
                snprintf(msg, sizeof(msg), "{\"is\":\"yes\",\"target\":{\"app\":\"%s\",\"window\":\"%s\"}}",
                         cls[0] ? cls : title, title);
                HelmLinuxPost("point", "front", msg);
                HelmLinuxPost("point", "text", "{\"is\":\"yes\",\"target\":{}}");
            } else {
                HelmLinuxPost("point", "front", "{\"is\":\"none\"}");
            }
        } else {
            HelmLinuxPost("point", "front", "{\"is\":\"none\"}");
        }
    } else if (strcmp(a->what, "hit") == 0) {
        int no = (int)HelmJsonFieldNum(a->data, a->data_len, "no", 0);
        char resp[64];
        snprintf(resp, sizeof(resp), "{\"no\":%d,\"is\":\"untrusted\"}", no);
        HelmLinuxPost("point", "hit", resp);
    } else if (strcmp(a->what, "shoot") == 0) {
        ShootArg *s = calloc(1, sizeof(ShootArg));
        if (s) {
            s->no = (int)HelmJsonFieldNum(a->data, a->data_len, "no", 0);
            HelmJsonFieldStr(a->data, a->data_len, "path", s->path, sizeof(s->path));
            const char *as = NULL; size_t al = 0;
            if (HelmJsonFieldRaw(a->data, a->data_len, "area", &as, &al)) {
                s->x = (int)HelmJsonFieldNum(as, al, "x", 0);
                s->y = (int)HelmJsonFieldNum(as, al, "y", 0);
                s->w = (int)HelmJsonFieldNum(as, al, "width", 0);
                s->h = (int)HelmJsonFieldNum(as, al, "height", 0);
            }
            pthread_t t;
            if (pthread_create(&t, NULL, shoot_thread, s) == 0) pthread_detach(t);
            else free(s);
        }
    }

    free(a->what);
    free(a->data);
    free(a);
}

void helm_point_do(const uint8_t *what, size_t what_len, const uint8_t *data, size_t data_len) {
    PointArg *a = calloc(1, sizeof(PointArg));
    if (!a) return;
    a->what = malloc(what_len + 1);
    a->data = malloc(data_len + 1);
    if (!a->what || !a->data) { free(a->what); free(a->data); free(a); return; }
    if (what_len) memcpy(a->what, what, what_len);
    a->what[what_len] = '\0';
    if (data_len) memcpy(a->data, data, data_len);
    a->data[data_len] = '\0';
    a->data_len = data_len;
    HelmLinuxUiDispatch(point_do_ui, a);
}
