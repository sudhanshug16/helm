/*
 * helm-dock-shim — Tiny native macOS AppKit Dock tile helper for Helm Web Apps.
 *
 * Each Web App pinned to the macOS Dock runs inside its own lightweight .app bundle
 * (Info.plist sets CFBundleName = App Name, e.g. "Slack"). Helm Desktop communicates
 * over newline-delimited JSON on stdin/stdout:
 *   stdin  <- {"badge":"3"|"99+"|"•"|""} | {"icon":"/path/to.png"} | {"poppedOut":true|false} | {"name":"Slack"} | {"quit":true}
 *   stdout -> {"action":"focus"|"popout"|"dock"|"reload"|"disable"}
 *
 * Uses ~5 MB RAM (no Chromium/Electron), cooperatively yields macOS foreground
 * activation directly to Helm (`yieldActivationToApplication:` + `activateWithOptions:`)
 * so clicking or Cmd+Tabbing to the Dock icon ALWAYS brings Helm to the front cleanly,
 * then hides itself once inactive so Cmd+Tab never ping-pongs in an infinite loop.
 */
#import <Cocoa/Cocoa.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void emitAction(NSString *action) {
  if (!action) return;
  printf("{\"action\":\"%s\"}\n", [action UTF8String]);
  fflush(stdout);
}

static NSImage *renderSquircleDockIcon(NSImage *source) {
  if (!source) return nil;
  const CGFloat canvas = 256.0;
  const CGFloat pad = 22.0;
  const CGFloat radius = 48.0;
  return [NSImage imageWithSize:NSMakeSize(canvas, canvas)
                        flipped:NO
                 drawingHandler:^BOOL(NSRect dstRect) {
                   (void)dstRect;
                   NSRect card = NSMakeRect(pad, pad, canvas - pad * 2.0, canvas - pad * 2.0);
                   NSBezierPath *clip = [NSBezierPath bezierPathWithRoundedRect:card xRadius:radius yRadius:radius];
                   [[NSColor colorWithCalibratedRed:0.98 green:0.98 blue:0.99 alpha:1.0] setFill];
                   [clip fill];
                   [NSGraphicsContext saveGraphicsState];
                   [clip addClip];
                   [source drawInRect:card
                             fromRect:NSZeroRect
                            operation:NSCompositingOperationSourceOver
                             fraction:1.0];
                   [NSGraphicsContext restoreGraphicsState];
                   return YES;
                 }];
}

@interface HelmDockDelegate : NSObject <NSApplicationDelegate>
@property (nonatomic, copy) NSString *appName;
@property (nonatomic, copy) NSString *initialIconPath;
@property (nonatomic, copy) NSString *initialBadge;
@property (nonatomic, assign) pid_t parentPid;
@property (nonatomic, assign) BOOL poppedOut;
@property (nonatomic, assign) BOOL readyForClicks;
@property (nonatomic, assign) NSTimeInterval lastFocusTime;
@end

@implementation HelmDockDelegate

- (void)applyIconPath:(NSString *)path {
  if (path.length == 0) return;
  NSImage *raw = [[NSImage alloc] initWithContentsOfFile:path];
  if (!raw || !raw.isValid) return;
  NSImage *styled = renderSquircleDockIcon(raw);
  if (styled) {
    [NSApp setApplicationIconImage:styled];
    [[NSApp dockTile] display];
  }
}

- (void)applyBadge:(NSString *)badge {
  [[NSApp dockTile] setBadgeLabel:(badge.length > 0 ? badge : nil)];
  [[NSApp dockTile] display];
}

- (void)yieldActivationToHelm {
  if (self.parentPid <= 0) return;
  NSRunningApplication *helm = [NSRunningApplication runningApplicationWithProcessIdentifier:self.parentPid];
  if (!helm) return;
  if (@available(macOS 14.0, *)) {
    [NSApp yieldActivationToApplication:helm];
  }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  [helm activateWithOptions:NSApplicationActivateIgnoringOtherApps];
#pragma clang diagnostic pop
}

