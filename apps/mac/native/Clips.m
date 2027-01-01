// AppKit's part of the clips module: the recorder panel, the pill, the camera bubble, what there is to record, and the key.
// What they show and what a press does is decided in src/clips.blood. ClipCapture.m records.
#import "ClipCapture.h"
#import <AVFoundation/AVFoundation.h>
#import <Carbon/Carbon.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

BOOL HelmClipsPretend(void) { return getenv("HELM_CLIPS_PRETEND") && ![NSBundle.mainBundle.bundleIdentifier isEqualToString:@"dev.helm.desktop"]; }

static NSColor *color(uint32_t light, uint32_t dark) {
    return [NSColor colorWithName:nil dynamicProvider:^NSColor *(NSAppearance *look) {
        uint32_t c = [[look bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]] isEqualToString:NSAppearanceNameDarkAqua] ? dark : light;
        return [NSColor colorWithSRGBRed:(c >> 16) / 255.0 green:(c >> 8 & 255) / 255.0 blue:(c & 255) / 255.0 alpha:1];
    }];
}
static NSColor *ink(void) { return color(0x192431, 0xf3f4f6); }
static NSColor *quiet(void) { return color(0x526376, 0xb2becb); }
static NSImage *symbol(NSString *name, CGFloat size) {
    return [[NSImage imageWithSystemSymbolName:name accessibilityDescription:nil] imageWithSymbolConfiguration:[NSImageSymbolConfiguration configurationWithPointSize:size weight:NSFontWeightMedium]];
}

/// AppKit measures from the bottom, everything else here from the top left corner of the first screen.
static CGFloat firstHeight(void) { return NSScreen.screens.firstObject.frame.size.height; }
static NSScreen *pointed(void) {
    for (NSScreen *each in NSScreen.screens) if (NSMouseInRect(NSEvent.mouseLocation, each.frame, NO)) return each;
    return NSScreen.mainScreen ?: NSScreen.screens.firstObject;
}
CGRect HelmPointerArea(void) {
    CGRect place = pointed().visibleFrame;
    place.origin.y = firstHeight() - CGRectGetMaxY(place);
    return place;
}

/// Above every window and on every space, in no picture of the screen, and Helm doesn't come to the front with it.
@interface HelmClipPanel : NSPanel
@property BOOL typed;
@end
@implementation HelmClipPanel
- (BOOL)canBecomeKeyWindow { return self.typed; }
- (void)cancelOperation:(id)sender { (void)sender; if (self.typed) HelmPost(@"clips", @"closed", @""); }
- (void)performClose:(id)sender { [self cancelOperation:sender]; }
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    // The menu has no Close for a window without a title bar.
    if (self.typed && (event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask) == NSEventModifierFlagCommand && [event.charactersIgnoringModifiers isEqualToString:@"w"]) { [self cancelOperation:nil]; return YES; }
    return [super performKeyEquivalent:event];
}
@end
static HelmClipPanel *makePanel(CGFloat width, CGFloat height, NSWindowLevel level) {
    HelmClipPanel *made = [[HelmClipPanel alloc] initWithContentRect:NSMakeRect(0, 0, width, height) styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
    made.releasedWhenClosed = NO;
    made.opaque = NO;
    made.backgroundColor = NSColor.clearColor;
    made.hidesOnDeactivate = NO;
    made.level = level;
    made.sharingType = NSWindowSharingNone;
    made.animationBehavior = NSWindowAnimationBehaviorNone;
    made.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;
    return made;
}

/// One press works while another app is in front, as in the panel and in the pill.
@interface HelmClipButton : NSButton
@property (nonatomic) NSColor *rest, *over;
@property (nonatomic) BOOL inside, round;
@end
@implementation HelmClipButton
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (BOOL)mouseDownCanMoveWindow { return NO; }
- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    for (NSTrackingArea *each in self.trackingAreas) [self removeTrackingArea:each];
    [self addTrackingArea:[[NSTrackingArea alloc] initWithRect:NSZeroRect options:NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect owner:self userInfo:nil]];
}
- (void)mouseEntered:(NSEvent *)event { (void)event; self.inside = YES; self.needsDisplay = YES; }
- (void)mouseExited:(NSEvent *)event { (void)event; self.inside = NO; self.needsDisplay = YES; }
- (void)drawRect:(NSRect)rect {
    NSColor *back = self.enabled ? (self.inside || self.highlighted ? self.over : self.rest) : color(0xe9eff4, 0x404953);
    if (back) {
        [back setFill];
        CGFloat round = self.round ? self.bounds.size.height / 2 : 10;
        [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:round yRadius:round] fill];
    }
    [super drawRect:rect];
}
- (NSSize)intrinsicContentSize { NSSize size = super.intrinsicContentSize; return NSMakeSize(size.width + (self.title.length ? 20 : 12), MAX(size.height, 32)); }
@end

#pragma mark - The recorder panel

static NSMutableDictionary<NSString *, NSImage *> *small;

