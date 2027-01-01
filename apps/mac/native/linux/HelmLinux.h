// Shared declarations for the Linux native backend (trial).
// Keeps the exact same helm_* ABI as apps/mac/native/Helm.h so apps/mac/src/*.blood runs unchanged.
#ifndef HELM_LINUX_H
#define HELM_LINUX_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Posts a NUL-delimited message (to\0kind\0data) to the Blood core queue.
void HelmLinuxPost(const char *to, const char *kind, const char *data);

// Copies text into the Blood core's output buffer and returns its byte length.
int64_t HelmLinuxGive(const char *text, size_t len, uint8_t *out, size_t room);

// Wakes the main loop in helm_run().
void HelmLinuxWake(void);

// D-Bus StatusNotifierItem + com.canonical.dbusmenu + org.freedesktop.Notifications (Tray.c).
void HelmLinuxTrayStart(void);
void HelmLinuxTrayStop(void);
int  HelmLinuxTrayFd(void);
void HelmLinuxTrayPump(void);
void HelmLinuxTrayApplyMenu(const char *json, size_t len);
void HelmLinuxTrayApplyTitle(const char *title, size_t title_len, const char *tip, size_t tip_len);
void HelmLinuxNotifyShow(const char *json, size_t len);

#endif
