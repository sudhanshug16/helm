"""Stands in for the desktop's tray on the scratch Helm app's own D-Bus. The menu, once it is asked for: <file>.json. A line "label" in <file>.click is a person's press on it."""
import dbus, dbus.service, json, os, sys
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib
DBusGMainLoop(set_as_default=True)
WATCHER, ITEM, MENU, base = "org.kde.StatusNotifierWatcher", "org.kde.StatusNotifierItem", "com.canonical.dbusmenu", sys.argv[1]
items = []
class Watcher(dbus.service.Object):
    @dbus.service.method(WATCHER, in_signature="s", sender_keyword="sender")
    def RegisterStatusNotifierItem(self, service, sender=None):
        items.append((sender, service) if service.startswith("/") else (service, "/StatusNotifierItem")); self.StatusNotifierItemRegistered(service)
    @dbus.service.method(WATCHER, in_signature="s")
    def RegisterStatusNotifierHost(self, service): pass
    @dbus.service.signal(WATCHER, signature="s")
    def StatusNotifierItemRegistered(self, service): pass
    @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="ss", out_signature="v")
    def Get(self, interface, name): return {"IsStatusNotifierHostRegistered": True, "ProtocolVersion": dbus.Int32(0), "RegisteredStatusNotifierItems": dbus.Array([a + b for a, b in items], signature="s")}[name]
    @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface): return {name: self.Get(interface, name) for name in ("IsStatusNotifierHostRegistered", "ProtocolVersion", "RegisteredStatusNotifierItems")}
def menu():
    service, path = items[-1]
    props = dbus.Interface(bus.get_object(service, path), "org.freedesktop.DBus.Properties")
    return dbus.Interface(bus.get_object(service, props.Get(ITEM, "Menu")), MENU), props
def rows():
    found, _ = menu(); _, (_, _, children) = found.GetLayout(0, -1, dbus.Array([], signature="s"))
    return found, [(int(id), {str(k): (str(v) if isinstance(v, str) else bool(v) if isinstance(v, dbus.Boolean) else int(v) if isinstance(v, int) else None) for k, v in p.items()}) for id, p, _ in children]
def look():
    try:
        if items:
            found, now = rows(); _, props = menu(); tip = props.Get(ITEM, "ToolTip")
            with open(base + ".part", "w") as file: json.dump({"tip": str(tip[2]), "rows": [p for _, p in now]}, file)
            os.replace(base + ".part", base + ".json")
            if os.path.exists(base + ".click"):
                with open(base + ".click") as file: wanted = file.read().strip()
                os.remove(base + ".click")
                for id, p in now:
                    if p.get("label") == wanted: found.Event(id, "clicked", dbus.Int32(0), dbus.UInt32(0)); break
    except dbus.DBusException as error: print("tray", error, file=sys.stderr)
    return True
bus = dbus.SessionBus(); held = dbus.service.BusName(WATCHER, bus); Watcher(bus, "/StatusNotifierWatcher"); GLib.timeout_add(250, look); GLib.MainLoop().run()