/// A screen or a window to choose, with its picture, or only its name when there is less room.
@interface HelmClipSource : NSButton
@property BOOL compact;
@end
@implementation HelmClipSource
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (BOOL)isFlipped { return YES; }
- (NSAccessibilityRole)accessibilityRole { return NSAccessibilityRadioButtonRole; }
- (void)drawRect:(NSRect)rect {
    (void)rect;
    NSRect all = NSInsetRect(self.bounds, 2, 2);
    BOOL on = self.state == NSControlStateValueOn;
    if (on || self.highlighted) {
        [(self.highlighted ? color(0xe9eff4, 0x404953) : color(0xffffff, 0x2b3138)) setFill];
        [[NSBezierPath bezierPathWithRoundedRect:all xRadius:self.compact ? 10 : 15 yRadius:self.compact ? 10 : 15] fill];
    }
    NSRect line = NSInsetRect(all, 8, 8);
    if (!self.compact) {
        NSRect place = line;
        place.size.height = round(line.size.width * 9 / 16);
        [NSGraphicsContext saveGraphicsState];
        [[NSBezierPath bezierPathWithRoundedRect:place xRadius:8 yRadius:8] addClip];
        [color(0xe9eff4, 0x404953) setFill];
        NSRectFill(place);
        NSImage *picture = small[self.identifier];
        BOOL whole = picture != nil;
        if (!picture) picture = [symbol([self.identifier hasPrefix:@"window"] ? @"macwindow" : @"display", 18) imageWithSymbolConfiguration:[NSImageSymbolConfiguration configurationWithHierarchicalColor:quiet()]];
        CGFloat scale = whole ? MIN(place.size.width / picture.size.width, place.size.height / picture.size.height) : 1;
        NSSize size = NSMakeSize(picture.size.width * scale, picture.size.height * scale);
        [picture drawInRect:NSMakeRect(NSMidX(place) - size.width / 2, NSMidY(place) - size.height / 2, size.width, size.height) fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1 respectFlipped:YES hints:nil];
        [NSGraphicsContext restoreGraphicsState];
        line.origin.y = NSMaxY(place) + 6;
        line.size.height = 16;
    }
    NSMutableParagraphStyle *cut = [NSMutableParagraphStyle new];
    cut.lineBreakMode = NSLineBreakByTruncatingTail;
    cut.alignment = self.compact ? NSTextAlignmentNatural : NSTextAlignmentCenter;
    [on ? [@"✓ " stringByAppendingString:self.title] : self.title drawWithRect:line options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingTruncatesLastVisibleLine
        attributes:@{NSFontAttributeName: [NSFont systemFontOfSize:12 weight:on ? NSFontWeightSemibold : NSFontWeightMedium], NSForegroundColorAttributeName: on ? ink() : quiet(), NSParagraphStyleAttributeName: cut} context:nil];
    if (self.window.firstResponder == self) {
        [NSColor.keyboardFocusIndicatorColor setStroke];
        NSBezierPath *focus = [NSBezierPath bezierPathWithRoundedRect:all xRadius:self.compact ? 10 : 15 yRadius:self.compact ? 10 : 15];
        focus.lineWidth = 2;
        [focus stroke];
    }
}
@end

@interface HelmClipFlipped : NSView
@end
@implementation HelmClipFlipped
- (BOOL)isFlipped { return YES; }
@end

@interface HelmRecorder : NSView <NSWindowDelegate, NSTextFieldDelegate>
@end
static HelmClipPanel *recorder;

@implementation HelmRecorder {
    NSDictionary *built;
    NSMutableDictionary<NSString *, NSView *> *controls;
    NSStackView *column;
}
- (void)drawRect:(NSRect)rect {
    (void)rect;
    [color(0xf6f8fa, 0x1c2024) setFill];
    [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:12 yRadius:12] fill];
}
- (BOOL)mouseDownCanMoveWindow { return YES; }
- (void)windowDidBecomeKey:(NSNotification *)note { (void)note; HelmPost(@"clips", @"focus", @""); }

- (void)said:(NSString *)what is:(NSString *)value { HelmPostJSON(@"clips", @"pick", @{@"id": what, @"value": value ?: @""}); }
- (void)close:(id)sender { (void)sender; HelmPost(@"clips", @"closed", @""); }
- (void)record:(id)sender { (void)sender; HelmPost(@"clips", @"record", @""); }
- (void)more:(id)sender { (void)sender; [self said:@"more" is:@""]; }
- (void)allow:(id)sender { (void)sender; HelmPost(@"clips", @"allow", @""); }
- (void)mode:(NSSegmentedControl *)sender { [self said:@"mode" is:built[@"modes"][(NSUInteger)sender.selectedSegment][@"id"]]; }
- (void)source:(NSButton *)sender { [self said:@"source" is:sender.identifier]; }
- (void)picked:(NSPopUpButton *)sender { [self said:sender.identifier is:sender.selectedItem.representedObject]; }
- (void)switched:(NSSwitch *)sender { [self said:sender.identifier is:sender.state == NSControlStateValueOn ? @"1" : @""]; }
- (void)controlTextDidChange:(NSNotification *)note { NSTextField *field = note.object; [self said:field.identifier is:field.stringValue]; }

