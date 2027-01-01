// Linux permissions glue: Linux has no macOS-style pre-use TCC prompts; Wayland desktop portals
// prompt at use time. All desktop features (tray, notifications, sleep/wake, updater, GTK4 +
// gtk4-layer-shell windows, GlobalShortcuts/Hyprland/X11 hotkeys, PipeWire dictation & wtype/clipboard
// paste, ScreenCast/PipeWire clip recording) are implemented in their respective native/linux/*.c files.
#define _GNU_SOURCE
#include "HelmLinux.h"

#include <string.h>

int32_t helm_permissions_media(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 3; }
int32_t helm_permissions_screen(void) { return 1; }
int32_t helm_permissions_accessibility(void) { return 1; }
int32_t helm_permissions_notifications(void) { return 3; }
void helm_permissions_ask(const uint8_t *kind, size_t len) {
    char k[64] = "";
    if (len < sizeof(k)) { memcpy(k, kind, len); k[len] = '\0'; }
    HelmLinuxPost("permissions", "asked", k);
}
int32_t helm_permissions_open(const uint8_t *url, size_t len) { (void)url; (void)len; return 0; }
