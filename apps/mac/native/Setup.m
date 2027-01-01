// The setup window. What it says comes from the core whole each time (src/setup_view.blood); this file only draws it and
// tells which button was pressed.
#import "Helm.h"
#import <stdlib.h>

static const CGFloat Wide = 440, High = 420, Bar = 44;

static NSColor *shade(uint32_t light, uint32_t dark) {
    NSColor *(^of)(uint32_t) = ^(uint32_t rgb) { return [NSColor colorWithSRGBRed:(rgb >> 16) / 255.0 green:(rgb >> 8 & 255) / 255.0 blue:(rgb & 255) / 255.0 alpha:1]; };
    return [NSColor colorWithName:nil dynamicProvider:^NSColor *(NSAppearance *look) {
        return of([[look bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]] isEqualToString:NSAppearanceNameDarkAqua] ? dark : light);
    }];
}
static NSColor *paper(void) { return shade(0xf6f8fa, 0x1c2024); }
static NSColor *ink(void) { return shade(0x192431, 0xf3f4f6); }
static NSColor *grey(void) { return shade(0x526376, 0xb2becb); }
static NSColor *card(void) { return shade(0xffffff, 0x2b3138); }
static NSColor *control(void) { return shade(0xe9eff4, 0x404953); }

#pragma mark - Pieces

@interface HelmSetupButton : NSButton
@property NSString *act;
@property BOOL hovered;
@end
@implementation HelmSetupButton
- (NSSize)intrinsicContentSize { return NSMakeSize(ceil([self.title sizeWithAttributes:@{NSFontAttributeName: self.font}].width) + 26, 30); }
- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    for (NSTrackingArea *area in self.trackingAreas) [self removeTrackingArea:area];
    [self addTrackingArea:[[NSTrackingArea alloc] initWithRect:self.bounds options:NSTrackingMouseEnteredAndExited | NSTrackingActiveInKeyWindow owner:self userInfo:nil]];
}
- (void)mouseEntered:(NSEvent *)event { (void)event; self.hovered = YES; self.needsDisplay = YES; }
- (void)mouseExited:(NSEvent *)event { (void)event; self.hovered = NO; self.needsDisplay = YES; }
- (NSRect)focusRingMaskBounds { return self.bounds; }
- (void)drawFocusRingMask { [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:9 yRadius:9] fill]; }
- (void)drawRect:(NSRect)dirty {
    (void)dirty;
    BOOL down = self.isHighlighted;
    [(down ? ink() : self.hovered ? [card() blendedColorWithFraction:0.15 ofColor:ink()] ?: control() : control()) setFill];
    [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:9 yRadius:9] fill];
    NSDictionary *style = @{NSFontAttributeName: self.font, NSForegroundColorAttributeName: down ? card() : ink()};
    // While it works, dots instead of the words, and the same width.
    NSString *text = self.state == NSControlStateValueOn ? @"…" : self.title;
    NSSize size = [text sizeWithAttributes:style];
    [text drawAtPoint:NSMakePoint((self.bounds.size.width - size.width) / 2, (self.bounds.size.height - size.height) / 2) withAttributes:style];
}
@end

/// The step that is `now` lies on a card.
@interface HelmSetupCard : NSView
@end
@implementation HelmSetupCard
- (BOOL)wantsUpdateLayer { return YES; }
- (void)updateLayer {
    self.layer.backgroundColor = card().CGColor;
    self.layer.cornerRadius = 16;
    self.layer.masksToBounds = NO;
    self.layer.shadowOpacity = 0.12f;
    self.layer.shadowRadius = 5;
    self.layer.shadowOffset = CGSizeMake(0, -2);
}
@end

@interface HelmSetup : NSObject <NSWindowDelegate>
@end
static HelmSetup *owner;
static NSWindow *window;
/// The first button that can be pressed: Return presses it.
static HelmSetupButton *first;
static NSString *busy;

@implementation HelmSetup
- (void)pressed:(HelmSetupButton *)button { HelmPost(@"setup", @"act", button.act); }
- (void)windowWillClose:(NSNotification *)note {
    (void)note;
    window = nil;
    first = nil;
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    HelmPost(@"setup", @"closed", @"");
}
@end