- (NSTextField *)words:(NSString *)text size:(CGFloat)size weight:(NSFontWeight)weight color:(NSColor *)tint {
    NSTextField *made = [NSTextField wrappingLabelWithString:text ?: @""];
    made.font = [NSFont systemFontOfSize:size weight:weight];
    made.textColor = tint;
    made.selectable = NO;
    return made;
}
- (HelmClipButton *)button:(NSString *)title icon:(NSString *)icon to:(SEL)action {
    HelmClipButton *made = [HelmClipButton buttonWithTitle:title target:self action:action];
    made.bordered = NO;
    made.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
    made.contentTintColor = quiet();
    made.over = color(0xe9eff4, 0x404953);
    if (icon) { made.image = symbol(icon, 11); made.imagePosition = title.length ? NSImageTrailing : NSImageOnly; }
    return made;
}
- (NSStackView *)line:(NSArray<NSView *> *)views {
    NSStackView *made = [NSStackView stackViewWithViews:views];
    made.spacing = 10;
    return made;
}
- (NSView *)gap { NSView *made = [NSView new]; [made setContentHuggingPriority:1 forOrientation:NSLayoutConstraintOrientationHorizontal]; return made; }

- (NSView *)middle {
    NSArray *sources = built[@"sources"];
    BOOL more = [built[@"more"] boolValue];
    if (!sources.count) {
        NSTextField *note = [self words:built[@"note"] size:13 weight:NSFontWeightRegular color:quiet()];
        note.alignment = NSTextAlignmentCenter;
        NSStackView *all = [NSStackView stackViewWithViews:@[note]];
        all.orientation = NSUserInterfaceLayoutOrientationVertical;
        all.spacing = 14;
        [note.widthAnchor constraintLessThanOrEqualToConstant:290].active = YES;
        if ([built[@"button"] length]) {
            HelmClipButton *allow = [self button:built[@"button"] icon:nil to:@selector(allow:)];
            allow.rest = allow.over;
            [all addArrangedSubview:allow];
        }
        NSView *room = [NSView new];
        all.translatesAutoresizingMaskIntoConstraints = NO;
        [room addSubview:all];
        [NSLayoutConstraint activateConstraints:@[[all.centerXAnchor constraintEqualToAnchor:room.centerXAnchor], [all.centerYAnchor constraintEqualToAnchor:room.centerYAnchor]]];
        return room;
    }
    NSScrollView *scroll = [NSScrollView new];
    scroll.drawsBackground = NO;
    scroll.hasVerticalScroller = YES;
    scroll.scrollerStyle = NSScrollerStyleOverlay;
    NSUInteger columns = more ? 2 : 3;
    CGFloat width = 400.0 / columns, height = more ? 38 : round((width - 20) * 9 / 16) + 42;
    NSView *grid = [[HelmClipFlipped alloc] initWithFrame:NSMakeRect(0, 0, 400, ceil(sources.count / (double)columns) * height)];
    [sources enumerateObjectsUsingBlock:^(NSDictionary *each, NSUInteger i, BOOL *stop) {
        (void)stop;
        HelmClipSource *made = [HelmClipSource buttonWithTitle:each[@"name"] target:self action:@selector(source:)];
        made.identifier = each[@"id"];
        made.buttonType = NSButtonTypeMomentaryChange;
        made.bordered = NO;
        made.compact = more;
        made.toolTip = each[@"name"];
        made.frame = NSMakeRect(i % columns * width, i / columns * height, width, height);
        [grid addSubview:made];
    }];
    scroll.documentView = grid;
    controls[@"source"] = grid;
    return scroll;
}

- (NSView *)row:(NSDictionary *)row {
    NSString *what = row[@"id"], *kind = row[@"kind"];
    NSImageView *icon = [NSImageView imageViewWithImage:[row[@"icon"] length] ? symbol(row[@"icon"], 13) : [NSImage new]];
    icon.contentTintColor = quiet();
    [icon.widthAnchor constraintEqualToConstant:18].active = YES;
    NSTextField *label = [NSTextField labelWithString:row[@"label"]];
    label.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
    label.textColor = ink();
    NSControl *control;
    if ([kind isEqualToString:@"switch"]) {
        NSSwitch *made = [NSSwitch new];
        made.controlSize = NSControlSizeSmall;
        made.target = self;
        made.action = @selector(switched:);
        control = made;
    } else if ([kind isEqualToString:@"text"]) {
        NSTextField *made = [NSTextField textFieldWithString:@""];
        made.placeholderString = row[@"hint"];
        made.alignment = NSTextAlignmentRight;
        made.bordered = NO;
        made.drawsBackground = NO;
        made.delegate = self;
        [made.widthAnchor constraintEqualToConstant:260].active = YES;
        control = made;
    } else {
        NSPopUpButton *made = [[NSPopUpButton alloc] initWithFrame:NSZeroRect pullsDown:NO];
        for (NSDictionary *each in row[@"options"]) {
            // Not `addItemWithTitle:`: two microphones can have one name.
            NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:each[@"name"] action:nil keyEquivalent:@""];
            item.representedObject = each[@"id"];
            [made.menu addItem:item];
        }
        made.bordered = NO;
        made.alignment = NSTextAlignmentRight;
        made.font = [NSFont systemFontOfSize:13];
        made.target = self;
        made.action = @selector(picked:);
        [made.widthAnchor constraintLessThanOrEqualToConstant:250].active = YES;
        control = made;
    }
    control.identifier = what;
    control.accessibilityLabel = row[@"label"];
    controls[what] = control;
    NSStackView *line = [self line:@[icon, label, [self gap], control]];
    [line.heightAnchor constraintEqualToConstant:[built[@"more"] boolValue] ? 33 : 41].active = YES;
    return line;
}

