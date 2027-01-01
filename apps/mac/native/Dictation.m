// AppKit's part of the dictation module (src/dictation.blood): the microphone, the pill, and putting text into the app in front.
//
// The sound is only kept until the core takes it, and never leaves this computer from here.
#import "Helm.h"
#import <AVFoundation/AVFoundation.h>
#import <Carbon/Carbon.h>
#import <sys/stat.h>

static void say(NSString *kind, NSString *data) { HelmPost(@"dictation", kind, data); }

/// A test build with HELM_DICTATION_SOUND listens to that WAV file (16 kHz, one channel, 16 bits) instead of a microphone, and
/// leaves the person's clipboard alone. The released app doesn't look.
static NSString *pretended(void) {
    static NSString *path;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        if (![NSBundle.mainBundle.bundleIdentifier isEqualToString:@"dev.helm.desktop"]) path = NSProcessInfo.processInfo.environment[@"HELM_DICTATION_SOUND"];
    });
    return path;
}
/// `pretend-1` is the one macOS uses. It isn't the first, as it needn't be for real either.
static NSArray<NSDictionary *> *pretendedMics(void) {
    return @[@{@"deviceId": @"pretend-2", @"label": @"Pretended Headset"}, @{@"deviceId": @"pretend-1", @"label": @"Pretended Microphone"}, @{@"deviceId": @"pretend-broken", @"label": @"Broken Microphone"}];
}

#pragma mark - The microphone

/// What the core hasn't taken yet.
static NSMutableData *fresh;
static NSObject *guard;
/// The session belongs to `line`, as starting one takes a moment. Sound comes on `ears`.
static dispatch_queue_t line, ears;
static AVCaptureSession *session;
static AVCaptureDeviceInput *input;
static dispatch_source_t feed;
static NSString *pretendedMic;

static void came(const void *bytes, size_t length) {
    BOOL first;
    @synchronized (guard) { first = fresh.length == 0; [fresh appendBytes:bytes length:length]; }
    if (first && length) say(@"sound", @"");
}

@interface HelmEars : NSObject <AVCaptureAudioDataOutputSampleBufferDelegate>
@end
@implementation HelmEars
- (void)captureOutput:(AVCaptureOutput *)output didOutputSampleBuffer:(CMSampleBufferRef)sample fromConnection:(AVCaptureConnection *)connection {
    (void)output; (void)connection;
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
    if (!block) return;
    NSMutableData *bytes = [NSMutableData dataWithLength:CMBlockBufferGetDataLength(block)];
    if (CMBlockBufferCopyDataBytes(block, 0, bytes.length, bytes.mutableBytes) == kCMBlockBufferNoErr) came(bytes.bytes, bytes.length);
}
- (void)changed:(NSNotification *)note {
    AVCaptureDevice *device = [note.object isKindOfClass:AVCaptureDevice.class] ? note.object : nil;
    if (device && ![device hasMediaType:AVMediaTypeAudio]) return;
    BOOL away = [note.name isEqualToString:AVCaptureDeviceWasDisconnectedNotification];
    dispatch_async(line, ^{
        if (device && !(away && [device.uniqueID isEqualToString:input.device.uniqueID])) { if (session) say(@"devices", @""); return; }
        // The one in use, or the whole session.
        if (session && (device || note.object == session)) say(@"gone", @"");
    });
}
@end
static HelmEars *listener;

__attribute__((constructor)) static void makeQueues(void) {
    fresh = [NSMutableData new];
    guard = [NSObject new];
    line = dispatch_queue_create("helm dictation", DISPATCH_QUEUE_SERIAL);
    ears = dispatch_queue_create("helm dictation sound", DISPATCH_QUEUE_SERIAL);
}

static NSDictionary *named(AVCaptureDevice *device) { return @{@"deviceId": device.uniqueID, @"label": device.localizedName ?: @""}; }

int64_t helm_dictation_mics(uint8_t *out, size_t room) { @autoreleasepool {
    NSMutableArray *all = [NSMutableArray new];
    AVCaptureDevice *usual = pretended() ? nil : [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeAudio];
    if (pretended()) [all addObjectsFromArray:pretendedMics()];
    else for (AVCaptureDevice *device in [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:@[AVCaptureDeviceTypeMicrophone] mediaType:AVMediaTypeAudio
        position:AVCaptureDevicePositionUnspecified].devices) [all addObject:named(device)];
    NSMutableDictionary *seen = [@{@"all": all} mutableCopy];
    if (pretended()) seen[@"usual"] = pretendedMics()[1]; else if (usual) seen[@"usual"] = named(usual);
    return HelmGive([[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:seen options:0 error:nil] encoding:NSUTF8StringEncoding], out, room);
}}

