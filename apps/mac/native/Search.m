// AppKit's part of the search module: the panel, its field and its rows. What is in it, which row is marked and when it goes
// comes from the core (src/search.blood); this file shows it and passes on what the person does.
#import "Helm.h"

static void tell(NSString *kind, NSString *text) { HelmPost(@"search", kind, text); }

static CGFloat firstHeight(void) { return NSMaxY(NSScreen.screens.firstObject.frame); }
static NSRect flipped(NSRect r) { r.origin.y = firstHeight() - NSMaxY(r); return r; }

static NSColor *color(uint32_t light, uint32_t dark) {
    return [NSColor colorWithName:nil dynamicProvider:^NSColor *(NSAppearance *look) {
        uint32_t c = [[look bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]] isEqualToString:NSAppearanceNameDarkAqua] ? dark : light;
        return [NSColor colorWithSRGBRed:(c >> 16) / 255.0 green:(c >> 8 & 255) / 255.0 blue:(c & 255) / 255.0 alpha:1];
    }];
}
static NSColor *ink(void) { return color(0x192431, 0xf3f4f6); }
static NSColor *quiet(void) { return color(0x526376, 0xaab6c3); }

enum { FieldHeight = 54, HeadingHeight = 28, RowHeight = 36, Round = 16 };

static BOOL isTest(void) { return ![NSBundle.mainBundle.bundleIdentifier isEqualToString:@"dev.helm.desktop"]; }

@interface SearchFlipped : NSView
@end
@implementation SearchFlipped
- (BOOL)isFlipped { return YES; }
@end

/// Takes the keyboard while the browser stays the app in front.
@interface SearchPanel : NSPanel
@end
@implementation SearchPanel
- (BOOL)canBecomeKeyWindow { return YES; }
- (void)cancelOperation:(id)sender { (void)sender; tell(@"close", @""); }
- (void)performClose:(id)sender { [self cancelOperation:sender]; }
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    NSEventModifierFlags held = event.modifierFlags & (NSEventModifierFlagCommand | NSEventModifierFlagShift | NSEventModifierFlagOption | NSEventModifierFlagControl);
    if (held == NSEventModifierFlagCommand && [@[@"p", @"w"] containsObject:event.charactersIgnoringModifiers.lowercaseString]) {
        // The press that opened it, still held down, must not close it.
        if (!event.isARepeat) [self cancelOperation:nil];
        return YES;
    }
    return [super performKeyEquivalent:event];
}
@end

@interface SearchRow : NSView
@property NSString *key;
@property (nonatomic) BOOL on;
@end
@implementation SearchRow {
    NSImageView *icon;
    NSTextField *title, *detail;
}
- (BOOL)isFlipped { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (instancetype)init {
    self = [super init];
    icon = [NSImageView new];
    icon.contentTintColor = quiet();
    [self addSubview:icon];
    title = [NSTextField labelWithString:@""];
    title.font = [NSFont systemFontOfSize:13.5];
    title.textColor = ink();
    detail = [NSTextField labelWithString:@""];
    detail.font = [NSFont systemFontOfSize:12.5];
    detail.textColor = quiet();
    detail.alignment = NSTextAlignmentRight;
    for (NSTextField *one in @[title, detail]) { one.lineBreakMode = NSLineBreakByTruncatingTail; one.maximumNumberOfLines = 1; [self addSubview:one]; }
    [self addTrackingArea:[[NSTrackingArea alloc] initWithRect:NSZeroRect options:NSTrackingMouseMoved | NSTrackingActiveAlways | NSTrackingInVisibleRect owner:self userInfo:nil]];
    self.accessibilityElement = YES;
    self.accessibilityRole = NSAccessibilityButtonRole;
    return self;
}
- (void)show:(NSDictionary *)row width:(CGFloat)width {
    self.key = row[@"key"];
    title.stringValue = row[@"title"];
    detail.stringValue = row[@"detail"];
    icon.image = [[NSImage imageWithSystemSymbolName:row[@"icon"] accessibilityDescription:nil] imageWithSymbolConfiguration:[NSImageSymbolConfiguration configurationWithPointSize:14 weight:NSFontWeightRegular]];
    self.accessibilityLabel = [row[@"detail"] length] ? [NSString stringWithFormat:@"%@, %@", row[@"title"], row[@"detail"]] : row[@"title"];
    CGFloat left = 12 + 18 + 10, room = width - left - 12, tall = ceil(title.fittingSize.height), low = ceil(detail.fittingSize.height);
    // The title comes first; what is faint has at least a little.
    CGFloat small = detail.stringValue.length ? MIN(ceil(detail.fittingSize.width), 72) + 12 : 0;
    CGFloat wide = MIN(ceil(title.fittingSize.width), room - small);
    icon.frame = NSMakeRect(12, (RowHeight - 18) / 2.0, 18, 18);
    title.frame = NSMakeRect(left, round((RowHeight - tall) / 2), wide, tall);
    detail.frame = NSMakeRect(left + wide + 12, round((RowHeight - low) / 2), MAX(0, room - wide - 12), low);
    detail.hidden = !detail.stringValue.length;
}
- (void)setOn:(BOOL)on { if (_on != on) { _on = on; self.needsDisplay = YES; } }
- (void)drawRect:(NSRect)dirty {
    (void)dirty;
    if (!self.on) return;
    [color(0xffffff, 0x3c444e) setFill];
    [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:10 yRadius:10] fill];
}
- (NSView *)hitTest:(NSPoint)point { return [super hitTest:point] ? self : nil; }
// Only when the pointer itself moved, not when a row came under it.
- (void)mouseMoved:(NSEvent *)event { if (!self.on && (event.deltaX || event.deltaY)) tell(@"over", self.key); }
- (void)mouseDown:(NSEvent *)event { (void)event; }
- (void)mouseUp:(NSEvent *)event { if (NSPointInRect([self convertPoint:event.locationInWindow fromView:nil], self.bounds)) tell(@"press", self.key); }
- (BOOL)accessibilityPerformPress { tell(@"press", self.key); return YES; }
@end