- (void)build:(NSDictionary *)view {
    built = view;
    controls = [NSMutableDictionary new];
    [column removeFromSuperview];

    NSImageView *mark = [NSImageView imageViewWithImage:[NSImage imageNamed:@"icon"] ?: NSApp.applicationIconImage];
    [mark.widthAnchor constraintEqualToConstant:34].active = [mark.heightAnchor constraintEqualToConstant:34].active = YES;
    HelmClipButton *close = [self button:@"" icon:@"xmark" to:@selector(close:)];
    close.accessibilityLabel = @"Close";
    NSStackView *header = [self line:@[mark, [self words:@"Record a clip" size:19 weight:NSFontWeightSemibold color:ink()], [self gap], close]];

    NSMutableArray *names = [NSMutableArray new];
    for (NSDictionary *each in view[@"modes"]) [names addObject:each[@"name"]];
    NSSegmentedControl *modes = [NSSegmentedControl segmentedControlWithLabels:names trackingMode:NSSegmentSwitchTrackingSelectOne target:self action:@selector(mode:)];
    modes.segmentDistribution = NSSegmentDistributionFillProportionally;
    modes.controlSize = NSControlSizeLarge;
    modes.accessibilityLabel = @"What to record";
    controls[@"mode"] = modes;

    NSView *middle = [self middle];
    [middle setContentHuggingPriority:1 forOrientation:NSLayoutConstraintOrientationVertical];
    [middle setContentCompressionResistancePriority:1 forOrientation:NSLayoutConstraintOrientationVertical];
    NSMutableArray *all = [@[header, modes, middle] mutableCopy];
    NSStackView *rows = [NSStackView stackViewWithViews:@[]];
    rows.orientation = NSUserInterfaceLayoutOrientationVertical;
    rows.spacing = 0;
    for (NSDictionary *each in view[@"rows"]) {
        NSView *row = [self row:each];
        [rows addArrangedSubview:row];
        [row.widthAnchor constraintEqualToConstant:388].active = YES;
    }
    [all addObject:rows];
    if ([view[@"error"] length]) {
        NSTextField *error = [self words:view[@"error"] size:13 weight:NSFontWeightRegular color:ink()];
        error.selectable = YES;
        error.maximumNumberOfLines = 3;
        [all addObject:error];
        NSAccessibilityPostNotificationWithUserInfo(self.window, NSAccessibilityAnnouncementRequestedNotification, @{NSAccessibilityAnnouncementKey: view[@"error"], NSAccessibilityPriorityKey: @(NSAccessibilityPriorityHigh)});
    }
    BOOL more = [view[@"more"] boolValue];
    HelmClipButton *record = [self button:@"" icon:nil to:@selector(record:)];
    record.rest = color(0xc93636, 0xce3e3e);
    record.over = color(0xb53131, 0xb93838);
    record.font = [NSFont systemFontOfSize:14 weight:NSFontWeightSemibold];
    record.contentTintColor = NSColor.whiteColor;
    [record.widthAnchor constraintEqualToConstant:116].active = [record.heightAnchor constraintEqualToConstant:38].active = YES;
    controls[@"record"] = record;
    [all addObject:[self line:@[[self button:more ? @"Less" : @"More" icon:more ? @"chevron.up" : @"chevron.down" to:@selector(more:)], [self gap], record]]];

    column = [NSStackView stackViewWithViews:all];
    column.orientation = NSUserInterfaceLayoutOrientationVertical;
    column.spacing = more ? 9 : 12;
    column.translatesAutoresizingMaskIntoConstraints = NO;
    [self addSubview:column];
    NSMutableArray *rules = [@[[column.topAnchor constraintEqualToAnchor:self.topAnchor constant:18], [column.bottomAnchor constraintEqualToAnchor:self.bottomAnchor constant:-20],
        [column.leadingAnchor constraintEqualToAnchor:self.leadingAnchor constant:20], [column.trailingAnchor constraintEqualToAnchor:self.trailingAnchor constant:-20]] mutableCopy];
    for (NSView *each in all) [rules addObject:[each.widthAnchor constraintEqualToConstant:400]];
    [NSLayoutConstraint activateConstraints:rules];
}