static NSTextField *words(NSString *text, CGFloat size, NSFontWeight weight, NSColor *color, CGFloat width) {
    NSTextField *field = [NSTextField wrappingLabelWithString:text ?: @""];
    field.font = [NSFont systemFontOfSize:size weight:weight];
    field.textColor = color;
    field.selectable = NO;
    field.preferredMaxLayoutWidth = width;
    [field setContentCompressionResistancePriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationVertical];
    return field;
}
static NSView *button(NSDictionary *what, NSString *name, BOOL primary) {
    HelmSetupButton *button = [HelmSetupButton buttonWithTitle:what[@"label"] target:owner action:@selector(pressed:)];
    button.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
    button.act = what[@"act"];
    button.state = [button.act isEqualToString:busy] ? NSControlStateValueOn : NSControlStateValueOff;
    if (name) button.accessibilityLabel = name;
    if (primary && !first) { first = button; button.keyEquivalent = @"\r"; }
    [button setContentHuggingPriority:NSLayoutPriorityRequired forOrientation:NSLayoutConstraintOrientationHorizontal];
    return button;
}
static NSView *picture(CGFloat size) {
    NSImageView *view = [NSImageView imageViewWithImage:[NSImage imageNamed:NSImageNameApplicationIcon]];
    view.accessibilityElement = NO;
    [view.widthAnchor constraintEqualToConstant:size].active = YES;
    [view.heightAnchor constraintEqualToConstant:size].active = YES;
    return view;
}
static NSView *tick(NSColor *color) {
    NSImage *mark = [[NSImage imageWithSystemSymbolName:@"checkmark" accessibilityDescription:@"Done"]
        imageWithSymbolConfiguration:[NSImageSymbolConfiguration configurationWithPointSize:12 weight:NSFontWeightMedium]];
    NSImageView *view = [NSImageView imageViewWithImage:mark];
    view.contentTintColor = color;
    return view;
}
/// `views` below or beside each other.
static NSStackView *stack(NSUserInterfaceLayoutOrientation way, NSLayoutAttribute alignment, CGFloat space, NSArray<NSView *> *views) {
    NSStackView *all = [NSStackView stackViewWithViews:views];
    all.orientation = way;
    all.alignment = alignment;
    all.spacing = space;
    return all;
}
static NSStackView *column(CGFloat space, NSArray *views) { return stack(NSUserInterfaceLayoutOrientationVertical, NSLayoutAttributeLeading, space, views); }
/// One at each end of a line.
static NSView *ends(NSView *left, NSView *right, CGFloat width) {
    NSStackView *line = stack(NSUserInterfaceLayoutOrientationHorizontal, NSLayoutAttributeCenterY, 8, @[]);
    [line addView:left inGravity:NSStackViewGravityLeading];
    if (right) [line addView:right inGravity:NSStackViewGravityTrailing];
    [line.widthAnchor constraintEqualToConstant:width].active = YES;
    return line;
}

#pragma mark - The two pages

/// One thing to say: a problem, or that all is ready.
static NSView *notice(NSDictionary *view, NSString *error) {
    NSTextField *title = words(view[@"title"], 19, NSFontWeightSemibold, ink(), Wide - 88);
    NSString *text = error.length ? error : view[@"text"];
    NSStackView *page = stack(NSUserInterfaceLayoutOrientationVertical, NSLayoutAttributeCenterX, 8, @[picture(48), title]);
    [page setCustomSpacing:16 afterView:page.arrangedSubviews[0]];
    title.alignment = NSTextAlignmentCenter;
    if (text.length) {
        NSTextField *body = words(text, 13, NSFontWeightRegular, grey(), Wide - 88);
        body.alignment = NSTextAlignmentCenter;
        [page addArrangedSubview:body];
    }
    if ([view[@"button"][@"label"] length]) {
        [page setCustomSpacing:20 afterView:page.arrangedSubviews.lastObject];
        [page addArrangedSubview:button(view[@"button"], nil, YES)];
    }
    return page;
}

