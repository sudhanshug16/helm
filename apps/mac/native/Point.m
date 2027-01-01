// Ask Helm on screen: the composer, the overlay to point with, reading other apps through Accessibility, and pictures.
// What is shown, and when anything is read, comes from src/point.blood. Nothing here makes macOS ask for a permission.
#import "Helm.h"
#import <QuartzCore/QuartzCore.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <fcntl.h>
#import <unistd.h>

static void say(NSString *kind, id json) { HelmPostJSON(@"point", kind, json); }
static void tell(NSString *kind, NSString *text) { HelmPost(@"point", kind, text); }

#pragma mark - Rectangles

// The core's have their origin at the top left of the first screen, AppKit's at the bottom left.
static CGFloat firstHeight(void) { return NSMaxY(NSScreen.screens.firstObject.frame); }
static NSRect flipped(NSRect r) { r.origin.y = firstHeight() - NSMaxY(r); return r; }
static NSDictionary *rectJSON(NSRect r) { return @{@"x": @(r.origin.x), @"y": @(r.origin.y), @"width": @(r.size.width), @"height": @(r.size.height)}; }
static NSRect rectOf(NSDictionary *r) { return NSMakeRect([r[@"x"] doubleValue], [r[@"y"] doubleValue], [r[@"width"] doubleValue], [r[@"height"] doubleValue]); }

#pragma mark - Reading other apps

enum { TextMost = 6000, FieldMost = 600 };

static NSString *clip(NSString *text, NSUInteger most) {
    if (text.length <= most) return text;
    return [[text substringToIndex:[text rangeOfComposedCharacterSequenceAtIndex:most - 1].location] stringByAppendingString:@"…"];
}
static NSString *trimmed(NSString *text) { return [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]; }
static NSString *oneLine(NSString *text) {
    NSArray *words = [text componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    return [[words filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"length > 0"]] componentsJoinedByString:@" "];
}
static NSString *orNil(NSString *text) { return text.length ? text : nil; }

// An element is kept as `id`, so that ARC looks after it.
#define AX(element) ((__bridge AXUIElementRef)(element))
static id attr(id element, NSString *name) {
    CFTypeRef value = NULL;
    if (!element || AXUIElementCopyAttributeValue(AX(element), (__bridge CFStringRef)name, &value) != kAXErrorSuccess) return nil;
    return CFBridgingRelease(value);
}
static NSString *string(id element, NSString *name) {
    id value = attr(element, name);
    if ([value isKindOfClass:NSAttributedString.class]) value = [value string];
    if ([value isKindOfClass:NSNumber.class]) value = CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID() ? nil : [value stringValue];
    return [value isKindOfClass:NSString.class] ? orNil(trimmed(value)) : nil;
}
static BOOL isElement(id value) { return value && CFGetTypeID((__bridge CFTypeRef)value) == AXUIElementGetTypeID(); }
static id elementOf(id element, NSString *name) { id value = attr(element, name); return isElement(value) ? value : nil; }
static NSArray *elements(id element, NSString *name, NSUInteger most) {
    // Only as many as are wanted: a table can have a hundred thousand rows.
    CFArrayRef values = NULL;
    if (AXUIElementCopyAttributeValues(AX(element), (__bridge CFStringRef)name, 0, (CFIndex)most, &values) != kAXErrorSuccess) return @[];
    NSMutableArray *out = [NSMutableArray new];
    for (id value in (NSArray *)CFBridgingRelease(values)) if (isElement(value)) [out addObject:value];
    return out;
}
static NSString *roleOf(id element) { return string(element, @"AXRole") ?: @""; }
static BOOL frameOf(id element, CGRect *out) {
    id at = attr(element, @"AXPosition"), size = attr(element, @"AXSize");
    CFTypeID type = AXValueGetTypeID();
    if (!at || !size || CFGetTypeID((__bridge CFTypeRef)at) != type || CFGetTypeID((__bridge CFTypeRef)size) != type) return NO;
    CGRect frame = CGRectZero;
    if (!AXValueGetValue((__bridge AXValueRef)at, kAXValueTypeCGPoint, &frame.origin) || !AXValueGetValue((__bridge AXValueRef)size, kAXValueTypeCGSize, &frame.size)) return NO;
    // An app can say anything here, and a number that is none can't be written as JSON.
    if (!isfinite(frame.origin.x) || !isfinite(frame.origin.y) || !isfinite(frame.size.width) || !isfinite(frame.size.height)) return NO;
    *out = frame;
    return YES;
}
/// A password is never read, not even its length.
static BOOL isSecret(id element) { return [string(element, @"AXSubrole") isEqualToString:@"AXSecureTextField"]; }

static NSString *ownText(id element) {
    for (NSString *name in @[@"AXTitle", @"AXValue", @"AXDescription", @"AXHelp", @"AXPlaceholderValue"]) {
        NSString *text = string(element, name);
        if (text) return [name isEqualToString:@"AXValue"] && isSecret(element) ? nil : text;
    }
    return nil;
}

/// What is written in `element`, from the outside in. Bounded, as a web page can be huge.
static NSString *textIn(id element, NSUInteger budget, NSUInteger nodes) {
    NSMutableOrderedSet<NSString *> *parts = [NSMutableOrderedSet new];
    NSMutableArray *queue = [NSMutableArray arrayWithObject:@[element, @0]];
    NSUInteger used = 0;
    for (NSUInteger i = 0; i < queue.count && i < nodes && used < budget; i++) {
        id node = queue[i][0];
        NSInteger depth = [queue[i][1] integerValue];
        NSString *text = orNil(oneLine(ownText(node) ?: @""));
        if (text && ![parts containsObject:text]) { [parts addObject:text]; used += text.length + 1; }
        if (depth < 6) for (id child in elements(node, @"AXChildren", 40)) [queue addObject:@[child, @(depth + 1)]];
    }
    return clip([parts.array componentsJoinedByString:@"\n"], budget);
}

/// From the smallest thing under the pointer up to one that means something: a row, a cell, a button.
static id meaningful(id element) {
    NSSet *preferred = [NSSet setWithArray:@[@"AXRow", @"AXCell", @"AXStaticText", @"AXTextArea", @"AXTextField", @"AXButton", @"AXGroup", @"AXLink", @"AXWebArea",
        @"AXHeading", @"AXListItem", @"AXOutlineRow", @"AXCheckBox", @"AXRadioButton", @"AXPopUpButton", @"AXMenuItem", @"AXImage", @"AXTable", @"AXList",
        @"AXScrollArea", @"AXComboBox", @"AXTabGroup", @"AXDisclosureTriangle"]];
    CGFloat screen = 1;
    CGDirectDisplayID displays[16];
    uint32_t count = 0;
    CGGetActiveDisplayList(16, displays, &count);
    for (uint32_t i = 0; i < count; i++) { CGSize size = CGDisplayBounds(displays[i]).size; screen = MAX(screen, size.width * size.height); }
    id now = element;
    for (int i = 0; i < 8; i++) {
        NSString *role = roleOf(now);
        CGRect frame = CGRectZero;
        BOOL framed = frameOf(now, &frame);
        if (framed && frame.size.width * frame.size.height > screen * 0.6) break;
        BOOL tiny = !framed || frame.size.width < 18 || frame.size.height < 10;
        BOOL blank = !ownText(now);
        id parent = elementOf(now, @"AXParent");
        NSString *above = parent ? roleOf(parent) : @"";
        if (!tiny && !(blank && ![preferred containsObject:role]) && !(blank && [role isEqualToString:@"AXGroup"] && frame.size.height < 20)) {
            // A piece of text in a row, a link or a button reads better as the whole of it.
            if (parent && [@[@"AXStaticText", @"AXImage", @"AXUnknown", @"AXLayoutItem", @""] containsObject:role]
                && [@[@"AXRow", @"AXCell", @"AXListItem", @"AXOutlineRow", @"AXLink", @"AXButton", @"AXHeading"] containsObject:above]) {
                CGRect outer = CGRectZero;
                frameOf(parent, &outer);
                if (outer.size.width * outer.size.height < screen * 0.25) return parent;
            }
            return now;
        }
        if (!parent || [above isEqualToString:@"AXWindow"] || [above isEqualToString:@"AXApplication"]) break;
        now = parent;
    }
    return now;
}