- (void)triggerFocus {
  NSTimeInterval now = [[NSDate date] timeIntervalSince1970];
  if (now - self.lastFocusTime < 0.2) return;
  self.lastFocusTime = now;
  emitAction(@"focus");
  [self yieldActivationToHelm];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
  if (self.initialIconPath.length > 0) [self applyIconPath:self.initialIconPath];
  if (self.initialBadge.length > 0) [self applyBadge:self.initialBadge];

  // Start hidden so freshly spawned Dock icons stay in the bottom Dock without entering Cmd+Tab slot #2.
  [NSApp hide:nil];

  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.35 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    self.readyForClicks = YES;
  });

  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    char buf[16384];
    while (fgets(buf, sizeof(buf), stdin) != NULL) {
      size_t len = strlen(buf);
      while (len > 0 && (buf[len - 1] == '\n' || buf[len - 1] == '\r')) len--;
      if (len == 0) continue;
      NSData *data = [NSData dataWithBytes:buf length:len];
      NSError *err = nil;
      id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:&err];
      if (err || ![obj isKindOfClass:[NSDictionary class]]) continue;
      NSDictionary *cmd = (NSDictionary *)obj;
      dispatch_async(dispatch_get_main_queue(), ^{
        id quitVal = cmd[@"quit"];
        if ([quitVal isKindOfClass:[NSNumber class]] && [quitVal boolValue]) {
          [NSApp terminate:nil];
          return;
        }
        id nameVal = cmd[@"name"];
        if ([nameVal isKindOfClass:[NSString class]] && [(NSString *)nameVal length] > 0) {
          self.appName = (NSString *)nameVal;
        }
        id popVal = cmd[@"poppedOut"];
        if ([popVal isKindOfClass:[NSNumber class]]) {
          self.poppedOut = [popVal boolValue];
        }
        id badgeVal = cmd[@"badge"];
        if ([badgeVal isKindOfClass:[NSString class]]) {
          [self applyBadge:(NSString *)badgeVal];
        } else if (badgeVal == [NSNull null]) {
          [self applyBadge:@""];
        }
        id iconVal = cmd[@"icon"];
        if ([iconVal isKindOfClass:[NSString class]]) {
          [self applyIconPath:(NSString *)iconVal];
        }
      });
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      [NSApp terminate:nil];
    });
  });
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
  (void)sender;
  (void)flag;
  [self triggerFocus];
  return NO;
}

- (void)applicationDidBecomeActive:(NSNotification *)notification {
  (void)notification;
  if (self.readyForClicks) [self triggerFocus];
}

- (void)applicationDidResignActive:(NSNotification *)notification {
  (void)notification;
  // Once Helm (or another app) takes foreground focus, hide this shim after a brief beat so
  // macOS moves it to the back of Cmd+Tab MRU without disturbing the active transition.
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.08 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
    if (![NSApp isActive] && ![NSApp isHidden]) {
      [NSApp hide:nil];
    }
  });
}

- (NSMenu *)applicationDockMenu:(NSApplication *)sender {
  (void)sender;
  NSMenu *menu = [[NSMenu alloc] initWithTitle:@""];
  NSString *label = self.appName.length > 0 ? self.appName : @"Web App";

  NSMenuItem *openItem = [[NSMenuItem alloc] initWithTitle:[NSString stringWithFormat:@"Open %@ in Helm", label]
                                                    action:@selector(menuOpen:)
                                             keyEquivalent:@""];
  openItem.target = self;
  [menu addItem:openItem];

  NSMenuItem *popItem = [[NSMenuItem alloc] initWithTitle:(self.poppedOut ? @"Dock back into Helm" : @"Pop out into window")
                                                   action:@selector(menuTogglePopout:)
                                            keyEquivalent:@""];
  popItem.target = self;
  [menu addItem:popItem];

  NSMenuItem *reloadItem = [[NSMenuItem alloc] initWithTitle:@"Reload"
                                                      action:@selector(menuReload:)
                                               keyEquivalent:@""];
  reloadItem.target = self;
  [menu addItem:reloadItem];

  [menu addItem:[NSMenuItem separatorItem]];

  NSMenuItem *hideItem = [[NSMenuItem alloc] initWithTitle:@"Hide from Dock"
                                                    action:@selector(menuHideFromDock:)
                                             keyEquivalent:@""];
  hideItem.target = self;
  [menu addItem:hideItem];

  return menu;
}

- (void)menuOpen:(id)sender { (void)sender; emitAction(@"focus"); [self yieldActivationToHelm]; }
- (void)menuTogglePopout:(id)sender { (void)sender; emitAction(self.poppedOut ? @"dock" : @"popout"); [self yieldActivationToHelm]; }
- (void)menuReload:(id)sender { (void)sender; emitAction(@"reload"); }
- (void)menuHideFromDock:(id)sender { (void)sender; emitAction(@"disable"); }

@end

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    HelmDockDelegate *delegate = [[HelmDockDelegate alloc] init];
    delegate.appName = @"Web App";

    for (int i = 1; i < argc; i++) {
      if (strcmp(argv[i], "--name") == 0 && i + 1 < argc) {
        delegate.appName = [NSString stringWithUTF8String:argv[++i]];
      } else if (strcmp(argv[i], "--icon") == 0 && i + 1 < argc) {
        delegate.initialIconPath = [NSString stringWithUTF8String:argv[++i]];
      } else if (strcmp(argv[i], "--badge") == 0 && i + 1 < argc) {
        delegate.initialBadge = [NSString stringWithUTF8String:argv[++i]];
      } else if (strcmp(argv[i], "--parent-pid") == 0 && i + 1 < argc) {
        delegate.parentPid = (pid_t)atoi(argv[++i]);
      } else if (strcmp(argv[i], "--popped-out") == 0 && i + 1 < argc) {
        delegate.poppedOut = strcmp(argv[++i], "1") == 0;
      }
    }

    app.delegate = delegate;
    [app run];
  }
  return 0;
}
