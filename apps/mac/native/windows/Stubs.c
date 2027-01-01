// Windows permissions status probes (Windows has no macOS TCC pre-flight gates;
// privacy settings links live in Ui.c -> helm_permissions_open).
#include "HelmWin.h"

#include <string.h>

int32_t helm_permissions_media(const uint8_t *kind, size_t len) { (void)kind; (void)len; return 3; }
int32_t helm_permissions_screen(void) { return 1; }
int32_t helm_permissions_accessibility(void) { return 1; }
int32_t helm_permissions_notifications(void) { return 3; }

void helm_permissions_ask(const uint8_t *kind, size_t len) {
    char k[64] = "";
    if (kind && len < sizeof(k)) { memcpy(k, kind, len); k[len] = '\0'; }
    HelmWinPost("permissions", "asked", k);
}