static NSString *columns(id element) {
    id node = element;
    for (int i = 0; i < 5 && node; i++, node = elementOf(node, @"AXParent")) {
        if (![@[@"AXTable", @"AXOutline", @"AXGrid"] containsObject:roleOf(node)]) continue;
        NSMutableArray *names = [NSMutableArray new];
        for (id header in elements(node, @"AXColumnHeaderUIElements", 20)) {
            NSString *name = orNil(oneLine(ownText(header) ?: textIn(header, 80, 8)));
            if (name) [names addObject:name];
        }
        if (names.count) return [names componentsJoinedByString:@" | "];
        id header = elementOf(node, @"AXHeader");
        return header ? orNil([textIn(header, 300, 40) stringByReplacingOccurrencesOfString:@"\n" withString:@" | "]) : nil;
    }
    return nil;
}

static NSString *neighbours(NSArray *all, NSUInteger from, NSUInteger to) {
    NSMutableArray *out = [NSMutableArray new];
    for (NSUInteger i = from; i < to; i++) {
        NSString *text = orNil(clip(oneLine(ownText(all[i]) ?: textIn(all[i], 240, 30)), 240));
        if (text) [out addObject:text];
    }
    return orNil([out componentsJoinedByString:@" · "]);
}

/// The element's own text, then what is around it.
static NSString *surroundings(id element, NSString *role) {
    NSMutableArray<NSString *> *lines = [NSMutableArray new];
    void (^add)(NSString *, NSString *) = ^(NSString *name, NSString *text) { if (text.length) [lines addObject:[name stringByAppendingString:text]]; };
    add(@"Element text:\n", textIn(element, 1800, 120));
    add(@"Table columns: ", columns(element));
    id parent = elementOf(element, @"AXParent");
    NSArray *all = parent ? elements(parent, @"AXChildren", 200) : @[];
    NSUInteger at = [all indexOfObject:element];
    if (at != NSNotFound) {
        add(@"Before: ", neighbours(all, at > 3 ? at - 3 : 0, at));
        add(@"After: ", neighbours(all, at + 1, MIN(all.count, at + 4)));
    }
    // The nearest thing around it that has a name, such as a day in a calendar.
    id node = parent;
    for (int i = 0; i < 4 && node; i++, node = elementOf(node, @"AXParent")) {
        NSString *outer = roleOf(node);
        if ([outer isEqualToString:@"AXWindow"] || [outer isEqualToString:@"AXApplication"]) break;
        NSString *name = string(node, @"AXTitle") ?: string(node, @"AXDescription");
        if (name) { add(@"Inside: ", [NSString stringWithFormat:@"%@ (%@)", clip(oneLine(name), 200), outer]); break; }
    }
    if ([@[@"AXWebArea", @"AXGroup", @"AXScrollArea"] containsObject:role]) {
        id url = attr(element, @"AXURL");
        add(@"URL: ", [url isKindOfClass:NSURL.class] ? [url absoluteString] : [url isKindOfClass:NSString.class] ? url : nil);
    }
    return clip([lines componentsJoinedByString:@"\n"], TextMost);
}

static NSArray<NSDictionary *> *windowsOnScreen(void) {
    return CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID)) ?: @[];
}
static CGRect boundsOf(NSDictionary *window) {
    CGRect bounds = CGRectZero;
    CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)window[(id)kCGWindowBounds], &bounds);
    return bounds;
}
static NSInteger number(NSDictionary *window, CFStringRef key) { return [window[(__bridge id)key] integerValue]; }

static void name(NSMutableDictionary *target, pid_t pid, NSDictionary *window) {
    NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
    target[@"pid"] = @(pid);
    target[@"app"] = app.localizedName ?: window[(id)kCGWindowOwnerName];
    target[@"bundle"] = app.bundleIdentifier;
}

/// What is under a point. Ask Helm's own windows, `ignored`, are looked through; any other of Helm's is never read.
static NSDictionary *under(CGPoint point, NSSet<NSNumber *> *ignored) {
    NSDictionary *window = nil;
    for (NSDictionary *info in windowsOnScreen()) {
        // Normal windows and panels just above them. Not the menu bar, the Dock and what else covers everything.
        NSInteger layer = number(info, kCGWindowLayer);
        if (layer < 0 || layer >= 20 || [info[(id)kCGWindowAlpha] doubleValue] < 0.05 || [ignored containsObject:info[(id)kCGWindowNumber]]) continue;
        if (CGRectContainsPoint(boundsOf(info), point)) { window = info; break; }
    }
    if (window && number(window, kCGWindowOwnerPID) == getpid()) return @{@"is": @"helm"};
    if (!AXIsProcessTrusted()) return @{@"is": @"untrusted"};
    // The app itself is asked: macOS as a whole would only find the overlay.
    id found = nil;
    AXUIElementRef hit = NULL;
    if (window) {
        id app = CFBridgingRelease(AXUIElementCreateApplication((pid_t)number(window, kCGWindowOwnerPID)));
        AXUIElementSetMessagingTimeout(AX(app), 0.35f);
        if (AXUIElementCopyElementAtPosition(AX(app), (float)point.x, (float)point.y, &hit) == kAXErrorSuccess) found = CFBridgingRelease(hit);
    }
    if (!found) {
        id all = CFBridgingRelease(AXUIElementCreateSystemWide());
        AXUIElementSetMessagingTimeout(AX(all), 0.35f);
        hit = NULL;
        pid_t pid = 0;
        if (AXUIElementCopyElementAtPosition(AX(all), (float)point.x, (float)point.y, &hit) == kAXErrorSuccess) found = CFBridgingRelease(hit);
        if (found && AXUIElementGetPid(AX(found), &pid) == kAXErrorSuccess && pid == getpid()) found = nil;
    }
    if (!found) return @{@"is": @"none"};

    id element = meaningful(found);
    pid_t pid = 0;
    if (AXUIElementGetPid(AX(element), &pid) != kAXErrorSuccess) pid = (pid_t)number(window, kCGWindowOwnerPID);
    BOOL secret = isSecret(element);
    NSString *role = roleOf(element), *title = string(element, @"AXTitle"), *value = secret ? nil : string(element, @"AXValue"), *about = string(element, @"AXDescription");
    NSMutableDictionary *target = [NSMutableDictionary new];
    name(target, pid, window);
    target[@"role"] = role.length ? role : @"AXUnknown";
    target[@"window"] = clip(oneLine(string(elementOf(element, @"AXWindow"), @"AXTitle") ?: window[(id)kCGWindowName] ?: @""), 300);
    target[@"title"] = clip(title, FieldMost);
    target[@"value"] = clip(value, FieldMost);
    target[@"about"] = clip(about, FieldMost);
    target[@"text"] = surroundings(element, role);
    NSString *line = title ?: value ?: about ?: orNil([textIn(element, 200, 20) componentsSeparatedByString:@"\n"].firstObject);
    target[@"snippet"] = line ? clip(oneLine(line), 90) : [role hasPrefix:@"AX"] ? [role substringFromIndex:2] : role;
    CGRect frame;
    if (frameOf(element, &frame)) target[@"bounds"] = rectJSON(frame);
    return @{@"is": @"yes", @"target": target};
}

