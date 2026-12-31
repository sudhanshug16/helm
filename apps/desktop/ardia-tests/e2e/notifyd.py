"""Stands in for the desktop's notifications on a scratch Ardia's own D-Bus: writes each one it is asked to show as a line of JSON."""
import dbus, dbus.service, json, os, sys
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib
DBusGMainLoop(set_as_default=True)
NAME, out = "org.freedesktop.Notifications", open(sys.argv[1], "a", buffering=1)
class Desktop(dbus.service.Object):
    last = 0
    @dbus.service.method(NAME, in_signature="susssasa{sv}i", out_signature="u")
    def Notify(self, app, replaces, icon, title, body, actions, hints, expires):
        Desktop.last += 1
        out.write(json.dumps({"id": Desktop.last, "title": str(title), "body": str(body), "silent": bool(hints.get("suppress-sound", False)), "actions": [str(a) for a in actions]}) + "\n")
        # A title that asks for it is clicked, as a person would.
        if "click me" in title and len(actions): GLib.timeout_add(300, lambda id=Desktop.last: self.ActionInvoked(id, actions[0]) and False)
        return Desktop.last
    @dbus.service.signal(NAME, signature="us")
    def ActionInvoked(self, id, action): return True
    @dbus.service.signal(NAME, signature="uu")
    def NotificationClosed(self, id, reason): return True
    @dbus.service.method(NAME, in_signature="u")
    def CloseNotification(self, id): out.write(json.dumps({"closed": int(id)}) + "\n"); self.NotificationClosed(id, 3)
    @dbus.service.method(NAME, out_signature="as")
    def GetCapabilities(self): return ["body", "actions", "sound"]
    @dbus.service.method(NAME, out_signature="ssss")
    def GetServerInformation(self): return ("test", "test", "1", "1.2")
# A number written to <file>.click is a person's click on that one.
def clicks():
    try:
        with open(sys.argv[1] + ".click") as file: asked = file.read().split()
        os.remove(sys.argv[1] + ".click")
        for id in asked: desktop.ActionInvoked(dbus.UInt32(int(id)), "default")
    except FileNotFoundError: pass
    return True
bus = dbus.SessionBus(); held = dbus.service.BusName(NAME, bus); desktop = Desktop(bus, "/org/freedesktop/Notifications"); GLib.timeout_add(100, clicks); GLib.MainLoop().run()