int32_t helm_dictation_may(void) { return pretended() ? 3 : (int32_t)[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio]; }

int64_t helm_dictation_sound(uint8_t *out, size_t room) {
    @synchronized (guard) {
        size_t length = MIN(room, fresh.length);
        [fresh getBytes:out length:length];
        [fresh replaceBytesInRange:NSMakeRange(0, length) withBytes:NULL length:0];
        return (int64_t)length;
    }
}

/// What went wrong, or nil.
static NSString *openMic(NSString *wanted) {
    // Without this, macOS would ask here.
    if ([AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] != AVAuthorizationStatusAuthorized) return @"denied";
    AVCaptureDevice *device = wanted.length ? [AVCaptureDevice deviceWithUniqueID:wanted] : [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeAudio];
    if (!device) return @"gone";
    NSError *error;
    AVCaptureDeviceInput *next = [AVCaptureDeviceInput deviceInputWithDevice:device error:&error];
    if (!next) return error.localizedDescription ?: @"macOS refused it";
    if (!session) {
        AVCaptureSession *made = [AVCaptureSession new];
        AVCaptureAudioDataOutput *output = [AVCaptureAudioDataOutput new];
        output.audioSettings = @{AVFormatIDKey: @(kAudioFormatLinearPCM), AVSampleRateKey: @16000, AVNumberOfChannelsKey: @1, AVLinearPCMBitDepthKey: @16,
            AVLinearPCMIsFloatKey: @NO, AVLinearPCMIsBigEndianKey: @NO, AVLinearPCMIsNonInterleaved: @NO};
        if (!listener) {
            listener = [HelmEars new];
            for (NSNotificationName name in @[AVCaptureDeviceWasConnectedNotification, AVCaptureDeviceWasDisconnectedNotification, AVCaptureSessionRuntimeErrorNotification])
                [NSNotificationCenter.defaultCenter addObserver:listener selector:@selector(changed:) name:name object:nil];
        }
        [output setSampleBufferDelegate:listener queue:ears];
        if (![made canAddOutput:output]) return @"macOS refused it";
        [made addOutput:output];
        session = made;
    }
    // The old one stays when the new one doesn't work.
    [session beginConfiguration];
    AVCaptureDeviceInput *old = input;
    if (old) [session removeInput:old];
    BOOL fits = [session canAddInput:next];
    if (fits) { [session addInput:next]; input = next; } else if (old) [session addInput:old];
    [session commitConfiguration];
    if (fits && !session.running) [session startRunning];
    if (!fits || !session.running) return @"macOS refused it";
    return nil;
}

static NSString *pretendMic(NSString *wanted) {
    if ([wanted isEqualToString:@"pretend-broken"]) return @"pretended";
    pretendedMic = wanted.length ? wanted : @"pretend-1";
    if (feed) return nil;
    NSData *sound = [NSData dataWithContentsOfFile:pretended()];
    __block NSUInteger at = 44;
    feed = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, ears);
    dispatch_source_set_timer(feed, DISPATCH_TIME_NOW, 20 * NSEC_PER_MSEC, NSEC_PER_MSEC);
    dispatch_source_set_event_handler(feed, ^{
        NSMutableData *piece = [NSMutableData dataWithLength:640];
        if (at + 640 <= sound.length) [sound getBytes:piece.mutableBytes range:NSMakeRange(at, 640)];
        at += 640;
        came(piece.bytes, piece.length);
    });
    dispatch_resume(feed);
    return nil;
}

void helm_dictation_listen(uint64_t n, const uint8_t *id, size_t length) { @autoreleasepool {
    NSString *wanted = HelmText(id, length);
    dispatch_async(line, ^{
        if (!session && !feed) @synchronized (guard) { fresh.length = 0; }
        NSString *why;
        @try { why = pretended() ? pretendMic(wanted) : openMic(wanted); } @catch (NSException *problem) { why = problem.reason ?: problem.name; }
        if (session && !session.running) { session = nil; input = nil; }
        AVCaptureDevice *now = input.device;
        NSString *name = pretendedMic, *label = @"";
        for (NSDictionary *mic in pretendedMics()) if ([mic[@"deviceId"] isEqualToString:name]) label = mic[@"label"];
        HelmPostJSON(@"dictation", @"mic", @{@"n": @(n), @"ok": why ? @NO : @YES, @"why": why ?: @"", @"id": now.uniqueID ?: name ?: @"", @"label": now.localizedName ?: label});
    });
}}

void helm_dictation_quiet(uint64_t n) {
    dispatch_async(line, ^{
        if (session.running) [session stopRunning];
        session = nil;
        input = nil;
        if (feed) dispatch_source_cancel(feed);
        feed = nil;
        pretendedMic = nil;
        // What was on its way is there after this.
        dispatch_sync(ears, ^{});
        say(@"closed", [NSString stringWithFormat:@"%llu", n]);
    });
}