/// The window of the app in front, else the topmost one of any app. Needs no permission.
static NSDictionary *frontWindow(NSSet<NSNumber *> *ignored) {
    pid_t front = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
    NSDictionary *topmost = nil;
    for (NSDictionary *info in windowsOnScreen()) {
        if (number(info, kCGWindowLayer) != 0 || [info[(id)kCGWindowAlpha] doubleValue] < 0.05 || [ignored containsObject:info[(id)kCGWindowNumber]]) continue;
        // Apps keep small helpers beside the real window.
        CGSize size = boundsOf(info).size;
        if (size.width < 80 || size.height < 60) continue;
        if (number(info, kCGWindowOwnerPID) == front) return info;
        topmost = topmost ?: info;
    }
    return topmost;
}

/// The page or scrolling area with the keyboard: what the person is at work in.
static id workArea(id element) {
    id node = element;
    for (int i = 0; i < 16 && node; i++, node = elementOf(node, @"AXParent")) {
        NSString *role = roleOf(node);
        if ([@[@"AXWebArea", @"AXScrollArea", @"AXTextArea"] containsObject:role]) return node;
        if ([@[@"AXWindow", @"AXApplication"] containsObject:role]) return nil;
    }
    return nil;
}

/// An editor or a terminal can hold megabytes, so only what is scrolled into view.
static NSString *visibleText(id element) {
    id range = attr(element, @"AXVisibleCharacterRange");
    CFTypeRef text = NULL;
    if (!range || AXUIElementCopyParameterizedAttributeValue(AX(element), CFSTR("AXStringForRange"), (__bridge CFTypeRef)range, &text) != kAXErrorSuccess) return nil;
    id value = CFBridgingRelease(text);
    return [value isKindOfClass:NSString.class] ? orNil(trimmed(value)) : nil;
}

/// What a window says: first what is selected, then what is on screen, from the place with the keyboard outwards.
/// It has 150 ms for all of it.
static NSDictionary *readWindow(pid_t pid, CGRect bounds) {
    if (!AXIsProcessTrusted()) return @{};
    CFTimeInterval until = CACurrentMediaTime() + 0.15;
    NSMutableDictionary *out = [NSMutableDictionary new];
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    AXUIElementSetMessagingTimeout(AX(app), 0.15f);
    id window = elementOf(app, @"AXFocusedWindow") ?: elementOf(app, @"AXMainWindow"), focused = elementOf(app, @"AXFocusedUIElement");
    if (window) out[@"window"] = clip(oneLine(string(window, @"AXTitle") ?: @""), 300);

    NSMutableArray<NSString *> *parts = [NSMutableArray new];
    NSMutableSet<NSString *> *seen = [NSMutableSet new];
    __block NSUInteger used = 0;
    NSString *selected = focused && !isSecret(focused) ? string(focused, @"AXSelectedText") : nil;
    if (selected) {
        out[@"snippet"] = clip(oneLine(selected), 90);
        [parts addObject:[@"Selected text: " stringByAppendingString:clip(selected, 2000)]];
        used = parts[0].length + 1;
    }
    void (^add)(NSString *) = ^(NSString *text) {
        NSMutableArray *lines = [NSMutableArray new];
        [text enumerateLinesUsingBlock:^(NSString *line, BOOL *stop) { (void)stop; NSString *flat = orNil(oneLine(line)); if (flat) [lines addObject:flat]; }];
        NSString *clean = [lines componentsJoinedByString:@"\n"];
        if (!clean.length || used >= TextMost || [seen containsObject:clean]) return;
        [seen addObject:clean];
        [parts addObject:clip(clean, TextMost - used)];
        used += parts.lastObject.length + 1;
    };
    // Never content.
    NSSet *skipped = [NSSet setWithArray:@[@"AXMenuBar", @"AXMenu", @"AXMenuItem", @"AXMenuBarItem", @"AXScrollBar", @"AXSplitter", @"AXGrowArea", @"AXRuler", @"AXValueIndicator"]];
    NSMutableArray *queue = [NSMutableArray new];
    id area = focused ? workArea(focused) : nil;
    if (area) [queue addObject:@[area, @0]];
    if (window) [queue addObject:@[window, @0]];
    for (NSUInteger i = 0; i < queue.count && i < 900 && used < TextMost && CACurrentMediaTime() < until; i++) {
        id node = queue[i][0];
        NSInteger depth = [queue[i][1] integerValue];
        NSString *role = roleOf(node);
        if ([skipped containsObject:role] || isSecret(node)) continue;
        CGRect frame;
        if (frameOf(node, &frame) && !CGRectIsEmpty(frame) && !CGRectIntersectsRect(frame, bounds)) continue;
        if ([role isEqualToString:@"AXWebArea"] && !out[@"url"]) {
            id url = attr(node, @"AXURL");
            if ([url isKindOfClass:NSURL.class]) out[@"url"] = [url absoluteString];
        }
        if ([role isEqualToString:@"AXTextArea"]) {
            NSString *text = visibleText(node);
            if (text) { add(text); continue; }
        }
        if (![role isEqualToString:@"AXWindow"]) add(ownText(node) ?: @"");
        if (depth >= 24) continue;
        // A long list tells which of its rows are on screen.
        NSArray *children = elements(node, @"AXVisibleRows", 200);
        if (!children.count) children = elements(node, @"AXVisibleChildren", 200);
        if (!children.count) children = elements(node, @"AXChildren", 200);
        for (id child in children) [queue addObject:@[child, @(depth + 1)]];
    }
    out[@"text"] = [parts componentsJoinedByString:@"\n"];
    return out;
}

/// One look after the other, off the main thread: another app may take its time to answer.
static dispatch_queue_t looks(void) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ queue = dispatch_queue_create("helm.point", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0)); });
    return queue;
}