- (void)show:(NSDictionary *)view {
    NSMutableDictionary *shape = [view mutableCopy];
    [shape removeObjectForKey:@"values"];
    if (![shape isEqual:built]) {
        NSResponder *had = self.window.firstResponder;
        // While a field is typed in, the keyboard is with the window's editor.
        if ([had isKindOfClass:NSTextView.class]) had = (NSResponder *)((NSTextView *)had).delegate;
        NSString *where = [had isKindOfClass:NSControl.class] ? ((NSControl *)had).identifier : nil;
        [self build:shape];
        [self layoutSubtreeIfNeeded];
        if (where && controls[where]) [self.window makeFirstResponder:controls[where]];
    }
    NSMutableDictionary<NSString *, NSString *> *values = [NSMutableDictionary new];
    for (NSDictionary *each in view[@"values"]) values[each[@"id"]] = each[@"value"];
    [controls enumerateKeysAndObjectsUsingBlock:^(NSString *what, id control, BOOL *stop) {
        (void)stop;
        NSString *value = values[what] ?: @"";
        if ([what isEqualToString:@"mode"]) {
            [self->built[@"modes"] enumerateObjectsUsingBlock:^(NSDictionary *each, NSUInteger i, BOOL *end) { (void)end; if ([each[@"id"] isEqualToString:value]) [control setSelectedSegment:(NSInteger)i]; }];
        } else if ([what isEqualToString:@"source"]) {
            for (HelmClipSource *each in [control subviews]) {
                BOOL on = [each.identifier isEqualToString:value];
                if (on && each.state != NSControlStateValueOn) [each scrollRectToVisible:each.bounds];
                each.state = on ? NSControlStateValueOn : NSControlStateValueOff;
                each.needsDisplay = YES;
            }
        } else if ([what isEqualToString:@"record"]) {
            [control setTitle:value];
            [control setEnabled:[values[@"ready"] length] > 0];
            [control setContentTintColor:[control isEnabled] ? NSColor.whiteColor : quiet()];
        } else if ([control isKindOfClass:NSPopUpButton.class]) [control selectItemAtIndex:[control indexOfItemWithRepresentedObject:value]];
        else if ([control isKindOfClass:NSSwitch.class]) [control setState:value.length ? NSControlStateValueOn : NSControlStateValueOff];
        else if (![control currentEditor]) [control setStringValue:value];
    }];
}
- (void)seen { controls[@"source"].needsDisplay = YES; for (NSView *each in controls[@"source"].subviews) each.needsDisplay = YES; }
@end

void helm_clips_panel(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *view = HelmJSON(json, length);
    HelmMain(^{
        if (!view) { [recorder orderOut:nil]; recorder = nil; small = nil; return; }
        if (!recorder) {
            recorder = makePanel(440, 560, NSFloatingWindowLevel);
            recorder.title = @"Record a Clip";
            recorder.typed = recorder.hasShadow = recorder.movableByWindowBackground = YES;
            HelmRecorder *content = [HelmRecorder new];
            recorder.contentView = content;
            recorder.delegate = content;
            NSRect room = pointed().visibleFrame;
            [recorder setFrameOrigin:NSMakePoint(round(NSMidX(room) - 220), round(NSMidY(room) - 280))];
        }
        [(HelmRecorder *)recorder.contentView show:view];
    });
}}
void helm_clips_front(void) { HelmMain(^{
    recorder.level = NSFloatingWindowLevel;
    [recorder makeKeyAndOrderFront:nil];
    // A key or a click meant for another app must never start a clip: no button has the keyboard when the panel appears.
    [recorder makeFirstResponder:nil];
    [recorder.contentView setNeedsDisplay:YES];
}); }

#pragma mark - What there is to record

static NSArray *devices(AVMediaType type) {
    BOOL cam = [type isEqualToString:AVMediaTypeVideo];
    NSArray *kinds = cam ? @[AVCaptureDeviceTypeBuiltInWideAngleCamera, AVCaptureDeviceTypeExternal, AVCaptureDeviceTypeContinuityCamera] : @[AVCaptureDeviceTypeMicrophone, AVCaptureDeviceTypeExternal];
    NSMutableArray *out = [NSMutableArray new];
    for (AVCaptureDevice *each in [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:kinds mediaType:type position:AVCaptureDevicePositionUnspecified].devices)
        [out addObject:@{@"id": each.uniqueID, @"name": each.localizedName ?: @""}];
    return out;
}

/// One small picture after the other. A newer look ends it.
static void takePictures(NSArray<NSArray *> *left, int turn) {
    static int latest;
    HelmMain(^{
        if (turn < latest || !recorder || !left.count) return;
        latest = turn;
        NSString *what = left[0][0];
        SCContentFilter *filter = left[0][1];
        SCStreamConfiguration *how = [SCStreamConfiguration new];
        CGSize size = filter.contentRect.size;
        double scale = MIN(320 / MAX(size.width, 1), 180 / MAX(size.height, 1));
        how.width = (size_t)MAX(2, round(size.width * scale));
        how.height = (size_t)MAX(2, round(size.height * scale));
        how.showsCursor = NO;
        [SCScreenshotManager captureImageWithFilter:filter configuration:how completionHandler:^(CGImageRef image, NSError *error) {
            (void)error;
            NSImage *made = image ? [[NSImage alloc] initWithCGImage:image size:NSZeroSize] : nil;
            HelmMain(^{
                if (!recorder) return;
                if (!small) small = [NSMutableDictionary new];
                small[what] = made;
                [(HelmRecorder *)recorder.contentView seen];
                takePictures([left subarrayWithRange:NSMakeRange(1, left.count - 1)], turn);
            });
        }];
    });
}