void helm_dictation_awake(int32_t on) {
    static id activity;
    HelmMain(^{
        if (activity) [NSProcessInfo.processInfo endActivity:activity];
        activity = on ? [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityUserInitiated | NSActivityIdleDisplaySleepDisabled reason:@"Dictation"] : nil;
    });
}

/// A WAV file of 16 kHz as AAC. What is after `head` bytes is taken as it is, so one that never got its length is fine too.
int32_t helm_dictation_pack(const uint8_t *from, size_t from_length, const uint8_t *to, size_t to_length, uint64_t head) { @autoreleasepool {
    NSData *sound = [NSData dataWithContentsOfFile:HelmText(from, from_length) options:NSDataReadingMappedIfSafe error:nil];
    NSURL *made = [NSURL fileURLWithPath:[HelmText(to, to_length) stringByAppendingString:@".new.m4a"]], *place = [NSURL fileURLWithPath:HelmText(to, to_length)];
    if (sound.length < head + 2) return 0;
    BOOL good = NO;
    @autoreleasepool {
        // On a full disk AVFoundation throws instead of giving an error. The recording is sent as it is then.
        @try {
            AVAudioFile *file = [[AVAudioFile alloc] initForWriting:made
                settings:@{AVFormatIDKey: @(kAudioFormatMPEG4AAC), AVSampleRateKey: @16000, AVNumberOfChannelsKey: @1, AVEncoderBitRateKey: @32000}
                commonFormat:AVAudioPCMFormatInt16 interleaved:YES error:nil];
            const AVAudioFrameCount most = 65536;
            AVAudioPCMBuffer *buffer = file ? [[AVAudioPCMBuffer alloc] initWithPCMFormat:file.processingFormat frameCapacity:most] : nil;
            good = buffer != nil;
            for (NSUInteger at = head; good && at + 2 <= sound.length; at += most * 2) {
                buffer.frameLength = (AVAudioFrameCount)MIN(most, (sound.length - at) / 2);
                [sound getBytes:buffer.int16ChannelData[0] range:NSMakeRange(at, buffer.frameLength * 2)];
                good = [file writeFromBuffer:buffer error:nil];
            }
        } @catch (NSException *problem) { (void)problem; good = NO; }
    }
    // Its end is written when it is closed, and nobody says when that went wrong. The large one is deleted for it.
    good = good && [[AVAudioFile alloc] initForReading:made error:nil].length >= (AVAudioFramePosition)(sound.length - head) / 2;
    // Only this person can read it, as the recording it came from.
    chmod(made.fileSystemRepresentation, 0600);
    if (good && !rename(made.fileSystemRepresentation, place.fileSystemRepresentation)) return 1;
    // Emptied first: after a full disk AVFoundation never closes the file, and its space would be gone until Helm ends.
    truncate(made.fileSystemRepresentation, 0);
    unlink(made.fileSystemRepresentation);
    return 0;
}}

#pragma mark - Where the person is

/// A window of Helm's that has the keyboard, also when another app is in front.
static NSWindow *ownWindow(void) { NSWindow *key = NSApp.keyWindow; return key.visible ? key : nil; }

int64_t helm_dictation_front(uint8_t *out, size_t room) { @autoreleasepool {
    __block NSString *name;
    HelmMainSync(^{ name = ownWindow() ? @"Helm" : NSWorkspace.sharedWorkspace.frontmostApplication.localizedName; });
    return HelmGive(name, out, room);
}}

/// The top left corner of the first screen is 0, 0.
static CGFloat top(void) { return NSMaxY(NSScreen.screens.firstObject.frame); }