/// `front` at once, with the name and the place. `text` after it, when the app has told what it shows.
static void readFront(NSSet<NSNumber *> *ignored) {
    NSDictionary *window = frontWindow(ignored);
    pid_t pid = (pid_t)number(window, kCGWindowOwnerPID);
    if (window && pid == getpid()) { say(@"front", @{@"is": @"helm"}); return; }
    NSMutableDictionary *target = [NSMutableDictionary new];
    if (window) {
        name(target, pid, window);
        target[@"bounds"] = rectJSON(boundsOf(window));
        target[@"window"] = clip(oneLine(window[(id)kCGWindowName] ?: @""), 300);
    }
    say(@"front", @{@"is": window ? @"yes" : @"none", @"target": target});
    say(@"text", @{@"is": @"yes", @"target": window ? readWindow(pid, boundsOf(window)) : @{}});
}

#pragma mark - A picture

static void writePicture(CGImageRef image, NSString *path, NSNumber *no) {
    NSMutableData *png = [NSMutableData new];
    CGImageDestinationRef out = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)png, CFSTR("public.png"), 1, NULL);
    CGImageDestinationAddImage(out, image, NULL);
    BOOL made = CGImageDestinationFinalize(out);
    CFRelease(out);
    NSFileManager *files = NSFileManager.defaultManager;
    [files createDirectoryAtPath:path.stringByDeletingLastPathComponent withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions: @0700} error:nil];
    if (!made || ![files createFileAtPath:path contents:png attributes:@{NSFilePosixPermissions: @0600}]) { say(@"shot", @{@"no": no}); return; }
    say(@"shot", @{@"no": no, @"picture": @{@"path": path, @"width": @(CGImageGetWidth(image)), @"height": @(CGImageGetHeight(image)), @"size": @(png.length)}});
}

/// `area` of the screen that has most of it, without Ask Helm's own windows and at most 1600 pixels long. No permission: none.
static void shoot(NSDictionary *wish, NSSet<NSNumber *> *ignored) {
    NSNumber *no = wish[@"no"];
    CGRect area = rectOf(wish[@"area"]);
    void (^none)(void) = ^{ say(@"shot", @{@"no": no}); };
    if (!CGPreflightScreenCaptureAccess()) { none(); return; }
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *content, NSError *error) {
        SCDisplay *display = nil;
        CGFloat most = 0;
        for (SCDisplay *each in content.displays) {
            CGRect shared = CGRectIntersection(each.frame, area);
            if (!CGRectIsNull(shared) && shared.size.width * shared.size.height > most) { display = each; most = shared.size.width * shared.size.height; }
        }
        if (error || !display) { none(); return; }
        NSMutableArray *own = [NSMutableArray new];
        for (SCWindow *window in content.windows) if ([ignored containsObject:@(window.windowID)]) [own addObject:window];
        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:own];
        SCStreamConfiguration *how = [SCStreamConfiguration new];
        CGRect source = CGRectOffset(CGRectIntersection(display.frame, area), -display.frame.origin.x, -display.frame.origin.y);
        CGFloat scale = MIN(filter.pointPixelScale, 1600 / MAX(source.size.width, source.size.height));
        how.sourceRect = source;
        how.width = (size_t)MAX(1, round(source.size.width * scale));
        how.height = (size_t)MAX(1, round(source.size.height * scale));
        how.showsCursor = NO;
        [SCScreenshotManager captureImageWithFilter:filter configuration:how completionHandler:^(CGImageRef image, NSError *failed) {
            if (failed || !image) none(); else writePicture(image, wish[@"path"], no);
        }];
    }];
}

#pragma mark - Panels

/// Takes the keyboard and clicks while the app in front stays in front.
@interface PointPanel : NSPanel
@end
@implementation PointPanel
- (instancetype)init {
    self = [super initWithContentRect:NSZeroRect styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
    self.opaque = NO;
    self.backgroundColor = NSColor.clearColor;
    self.level = NSScreenSaverWindowLevel;
    self.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;
    self.hidesOnDeactivate = NO;
    self.releasedWhenClosed = NO;
    self.animationBehavior = NSWindowAnimationBehaviorNone;
    // In nobody's picture, as far as macOS still keeps to it. Our own pictures leave these windows out by themselves.
    self.sharingType = NSWindowSharingNone;
    return self;
}
- (BOOL)canBecomeKeyWindow { return !self.ignoresMouseEvents; }
- (void)performClose:(id)sender { (void)sender; tell(@"close", @""); }
@end

static NSFont *font(CGFloat size, NSFontWeight weight) { return [NSFont systemFontOfSize:size weight:weight]; }
static NSTextField *words(CGFloat size, NSFontWeight weight, NSColor *color) {
    NSTextField *field = [NSTextField labelWithString:@""];
    field.font = font(size, weight);
    field.textColor = color;
    field.lineBreakMode = NSLineBreakByTruncatingTail;
    return field;
}
static NSImage *symbol(NSString *name, CGFloat size, NSString *meaning) {
    return [[NSImage imageWithSystemSymbolName:name accessibilityDescription:meaning] imageWithSymbolConfiguration:[NSImageSymbolConfiguration configurationWithPointSize:size weight:NSFontWeightMedium]];
}
static NSVisualEffectView *frosted(CGFloat radius) {
    NSVisualEffectView *view = [NSVisualEffectView new];
    view.material = NSVisualEffectMaterialPopover;
    view.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    // Helm is never the app in front, and this must not look switched off.
    view.state = NSVisualEffectStateActive;
    NSImage *mask = [NSImage imageWithSize:NSMakeSize(radius * 2 + 1, radius * 2 + 1) flipped:NO drawingHandler:^BOOL(NSRect rect) {
        [NSColor.blackColor setFill];
        [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:radius yRadius:radius] fill];
        return YES;
    }];
    mask.capInsets = NSEdgeInsetsMake(radius, radius, radius, radius);
    mask.resizingMode = NSImageResizingModeStretch;
    view.maskImage = mask;
    view.wantsLayer = YES;
    view.layer.cornerRadius = radius;
    view.layer.borderWidth = 0.5;
    view.layer.borderColor = [NSColor.grayColor colorWithAlphaComponent:0.45].CGColor;
    return view;
}
static NSImage *iconOf(NSNumber *pid) {
    return pid.intValue > 0 ? [NSRunningApplication runningApplicationWithProcessIdentifier:pid.intValue].icon : nil;
}
/// Puts `view` at `x`, in the middle of a line, and says where the next one goes.
static CGFloat put(NSView *view, CGFloat x, CGFloat middle, CGFloat width, CGFloat gap) {
    if (view.hidden) return x;
    CGFloat height = view.fittingSize.height;
    view.frame = NSMakeRect(x, round(middle - height / 2), width, height);
    return x + width + gap;
}

#pragma mark - The composer

@interface PointText : NSTextView
@property NSString *hint;
@end
@implementation PointText
- (void)drawRect:(NSRect)dirty {
    [super drawRect:dirty];
    if (!self.string.length && !self.hasMarkedText)
        [self.hint drawAtPoint:NSMakePoint(self.textContainerOrigin.x + self.textContainer.lineFragmentPadding, self.textContainerOrigin.y + 2) withAttributes:@{NSFontAttributeName: self.font, NSForegroundColorAttributeName: NSColor.placeholderTextColor}];
}
@end

@interface PointFlipped : NSView
@end
@implementation PointFlipped
- (BOOL)isFlipped { return YES; }
@end

enum { CardWidth = 460, StripHeight = 38, BarHeight = 44 };