@interface SearchCard : NSObject <NSTextFieldDelegate, NSWindowDelegate>
@end
@implementation SearchCard {
    SearchPanel *panel;
    NSView *card;
    NSTextField *field, *note;
    NSScrollView *scroll;
    NSView *list;
    NSMutableArray<SearchRow *> *rows;
    NSMutableArray<NSTextField *> *headings;
    NSArray *sections;
    NSString *at;
}
- (instancetype)init {
    self = [super init];
    panel = [[SearchPanel alloc] initWithContentRect:NSMakeRect(0, 0, 640, FieldHeight) styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:YES];
    panel.opaque = NO;
    panel.backgroundColor = NSColor.clearColor;
    panel.hasShadow = YES;
    panel.level = NSScreenSaverWindowLevel;
    panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;
    panel.hidesOnDeactivate = NO;
    panel.releasedWhenClosed = NO;
    panel.animationBehavior = NSWindowAnimationBehaviorNone;
    panel.title = @"Search";
    panel.delegate = self;

    NSBox *back = [NSBox new];
    back.boxType = NSBoxCustom;
    back.borderWidth = 0;
    back.cornerRadius = Round;
    back.fillColor = color(0xf6f8fa, 0x23282f);
    back.contentViewMargins = NSZeroSize;
    back.contentView = card = [SearchFlipped new];
    panel.contentView = back;

    NSImageView *glass = [NSImageView imageViewWithImage:[[NSImage imageWithSystemSymbolName:@"magnifyingglass" accessibilityDescription:nil] imageWithSymbolConfiguration:[NSImageSymbolConfiguration configurationWithPointSize:15 weight:NSFontWeightRegular]]];
    glass.contentTintColor = quiet();
    glass.frame = NSMakeRect(20, (FieldHeight - 18) / 2.0, 18, 18);
    [card addSubview:glass];
    field = [NSTextField new];
    field.bordered = NO;
    field.drawsBackground = NO;
    field.focusRingType = NSFocusRingTypeNone;
    field.font = [NSFont systemFontOfSize:16];
    field.textColor = ink();
    field.placeholderAttributedString = [[NSAttributedString alloc] initWithString:@"Search" attributes:@{NSFontAttributeName: field.font, NSForegroundColorAttributeName: quiet()}];
    field.cell.usesSingleLineMode = YES;
    field.cell.scrollable = YES;
    field.accessibilityLabel = @"Search";
    field.delegate = self;
    CGFloat tall = ceil(field.fittingSize.height);
    field.frame = NSMakeRect(47, round((FieldHeight - tall) / 2), 640 - 47 - 20, tall);
    [card addSubview:field];

    note = [NSTextField labelWithString:@""];
    note.font = [NSFont systemFontOfSize:13.5];
    note.textColor = quiet();
    [card addSubview:note];
    scroll = [NSScrollView new];
    scroll.drawsBackground = NO;
    scroll.hasVerticalScroller = YES;
    scroll.scrollerStyle = NSScrollerStyleOverlay;
    scroll.documentView = list = [SearchFlipped new];
    [card addSubview:scroll];
    rows = [NSMutableArray new];
    headings = [NSMutableArray new];
    return self;
}

- (void)controlTextDidChange:(NSNotification *)what { (void)what; tell(@"typed", field.stringValue); }
- (BOOL)control:(NSControl *)control textView:(NSTextView *)view doCommandBySelector:(SEL)command {
    (void)control;
    (void)view;
    // Ctrl+N and Ctrl+P are these, too, as in every list on a Mac.
    if (command == @selector(moveDown:)) tell(@"move", @"down");
    else if (command == @selector(moveUp:)) tell(@"move", @"up");
    else if (command == @selector(insertNewline:)) tell(@"enter", @"");
    else if (command == @selector(cancelOperation:)) tell(@"close", @"");
    // Nothing to go to.
    else if (command != @selector(insertTab:) && command != @selector(insertBacktab:)) return NO;
    return YES;
}
/// A press anywhere else.
- (void)windowDidResignKey:(NSNotification *)what { (void)what; if (panel.visible) tell(@"close", @""); }

