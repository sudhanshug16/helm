// The app itself: the queue between AppKit and the Blood core, starting, opening links, asking a question, and ending.
#import "Helm.h"
#import <fcntl.h>
#import <signal.h>
#import <sys/file.h>
#import <unistd.h>

#pragma mark - The core's one queue

static NSCondition *gate;
static NSMutableArray<NSData *> *waiting;

__attribute__((constructor)) static void makeQueue(void) {
    gate = [NSCondition new];
    waiting = [NSMutableArray new];
}

static void put(NSData *message) {
    [gate lock];
    [waiting addObject:message];
    [gate signal];
    [gate unlock];
}

void HelmPost(NSString *to, NSString *kind, NSString *data) {
    // Neither a module's name nor a kind has a NUL in it, so the first two end the names.
    NSMutableData *message = [NSMutableData new];
    [message appendData:[to dataUsingEncoding:NSUTF8StringEncoding]];
    [message appendBytes:"" length:1];
    [message appendData:[kind dataUsingEncoding:NSUTF8StringEncoding]];
    [message appendBytes:"" length:1];
    [message appendData:[data ?: @"" dataUsingEncoding:NSUTF8StringEncoding allowLossyConversion:YES]];
    put(message);
}

void HelmPostJSON(NSString *to, NSString *kind, id json) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:json options:NSJSONWritingFragmentsAllowed error:nil];
    HelmPost(to, kind, [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]);
}

/// Blood's own threads post here too, so that everything the core hears comes in one order.
void helm_post(const uint8_t *message, size_t length) { @autoreleasepool { put([NSData dataWithBytes:message length:length]); } }

/// Waits for the next message, at most `timeout_ms`, or for ever when that is negative. 0: none came. Negative: it needs
/// a buffer of that many bytes, and is still there.
int64_t helm_next(int64_t timeout_ms, uint8_t *out, size_t room) { @autoreleasepool {
    NSDate *until = timeout_ms < 0 ? NSDate.distantFuture : [NSDate dateWithTimeIntervalSinceNow:timeout_ms / 1000.0];
    [gate lock];
    while (!waiting.count && [gate waitUntilDate:until]) {}
    NSData *message = waiting.firstObject;
    int64_t length = (int64_t)message.length;
    if (message && message.length <= room) {
        [message getBytes:out length:message.length];
        [waiting removeObjectAtIndex:0];
    } else length = -length;
    [gate unlock];
    return length;
}}

#pragma mark - Helpers

NSString *HelmText(const uint8_t *bytes, size_t length) {
    return length ? ([[NSString alloc] initWithBytes:bytes length:length encoding:NSUTF8StringEncoding] ?: @"") : @"";
}
id HelmJSON(const uint8_t *bytes, size_t length) {
    if (!length) return nil;
    return [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes length:length] options:NSJSONReadingFragmentsAllowed error:nil];
}
int64_t HelmGive(NSString *text, uint8_t *out, size_t room) {
    NSData *data = [text ?: @"" dataUsingEncoding:NSUTF8StringEncoding];
    if (data.length <= room) [data getBytes:out length:data.length];
    return (int64_t)data.length;
}
// Not the main dispatch queue: that one stands still for as long as a block of it shows a dialog.
void HelmMain(dispatch_block_t work) {
    CFRunLoopPerformBlock(CFRunLoopGetMain(), kCFRunLoopCommonModes, work);
    CFRunLoopWakeUp(CFRunLoopGetMain());
}
void HelmMainSync(dispatch_block_t work) {
    if (NSThread.isMainThread) { work(); return; }
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    HelmMain(^{ work(); dispatch_semaphore_signal(done); });
    dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
}

#pragma mark - The app

@interface HelmApp : NSObject <NSApplicationDelegate>
@end
static HelmApp *delegate;
/// macOS asked the app to end, as at a logout, and waits for the answer.
static BOOL asked;

@implementation HelmApp
- (void)applicationWillFinishLaunching:(NSNotification *)note { (void)note; HelmTrayStart(); HelmNoticesStart(); HelmPowerStart(); }
- (void)applicationDidFinishLaunching:(NSNotification *)note {
    // The event that started the app says whether that was macOS at login.
    NSAppleEventDescriptor *event = NSAppleEventManager.sharedAppleEventManager.currentAppleEvent;
    BOOL login = event.eventID == kAEOpenApplication && [event paramDescriptorForKeyword:keyAEPropData].enumCodeValue == keyAELaunchedAsLogInItem;
    BOOL link = ![note.userInfo[NSApplicationLaunchIsDefaultLaunchKey] boolValue];
    HelmPost(@"app", @"started", login ? @"login" : link ? @"link" : @"");
}
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
    (void)app;
    for (NSURL *url in urls) HelmPost(@"app", @"link", url.absoluteString);
}
- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible { (void)app; (void)visible; HelmPost(@"app", @"reopened", @""); return NO; }
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)app { (void)app; return NO; }
- (BOOL)applicationSupportsSecureRestorableState:(NSApplication *)app { (void)app; return YES; }
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
    (void)app;
    asked = YES;
    HelmPost(@"app", @"ending", @"");
    return NSTerminateLater;
}
- (void)quit:(id)sender { (void)sender; HelmPost(@"app", @"quit", @""); }
@end

