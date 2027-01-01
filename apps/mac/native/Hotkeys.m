// AppKit's part of the hotkeys module (src/hotkeys.blood): Carbon's hotkeys, and an event tap that only listens.
//
// The tap says that a modifier changed, and once that something else happened while the one we wait for was down. Which key
// that was never leaves this file.
#import "Helm.h"
#import <Carbon/Carbon.h>

static NSMutableDictionary<NSNumber *, NSValue *> *held;

static OSStatus pressed(EventHandlerCallRef next, EventRef event, void *context) {
    (void)next; (void)context;
    EventHotKeyID hotkey;
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL, sizeof hotkey, NULL, &hotkey) != noErr) return eventNotHandledErr;
    HelmPost(@"hotkeys", @"pressed", [NSString stringWithFormat:@"%u", hotkey.id]);
    return noErr;
}

/// Takes a combination for this app, `mods` as Carbon has them. 0, or macOS's number for why not.
int32_t helm_hotkeys_on(uint32_t number, uint32_t code, uint32_t mods) {
    __block OSStatus said;
    HelmMainSync(^{
        if (!held) {
            held = [NSMutableDictionary new];
            EventTypeSpec kind = {kEventClassKeyboard, kEventHotKeyPressed};
            InstallEventHandler(GetApplicationEventTarget(), pressed, 1, &kind, NULL, NULL);
        }
        EventHotKeyRef made = NULL;
        said = RegisterEventHotKey(code, mods, (EventHotKeyID){'helm', number}, GetApplicationEventTarget(), 0, &made);
        if (said == noErr) held[@(number)] = [NSValue valueWithPointer:made];
    });
    return said;
}

void helm_hotkeys_off(uint32_t number) {
    HelmMainSync(^{
        EventHotKeyRef had = held[@(number)].pointerValue;
        if (had) UnregisterEventHotKey(had);
        [held removeObjectForKey:@(number)];
    });
}

#pragma mark - A lone modifier

/// Its thread has nothing else to do: a tap that is slow to answer is switched off by macOS.
static NSThread *listener;
static CFRunLoopRef loop;
static CFMachPortRef tap;
static uint32_t target;
static BOOL armed;

static BOOL mayListen(void) { return AXIsProcessTrusted() || CGPreflightListenEventAccess(); }

static CGEventRef happened(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *context) {
    (void)proxy; (void)context;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        // Also what comes when the permission is taken away.
        if (type == kCGEventTapDisabledByUserInput && !mayListen()) { HelmPost(@"hotkeys", @"lost", @"denied"); return event; }
        if (tap) CGEventTapEnable(tap, true);
        if (!tap || !CGEventTapIsEnabled(tap)) HelmPost(@"hotkeys", @"lost", @"disabled");
    } else if (type == kCGEventFlagsChanged) { @autoreleasepool {
        uint32_t code = (uint32_t)CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
        armed = code == target;
        HelmPost(@"hotkeys", @"flags", [NSString stringWithFormat:@"%u %llu", code, (unsigned long long)CGEventGetFlags(event)]);
    }} else if (armed) {
        armed = NO;
        HelmPost(@"hotkeys", @"other", @"");
    }
    return event;
}

void helm_hotkeys_deaf(void) {
    if (!listener) return;
    listener = nil;
    CFRunLoopRef had = loop;
    // On its own thread, so that nothing is let go of while an event is being handled.
    CFRunLoopPerformBlock(had, kCFRunLoopCommonModes, ^{ CFRunLoopStop(had); });
    CFRunLoopWakeUp(had);
}

/// 0: listens. 1: macOS doesn't allow it. 2: it does, and still says no. Making a tap without the permission would open macOS's
/// own question, so that is looked at first.
int32_t helm_hotkeys_listen(uint32_t code) {
    helm_hotkeys_deaf();
    if (!mayListen()) return 1;
    dispatch_semaphore_t started = dispatch_semaphore_create(0);
    __block BOOL works = NO;
    NSThread *thread = [[NSThread alloc] initWithBlock:^{
        CGEventMask kinds = CGEventMaskBit(kCGEventFlagsChanged) | CGEventMaskBit(kCGEventKeyDown) | CGEventMaskBit(kCGEventLeftMouseDown)
            | CGEventMaskBit(kCGEventRightMouseDown) | CGEventMaskBit(kCGEventOtherMouseDown);
        CFMachPortRef made = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap, kCGEventTapOptionListenOnly, kinds, happened, NULL);
        if (!made) { dispatch_semaphore_signal(started); return; }
        tap = made;
        target = code;
        armed = NO;
        loop = CFRunLoopGetCurrent();
        CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, made, 0);
        CFRunLoopAddSource(loop, source, kCFRunLoopCommonModes);
        CGEventTapEnable(made, true);
        works = YES;
        dispatch_semaphore_signal(started);
        CFRunLoopRun();
        CGEventTapEnable(made, false);
        CFMachPortInvalidate(made);
        CFRelease(source);
        CFRelease(made);
        // Another one may listen by now.
        if (tap == made) tap = NULL;
    }];
    thread.name = @"helm hotkeys";
    [thread start];
    dispatch_semaphore_wait(started, DISPATCH_TIME_FOREVER);
    if (!works) return 2;
    listener = thread;
    return 0;
}