- (void)fill:(NSDictionary *)view {
    sections = view[@"sections"];
    for (NSView *one in list.subviews.copy) [one removeFromSuperview];
    CGFloat width = panel.frame.size.width - 16, y = 0;
    NSUInteger used = 0, named = 0;
    for (NSDictionary *section in sections) {
        if (named == headings.count) {
            NSTextField *made = [NSTextField labelWithString:@""];
            made.font = [NSFont systemFontOfSize:11.5 weight:NSFontWeightSemibold];
            made.textColor = quiet();
            [headings addObject:made];
        }
        NSTextField *heading = headings[named++];
        heading.stringValue = section[@"title"];
        heading.frame = NSMakeRect(10, y + 8, width - 20, 16);
        [list addSubview:heading];
        y += HeadingHeight;
        for (NSDictionary *each in section[@"rows"]) {
            if (used == rows.count) [rows addObject:[SearchRow new]];
            SearchRow *row = rows[used++];
            row.frame = NSMakeRect(0, y, width, RowHeight);
            [row show:each width:width];
            [list addSubview:row];
            y += RowHeight;
        }
    }
    // Names of things don't stay here once they are gone.
    if (rows.count > used) [rows removeObjectsInRange:NSMakeRange(used, rows.count - used)];
    NSString *said = view[@"note"];
    note.stringValue = said;
    note.hidden = !said.length;
    note.frame = NSMakeRect(20, FieldHeight + 4, width, 20);
    CGFloat most = [view[@"h"] doubleValue], height = FieldHeight + (said.length ? 44 : y ? y + 8 : 0);
    list.frame = NSMakeRect(0, 0, width, y);
    scroll.frame = NSMakeRect(8, FieldHeight, width, MIN(height, most) - FieldHeight - (y ? 8 : 0));
    scroll.hidden = !y;
    NSRect place = flipped(NSMakeRect([view[@"x"] doubleValue], [view[@"y"] doubleValue], panel.frame.size.width, MIN(height, most)));
    if (!NSEqualRects(place, panel.frame)) { [panel setFrame:place display:YES]; [panel invalidateShadow]; }
}

- (void)show:(NSDictionary *)view {
    if (![view[@"open"] boolValue]) {
        if (!panel.visible) return;
        [panel orderOut:nil];
        field.stringValue = @"";
        [self fill:@{@"sections": @[], @"note": @"", @"x": @0, @"y": @0, @"h": @0}];
        at = nil;
        return;
    }
    BOOL opens = !panel.visible;
    if (opens) panel.appearance = [NSAppearance appearanceNamed:[view[@"dark"] boolValue] ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua];
    if (opens || ![view[@"sections"] isEqual:sections] || ![view[@"note"] isEqual:note.stringValue]) [self fill:view];
    NSString *now = view[@"at"];
    for (SearchRow *row in rows) {
        row.on = [row.key isEqual:now];
        if (!row.on || [now isEqual:at]) continue;
        // With its heading, when it is the first under it.
        [row scrollRectToVisible:NSMakeRect(0, -HeadingHeight, 1, RowHeight + HeadingHeight)];
        if (!opens && NSWorkspace.sharedWorkspace.voiceOverEnabled) NSAccessibilityPostNotificationWithUserInfo(panel, NSAccessibilityAnnouncementRequestedNotification, @{NSAccessibilityAnnouncementKey: row.accessibilityLabel, NSAccessibilityPriorityKey: @(NSAccessibilityPriorityHigh)});
    }
    at = now;
    if (!opens) return;
    // A test build leaves the keyboard with the person.
    if (isTest()) [panel orderFrontRegardless]; else [panel makeKeyAndOrderFront:nil];
    [panel makeFirstResponder:field];
}
@end

void helm_search_show(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *view = HelmJSON(json, length);
    HelmMain(^{
        static SearchCard *card;
        if (!card && ![view[@"open"] boolValue]) return;
        card = card ?: [SearchCard new];
        [card show:view];
    });
}}

int64_t helm_search_area(const uint8_t *frame, size_t length, uint8_t *out, size_t room) { @autoreleasepool {
    NSDictionary *wanted = HelmJSON(frame, length);
    __block NSRect area;
    HelmMainSync(^{
        NSScreen *best = nil;
        CGFloat most = 0;
        NSRect window = flipped(NSMakeRect([wanted[@"x"] doubleValue], [wanted[@"y"] doubleValue], [wanted[@"w"] doubleValue], [wanted[@"h"] doubleValue]));
        for (NSScreen *screen in NSScreen.screens) {
            NSRect both = NSIntersectionRect(screen.frame, window);
            if (wanted ? both.size.width * both.size.height > most : NSMouseInRect(NSEvent.mouseLocation, screen.frame, NO)) { best = screen; most = both.size.width * both.size.height; }
        }
        area = flipped((best ?: NSScreen.screens.firstObject).visibleFrame);
    });
    return HelmGive([NSString stringWithFormat:@"{\"x\":%ld,\"y\":%ld,\"w\":%ld,\"h\":%ld}", (long)area.origin.x, (long)area.origin.y, (long)area.size.width, (long)area.size.height], out, room);
}}