@interface PointComposer : NSObject <NSTextViewDelegate>
@end
@implementation PointComposer {
    @public
    PointPanel *panel;
    NSDictionary *shown;
    NSRect placed;
    NSView *card, *pill, *errorBox;
    NSImageView *icon, *thumb;
    NSString *thumbPath;
    NSTextField *app, *detail, *keys, *error;
    NSButton *drop, *point, *close, *mic, *send, *open;
    NSProgressIndicator *spin;
    NSScrollView *scroll;
    PointText *text;
}

- (NSButton *)button:(NSString *)kind image:(NSImage *)image title:(NSString *)title tip:(NSString *)tip in:(NSView *)parent {
    NSButton *button = [NSButton buttonWithTitle:title target:self action:@selector(pressed:)];
    button.identifier = kind;
    button.image = image;
    button.imagePosition = title.length ? NSNoImage : NSImageOnly;
    button.bezelStyle = NSBezelStyleAccessoryBar;
    button.showsBorderOnlyWhileMouseInside = YES;
    button.font = font(11.5, NSFontWeightMedium);
    button.contentTintColor = NSColor.secondaryLabelColor;
    button.toolTip = tip;
    button.accessibilityLabel = title.length ? title : tip;
    // The keyboard stays in the text.
    button.refusesFirstResponder = YES;
    [parent addSubview:button];
    return button;
}

- (instancetype)init {
    self = [super init];
    panel = [PointPanel new];
    panel.hasShadow = YES;
    panel.movableByWindowBackground = YES;
    panel.title = @"Ask Helm";
    NSVisualEffectView *back = frosted(18);
    panel.contentView = back;
    card = [PointFlipped new];
    card.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [back addSubview:card];

    pill = [PointFlipped new];
    pill.wantsLayer = YES;
    pill.layer.cornerRadius = 9;
    [card addSubview:pill];
    icon = [NSImageView new];
    thumb = [NSImageView new];
    thumb.wantsLayer = YES;
    thumb.layer.cornerRadius = 4;
    thumb.layer.masksToBounds = YES;
    app = words(12, NSFontWeightSemibold, NSColor.labelColor);
    detail = words(12, NSFontWeightRegular, NSColor.secondaryLabelColor);
    for (NSView *view in @[icon, thumb, app, detail]) [pill addSubview:view];
    drop = [self button:@"drop" image:symbol(@"xmark", 9, nil) title:@"" tip:@"Don't include screen context" in:pill];
    point = [self button:@"point" image:symbol(@"cursorarrow.rays", 13, nil) title:@"Point at screen" tip:@"Select an element or draw a region" in:card];
    close = [self button:@"close" image:symbol(@"xmark", 12, nil) title:@"" tip:@"Cancel (Esc)" in:card];

    text = [PointText textViewUsingTextLayoutManager:NO];
    text.richText = NO;
    text.drawsBackground = NO;
    text.allowsUndo = YES;
    text.continuousSpellCheckingEnabled = YES;
    text.automaticQuoteSubstitutionEnabled = NO;
    text.automaticDashSubstitutionEnabled = NO;
    text.textContainerInset = NSMakeSize(11, 10);
    text.verticallyResizable = YES;
    text.autoresizingMask = NSViewWidthSizable;
    text.textContainer.widthTracksTextView = YES;
    text.delegate = self;
    text.accessibilityLabel = @"Question";
    NSMutableParagraphStyle *lines = [NSMutableParagraphStyle new];
    lines.minimumLineHeight = lines.maximumLineHeight = 21;
    text.defaultParagraphStyle = lines;
    text.font = font(14, NSFontWeightRegular);
    text.textColor = NSColor.labelColor;
    text.typingAttributes = @{NSFontAttributeName: text.font, NSParagraphStyleAttributeName: lines, NSForegroundColorAttributeName: NSColor.labelColor};
    scroll = [NSScrollView new];
    scroll.drawsBackground = NO;
    scroll.hasVerticalScroller = YES;
    scroll.scrollerStyle = NSScrollerStyleOverlay;
    scroll.documentView = text;
    [card addSubview:scroll];

    errorBox = [PointFlipped new];
    errorBox.wantsLayer = YES;
    errorBox.layer.cornerRadius = 10;
    error = [NSTextField wrappingLabelWithString:@""];
    error.font = font(12, NSFontWeightRegular);
    error.textColor = NSColor.systemRedColor;
    [errorBox addSubview:error];
    [card addSubview:errorBox];

    keys = words(11, NSFontWeightRegular, NSColor.secondaryLabelColor);
    [card addSubview:keys];
    spin = [NSProgressIndicator new];
    spin.style = NSProgressIndicatorStyleSpinning;
    spin.controlSize = NSControlSizeSmall;
    spin.displayedWhenStopped = NO;
    [card addSubview:spin];
    open = [self button:@"open" image:nil title:@"Open in Ardia" tip:@"Open the chat" in:card];
    mic = [self button:@"mic" image:symbol(@"mic", 14, nil) title:@"" tip:@"Dictate" in:card];
    send = [self button:@"ask" image:symbol(@"arrow.up.circle.fill", 24, nil) title:@"" tip:@"Send (Return)" in:card];
    send.bordered = NO;
    send.contentTintColor = NSColor.labelColor;
    return self;
}

- (void)pressed:(NSButton *)button {
    if (button == send) { [self ask]; return; }
    if (button == mic) [self listens:![mic.contentTintColor isEqual:NSColor.systemRedColor]];
    tell(button.identifier, @"");
}
- (void)listens:(BOOL)on {
    mic.contentTintColor = on ? NSColor.systemRedColor : NSColor.secondaryLabelColor;
    mic.image = symbol(on ? @"mic.fill" : @"mic", 14, nil);
}
- (void)ask { if (send.enabled) tell(@"ask", text.string); }

- (BOOL)textView:(NSTextView *)view doCommandBySelector:(SEL)command {
    if (command == @selector(cancelOperation:) || command == @selector(complete:)) { tell(@"close", @""); return YES; }
    if (command != @selector(insertNewline:)) return NO;
    if (NSApp.currentEvent.modifierFlags & NSEventModifierFlagShift) [view insertNewlineIgnoringFieldEditor:nil]; else [self ask];
    return YES;
}
- (void)textDidChange:(NSNotification *)note { (void)note; [self layout]; }

- (void)insert:(NSString *)more {
    [self listens:NO];
    NSString *old = text.string, *before = old;
    while (before.length && [NSCharacterSet.whitespaceAndNewlineCharacterSet characterIsMember:[before characterAtIndex:before.length - 1]]) before = [before substringToIndex:before.length - 1];
    [text insertText:before.length ? [@" " stringByAppendingString:more] : more replacementRange:NSMakeRange(before.length, old.length - before.length)];
    [text scrollRangeToVisible:text.selectedRange];
}

