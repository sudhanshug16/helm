// What the report module (src/report.blood) needs from macOS: facts about this program, its own error output in a file, and
// one request over Apple's networking.
#import "Helm.h"
#import <fcntl.h>
#import <mach/mach.h>
#import <sys/utsname.h>
#import <unistd.h>

/// From now on, what this program prints as an error goes to `path`, emptied first. A trap in Blood says there where it was,
/// and then the program is gone.
void helm_report_watch(const uint8_t *path, size_t length) { @autoreleasepool {
    int file = open(HelmText(path, length).fileSystemRepresentation, O_CREAT | O_TRUNC | O_WRONLY | O_APPEND | O_CLOEXEC, 0600);
    if (file < 0) return;
    dup2(file, STDERR_FILENO);
    close(file);
}}

/// `{pid, bytes, kernel, system}`. `bytes` is what Activity Monitor calls Memory.
int64_t helm_report_facts(uint8_t *out, size_t room) { @autoreleasepool {
    task_vm_info_data_t info = {0};
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count);
    struct utsname name = {0};
    uname(&name);
    NSOperatingSystemVersion system = NSProcessInfo.processInfo.operatingSystemVersion;
    NSDictionary *facts = @{@"pid": @(getpid()), @"bytes": @(info.phys_footprint), @"kernel": @(name.release),
        @"system": [NSString stringWithFormat:@"%ld.%ld.%ld", (long)system.majorVersion, (long)system.minorVersion, (long)system.patchVersion]};
    NSData *json = [NSJSONSerialization dataWithJSONObject:facts options:0 error:nil];
    return HelmGive([[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding], out, room);
}}

/// Sends `body` and waits, ten seconds at most. The status of the answer, or 0 when there was none.
int32_t helm_report_send(const uint8_t *url, size_t url_length, const uint8_t *auth, size_t auth_length, const uint8_t *body, size_t body_length) { @autoreleasepool {
    NSURL *place = [NSURL URLWithString:HelmText(url, url_length)];
    if (!place) return 0;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:place cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:10];
    request.HTTPMethod = @"POST";
    [request setValue:@"application/x-sentry-envelope" forHTTPHeaderField:@"Content-Type"];
    [request setValue:HelmText(auth, auth_length) forHTTPHeaderField:@"X-Sentry-Auth"];
    request.HTTPBody = [NSData dataWithBytes:body length:body_length];
    NSURLSession *session = [NSURLSession sessionWithConfiguration:NSURLSessionConfiguration.ephemeralSessionConfiguration];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block int32_t status = 0;
    [[session dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        (void)data;
        if (!error && [response isKindOfClass:NSHTTPURLResponse.class]) status = (int32_t)((NSHTTPURLResponse *)response).statusCode;
        dispatch_semaphore_signal(done);
    }] resume];
    dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
    [session finishTasksAndInvalidate];
    return status;
}}
