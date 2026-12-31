// Sleep and waking, from IOKit: macOS waits for an answer before it sleeps, and the main thread goes on meanwhile.
// Rules: src/power.blood.
#import "Helm.h"
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <IOKit/IOMessage.h>

static io_connect_t root;
/// The sleep macOS waits with. Only the main thread uses it.
static long waiting;

static void allow(void) {
    if (!waiting) return;
    IOAllowPowerChange(root, waiting);
    waiting = 0;
}
static void heard(void *context, io_service_t service, natural_t message, void *about) {
    (void)context; (void)service;
    // May it sleep, as after a while without use? Helm never says no.
    if (message == kIOMessageCanSystemSleep) IOAllowPowerChange(root, (long)about);
    else if (message == kIOMessageSystemWillSleep) {
        waiting = (long)about;
        HelmPost(@"power", @"sleep", @"");
        long this = waiting;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ HelmMain(^{ if (waiting == this) allow(); }); });
    } else if (message == kIOMessageSystemHasPoweredOn) HelmPost(@"power", @"wake", @"");
}

void HelmPowerStart(void) {
    static IONotificationPortRef port;
    static io_object_t notifier;
    root = IORegisterForSystemPower(NULL, &port, heard, &notifier);
    // All modes: also while a menu is open.
    if (root) CFRunLoopAddSource(CFRunLoopGetMain(), IONotificationPortGetRunLoopSource(port), kCFRunLoopCommonModes);
}

void helm_power_told(void) { HelmMain(^{ allow(); }); }