static NSView *step(NSDictionary *step, NSUInteger number, NSDictionary *view, NSString *error) {
    BOOL now = [step[@"state"] isEqualToString:@"now"], done = [step[@"state"] isEqualToString:@"done"];
    NSColor *color = now ? ink() : grey();
    const CGFloat width = Wide - 48 - 32 - 28;
    NSView *mark = done ? tick(color) : words([NSString stringWithFormat:@"%lu", (unsigned long)number], 13, NSFontWeightRegular, color, 16);
    [mark.widthAnchor constraintEqualToConstant:16].active = YES;
    if (!done) ((NSTextField *)mark).alignment = NSTextAlignmentCenter;
    NSView *skip = now && [view[@"skip"][@"label"] length] ? button(view[@"skip"], nil, NO) : nil;
    NSTextField *title = words(step[@"title"], 14, now ? NSFontWeightSemibold : NSFontWeightRegular, color, width);
    NSStackView *body = column(4, @[skip ? ends(title, skip, width) : title]);
    if (now) {
        NSString *text = error.length ? error : step[@"text"];
        if (text.length) { NSTextField *line = words(text, 13, NSFontWeightRegular, grey(), width); [body addArrangedSubview:line]; }
        if ([step[@"button"][@"label"] length]) {
            [body setCustomSpacing:12 afterView:body.arrangedSubviews.lastObject];
            [body addArrangedSubview:button(step[@"button"], nil, YES)];
        }
        for (NSDictionary *row in view[@"rows"]) {
            BOOL granted = [row[@"granted"] boolValue];
            NSView *right = granted ? tick(ink()) : button(row[@"button"], [@"Allow " stringByAppendingString:row[@"title"]], YES);
            if (granted) [right.widthAnchor constraintEqualToConstant:56].active = YES;
            NSStackView *names = column(0, @[words(row[@"title"], 13, NSFontWeightMedium, ink(), 264), words(row[@"text"], 12, NSFontWeightRegular, grey(), 264)]);
            [body setCustomSpacing:10 afterView:body.arrangedSubviews.lastObject];
            [body addArrangedSubview:ends(names, right, width)];
        }
    }
    CGFloat pad = now ? 14 : done ? 7 : 9;
    NSView *box = now ? [HelmSetupCard new] : [NSView new];
    for (NSView *one in @[mark, body]) { one.translatesAutoresizingMaskIntoConstraints = NO; [box addSubview:one]; }
    [NSLayoutConstraint activateConstraints:@[
        [box.widthAnchor constraintEqualToConstant:Wide - 48],
        [mark.leadingAnchor constraintEqualToAnchor:box.leadingAnchor constant:16], [mark.centerYAnchor constraintEqualToAnchor:title.centerYAnchor],
        // A button beside the title is taller than the line, and mustn't move it down.
        [body.leadingAnchor constraintEqualToAnchor:box.leadingAnchor constant:44], [body.topAnchor constraintEqualToAnchor:box.topAnchor constant:skip ? pad - 5 : pad],
        [body.bottomAnchor constraintEqualToAnchor:box.bottomAnchor constant:-pad],
    ]];
    return box;
}

static NSView *steps(NSDictionary *view, NSString *error) {
    NSStackView *head = stack(NSUserInterfaceLayoutOrientationHorizontal, NSLayoutAttributeCenterY, 10, @[picture(36), words(@"Set up Helm", 19, NSFontWeightSemibold, ink(), 300)]);
    head.edgeInsets = NSEdgeInsetsMake(0, 6, 0, 6);
    NSStackView *page = column(0, @[head]);
    [page setCustomSpacing:12 afterView:head];
    NSUInteger number = 0;
    for (NSDictionary *one in view[@"steps"]) {
        NSView *box = step(one, ++number, view, error);
        if ([one[@"state"] isEqualToString:@"now"]) {
            [page setCustomSpacing:page.arrangedSubviews.lastObject == head ? 16 : 4 afterView:page.arrangedSubviews.lastObject];
            [page addArrangedSubview:box];
            [page setCustomSpacing:4 afterView:box];
        } else [page addArrangedSubview:box];
    }
    return page;
}

