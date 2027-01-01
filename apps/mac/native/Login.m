// Open at Login.
#import "Helm.h"
#import <ServiceManagement/ServiceManagement.h>

/// 1: on, 0: off, 2: on, but the person has to allow it in System Settings.
int32_t helm_login_get(void) {
    switch (SMAppService.mainAppService.status) {
        case SMAppServiceStatusEnabled: return 1;
        case SMAppServiceStatusRequiresApproval: return 2;
        default: return 0;
    }
}

/// 0 when macOS refused.
int32_t helm_login_set(int32_t on) { @autoreleasepool {
    SMAppService *own = SMAppService.mainAppService;
    return on ? [own registerAndReturnError:nil] : [own unregisterAndReturnError:nil];
}}