int64_t helm_dictation_screens(uint8_t *out, size_t room) { @autoreleasepool {
    NSMutableArray *all = [NSMutableArray new];
    __block NSUInteger here = 0;
    HelmMainSync(^{
        NSPoint mouse = NSEvent.mouseLocation;
        NSScreen *own = ownWindow().screen;
        for (NSScreen *screen in NSScreen.screens) {
            NSRect area = screen.visibleFrame;
            if (own ? screen == own : NSMouseInRect(mouse, screen.frame, NO)) here = all.count;
            [all addObject:@{@"id": screen.deviceDescription[@"NSScreenNumber"] ?: @0, @"x": @(lround(NSMinX(area))), @"y": @(lround(top() - NSMaxY(area))),
                @"width": @(lround(area.size.width)), @"height": @(lround(area.size.height))}];
        }
    });
    NSData *json = [NSJSONSerialization dataWithJSONObject:@{@"all": all, @"here": @(here)} options:0 error:nil];
    return HelmGive([[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding], out, room);
}}

#pragma mark - Text into the app in front

/// The key that types "v" with this keyboard layout, as the app in front reads ⌘V by its letter.
static CGKeyCode pasteKey(void) {
    TISInputSourceRef source = TISCopyCurrentASCIICapableKeyboardLayoutInputSource();
    CFDataRef data = source ? TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) : NULL;
    CGKeyCode found = kVK_ANSI_V;
    if (data) for (CGKeyCode code = 0; code < 128; code++) {
        UInt32 dead = 0;
        UniChar text[4];
        UniCharCount length = 0;
        OSStatus said = UCKeyTranslate((const UCKeyboardLayout *)CFDataGetBytePtr(data), code, kUCKeyActionDown, cmdKey >> 8, LMGetKbdType(), kUCKeyTranslateNoDeadKeysMask, &dead, 4, &length, text);
        if (said == noErr && length == 1 && text[0] == 'v') { found = code; break; }
    }
    if (source) CFRelease(source);
    return found;
}

static NSString *paste(void) {
    // In a window of Helm's own it needs no permission.
    if (ownWindow() && [ownWindow().firstResponder tryToPerform:@selector(paste:) with:nil]) return @"pasted";
    if (!AXIsProcessTrusted()) return @"denied";
    // A source of its own: a key that is still held down doesn't get into it.
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    CGKeyCode key = pasteKey();
    for (int down = 1; down >= 0; down--) {
        CGEventRef event = CGEventCreateKeyboardEvent(source, key, down);
        CGEventSetFlags(event, kCGEventFlagMaskCommand);
        CGEventPost(kCGSessionEventTap, event);
        CFRelease(event);
    }
    if (source) CFRelease(source);
    return @"pasted";
}

/// All that is on the clipboard, to put it back. Nil when macOS would ask the person about it each time.
static NSArray<NSPasteboardItem *> *contents(NSPasteboard *board) {
    if (@available(macOS 15.4, *)) {
        if (board.accessBehavior == NSPasteboardAccessBehaviorAsk || board.accessBehavior == NSPasteboardAccessBehaviorAlwaysDeny) return nil;
    }
    NSMutableArray *all = [NSMutableArray new];
    for (NSPasteboardItem *item in board.pasteboardItems) {
        NSPasteboardItem *copy = [NSPasteboardItem new];
        for (NSPasteboardType type in item.types) { NSData *data = [item dataForType:type]; if (data) [copy setData:data forType:type]; }
        [all addObject:copy];
    }
    return all;
}

void helm_dictation_insert(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *wanted = HelmJSON(json, length);
    HelmMain(^{
        NSPasteboard *board = pretended() ? [NSPasteboard pasteboardWithName:@"dev.helm.mac.test"] : NSPasteboard.generalPasteboard;
        BOOL into = [wanted[@"paste"] boolValue];
        NSArray *before = into && [wanted[@"back"] boolValue] ? contents(board) : nil;
        [board clearContents];
        [board setString:wanted[@"text"] forType:NSPasteboardTypeString];
        NSInteger count = board.changeCount;
        NSString *how = into ? paste() : @"copied";
        say(@"inserted", how);
        if (!before || ![how isEqualToString:@"pasted"]) return;
        // The app in front reads it a moment later. What somebody copied meanwhile stays.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 280 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            if (board.changeCount != count) return;
            [board clearContents];
            if (before.count) [board writeObjects:before];
        });
    });
}}

#pragma mark - The pill

enum { WIDTH = 360, ROW = 56, LINE = 30, LIST = 300, GROUND = 0x14161c };