- (void)show:(NSDictionary *)view {
    shown = view;
    BOOL plain = [view[@"kind"] isEqual:@"plain"], busy = [view[@"busy"] boolValue], reading = [view[@"reading"] boolValue];
    app.stringValue = plain ? (reading ? @"Reading screen…" : @"Ask Helm") : view[@"app"];
    app.textColor = plain ? NSColor.secondaryLabelColor : NSColor.labelColor;
    app.font = font(12, plain ? NSFontWeightRegular : NSFontWeightSemibold);
    detail.stringValue = view[@"detail"];
    detail.hidden = ![view[@"detail"] length];
    pill.toolTip = view[@"tip"];
    if (![view[@"picture"] isEqual:thumbPath]) {
        thumbPath = view[@"picture"];
        thumb.image = thumbPath.length ? [[NSImage alloc] initWithContentsOfFile:thumbPath] : nil;
    }
    thumb.hidden = !thumb.image;
    // What was picked is its own best picture; a whole screen looks like its app.
    icon.hidden = plain || (thumb.image && ![view[@"kind"] isEqual:@"screen"]);
    icon.image = iconOf(view[@"pid"]) ?: symbol(@"viewfinder", 13, nil);
    drop.hidden = ![view[@"can_drop"] boolValue] || busy;
    point.hidden = ![view[@"can_point"] boolValue];
    point.enabled = !busy;
    point.imagePosition = plain ? NSNoImage : NSImageOnly;
    mic.hidden = ![view[@"can_dictate"] boolValue];
    open.hidden = ![view[@"can_open"] boolValue];
    error.stringValue = view[@"error"];
    errorBox.hidden = ![view[@"error"] length];
    keys.stringValue = busy ? @"Sending…" : @"↵ send  ·  esc";
    if (busy) [spin startAnimation:nil]; else [spin stopAnimation:nil];
    if (![text.hint isEqual:view[@"hint"]]) { text.hint = view[@"hint"]; text.needsDisplay = YES; }
    text.editable = !busy;
    text.textColor = busy ? NSColor.secondaryLabelColor : NSColor.labelColor;
    // Where the person has put it, it stays until there is a reason to move.
    NSRect frame = flipped(rectOf(view[@"frame"]));
    if (!NSEqualRects(frame, placed)) { placed = frame; [panel setFrame:frame display:YES]; }
    [self layout];
}

- (void)layout {
    CGFloat width = CardWidth, middle = 10 + 14;
    BOOL plain = [shown[@"kind"] isEqual:@"plain"];
    CGFloat x = 8, right = width - 8 - 26;
    close.frame = NSMakeRect(right, middle - 12, 26, 24);
    // In front of "Ask Helm", or as a small one behind what is attached.
    CGFloat pointWidth = plain ? ceil(point.fittingSize.width) : 28;
    if (plain && !point.hidden) x = put(point, x, middle, pointWidth, 4);
    CGFloat most = right - x - (plain || point.hidden ? 8 : pointWidth + 12);

    CGFloat fixed = plain ? 4 : 6, in = fixed;
    if (!icon.hidden) { icon.frame = NSMakeRect(in, 5, 18, 18); in += 18 + 7; }
    BOOL first = !plain && icon.hidden;
    CGSize picture = thumb.image.size;
    CGFloat wide = thumb.hidden ? 0 : MIN(42, MAX(12, 20 * picture.width / MAX(1, picture.height)));
    if (!thumb.hidden && first) { thumb.frame = NSMakeRect(in, 4, wide, 20); in += wide + 7; }
    CGFloat after = 8 + (drop.hidden ? 0 : 20) + (thumb.hidden || first ? 0 : wide + 7);
    CGFloat name = MIN(160, ceil(app.fittingSize.width));
    in = put(app, in, 14, name, detail.hidden ? 0 : 7);
    if (!detail.hidden) in = put(detail, in, 14, MAX(0, MIN(ceil(detail.fittingSize.width), most - in - after)), 0);
    if (!thumb.hidden && !first) { thumb.frame = NSMakeRect(in + 7, 4, wide, 20); in += wide + 7; }
    if (!drop.hidden) { drop.frame = NSMakeRect(in + 4, 5, 18, 18); in += 20; }
    pill.frame = NSMakeRect(plain ? x : 10, 10, in + 8, 28);
    if (!plain && !point.hidden) point.frame = NSMakeRect(NSMaxX(pill.frame) + 4, middle - 12, pointWidth, 24);

    scroll.frame = NSMakeRect(0, StripHeight, width, MAX(37, NSHeight(scroll.frame)));
    [text.layoutManager ensureLayoutForTextContainer:text.textContainer];
    CGFloat height = MIN(168, MAX(37, ceil([text.layoutManager usedRectForTextContainer:text.textContainer].size.height) + 16));
    CGFloat y = StripHeight;
    scroll.frame = NSMakeRect(0, y, width, height);
    y += height;
    if (!errorBox.hidden) {
        CGFloat inner = width - 24 - 20, tall = ceil([error.cell cellSizeForBounds:NSMakeRect(0, 0, inner, 200)].height);
        error.frame = NSMakeRect(10, 7, inner, tall);
        errorBox.frame = NSMakeRect(12, y + 4, width - 24, tall + 14);
        y += tall + 22;
    }
    CGFloat line = y + 4 + 15;
    CGFloat left = 16;
    if ([shown[@"busy"] boolValue]) { spin.frame = NSMakeRect(left, line - 8, 16, 16); left += 22; }
    left = put(keys, left, line, ceil(keys.fittingSize.width), 10);
    if (!open.hidden) put(open, left, line, ceil(open.fittingSize.width), 0);
    send.frame = NSMakeRect(width - 10 - 30, line - 15, 30, 30);
    mic.frame = NSMakeRect(width - 10 - 30 - 6 - 30, line - 14, 30, 28);
    send.enabled = ![shown[@"busy"] boolValue] && trimmed(text.string).length > 0;

    [panel.effectiveAppearance performAsCurrentDrawingAppearance:^{
        pill.layer.backgroundColor = plain ? nil : NSColor.quaternarySystemFillColor.CGColor;
        errorBox.layer.backgroundColor = [NSColor.systemRedColor colorWithAlphaComponent:0.1].CGColor;
    }];
    CGFloat wanted = y + BarHeight;
    if (fabs(wanted - NSHeight(panel.frame)) >= 1) say(@"fit", @{@"height": @(wanted), @"frame": rectJSON(flipped(panel.frame))});
}
@end

#pragma mark - The overlay

/// The blue rectangle.
@interface PointBox : PointFlipped
@end
@implementation PointBox
- (instancetype)init {
    self = [super init];
    self.wantsLayer = YES;
    CALayer *layer = self.layer;
    NSColor *blue = [NSColor colorWithSRGBRed:59 / 255.0 green:130 / 255.0 blue:246 / 255.0 alpha:1];
    layer.masksToBounds = NO;
    layer.borderWidth = 1.5;
    layer.borderColor = blue.CGColor;
    layer.shadowColor = blue.CGColor;
    layer.shadowOffset = CGSizeZero;
    layer.shadowRadius = 9;
    layer.shadowOpacity = 0.55f;
    layer.backgroundColor = [blue colorWithAlphaComponent:0.1].CGColor;
    return self;
}
- (void)drags:(BOOL)on {
    [CATransaction begin];
    CATransaction.disableActions = YES;
    self.layer.cornerRadius = on ? 3 : 8;
    self.layer.shadowOpacity = on ? 0 : 0.55f;
    self.layer.backgroundColor = on ? nil : [NSColor colorWithSRGBRed:59 / 255.0 green:130 / 255.0 blue:246 / 255.0 alpha:0.1].CGColor;
    [CATransaction commit];
}
@end

