// Internal GTK4 helper declarations shared across Ui.c, Setup.c, Search.c, Point.c, and Pills.c.
#ifndef HELM_LINUX_UI_H
#define HELM_LINUX_UI_H

#include "HelmLinux.h"
#include <gtk/gtk.h>

bool HelmLinuxUiConfigureOverlay(GtkWindow *win, bool keyboard_exclusive, bool anchor_top, bool anchor_bottom, int margin_top, int margin_bottom);
bool HelmLinuxUiConfigureFullscreenOverlay(GtkWindow *win, bool keyboard_exclusive);
void HelmLinuxClosureFree(gpointer data, GClosure *closure);

#endif
