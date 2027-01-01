// Helm's notifications. macOS keeps them and says which was clicked, also after Helm was opened again. Rules: src/notices.blood.
#import "Helm.h"
#import <UserNotifications/UserNotifications.h>

@interface HelmNotices : NSObject <UNUserNotificationCenterDelegate>
@end
@implementation HelmNotices
/// Also while a window of Helm's is in front.
- (void)userNotificationCenter:(UNUserNotificationCenter *)center willPresentNotification:(UNNotification *)notice withCompletionHandler:(void (^)(UNNotificationPresentationOptions))done {
    (void)center; (void)notice;
    done(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound);
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response withCompletionHandler:(void (^)(void))done {
    (void)center;
    NSString *at = response.notification.request.content.userInfo[@"at"];
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier] && [at isKindOfClass:NSString.class]) HelmPost(@"notices", @"clicked", at);
    done();
}
@end

/// Before the app has started, or the click that started it is lost.
void HelmNoticesStart(void) {
    static HelmNotices *delegate;
    delegate = [HelmNotices new];
    UNUserNotificationCenter.currentNotificationCenter.delegate = delegate;
}

/// `{id, body, at, unless_front}`. A newer one with the same id takes the place of the older. Not shown while the app
/// `unless_front` (a bundle id) is in front. The first one makes macOS ask whether it may.
void helm_notices_show(const uint8_t *json, size_t length) { @autoreleasepool {
    NSDictionary *notice = HelmJSON(json, length);
    if (![notice isKindOfClass:NSDictionary.class]) return;
    HelmMain(^{
        NSString *front = notice[@"unless_front"];
        if (front.length && [NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier isEqualToString:front]) return;
        UNMutableNotificationContent *content = [UNMutableNotificationContent new];
        content.title = @"Helm";
        content.body = notice[@"body"];
        content.sound = UNNotificationSound.defaultSound;
        NSData *at = [NSJSONSerialization dataWithJSONObject:notice[@"at"] options:0 error:nil];
        content.userInfo = @{@"at": [[NSString alloc] initWithData:at encoding:NSUTF8StringEncoding]};
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:notice[@"id"] content:content trigger:nil];
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound completionHandler:^(BOOL granted, NSError *error) {
            (void)error;
            if (granted) [center addNotificationRequest:request withCompletionHandler:nil];
        }];
    });
}}

void helm_notices_drop(const uint8_t *text, size_t length) { @autoreleasepool {
    [UNUserNotificationCenter.currentNotificationCenter removeDeliveredNotificationsWithIdentifiers:@[HelmText(text, length)]];
}}
