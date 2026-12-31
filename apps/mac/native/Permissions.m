// What macOS lets Helm use. Reading never makes macOS ask; only helm_permissions_ask does. Rules: src/permissions.blood.
#import "Helm.h"
#import <ApplicationServices/ApplicationServices.h>
#import <AVFoundation/AVFoundation.h>
#import <UserNotifications/UserNotifications.h>

static AVMediaType type(NSString *kind) { return [kind isEqualToString:@"camera"] ? AVMediaTypeVideo : AVMediaTypeAudio; }

int32_t helm_permissions_media(const uint8_t *kind, size_t length) { @autoreleasepool { return (int32_t)[AVCaptureDevice authorizationStatusForMediaType:type(HelmText(kind, length))]; } }
int32_t helm_permissions_screen(void) { return CGPreflightScreenCaptureAccess(); }
int32_t helm_permissions_accessibility(void) { return AXIsProcessTrusted(); }

int32_t helm_permissions_notifications(void) { @autoreleasepool {
    __block int32_t found = 4;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        switch (settings.authorizationStatus) {
            case UNAuthorizationStatusNotDetermined: found = 0; break;
            case UNAuthorizationStatusDenied: found = 2; break;
            default: found = 3;
        }
        dispatch_semaphore_signal(done);
    }];
    // An answer that comes later than this is dropped: the block still has its own copy.
    return dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) ? 4 : found;
}}

void helm_permissions_ask(const uint8_t *text, size_t length) { @autoreleasepool {
    NSString *kind = HelmText(text, length);
    if ([kind isEqualToString:@"microphone"] || [kind isEqualToString:@"camera"]) {
        [AVCaptureDevice requestAccessForMediaType:type(kind) completionHandler:^(BOOL granted) { (void)granted; HelmPost(@"permissions", @"asked", kind); }];
        return;
    }
    // Neither of these waits for the person.
    HelmMain(^{
        if ([kind isEqualToString:@"screen"]) CGRequestScreenCaptureAccess();
        else AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{(__bridge id)kAXTrustedCheckOptionPrompt: @YES});
        HelmPost(@"permissions", @"asked", kind);
    });
}}

int32_t helm_permissions_open(const uint8_t *url, size_t length) { @autoreleasepool {
    NSURL *place = [NSURL URLWithString:HelmText(url, length)];
    return place && [NSWorkspace.sharedWorkspace openURL:place];
}}