/// Only seen while a window of Helm's is in front, but Copy, Paste and Close need it.
static NSMenu *mainMenu(void) {
    NSString *name = NSBundle.mainBundle.infoDictionary[@"CFBundleName"] ?: @"Helm";
    NSMenu *bar = [NSMenu new];
    NSMenu *(^add)(NSString *) = ^(NSString *title) {
        NSMenuItem *item = [bar addItemWithTitle:title action:nil keyEquivalent:@""];
        return item.submenu = [[NSMenu alloc] initWithTitle:title];
    };
    NSMenu *own = add(name);
    [own addItemWithTitle:[@"About " stringByAppendingString:name] action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [own addItem:NSMenuItem.separatorItem];
    [own addItemWithTitle:[@"Hide " stringByAppendingString:name] action:@selector(hide:) keyEquivalent:@"h"];
    [own addItemWithTitle:@"Hide Others" action:@selector(hideOtherApplications:) keyEquivalent:@"h"].keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
    [own addItem:NSMenuItem.separatorItem];
    [own addItemWithTitle:@"Quit Helm" action:@selector(quit:) keyEquivalent:@"q"].target = delegate;
    NSMenu *edit = add(@"Edit");
    [edit addItemWithTitle:@"Undo" action:@selector(undo:) keyEquivalent:@"z"];
    [edit addItemWithTitle:@"Redo" action:@selector(redo:) keyEquivalent:@"Z"];
    [edit addItem:NSMenuItem.separatorItem];
    [edit addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
    [edit addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
    [edit addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
    [edit addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
    NSMenu *window = add(@"Window");
    [window addItemWithTitle:@"Close" action:@selector(performClose:) keyEquivalent:@"w"];
    [window addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    return bar;
}

/// What a second copy of Helm tells the one that has the folder, which is named with it.
static NSString *const REOPEN = @"dev.helm.mac.reopen";
static NSString *room;
/// The file that says which Helm has the folder. A letter in it: that one is ending.
static int lock = -1;

/// Only one Helm at a time per data folder. False: another one has it and was told to come up, so this one must end. One
/// that is ending is waited for: helmd's updater ends the old Helm and opens the new one in the same moment.
int32_t helm_only_one(const uint8_t *folder, size_t length) { @autoreleasepool {
    room = HelmText(folder, length);
    NSString *path = [room stringByAppendingPathComponent:@"app.lock"];
    // Never closed: macOS lets go of it when the app ends, however that happens. A child must not keep it.
    lock = open(path.fileSystemRepresentation, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (lock < 0) return 1;
    char ending;
    // Longer than an ending may take: 25 seconds for a recording, and a few for helmd.
    for (int tries = 0; tries < 350; tries++) {
        if (!flock(lock, LOCK_EX | LOCK_NB)) { ftruncate(lock, 0); return 1; }
        if (pread(lock, &ending, 1, 0) != 1) break;
        usleep(100000);
    }
    // Opening the app's own bundle again would only find this process.
    if (![NSProcessInfo.processInfo.arguments containsObject:@"--helm-quiet"])
        [NSDistributedNotificationCenter.defaultCenter postNotificationName:REOPEN object:room userInfo:nil deliverImmediately:YES];
    return 0;
}}

void helm_ends(void) { if (lock >= 0) pwrite(lock, "e", 1, 0); }

static void caught(int signal) { (void)signal; }

/// `kill`, helmd's updater and a closed terminal end the app by a signal. Unanswered, that would cut a dictation short and leave
/// helmd running, which the next Helm would take for somebody else's.
void helm_signals(void) {
    static NSMutableArray *sources;
    sources = [NSMutableArray new];
    for (NSNumber *one in @[@SIGTERM, @SIGINT, @SIGHUP]) {
        // Not SIG_IGN: helmd and all it starts would inherit that.
        struct sigaction nothing = {.sa_handler = caught, .sa_flags = SA_RESTART};
        sigaction(one.intValue, &nothing, NULL);
        // Not the main queue: it stands still while a dialog is up.
        dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, one.unsignedLongValue, 0, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0));
        dispatch_source_set_event_handler(source, ^{ helm_ends(); HelmPost(@"app", @"ending", @""); });
        dispatch_resume(source);
        [sources addObject:source];
    }
}

/// Test builds only: a picture of each of the app's own windows, drawn by the app itself. So nothing of the screen is read, and
/// macOS has nothing to ask. What macOS puts behind a window (its blur) and its shadow are missing.
static void drawWindows(NSString *folder) {
    for (NSWindow *window in NSApp.windows) {
        NSView *view = window.contentView.superview ?: window.contentView;
        if (!window.visible || NSIsEmptyRect(view.bounds)) continue;
        NSBitmapImageRep *picture = [view bitmapImageRepForCachingDisplayInRect:view.bounds];
        [view cacheDisplayInRect:view.bounds toBitmapImageRep:picture];
        NSString *name = [NSString stringWithFormat:@"%@-%ld.png", window.className, (long)window.windowNumber];
        [[picture representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:[folder stringByAppendingPathComponent:name] atomically:YES];
    }
}

/// Test builds only: a key pressed in the front one of the app's panels, as if the person had: a name from the list, or letters.
/// It goes to that panel and nowhere else, and the keyboard stays where it is.
static void pressKey(NSString *name) {
    NSWindow *panel = nil;
    for (NSWindow *each in NSApp.windows) if (each.visible && each.canBecomeKeyWindow && [each isKindOfClass:NSPanel.class] && each.level >= panel.level) panel = each;
    NSDictionary *named = @{@"escape": @[@53, @"\x1b", @0], @"return": @[@36, @"\r", @0], @"down": @[@125, @"\uF701", @(NSEventModifierFlagFunction)], @"up": @[@126, @"\uF700", @(NSEventModifierFlagFunction)],
        @"cmd-p": @[@35, @"p", @(NSEventModifierFlagCommand)], @"cmd-a": @[@0, @"a", @(NSEventModifierFlagCommand)]};
    NSMutableArray *keys = [NSMutableArray new];
    if (named[name]) [keys addObject:named[name]];
    else for (NSUInteger i = 0; i < name.length; i++) [keys addObject:@[@0, [name substringWithRange:NSMakeRange(i, 1)], @0]];
    for (NSArray *key in keys) {
        NSEvent *event = [NSEvent keyEventWithType:NSEventTypeKeyDown location:NSZeroPoint modifierFlags:[key[2] unsignedIntegerValue] timestamp:NSProcessInfo.processInfo.systemUptime
            windowNumber:panel.windowNumber context:nil characters:key[1] charactersIgnoringModifiers:key[1] isARepeat:NO keyCode:[key[0] unsignedShortValue]];
        if (![panel performKeyEquivalent:event] && ![NSApp.mainMenu performKeyEquivalent:event]) [panel sendEvent:event];
    }
}

/// Gives the main thread to AppKit. It doesn't come back: `helm_exit` ends the program.
void helm_run(void) { @autoreleasepool {
    NSApplication *app = NSApplication.sharedApplication;
    app.activationPolicy = NSApplicationActivationPolicyAccessory;
    delegate = [HelmApp new];
    app.delegate = delegate;
    app.mainMenu = mainMenu();
    [NSDistributedNotificationCenter.defaultCenter addObserverForName:REOPEN object:room queue:NSOperationQueue.mainQueue
        usingBlock:^(NSNotification *note) { (void)note; HelmPost(@"app", @"reopened", @""); }];
    // A test build can be told things from outside, as if a menu line was pressed: scripts/tell.m. The real app never listens.
    char bundle[PATH_MAX];
    if (![NSBundle.mainBundle.bundleIdentifier isEqualToString:@"dev.helm.desktop"] && realpath(NSBundle.mainBundle.bundlePath.fileSystemRepresentation, bundle)) {
        NSString *path = @(bundle);
        [NSDistributedNotificationCenter.defaultCenter addObserverForName:@"dev.helm.mac.test.tell" object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
            // Which app is meant comes first: test builds of several checkouts may run at once.
            NSArray<NSString *> *words = [note.object componentsSeparatedByString:@"\n"];
            if (words.count < 4 || ![words[0] isEqualToString:path]) return;
            if ([words[2] isEqualToString:@"draw"]) drawWindows(words[3]);
            else if ([words[2] isEqualToString:@"type"]) pressKey(words[3]);
            else
                HelmPost(words[1], words[2], [[words subarrayWithRange:NSMakeRange(3, words.count - 3)] componentsJoinedByString:@"\n"]);
        }];
    }
    [app run];
}}

/// The core is done: helmd is stopped, and whatever had to be saved is.
void helm_exit(void) {
    HelmMain(^{
        if (asked) [NSApp replyToApplicationShouldTerminate:YES];
        exit(0);
    });
}

/// It can't run at all.
void helm_fail(const uint8_t *why, size_t length) { @autoreleasepool {
    fprintf(stderr, "%s\n", HelmText(why, length).UTF8String);
    exit(1);
}}

/// Facts about this app from its bundle: "version", "id", "resources", or a key of its Info.plist.
int64_t helm_bundle(const uint8_t *what, size_t length, uint8_t *out, size_t room) { @autoreleasepool {
    NSString *name = HelmText(what, length);
    NSBundle *own = NSBundle.mainBundle;
    if ([name isEqualToString:@"resources"]) return HelmGive(own.resourcePath, out, room);
    if ([name isEqualToString:@"id"]) return HelmGive(own.bundleIdentifier, out, room);
    if ([name isEqualToString:@"path"]) return HelmGive(own.bundlePath, out, room);
    id value = own.infoDictionary[[name isEqualToString:@"version"] ? @"CFBundleShortVersionString" : name];
    return HelmGive([value isKindOfClass:NSString.class] ? value : [value description], out, room);
}}

/// A question with two buttons, over everything. `{to, kind, title, text, yes, no}`; `kind` comes back with "yes" or "no".
/// Return presses the second button, the safe one.
void helm_ask(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *question = HelmJSON(json, length);
    void (^show)(NSTimer *) = ^(NSTimer *timer) {
        (void)timer;
        NSAlert *alert = [NSAlert new];
        alert.messageText = question[@"title"] ?: @"";
        alert.informativeText = question[@"text"] ?: @"";
        NSButton *yes = [alert addButtonWithTitle:question[@"yes"] ?: @"OK"], *no = [alert addButtonWithTitle:question[@"no"] ?: @"Cancel"];
        yes.keyEquivalent = @"";
        no.keyEquivalent = @"\r";
        [NSApp activateIgnoringOtherApps:YES];
        BOOL said = [alert runModal] == NSAlertFirstButtonReturn;
        HelmPost(question[@"to"], question[@"kind"], said ? @"yes" : @"no");
    };
    // By a timer: macOS takes all of HelmMain's blocks that wait at once, and those behind this one would stand still until
    // somebody answers.
    HelmMain(^{ [NSRunLoop.mainRunLoop addTimer:[NSTimer timerWithTimeInterval:0 repeats:NO block:show] forMode:NSRunLoopCommonModes]; });
}}

/// Opens an address in one app, or just brings that app up when `url` is empty. `app`: a bundle id, or a path.
/// `to` hears `kind` with "yes" or "no".
void helm_open_in(const uint8_t *app, size_t app_length, const uint8_t *url, size_t url_length, const uint8_t *to, size_t to_length, const uint8_t *kind, size_t kind_length) { @autoreleasepool {
    NSString *name = HelmText(app, app_length), *address = HelmText(url, url_length), *who = HelmText(to, to_length), *what = HelmText(kind, kind_length);
    NSURL *place = [name hasPrefix:@"/"] ? [NSURL fileURLWithPath:name] : [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:name];
    NSURL *link = address.length ? [NSURL URLWithString:address] : nil;
    if (!place || (address.length && !link)) { HelmPost(who, what, @"no"); return; }
    void (^done)(NSRunningApplication *, NSError *) = ^(NSRunningApplication *opened, NSError *error) { HelmPost(who, what, opened && !error ? @"yes" : @"no"); };
    NSWorkspaceOpenConfiguration *how = [NSWorkspaceOpenConfiguration configuration];
    if (link) [NSWorkspace.sharedWorkspace openURLs:@[link] withApplicationAtURL:place configuration:how completionHandler:done];
    else [NSWorkspace.sharedWorkspace openApplicationAtURL:place configuration:how completionHandler:done];
}}

void helm_private_file(const uint8_t *path, size_t length) { @autoreleasepool {
    NSString *file = HelmText(path, length);
    [NSFileManager.defaultManager createDirectoryAtPath:file.stringByDeletingLastPathComponent withIntermediateDirectories:YES
        attributes:@{NSFilePosixPermissions: @0700} error:nil];
    int made = open(file.fileSystemRepresentation, O_CREAT | O_WRONLY | O_CLOEXEC, 0600);
    if (made >= 0) close(made);
}}

int32_t helm_hour(const uint8_t *zone, size_t length) { @autoreleasepool {
    NSCalendar *calendar = [NSCalendar calendarWithIdentifier:NSCalendarIdentifierGregorian];
    NSTimeZone *place = [NSTimeZone timeZoneWithName:HelmText(zone, length)];
    if (!place) return -1;
    calendar.timeZone = place;
    return (int32_t)[calendar component:NSCalendarUnitHour fromDate:NSDate.date];
}}

/// Shows a folder or a file in Finder. Never starts anything.
void helm_reveal(const uint8_t *path, size_t length) { @autoreleasepool {
    [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[[NSURL fileURLWithPath:HelmText(path, length)]]];
}}