@interface PointOverlay : PointFlipped <NSWindowDelegate>
@end
@implementation PointOverlay {
    @public
    PointPanel *panel;
    PointBox *box;
    /// Everything around a rectangle that is being dragged is darker.
    CAShapeLayer *around;
    NSVisualEffectView *chip, *pill;
    NSImageView *chipIcon, *pillIcon;
    NSTextField *chipApp, *chipText, *pillText, *pillKey, *size;
    NSButton *allow;
    BOOL fixed, pressed, drags;
    NSPoint from;
}

- (instancetype)init {
    self = [super init];
    panel = [PointPanel new];
    // It takes every click, also where nothing is drawn.
    panel.ignoresMouseEvents = NO;
    panel.acceptsMouseMovedEvents = YES;
    panel.delegate = self;
    panel.contentView = self;
    self.wantsLayer = YES;
    self.layer.backgroundColor = [NSColor.blackColor colorWithAlphaComponent:0.012].CGColor;
    around = [CAShapeLayer layer];
    around.fillRule = kCAFillRuleEvenOdd;
    around.fillColor = [NSColor colorWithSRGBRed:0.02 green:0.03 blue:0.05 alpha:0.32].CGColor;
    [self.layer addSublayer:around];
    box = [PointBox new];
    box.alphaValue = 0;
    [self addSubview:box];

    chip = frosted(14);
    chip.hidden = YES;
    chipIcon = [NSImageView new];
    chipApp = words(12, NSFontWeightSemibold, NSColor.labelColor);
    chipText = words(12, NSFontWeightRegular, NSColor.secondaryLabelColor);
    for (NSView *view in @[chipIcon, chipApp, chipText]) [chip addSubview:view];
    [self addSubview:chip];

    pill = frosted(16);
    pillIcon = [NSImageView imageViewWithImage:symbol(@"cursorarrow.rays", 13, nil)];
    pillIcon.contentTintColor = NSColor.controlAccentColor;
    pillText = words(12, NSFontWeightRegular, NSColor.secondaryLabelColor);
    pillKey = words(11, NSFontWeightMedium, NSColor.secondaryLabelColor);
    pillKey.stringValue = @"esc";
    allow = [NSButton buttonWithTitle:@"Enable Accessibility" target:self action:@selector(allow)];
    allow.controlSize = NSControlSizeSmall;
    allow.bezelStyle = NSBezelStylePush;
    for (NSView *view in @[pillIcon, pillText, pillKey, allow]) [pill addSubview:view];
    [self addSubview:pill];

    size = words(11, NSFontWeightSemibold, NSColor.whiteColor);
    size.font = [NSFont monospacedDigitSystemFontOfSize:11 weight:NSFontWeightSemibold];
    size.drawsBackground = YES;
    size.backgroundColor = [NSColor colorWithSRGBRed:0.05 green:0.06 blue:0.08 alpha:0.88];
    size.alignment = NSTextAlignmentCenter;
    size.wantsLayer = YES;
    size.layer.cornerRadius = 4;
    size.layer.masksToBounds = YES;
    size.hidden = YES;
    [self addSubview:size];
    [self addTrackingArea:[[NSTrackingArea alloc] initWithRect:NSZeroRect options:NSTrackingMouseMoved | NSTrackingCursorUpdate | NSTrackingActiveAlways | NSTrackingInVisibleRect owner:self userInfo:nil]];
    return self;
}

- (BOOL)acceptsFirstResponder { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (void)resetCursorRects { if (!fixed) [self addCursorRect:self.bounds cursor:NSCursor.crosshairCursor]; }
- (void)cursorUpdate:(NSEvent *)event { (void)event; if (!fixed) [NSCursor.crosshairCursor set]; }
- (void)allow { tell(@"allow", @""); }
- (void)cancelOperation:(id)sender { (void)sender; tell(@"cancel", @""); }
- (void)keyDown:(NSEvent *)event { if (event.keyCode == 53) tell(@"cancel", @""); }
- (void)rightMouseDown:(NSEvent *)event { (void)event; if (!fixed) tell(@"cancel", @""); }
- (void)windowDidResignKey:(NSNotification *)note { (void)note; if (!fixed && panel.visible) tell(@"left", @""); }

- (NSPoint)spot:(NSEvent *)event { return [self convertPoint:event.locationInWindow fromView:nil]; }
/// From this view, which has the screen's top left, to the core's.
- (NSRect)outside:(NSRect)r { NSRect screen = flipped(panel.frame); return NSOffsetRect(r, screen.origin.x, screen.origin.y); }

- (void)mouseMoved:(NSEvent *)event {
    if (fixed || pressed) return;
    NSRect at = [self outside:(NSRect){[self spot:event], NSZeroSize}];
    say(@"at", @{@"x": @(at.origin.x), @"y": @(at.origin.y)});
}
- (void)mouseDown:(NSEvent *)event { if (!fixed) { pressed = YES; drags = NO; from = [self spot:event]; } }
- (NSRect)dragged:(NSEvent *)event {
    NSPoint to = [self spot:event];
    return NSMakeRect(MIN(from.x, to.x), MIN(from.y, to.y), fabs(to.x - from.x), fabs(to.y - from.y));
}
- (void)mouseDragged:(NSEvent *)event {
    if (!pressed) return;
    NSRect r = [self dragged:event];
    if (!drags) {
        if (hypot(r.size.width, r.size.height) <= 8) return;
        drags = YES;
        tell(@"drag", @"");
        chip.hidden = pill.hidden = YES;
        size.hidden = NO;
    }
    box.alphaValue = 1;
    box.frame = NSIntegralRect(r);
    [box drags:YES];
    CGMutablePathRef path = CGPathCreateMutable();
    CGPathAddRect(path, NULL, self.bounds);
    CGPathAddRect(path, NULL, box.frame);
    around.path = path;
    CGPathRelease(path);
    size.stringValue = [NSString stringWithFormat:@"%.0f × %.0f", r.size.width, r.size.height];
    NSSize s = NSMakeSize(ceil(size.fittingSize.width) + 12, 16);
    // Below its corner, or in it at the lower edge of the screen.
    BOOL below = NSMaxY(r) + 34 <= NSHeight(self.bounds);
    size.frame = NSMakeRect(NSMaxX(r) - s.width - (below ? 0 : 8), below ? NSMaxY(r) + 8 : NSMaxY(r) - 8 - s.height, s.width, s.height);
}
- (void)mouseUp:(NSEvent *)event {
    if (!pressed) return;
    pressed = NO;
    if (!drags) { tell(@"pick", @""); return; }
    drags = NO;
    size.hidden = YES;
    around.path = NULL;
    NSRect r = [self dragged:event];
    if (r.size.width >= 4 && r.size.height >= 4) { say(@"region", rectJSON([self outside:r])); return; }
    box.alphaValue = 0;
    [box drags:NO];
    tell(@"drag off", @"");
}

- (void)mark:(NSDictionary *)mark {
    fixed = [mark[@"fixed"] boolValue];
    panel.ignoresMouseEvents = fixed;
    NSRect screen = rectOf(mark[@"screen"]), r = NSOffsetRect(rectOf(mark[@"bounds"]), -screen.origin.x, -screen.origin.y);
    if (!NSEqualRects(panel.frame, flipped(screen))) [panel setFrame:flipped(screen) display:YES];
    if (drags && !fixed) return;
    BOOL some = r.size.width > 0 && r.size.height > 0, was = box.alphaValue > 0, untrusted = [mark[@"untrusted"] boolValue];
    [box drags:NO];
    if (some) {
        BOOL still = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
        // The first one is there at once; from then on it glides from one to the next.
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *how) {
            how.duration = was && !still ? 0.26 : 0;
            how.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.22f :1 :0.36f :1];
            self->box.animator.frame = NSIntegralRect(r);
        }];
    }
    box.alphaValue = some ? 1 : 0;
    chip.hidden = !some || fixed;
    if (!chip.hidden) {
        chipIcon.image = iconOf(mark[@"pid"]) ?: symbol(@"macwindow", 12, nil);
        chipApp.stringValue = mark[@"app"];
        NSString *line = mark[@"snippet"];
        chipText.stringValue = line.length ? [NSString stringWithFormat:@"“%@”", line] : @"";
        chipText.hidden = !line.length;
        chipIcon.frame = NSMakeRect(6, 5, 18, 18);
        CGFloat x = put(chipApp, 31, 14, MIN(200, ceil(chipApp.fittingSize.width)), chipText.hidden ? 0 : 7);
        x = put(chipText, x, 14, MIN(ceil(chipText.fittingSize.width), 400 - x - 11), 0);
        CGFloat width = x + 11, y = r.origin.y - 28 - 8;
        if (y < 6) y = MIN(NSMaxY(r) + 8, NSHeight(self.bounds) - 28 - 6);
        chip.frame = NSMakeRect(round(MIN(MAX(6, r.origin.x), NSWidth(self.bounds) - width - 6)), round(y), width, 28);
    }
    // Out of the way as soon as it is understood, unless something is missing.
    pill.hidden = fixed || (some && !untrusted);
    if (!pill.hidden) {
        pillText.stringValue = untrusted ? @"Drag to capture a region · allow Accessibility to snap to elements" : @"Click anything to ask about it · drag to capture a region";
        allow.hidden = !untrusted;
        CGFloat x = put(pillIcon, 11, 16, 16, 8);
        x = put(pillText, x, 16, ceil(pillText.fittingSize.width), 9);
        x = put(pillKey, x, 16, ceil(pillKey.fittingSize.width), 9);
        x = put(allow, x, 16, ceil(allow.fittingSize.width), 5);
        pill.frame = NSMakeRect(round((NSWidth(self.bounds) - x - 3) / 2), NSHeight(self.bounds) - 28 - 32, x + 3, 32);
    }
    [panel invalidateCursorRectsForView:self];
}
@end