/// `{screen, sources, mics, cams}`. Asking macOS for pictures before it was allowed would open its prompt by itself.
void helm_clips_look(void) { @autoreleasepool {
    static int turns;
    int turn = ++turns;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        if (HelmClipsPretend()) {
            HelmPostJSON(@"clips", @"seen", @{@"screen": @YES, @"mics": @[@{@"id": @"m1", @"name": @"Pretended microphone"}], @"cams": @[@{@"id": @"c1", @"name": @"Pretended camera"}], @"sources": @[
                @{@"id": @"screen:1", @"name": @"Entire screen", @"screen": @YES, @"w": @3456, @"h": @2234}, @{@"id": @"window:2", @"name": @"A window with a name that is too long for its place", @"screen": @NO, @"w": @1001, @"h": @701}]});
            return;
        }
        NSMutableDictionary *seen = [@{@"screen": @NO, @"mics": devices(AVMediaTypeAudio), @"cams": devices(AVMediaTypeVideo)} mutableCopy];
        if (!CGPreflightScreenCaptureAccess()) { HelmPostJSON(@"clips", @"seen", seen); return; }
        [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *found, NSError *error) {
            (void)error;
            NSMutableArray *sources = [NSMutableArray new], *pictures = [NSMutableArray new];
            void (^add)(NSString *, uint32_t, NSString *, SCContentFilter *) = ^(NSString *kind, uint32_t number, NSString *name, SCContentFilter *filter) {
                NSString *what = [NSString stringWithFormat:@"%@:%u", kind, number];
                CGSize size = filter.contentRect.size;
                [sources addObject:@{@"id": what, @"name": name, @"screen": @([kind isEqualToString:@"screen"]), @"w": @((uint64_t)(size.width * filter.pointPixelScale)), @"h": @((uint64_t)(size.height * filter.pointPixelScale))}];
                [pictures addObject:@[what, filter]];
            };
            [found.displays enumerateObjectsUsingBlock:^(SCDisplay *each, NSUInteger i, BOOL *stop) {
                (void)stop;
                add(@"screen", each.displayID, found.displays.count == 1 ? @"Entire screen" : [NSString stringWithFormat:@"Screen %lu", i + 1], [[SCContentFilter alloc] initWithDisplay:each excludingWindows:@[]]);
            }];
            for (SCWindow *each in found.windows) {
                // Only what a person calls a window, and none of this app's own.
                if (each.windowLayer != 0 || !each.title.length || !each.owningApplication || each.owningApplication.processID == getpid()) continue;
                add(@"window", each.windowID, each.title, [[SCContentFilter alloc] initWithDesktopIndependentWindow:each]);
            }
            seen[@"screen"] = @YES;
            seen[@"sources"] = sources;
            HelmPostJSON(@"clips", @"seen", seen);
            takePictures(pictures, turn);
        }];
    });
}}

static AVMediaType media(NSString *kind) { return [kind isEqualToString:@"camera"] ? AVMediaTypeVideo : AVMediaTypeAudio; }

int32_t helm_clips_right(const uint8_t *text, size_t length) { @autoreleasepool {
    NSString *kind = HelmText(text, length);
    if (HelmClipsPretend()) return 1;
    if ([kind isEqualToString:@"screen"]) return CGPreflightScreenCaptureAccess();
    switch ([AVCaptureDevice authorizationStatusForMediaType:media(kind)]) {
        case AVAuthorizationStatusAuthorized: return 1;
        case AVAuthorizationStatusNotDetermined: return 0;
        default: return 2;
    }
}}

void helm_clips_allow(const uint8_t *text, size_t length) { @autoreleasepool {
    NSString *kind = HelmText(text, length);
    BOOL screen = [kind isEqualToString:@"screen"];
    HelmMain(^{
        // The panel must not cover what macOS asks. It is on top again when it is opened again.
        recorder.level = NSNormalWindowLevel;
        if (!screen && [AVCaptureDevice authorizationStatusForMediaType:media(kind)] == AVAuthorizationStatusNotDetermined) {
            [AVCaptureDevice requestAccessForMediaType:media(kind) completionHandler:^(BOOL yes) { (void)yes; HelmPost(@"clips", @"allowed", kind); }];
            return;
        }
        // macOS asks for the screen only once, and never says whether it did.
        BOOL asked = [NSUserDefaults.standardUserDefaults boolForKey:@"clipsAskedForScreen"];
        if (screen) [NSUserDefaults.standardUserDefaults setBool:YES forKey:@"clipsAskedForScreen"];
        if (!(screen && CGRequestScreenCaptureAccess()) && (!screen || asked)) {
            NSString *place = screen ? @"ScreenCapture" : [kind isEqualToString:@"camera"] ? @"Camera" : @"Microphone";
            [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:[@"x-apple.systempreferences:com.apple.preference.security?Privacy_" stringByAppendingString:place]]];
        }
        HelmPost(@"clips", @"allowed", kind);
    });
}}

#pragma mark - The pill

@interface HelmClipMeter : NSView
@property (nonatomic) double level;
@end
@implementation HelmClipMeter
- (NSSize)intrinsicContentSize { return NSMakeSize(28, 16); }
- (void)drawRect:(NSRect)rect {
    (void)rect;
    for (int i = 0; i < 6; i++) {
        [(i < self.level * 6 ? color(0xf3f4f6, 0xf3f4f6) : color(0x697684, 0x697684)) setFill];
        CGFloat high = 5 + i * 2;
        [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(i * 5, (16 - high) / 2, 3, high) xRadius:1.5 yRadius:1.5] fill];
    }
}
@end

