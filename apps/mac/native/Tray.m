// The menu bar item. What is in it comes from the core as a list (src/tray.blood); this file only shows it.
#import "Helm.h"

@interface HelmTray : NSObject <NSMenuDelegate>
@end

static NSStatusItem *item;
static HelmTray *tray;
static BOOL isOpen;
/// What the menu should show, and what it does. An open menu stays as it is, so what comes meanwhile waits here.
static NSArray<NSDictionary *> *wanted, *shown;

static BOOL canPatchInPlace(NSMenu *menu) {
    if (!shown || shown.count != wanted.count || (NSUInteger)menu.numberOfItems != wanted.count) return NO;
    for (NSUInteger i = 0; i < wanted.count; i++) {
        NSDictionary *a = shown[i], *b = wanted[i];
        if (([a[@"label"] length] == 0) != ([b[@"label"] length] == 0)) return NO;
        if (![(a[@"key"] ?: @"") isEqualToString:(b[@"key"] ?: @"")]) return NO;
        if ([a[@"shift"] boolValue] != [b[@"shift"] boolValue]) return NO;
    }
    return YES;
}

static void fill(void) {
    if (!item || [wanted isEqual:shown]) return;
    NSMenu *menu = item.menu;
    if (isOpen) {
        if (!canPatchInPlace(menu)) return;
        for (NSUInteger i = 0; i < wanted.count; i++) {
            NSDictionary *line = wanted[i];
            if ([line isEqual:shown[i]] || ![line[@"label"] length]) continue;
            NSMenuItem *entry = [menu itemAtIndex:(NSInteger)i];
            entry.title = line[@"label"];
            entry.representedObject = line;
            entry.enabled = [line[@"id"] length] > 0;
            entry.state = [line[@"on"] boolValue] ? NSControlStateValueOn : NSControlStateValueOff;
        }
        shown = wanted;
        return;
    }
    shown = wanted;
    [menu removeAllItems];
    for (NSDictionary *line in wanted) {
        NSString *label = line[@"label"];
        if (![label length]) { [menu addItem:NSMenuItem.separatorItem]; continue; }
        NSMenuItem *entry = [menu addItemWithTitle:label action:@selector(pressed:) keyEquivalent:line[@"key"] ?: @""];
        entry.target = tray;
        entry.representedObject = line;
        entry.enabled = [line[@"id"] length] > 0;
        entry.state = [line[@"on"] boolValue] ? NSControlStateValueOn : NSControlStateValueOff;
        // Only shown: the key itself is taken by the module that has it, also while no menu is open.
        if ([line[@"shift"] boolValue]) entry.keyEquivalentModifierMask |= NSEventModifierFlagShift;
    }
}

@implementation HelmTray
- (void)pressed:(NSMenuItem *)entry { HelmPost(entry.representedObject[@"to"], @"menu", entry.representedObject[@"id"]); }
- (void)menuWillOpen:(NSMenu *)menu { (void)menu; isOpen = YES; HelmPost(@"tray", @"open", @""); }
- (void)menuDidClose:(NSMenu *)menu {
    (void)menu;
    isOpen = NO;
    // After the press that closed it was handled.
    HelmMain(^{ fill(); });
}
@end

void HelmTrayStart(void) {
    tray = [HelmTray new];
    item = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    NSImage *picture = [NSImage imageNamed:@"Tray"] ?: [NSImage imageNamed:NSImageNameApplicationIcon];
    picture.size = NSMakeSize(18, 18);
    item.button.image = picture;
    item.button.imagePosition = NSImageLeading;
    item.button.font = [NSFont monospacedDigitSystemFontOfSize:NSFont.systemFontSize weight:NSFontWeightRegular];
    item.button.toolTip = @"Helm";
    item.menu = [NSMenu new];
    item.menu.autoenablesItems = NO;
    item.menu.delegate = tray;
    fill();
}

/// `[{to, id, label, on, key, shift}]`. No label: a line between. No id: only to read.
void helm_tray_menu(const uint8_t *json, size_t length) { @autoreleasepool {
    NSArray *lines = HelmJSON(json, length);
    if ([lines isKindOfClass:NSArray.class]) HelmMain(^{ wanted = lines; fill(); });
}}

void helm_tray_title(const uint8_t *title, size_t title_length, const uint8_t *tip, size_t tip_length) { @autoreleasepool {
    NSString *text = HelmText(title, title_length), *help = HelmText(tip, tip_length);
    HelmMain(^{
        item.button.title = text.length ? [@" " stringByAppendingString:text] : @"";
        item.button.toolTip = help;
    });
}}
