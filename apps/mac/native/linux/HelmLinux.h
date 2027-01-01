// Shared internal declarations for the Linux native backend (apps/mac/native/linux/).
// Implements the same helm_* C ABI as apps/mac/native/Helm.h so apps/mac/src/*.blood runs unmodified.
#ifndef HELM_LINUX_H
#define HELM_LINUX_H

#include <dbus/dbus.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Core queue & helpers (App.c)
void    HelmLinuxPost(const char *to, const char *kind, const char *data);
int64_t HelmLinuxGive(const char *text, size_t len, uint8_t *out, size_t room);
void    HelmLinuxWake(void);
void    HelmLinuxMkdirP(const char *dir, unsigned int mode);
bool    HelmLinuxIsReleased(void);
bool    HelmLinuxBundleValue(const char *key, char *out, size_t cap);
void    HelmLinuxSpawnDetached(const char *prog, char *const argv[]);

// Session D-Bus: Tray + dbusmenu + shared session bus (Tray.c)
void            HelmLinuxTrayStart(void);
void            HelmLinuxTrayStop(void);
int             HelmLinuxTrayFd(void);
void            HelmLinuxTrayPump(void);
DBusConnection *HelmLinuxSessionBus(void);
void            HelmLinuxTrayApplyMenu(const char *json, size_t len);
void            HelmLinuxTrayApplyTitle(const char *title, size_t title_len, const char *tip, size_t tip_len);

// Notifications over org.freedesktop.Notifications (Notices.c)
void              HelmLinuxNoticesStart(DBusConnection *conn);
void              HelmLinuxNoticesPump(DBusConnection *conn);
void              HelmLinuxNoticesStop(void);
DBusHandlerResult HelmLinuxNoticesFilter(DBusConnection *conn, DBusMessage *msg, void *user);

// Sleep/wake over systemd-logind D-Bus with delay inhibitor lock (Power.c)
void HelmLinuxPowerStart(void);
void HelmLinuxPowerStop(void);
int  HelmLinuxPowerFd(void);
void HelmLinuxPowerPump(void);

// Links / FileManager1 / Ardia detection (Links.c)
bool HelmLinuxOpenFolderDbus(const char *path, bool reveal_item);
bool HelmLinuxFindExecutable(const char *name, char *out, size_t cap);

// Minimal JSON string/value helpers shared across C files (Tray.c)
const char *HelmJsonSkipWs(const char *p, const char *end);
const char *HelmJsonParseStr(const char *p, const char *end, char *out, size_t cap);
const char *HelmJsonSkipVal(const char *p, const char *end);
const char *HelmJsonRawVal(const char *p, const char *end, const char **start_out, size_t *len_out);

#endif