@interface HelmClipPill : NSView
@end
static HelmClipPanel *pill;
static NSView *dot;
static NSTextField *label, *timer;
static HelmClipMeter *meter;
static HelmClipButton *pauseButton, *restartButton, *discardButton, *stopButton;

@implementation HelmClipPill
- (BOOL)mouseDownCanMoveWindow { return YES; }
- (void)drawRect:(NSRect)rect { (void)rect; [color(0x2b3138, 0x2b3138) setFill]; [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:25 yRadius:25] fill]; }
- (void)pressed:(NSButton *)sender { HelmPost(@"clips", @"pill", sender.identifier); }
- (HelmClipButton *)button:(NSString *)what icon:(NSString *)icon title:(NSString *)title {
    HelmClipButton *made = [HelmClipButton buttonWithTitle:title target:self action:@selector(pressed:)];
    made.identifier = what;
    made.bordered = NO;
    made.round = YES;
    made.font = [NSFont systemFontOfSize:13 weight:NSFontWeightSemibold];
    made.contentTintColor = color(0xf3f4f6, 0xf3f4f6);
    made.over = color(0x404953, 0x404953);
    if (icon) { made.image = symbol(icon, 13); made.imagePosition = title.length ? NSImageLeading : NSImageOnly; made.imageHugsTitle = YES; }
    [made.heightAnchor constraintEqualToConstant:34].active = YES;
    return made;
}
static void nameIt(NSButton *button, NSString *name) { button.toolTip = button.accessibilityLabel = name; }
- (instancetype)init {
    if (!(self = [super init])) return nil;
    dot = [NSView new];
    dot.wantsLayer = YES;
    dot.layer.cornerRadius = 4.5;
    label = [NSTextField labelWithString:@""];
    timer = [NSTextField labelWithString:@""];
    label.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
    timer.font = [NSFont monospacedDigitSystemFontOfSize:14 weight:NSFontWeightSemibold];
    label.textColor = timer.textColor = color(0xf3f4f6, 0xf3f4f6);
    meter = [HelmClipMeter new];
    meter.accessibilityRole = NSAccessibilityLevelIndicatorRole;
    meter.accessibilityLabel = @"Sound level";
    NSView *gap = [NSView new];
    [gap setContentHuggingPriority:1 forOrientation:NSLayoutConstraintOrientationHorizontal];
    pauseButton = [self button:@"pause" icon:@"pause.fill" title:@""];
    restartButton = [self button:@"restart" icon:@"arrow.counterclockwise" title:@""];
    discardButton = [self button:@"discard" icon:@"trash" title:@""];
    stopButton = [self button:@"stop" icon:@"stop.fill" title:@"Stop"];
    stopButton.rest = color(0xc93636, 0xc93636);
    stopButton.over = color(0xb02c2c, 0xb02c2c);
    nameIt(restartButton, @"Restart");
    nameIt(stopButton, @"Stop and save");
    for (NSButton *each in @[pauseButton, restartButton]) [each.widthAnchor constraintEqualToConstant:35].active = YES;
    [stopButton.widthAnchor constraintEqualToConstant:78].active = YES;
    [dot.widthAnchor constraintEqualToConstant:9].active = [dot.heightAnchor constraintEqualToConstant:9].active = YES;
    NSStackView *line = [NSStackView stackViewWithViews:@[dot, label, timer, meter, gap, pauseButton, restartButton, discardButton, stopButton]];
    line.spacing = 0;
    for (NSView *each in @[dot, label, timer]) [line setCustomSpacing:8 afterView:each];
    [line setCustomSpacing:14 afterView:timer];
    [line setCustomSpacing:8 afterView:discardButton];
    line.edgeInsets = NSEdgeInsetsMake(8, 18, 8, 8);
    line.translatesAutoresizingMaskIntoConstraints = NO;
    [self addSubview:line];
    [NSLayoutConstraint activateConstraints:@[[line.topAnchor constraintEqualToAnchor:self.topAnchor], [line.bottomAnchor constraintEqualToAnchor:self.bottomAnchor], [line.leadingAnchor constraintEqualToAnchor:self.leadingAnchor], [line.trailingAnchor constraintEqualToAnchor:self.trailingAnchor]]];
    return self;
}
- (void)show:(NSDictionary *)view {
    BOOL counting = [view[@"counting"] boolValue], paused = [view[@"paused"] boolValue];
    dot.hidden = meter.hidden = pauseButton.hidden = restartButton.hidden = stopButton.hidden = counting;
    dot.layer.backgroundColor = (paused ? color(0xb2becb, 0xb2becb) : color(0xff6565, 0xff6565)).CGColor;
    label.stringValue = view[@"label"];
    timer.stringValue = view[@"time"];
    timer.hidden = !timer.stringValue.length;
    meter.level = [view[@"level"] doubleValue] / 100;
    meter.accessibilityValue = view[@"level"];
    meter.needsDisplay = YES;
    pauseButton.image = symbol(paused ? @"play.fill" : @"pause.fill", 13);
    nameIt(pauseButton, paused ? @"Resume" : @"Pause");
    discardButton.title = counting ? @"Cancel" : @"";
    discardButton.imagePosition = counting ? NSNoImage : NSImageOnly;
    discardButton.rest = counting ? color(0x404953, 0x404953) : nil;
    discardButton.over = counting ? color(0x526376, 0x526376) : color(0x404953, 0x404953);
    nameIt(discardButton, counting ? @"Cancel" : @"Discard");
}
@end