#pragma mark - What the core says

static PointComposer *composer;
static PointOverlay *overlay;
/// A window of Helm's own that had the keyboard when Ask Helm was opened.
static __weak NSWindow *before;

/// Ask Helm's windows, which are neither read nor pictured.
static NSSet<NSNumber *> *ownWindows(void) {
    NSMutableSet *out = [NSMutableSet new];
    if (composer) [out addObject:@(composer->panel.windowNumber)];
    if (overlay) [out addObject:@(overlay->panel.windowNumber)];
    return out;
}

static void look(void) {
    before = NSApp.keyWindow;
    NSMutableArray *screens = [NSMutableArray new];
    for (NSScreen *screen in NSScreen.screens) [screens addObject:@{@"bounds": rectJSON(flipped(screen.frame)), @"work": rectJSON(flipped(screen.visibleFrame))}];
    NSPoint mouse = NSEvent.mouseLocation;
    NSMutableString *luck = [NSMutableString new];
    for (int i = 0; i < 16; i++) [luck appendFormat:@"%c", 'A' + arc4random_uniform(26)];
    say(@"looked", @{@"screens": screens, @"x": @(mouse.x), @"y": @(firstHeight() - mouse.y), @"own": before ? @YES : @NO, @"at": @((uint64_t)(NSDate.date.timeIntervalSince1970 * 1000)), @"luck": luck});
}

static void focus(void) {
    NSPanel *panel = overlay && !overlay->fixed ? overlay->panel : composer ? composer->panel : nil;
    [panel makeKeyAndOrderFront:nil];
}

static void show(NSDictionary *view) {
    composer = composer ?: [PointComposer new];
    [composer show:view];
    if (composer->panel.visible) return;
    if (overlay && !overlay->fixed) return;
    [composer->panel makeKeyAndOrderFront:nil];
    [composer->panel makeFirstResponder:composer->text];
}

static void mark(NSDictionary *what) {
    overlay = overlay ?: [PointOverlay new];
    BOOL was = overlay->panel.visible;
    [overlay mark:what];
    if (was) return;
    [overlay->panel makeKeyAndOrderFront:nil];
    [overlay->panel makeFirstResponder:overlay];
    // Only now: without any of Helm's panels the keyboard would go back in between.
    if (composer) [composer->panel orderOut:nil];
}

static void unmark(void) {
    PointOverlay *old = overlay;
    overlay = nil;
    [old->panel orderOut:nil];
    // The panel has the overlay as its view and the overlay has the panel: neither would ever go.
    old->panel.contentView = nil;
}

/// The overlay goes first, as with it the pointer and the screen are free again.
static void end(BOOL back) {
    if (overlay) unmark();
    PointComposer *old = composer;
    composer = nil;
    [old->panel orderOut:nil];
    NSWindow *window = before;
    before = nil;
    if (back && window.visible) [window makeKeyAndOrderFront:nil];
}

void helm_point_do(const uint8_t *what, size_t what_length, const uint8_t *data, size_t data_length) { @autoreleasepool {
    NSString *word = HelmText(what, what_length), *text = HelmText(data, data_length);
    NSDictionary *json = [text hasPrefix:@"{"] ? HelmJSON(data, data_length) : nil;
    HelmMain(^{
        if ([word isEqualToString:@"look"]) look();
        else if ([word isEqualToString:@"focus"]) focus();
        else if ([word isEqualToString:@"show"]) show(json);
        else if ([word isEqualToString:@"insert"]) [composer insert:text];
        else if ([word isEqualToString:@"mark"]) mark(json);
        else if ([word isEqualToString:@"unmark"]) { if (overlay) unmark(); }
        else if ([word isEqualToString:@"close"]) end(text.length > 0);
        else if ([word isEqualToString:@"shoot"]) shoot(json, ownWindows());
        else if ([word isEqualToString:@"front"]) {
            NSSet *own = ownWindows();
            dispatch_async(looks(), ^{ @autoreleasepool { readFront(own); } });
        } else if ([word isEqualToString:@"hit"]) {
            NSSet *own = ownWindows();
            CGPoint at = CGPointMake([json[@"x"] doubleValue], [json[@"y"] doubleValue]);
            dispatch_async(looks(), ^{ @autoreleasepool {
                NSMutableDictionary *found = [under(at, own) mutableCopy];
                found[@"no"] = json[@"no"];
                say(@"hit", found);
            } });
        }
    });
}}