static NSColor *white(CGFloat alpha) { return [NSColor colorWithSRGBRed:0.957 green:0.961 blue:0.969 alpha:alpha]; }
static NSColor *rgb(int color, CGFloat alpha) { return [NSColor colorWithSRGBRed:(color >> 16) / 255.0 green:(color >> 8 & 255) / 255.0 blue:(color & 255) / 255.0 alpha:alpha]; }
static NSDictionary *style(CGFloat size, NSFontWeight weight, NSColor *color) {
    NSMutableParagraphStyle *line = [NSMutableParagraphStyle new];
    line.lineBreakMode = NSLineBreakByTruncatingTail;
    return @{NSFontAttributeName: [NSFont monospacedDigitSystemFontOfSize:size weight:weight], NSForegroundColorAttributeName: color, NSParagraphStyleAttributeName: line};
}
/// One line, in the middle of the height of `box`.
static void inkText(NSString *text, NSRect box, NSDictionary *how) {
    CGFloat height = ceil([text sizeWithAttributes:how].height);
    [text drawWithRect:NSMakeRect(box.origin.x, round(NSMidY(box) - height / 2), box.size.width, height) options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingTruncatesLastVisibleLine attributes:how context:nil];
}
static void picture(NSString *name, NSRect box, NSColor *color, CGFloat size) {
    NSImageSymbolConfiguration *how = [[NSImageSymbolConfiguration configurationWithPointSize:size weight:NSFontWeightSemibold] configurationByApplyingConfiguration:[NSImageSymbolConfiguration configurationWithHierarchicalColor:color]];
    NSImage *image = [[NSImage imageWithSystemSymbolName:name accessibilityDescription:nil] imageWithSymbolConfiguration:how];
    NSSize is = image.size;
    [image drawInRect:NSMakeRect(NSMidX(box) - is.width / 2, NSMidY(box) - is.height / 2, is.width, is.height) fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1 respectFlipped:YES hints:nil];
}
static void rounded(NSRect box, CGFloat radius, NSColor *color) { [color setFill]; [[NSBezierPath bezierPathWithRoundedRect:box xRadius:radius yRadius:radius] fill]; }
/// The dark ground with its line and shadow.
static void ground(NSRect box, CGFloat radius, CGFloat blur) {
    [NSGraphicsContext saveGraphicsState];
    NSShadow *shadow = [NSShadow new];
    shadow.shadowColor = [NSColor colorWithWhite:0 alpha:0.4];
    shadow.shadowBlurRadius = blur;
    shadow.shadowOffset = NSMakeSize(0, -2);
    [shadow set];
    rounded(box, radius, rgb(GROUND, 1));
    [NSGraphicsContext restoreGraphicsState];
    [white(0.14) setStroke];
    [[NSBezierPath bezierPathWithRoundedRect:NSInsetRect(box, 0.5, 0.5) xRadius:radius - 0.5 yRadius:radius - 0.5] stroke];
}

/// Something to press that is drawn by whoever has it. A press never brings Helm to the front.
@interface HelmSpot : NSView
@property (copy) void (^draw)(NSRect box, BOOL over);
@property (copy) NSString *press;
@property BOOL over;
@end
@implementation HelmSpot
- (BOOL)isFlipped { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (BOOL)shouldDelayWindowOrderingForEvent:(NSEvent *)event { (void)event; return YES; }
- (void)drawRect:(NSRect)dirty { (void)dirty; self.draw(self.bounds, self.over); }
- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    for (NSTrackingArea *area in self.trackingAreas.copy) [self removeTrackingArea:area];
    [self addTrackingArea:[[NSTrackingArea alloc] initWithRect:self.bounds options:NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways owner:self userInfo:nil]];
}
- (void)mouseEntered:(NSEvent *)event { (void)event; self.over = YES; self.needsDisplay = YES; }
- (void)mouseExited:(NSEvent *)event { (void)event; self.over = NO; self.needsDisplay = YES; }
- (void)mouseDown:(NSEvent *)event { (void)event; }
- (void)mouseUp:(NSEvent *)event { if (NSPointInRect([self convertPoint:event.locationInWindow fromView:nil], self.bounds)) say(@"pill", self.press); }
- (BOOL)isAccessibilityElement { return YES; }
- (NSAccessibilityRole)accessibilityRole { return NSAccessibilityButtonRole; }
- (BOOL)accessibilityPerformPress { say(@"pill", self.press); return YES; }
@end

@interface HelmRows : NSView
@end
@implementation HelmRows
- (BOOL)isFlipped { return YES; }
@end