/// Fills the window. It gets taller only for a text that doesn't fit.
static void fill(NSDictionary *drawn) {
    NSDictionary *view = drawn[@"view"];
    busy = drawn[@"busy"];
    first = nil;
    BOOL plain = [view[@"title"] length] > 0;
    NSView *page = plain ? notice(view, drawn[@"error"]) : steps(view, drawn[@"error"]);
    NSView *room = [NSView new];
    page.translatesAutoresizingMaskIntoConstraints = NO;
    [room addSubview:page];
    [NSLayoutConstraint activateConstraints:plain
        ? @[[page.centerXAnchor constraintEqualToAnchor:room.centerXAnchor], [page.centerYAnchor constraintEqualToAnchor:room.centerYAnchor constant:(Bar - 32) / 2]]
        : @[[page.topAnchor constraintEqualToAnchor:room.topAnchor constant:Bar], [page.leadingAnchor constraintEqualToAnchor:room.leadingAnchor constant:24]]];
    window.contentView = room;
    CGFloat high = MAX(High, ceil(page.fittingSize.height) + Bar + (plain ? 32 : 20));
    if (window.contentView.frame.size.height != high) {
        NSRect old = window.frame, next = [window frameRectForContentRect:NSMakeRect(0, 0, Wide, high)];
        next.origin = NSMakePoint(old.origin.x, NSMaxY(old) - next.size.height);
        [window setFrame:next display:YES];
    }
    window.initialFirstResponder = first;
    if (first) [window makeFirstResponder:first];
}

static void make(void) {
    owner = owner ?: [HelmSetup new];
    window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, Wide, High)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskFullSizeContentView backing:NSBackingStoreBuffered defer:YES];
    window.title = @"Set Up Helm";
    window.titleVisibility = NSWindowTitleHidden;
    window.titlebarAppearsTransparent = YES;
    window.movableByWindowBackground = YES;
    window.releasedWhenClosed = NO;
    window.restorable = NO;
    window.backgroundColor = paper();
    window.delegate = owner;
    [window center];
}

/// The app has no Dock icon. While this window is open it does, or the window could get lost behind others.
static void toFront(void) {
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    [window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

#pragma mark - What the core calls

/// `{view, busy, error, front}`. Without `front`, as in a test, it stays behind whatever the person does.
void helm_setup_show(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *drawn = HelmJSON(json, length);
    if (![drawn isKindOfClass:NSDictionary.class]) return;
    HelmMain(^{
        BOOL new = !window;
        if (new) make();
        fill(drawn);
        if (!new) return;
        if ([drawn[@"front"] boolValue]) toFront(); else [window orderBack:nil];
    });
}}
void helm_setup_front(void) { HelmMain(^{ if (window) toFront(); }); }
void helm_setup_close(void) { HelmMain(^{ window.delegate = nil; [window close]; window = nil; first = nil; [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory]; }); }

/// `app`: a bundle id, or a path.
int32_t helm_setup_find(const uint8_t *app, size_t length) { @autoreleasepool {
    NSString *name = HelmText(app, length);
    if (![name hasPrefix:@"/"])
        return ([NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:name] ? 1 : 0) | ([NSRunningApplication runningApplicationsWithBundleIdentifier:name].count ? 2 : 0);
    NSURL *place = [NSURL fileURLWithPath:name].URLByStandardizingPath;
    BOOL runs = NO;
    for (NSRunningApplication *one in NSWorkspace.sharedWorkspace.runningApplications) if ([one.bundleURL.URLByStandardizingPath isEqual:place]) runs = YES;
    return ([NSFileManager.defaultManager fileExistsAtPath:name] ? 1 : 0) | (runs ? 2 : 0);
}}

void helm_setup_random(uint8_t *out, size_t length) { arc4random_buf(out, length); }

/// With Helm as the default browser the address would come straight back.
void helm_setup_web(const uint8_t *url, size_t length) { @autoreleasepool {
    NSURL *address = [NSURL URLWithString:HelmText(url, length)];
    if (!address) return;
    NSWorkspace *space = NSWorkspace.sharedWorkspace;
    NSURL *browser = [space URLForApplicationToOpenURL:address], *safari = [space URLForApplicationWithBundleIdentifier:@"com.apple.Safari"];
    if (safari && [[NSBundle bundleWithURL:browser].bundleIdentifier isEqualToString:NSBundle.mainBundle.bundleIdentifier])
        [space openURLs:@[address] withApplicationAtURL:safari configuration:[NSWorkspaceOpenConfiguration configuration] completionHandler:nil];
    else [space openURL:address];
}}
