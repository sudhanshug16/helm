"""Presses real X keys on a private display: xkey.py DISPLAY ctrl 3   /   xkey.py DISPLAY click|rclick|move|drag|swift|hold X Y [X Y]   /   xkey.py DISPLAY drop   /   xkey.py DISPLAY ctrlclick X Y   /   xkey.py DISPLAY type TEXT"""
import ctypes, sys, time
display = sys.argv[1]
assert display.startswith(":") and int(display[1:]) >= 200, "private displays only"
x = ctypes.CDLL("libX11.so.6"); t = ctypes.CDLL("libXtst.so.6")
x.XOpenDisplay.restype = ctypes.c_void_p; x.XStringToKeysym.restype = ctypes.c_ulong
x.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]; x.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
t.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
t.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
t.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
# On the US layout an Xvfb starts with.
NAMES = {" ": b"space", ":": b"colon", "/": b"slash", ".": b"period", "-": b"minus"}; SHIFTED = ":"
d = x.XOpenDisplay(display.encode()); assert d
def flush(): x.XSync(d, 0); time.sleep(.03)
if sys.argv[2] == "rclick":
    t.XTestFakeMotionEvent(d, -1, int(sys.argv[3]), int(sys.argv[4]), 0); flush()
    for down in (1, 0): t.XTestFakeButtonEvent(d, 3, down, 0); flush()
elif sys.argv[2] in ("click", "ctrlclick"):
    ctrl = [x.XKeysymToKeycode(d, x.XStringToKeysym(b"Control_L"))] if sys.argv[2] == "ctrlclick" else []
    t.XTestFakeMotionEvent(d, -1, int(sys.argv[3]), int(sys.argv[4]), 0); flush()
    for c in ctrl: t.XTestFakeKeyEvent(d, c, 1, 0); flush()
    for down in (1, 0): t.XTestFakeButtonEvent(d, 1, down, 0); flush()
    for c in ctrl: t.XTestFakeKeyEvent(d, c, 0, 0); flush()
elif sys.argv[2] == "move":
    # Two steps, so the window sees the pointer move and not only arrive.
    for x_, y_ in zip(map(int, sys.argv[3::2]), map(int, sys.argv[4::2])):
        for off in (3, 0): t.XTestFakeMotionEvent(d, -1, x_ + off, y_, 0); flush()
elif sys.argv[2] == "wheel":
    # Down, over X Y, N notches.
    t.XTestFakeMotionEvent(d, -1, int(sys.argv[3]), int(sys.argv[4]), 0); flush()
    for _ in range(int(sys.argv[5])):
        for down in (1, 0): t.XTestFakeButtonEvent(d, 5, down, 0); flush()
elif sys.argv[2] == "drop": t.XTestFakeButtonEvent(d, 1, 0, 0); flush()
elif sys.argv[2] in ("drag", "swift", "hold"):
    x0, y0, x1, y1 = map(int, sys.argv[3:7]); t.XTestFakeMotionEvent(d, -1, x0, y0, 0); flush(); t.XTestFakeButtonEvent(d, 1, 1, 0); flush()
    for step in range(1, 13): t.XTestFakeMotionEvent(d, -1, x0 + (x1 - x0) * step // 12, y0 + (y1 - y0) * step // 12, 0); flush()
    if sys.argv[2] != "hold": time.sleep(.2 if sys.argv[2] == "drag" else 0); t.XTestFakeButtonEvent(d, 1, 0, 0); flush()
elif sys.argv[2] == "type":
    for char in sys.argv[3]:
        c = x.XKeysymToKeycode(d, x.XStringToKeysym(NAMES.get(char, char.encode())))
        keys = [x.XKeysymToKeycode(d, x.XStringToKeysym(b"Shift_L")), c] if char in SHIFTED else [c]
        for down, order in ((1, keys), (0, keys[::-1])):
            for key in order: t.XTestFakeKeyEvent(d, key, down, 0); x.XSync(d, 0); time.sleep(.012)
else:
    names = {"ctrl": "Control_L", "alt": "Alt_L", "shift": "Shift_L"}
    codes = [x.XKeysymToKeycode(d, x.XStringToKeysym(names.get(k, k).encode())) for k in sys.argv[2:]]
    for c in codes: t.XTestFakeKeyEvent(d, c, 1, 0); flush()
    for c in reversed(codes): t.XTestFakeKeyEvent(d, c, 0, 0); flush()