@interface HelmPill : NSView
@property (nonatomic) NSDictionary *view;
@property BOOL dragging;
@end
@implementation HelmPill {
    HelmSpot *mic, *reset;
    NSScrollView *list;
    NSArray *rows;
    NSTimer *turning;
    NSPoint held, origin;
    NSRect body;
}
- (BOOL)isFlipped { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (BOOL)shouldDelayWindowOrderingForEvent:(NSEvent *)event { (void)event; return YES; }
- (BOOL)listens { return [self.view[@"phase"] isEqualToString:@"listening"]; }
- (BOOL)isAccessibilityElement { return YES; }
- (NSAccessibilityRole)accessibilityRole { return NSAccessibilityGroupRole; }
- (NSString *)accessibilityLabel { return [@"Dictation: " stringByAppendingString:self.view[@"label"] ?: @""]; }

/// Where the row with the pill begins: below the list when that goes up.
- (CGFloat)rowTop { return [self.view[@"up"] boolValue] ? [self.view[@"list"] doubleValue] : 0; }
- (NSRect)listBox {
    CGFloat height = [self.view[@"list"] doubleValue];
    return height ? NSMakeRect((WIDTH - LIST) / 2, [self.view[@"up"] boolValue] ? 10 : ROW + 4, LIST, height - 14) : NSZeroRect;
}
- (NSArray<NSNumber *> *)widths {
    BOOL hasMic = [self.view[@"mic"] length] > 0;
    CGFloat label = MIN(hasMic ? 150 : 220, ceil([self.view[@"label"] sizeWithAttributes:style(12, NSFontWeightMedium, white(1))].width) + 1);
    NSString *time = self.view[@"time"] ?: @"";
    return @[@(label), @(time.length ? ceil([time sizeWithAttributes:style(11, NSFontWeightMedium, white(1))].width) : 0)];
}

/// What moves while somebody talks: from the dot to the time. Fifteen times a second only this is drawn.
- (NSRect)moving { return NSMakeRect(NSMinX(body) + 30, NSMinY(body) + 2, body.size.width - 30 - ([self.view[@"mic"] length] ? 5 + 42 + 2 : 14), 36); }

- (void)setView:(NSDictionary *)view {
    NSMutableDictionary *before = [_view mutableCopy], *now = [view mutableCopy];
    [before removeObjectsForKeys:@[@"level", @"time"]];
    [now removeObjectsForKeys:@[@"level", @"time"]];
    BOOL same = [before isEqual:now] && [_view[@"time"] length] == [view[@"time"] length];
    _view = view;
    if (same) { [self setNeedsDisplayInRect:self.moving]; return; }
    __weak HelmPill *me = self;
    BOOL hasMic = [view[@"mic"] length] > 0, foot = NO;
    NSArray<NSNumber *> *wide = [self widths];
    CGFloat width = 14 + 8 + 10 + 8 + 10 + (self.listens ? 32.5 + 10 : 0) + wide[0].doubleValue + (wide[1].doubleValue ? 10 + wide[1].doubleValue : 0) + (hasMic ? 10 + 42 + 5 : 14);
    body = NSMakeRect(round((WIDTH - width) / 2), self.rowTop + 8, width, 40);
    if (!mic) {
        mic = [HelmSpot new];
        mic.press = @"mics";
        mic.draw = ^(NSRect box, BOOL over) {
            NSDictionary *now = me.view;
            BOOL forNow = [now[@"for_now"] boolValue], bright = over || [now[@"list"] doubleValue];
            CGFloat faint = [now[@"switching"] boolValue] ? 0.55 : 1;
            NSColor *color = forNow ? rgb(0x6ee7b7, faint) : white((bright ? 1 : 0.78) * faint);
            rounded(box, 15, forNow ? rgb(0x10b981, 0.16) : white(bright ? 0.14 : 0.07));
            picture(@"mic", NSMakeRect(8, 0, 14, box.size.height), color, 12);
            picture(@"chevron.down", NSMakeRect(24, 0, 10, box.size.height), color, 7);
            if (forNow) rounded(NSMakeRect(box.size.width - 10, 5, 5, 5), 2.5, rgb(0x34d399, 1));
        };
        [self addSubview:mic];
        reset = [HelmSpot new];
        reset.press = @"pick ";
        reset.accessibilityLabel = @"Reset to default";
        reset.draw = ^(NSRect box, BOOL over) { inkText(@"Reset to default", box, style(11.5, NSFontWeightRegular, over ? rgb(0xbfdbfe, 1) : rgb(0x93c5fd, 1))); };
        [self addSubview:reset];
        list = [NSScrollView new];
        list.drawsBackground = NO;
        list.verticalScrollElasticity = NSScrollElasticityNone;
        [self addSubview:list];
    }
    mic.hidden = !hasMic;
    mic.frame = NSMakeRect(NSMaxX(body) - 5 - 42, NSMinY(body) + 5, 42, 30);
    if (![mic.toolTip isEqualToString:view[@"mic"]]) { mic.toolTip = view[@"mic"]; mic.accessibilityLabel = view[@"mic"]; }
    NSRect box = self.listBox;
    foot = [view[@"for_now"] boolValue] || [view[@"note"] length];
    list.hidden = box.size.height == 0;
    list.frame = NSMakeRect(box.origin.x + 5, box.origin.y + 5, LIST - 10, MAX(0, box.size.height - 10 - (foot ? 31 : 0)));
    reset.hidden = list.hidden || ![view[@"for_now"] boolValue];
    reset.frame = NSMakeRect(box.origin.x + 13, NSMaxY(box) - 5 - 30, 92, 30);
    if (!list.hidden && ![rows isEqual:view[@"rows"]]) [self fill:view[@"rows"]];
    if (list.hidden) rows = nil;
    BOOL turns = [view[@"phase"] isEqualToString:@"busy"];
    if (turns && !turning) turning = [NSTimer scheduledTimerWithTimeInterval:1 / 30.0 repeats:YES block:^(NSTimer *timer) { (void)timer; [me setNeedsDisplayInRect:NSInsetRect(me.dot, -1, -1)]; }];
    if (!turns) { [turning invalidate]; turning = nil; }
    mic.needsDisplay = YES;
    self.needsDisplay = YES;
}
- (void)fill:(NSArray<NSDictionary *> *)all {
    rows = all;
    HelmRows *inside = [[HelmRows alloc] initWithFrame:NSMakeRect(0, 0, LIST - 10, all.count * LINE)];
    [all enumerateObjectsUsingBlock:^(NSDictionary *one, NSUInteger i, BOOL *stop) {
        (void)stop;
        HelmSpot *row = [[HelmSpot alloc] initWithFrame:NSMakeRect(0, i * LINE, LIST - 10, LINE)];
        BOOL on = [one[@"on"] boolValue];
        NSString *tag = one[@"tag"];
        row.press = [@"pick " stringByAppendingString:one[@"id"]];
        row.toolTip = row.accessibilityLabel = one[@"label"];
        row.draw = ^(NSRect box, BOOL over) {
            if (over) rounded(box, 8, white(0.09));
            if (on) picture(@"checkmark", NSMakeRect(8, 0, 13, LINE), white(1), 10);
            NSDictionary *small = style(9.5, NSFontWeightSemibold, [tag isEqualToString:@"Temp"] ? rgb(0xa7f3d0, 1) : white(0.6));
            CGFloat wide = tag.length ? ceil([tag sizeWithAttributes:small].width) + 12 : 0;
            inkText(one[@"label"], NSMakeRect(29, 0, box.size.width - 37 - (wide ? wide + 8 : 0), LINE), style(12, on ? NSFontWeightSemibold : NSFontWeightMedium, on ? NSColor.whiteColor : white(0.86)));
            if (!wide) return;
            NSRect label = NSMakeRect(box.size.width - 8 - wide, 7, wide, 16);
            rounded(label, 8, [tag isEqualToString:@"Temp"] ? rgb(0x10b981, 0.2) : white(0.08));
            inkText(tag, NSInsetRect(label, 6, 0), small);
        };
        [inside addSubview:row];
    }];
    list.documentView = inside;
}

- (NSRect)dot { return NSMakeRect(NSMinX(body) + 14 + 8 + 10, NSMidY(body) - 4, 8, 8); }
- (void)drawRect:(NSRect)dirty {
    NSString *phase = self.view[@"phase"];
    if (NSContainsRect(self.moving, dirty)) { [rgb(GROUND, 1) setFill]; NSRectFill(dirty); }
    else ground(body, 20, 6);
    CGFloat x = NSMinX(body) + 14, middle = NSMidY(body);
    for (int column = 0; column < 2; column++) for (int row = 0; row < 3; row++) rounded(NSMakeRect(x + 1 + column * 4, middle - 6 + row * 5, 2, 2), 1, rgb(0xe5e7eb, 0.55));
    NSRect dot = self.dot;
    if ([phase isEqualToString:@"busy"]) {
        NSBezierPath *ring = [NSBezierPath bezierPathWithOvalInRect:NSInsetRect(dot, 0.9, 0.9)], *part = [NSBezierPath new];
        ring.lineWidth = part.lineWidth = 1.75;
        [white(0.22) setStroke];
        [ring stroke];
        CGFloat angle = fmod(NSProcessInfo.processInfo.systemUptime / 0.7, 1) * 360;
        [part appendBezierPathWithArcWithCenter:NSMakePoint(NSMidX(dot), NSMidY(dot)) radius:3.1 startAngle:angle endAngle:angle + 90];
        [rgb(0x60a5fa, 1) setStroke];
        [part stroke];
    } else rounded(dot, 4, [phase isEqualToString:@"done"] ? rgb(0x22c55e, 1) : [phase isEqualToString:@"error"] ? rgb(0xf59e0b, 1) : rgb(0xef4444, 1));
    x = NSMaxX(dot) + 10;
    if (self.listens) {
        static const double weights[] = {0.45, 0.75, 1.0, 0.85, 0.95, 0.65, 0.4};
        for (int i = 0; i < 7; i++) {
            CGFloat height = MAX(3, MIN(17, round(3 + [self.view[@"level"] doubleValue] * 14 * weights[i] * (0.8 + 0.35 * sin(NSProcessInfo.processInfo.systemUptime / 0.09 + i * 1.4)))));
            rounded(NSMakeRect(x + i * 5, middle - height / 2, 2.5, height), 1.25, rgb(0xe5e7eb, 1));
        }
        x += 32.5 + 10;
    }
    NSArray<NSNumber *> *wide = [self widths];
    inkText(self.view[@"label"], NSMakeRect(x, NSMinY(body), wide[0].doubleValue, 40), style(12, NSFontWeightMedium, white(1)));
    x += wide[0].doubleValue + 10;
    if (wide[1].doubleValue) inkText(self.view[@"time"], NSMakeRect(x, NSMinY(body), wide[1].doubleValue + 1, 40), style(11, NSFontWeightMedium, white(0.62)));
    NSRect box = self.listBox;
    if (!box.size.height) return;
    ground(box, 14, 5);
    if (![self.view[@"for_now"] boolValue] && ![self.view[@"note"] length]) return;
    [white(0.09) setFill];
    NSRectFillUsingOperation(NSMakeRect(NSMinX(box) + 5, NSMaxY(box) - 5 - 31, LIST - 10, 1), NSCompositingOperationSourceOver);
    NSString *note = self.view[@"note"];
    NSDictionary *amber = style(11, NSFontWeightRegular, rgb(0xfbbf24, 1));
    CGFloat room = LIST - 26 - (reset.hidden ? 0 : 100), needs = MIN(room, ceil([note sizeWithAttributes:amber].width) + 1);
    inkText(note, NSMakeRect(NSMaxX(box) - 13 - needs, NSMaxY(box) - 35, needs, 30), amber);
}

// The window is moved here. AppKit's own way of dragging one would bring Helm to the front.
- (void)resetCursorRects { [self addCursorRect:body cursor:NSCursor.openHandCursor]; }
- (void)mouseDown:(NSEvent *)event {
    NSPoint at = [self convertPoint:event.locationInWindow fromView:nil];
    self.dragging = NO;
    held = NSPointInRect(at, body) ? NSEvent.mouseLocation : NSZeroPoint;
    origin = self.window.frame.origin;
    if (!NSPointInRect(at, body) && !NSPointInRect(at, self.listBox) && self.listBox.size.height) say(@"pill", @"close");
}
- (void)mouseDragged:(NSEvent *)event {
    (void)event;
    if (NSEqualPoints(held, NSZeroPoint)) return;
    NSPoint now = NSEvent.mouseLocation;
    // A press with a little movement in it doesn't move the pill.
    if (!self.dragging && fabs(now.x - held.x) < 3 && fabs(now.y - held.y) < 3) return;
    if (!self.dragging) { self.dragging = YES; [NSCursor.closedHandCursor push]; }
    [self.window setFrameOrigin:NSMakePoint(round(origin.x + now.x - held.x), round(origin.y + now.y - held.y))];
}
- (void)mouseUp:(NSEvent *)event { (void)event; [self letGo]; }
- (void)letGo {
    if (!self.dragging) return;
    self.dragging = NO;
    [NSCursor pop];
    NSRect frame = self.window.frame;
    say(@"pill", [NSString stringWithFormat:@"moved %ld %ld", lround(NSMinX(frame)), lround(top() - NSMaxY(frame) + self.rowTop)]);
}
- (void)viewWillMoveToWindow:(NSWindow *)window { if (!window) { [turning invalidate]; turning = nil; } }
@end

/// Never has the keyboard, so the app in front keeps it.
@interface HelmPillPanel : NSPanel
@end
@implementation HelmPillPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

static HelmPillPanel *panel;

void helm_dictation_pill(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *view = HelmJSON(json, length);
    HelmMain(^{
        HelmPill *pill = (HelmPill *)panel.contentView;
        if (!view) { [pill letGo]; [panel orderOut:nil]; panel = nil; return; }
        if (!panel) {
            panel = [[HelmPillPanel alloc] initWithContentRect:NSMakeRect(0, 0, WIDTH, ROW) styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
            panel.releasedWhenClosed = NO;
            panel.opaque = NO;
            panel.backgroundColor = NSColor.clearColor;
            panel.hasShadow = NO;
            panel.hidesOnDeactivate = NO;
            panel.level = NSScreenSaverWindowLevel;
            panel.animationBehavior = NSWindowAnimationBehaviorNone;
            panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorStationary | NSWindowCollectionBehaviorIgnoresCycle;
            panel.contentView = pill = [HelmPill new];
        }
        BOOL moves = !pill.view;
        for (NSString *part in @[@"x", @"y", @"list", @"up"]) moves = moves || ![pill.view[part] isEqual:view[part]];
        pill.view = view;
        if (moves && !pill.dragging) {
            CGFloat height = ROW + [view[@"list"] doubleValue];
            [panel setFrame:NSMakeRect([view[@"x"] doubleValue], top() - [view[@"y"] doubleValue] + pill.rowTop - height, WIDTH, height) display:YES];
            [panel invalidateCursorRectsForView:pill];
        }
        if (!panel.visible) [panel orderFrontRegardless];
    });
}}
