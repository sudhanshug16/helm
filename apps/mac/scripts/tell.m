// Tells a running test build something, as if AppKit had: tell <path of the .app> <module> <kind> [data].
// `tell "build/Helm Test.app" quit menu quit` presses Quit Helm. Names are those of README.md. The released app doesn't listen.
#import <Foundation/Foundation.h>
#include <limits.h>
#include <stdlib.h>
int main(int count, char **args) { @autoreleasepool {
    char app[PATH_MAX];
    if (count < 4 || !realpath(args[1], app)) return 2;
    NSString *text = [NSString stringWithFormat:@"%s\n%s\n%s\n%s", app, args[2], args[3], count > 4 ? args[4] : ""];
    [NSDistributedNotificationCenter.defaultCenter postNotificationName:@"dev.helm.mac.test.tell" object:text userInfo:nil deliverImmediately:YES];
} return 0; }