void helm_clips_pill(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *view = HelmJSON(json, length);
    HelmMain(^{
        if (!view) { [pill orderOut:nil]; pill = nil; return; }
        BOOL first = !pill;
        if (first) {
            pill = makePanel(388, 50, NSFloatingWindowLevel);
            pill.contentView = [HelmClipPill new];
            pill.hasShadow = pill.movableByWindowBackground = YES;
        }
        [(HelmClipPill *)pill.contentView show:view];
        CGFloat width = [view[@"counting"] boolValue] ? ceil(pill.contentView.fittingSize.width) : 388;
        NSRect had = pill.frame, room = pointed().visibleFrame;
        if (first) had = NSMakeRect(NSMidX(room) - width / 2, room.origin.y + 35, width, 50);
        // It grows from its middle, also where somebody dragged it.
        if (first || had.size.width != width) [pill setFrame:NSMakeRect(round(NSMidX(had) - width / 2), had.origin.y, width, 50) display:YES];
        if (first) [pill orderFrontRegardless];
    });
}}

#pragma mark - The camera bubble

static HelmClipPanel *bubble;

void helm_clips_bubble(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *at = HelmJSON(json, length);
    AVCaptureSession *session = at ? HelmClipSession() : nil;
    HelmMain(^{
        [bubble orderOut:nil];
        bubble = nil;
        if (!at) return;
        CGFloat r = [at[@"r"] doubleValue];
        // Above everything, also what is full screen, and a click goes through to what is recorded.
        bubble = makePanel(r * 2, r * 2, NSScreenSaverWindowLevel);
        bubble.ignoresMouseEvents = YES;
        NSView *face = [NSView new];
        face.wantsLayer = YES;
        face.layer.cornerRadius = r;
        face.layer.masksToBounds = YES;
        face.layer.backgroundColor = color(0x111318, 0x111318).CGColor;
        bubble.contentView = face;
        if (session) {
            AVCaptureVideoPreviewLayer *seen = [AVCaptureVideoPreviewLayer layerWithSession:session];
            seen.videoGravity = AVLayerVideoGravityResizeAspectFill;
            seen.frame = face.bounds;
            seen.connection.automaticallyAdjustsVideoMirroring = NO;
            seen.connection.videoMirrored = YES;
            [face.layer addSublayer:seen];
        }
        CALayer *ring = [CALayer layer];
        ring.frame = face.bounds;
        ring.cornerRadius = r;
        ring.borderWidth = 3;
        ring.borderColor = [NSColor colorWithWhite:1 alpha:0.92].CGColor;
        [face.layer addSublayer:ring];
        [bubble setFrameOrigin:NSMakePoint([at[@"x"] doubleValue] - r, firstHeight() - [at[@"y"] doubleValue] - r)];
        [bubble orderFrontRegardless];
    });
}}

#pragma mark - The key, the save dialog, the clipboard

static OSStatus pressed(EventHandlerCallRef next, EventRef event, void *data) {
    (void)next; (void)data;
    EventHotKeyID which;
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL, sizeof which, NULL, &which) || which.signature != 'HlCl') return eventNotHandledErr;
    HelmPost(@"clips", @"key", @"");
    return noErr;
}
int32_t helm_clips_key(void) {
    __block OSStatus failed = 0;
    HelmMainSync(^{
        EventTypeSpec what = {kEventClassKeyboard, kEventHotKeyPressed};
        EventHotKeyRef key;
        InstallApplicationEventHandler(pressed, 1, &what, NULL, NULL);
        failed = RegisterEventHotKey(kVK_ANSI_2, cmdKey | shiftKey, (EventHotKeyID){'HlCl', 1}, GetApplicationEventTarget(), 0, &key);
    });
    return failed == 0;
}

/// `{name, format, keep}`. `keep` comes back with the `path` in it.
void helm_clips_place(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *what = HelmJSON(json, length);
    HelmMain(^{
        // Helm has no window to put the dialog on, so it would open behind the browser.
        [NSApp activateIgnoringOtherApps:YES];
        NSSavePanel *ask = [NSSavePanel savePanel];
        ask.title = @"Save Clip";
        ask.nameFieldStringValue = what[@"name"];
        UTType *type = [UTType typeWithFilenameExtension:what[@"format"]];
        if (type) ask.allowedContentTypes = @[type];
        [ask beginWithCompletionHandler:^(NSModalResponse answer) {
            NSMutableDictionary *back = [what[@"keep"] mutableCopy];
            back[@"path"] = answer == NSModalResponseOK ? ask.URL.path : @"";
            HelmPostJSON(@"clips", @"place", back);
        }];
    });
}}

void helm_clips_copy(const uint8_t *text, size_t length) { @autoreleasepool {
    NSString *what = HelmText(text, length);
    HelmMain(^{
        NSPasteboard *board = HelmClipsPretend() ? [NSPasteboard pasteboardWithName:@"dev.helm.mac.test"] : NSPasteboard.generalPasteboard;
        [board clearContents];
        [board setString:what forType:NSPasteboardTypeString];
    });
}}
