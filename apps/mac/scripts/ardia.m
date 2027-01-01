// A pretended Ardia for try.ts: an app that shows nothing and writes down what it is opened with, one address a line, in
// `opened` beside itself. An empty line: it was only brought up. It has an id of its own and takes no links from macOS.
#import <AppKit/AppKit.h>

static void note(NSString *text) {
    NSString *file = [NSBundle.mainBundle.bundlePath.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"opened"];
    if (![NSFileManager.defaultManager fileExistsAtPath:file]) [NSFileManager.defaultManager createFileAtPath:file contents:nil attributes:nil];
    NSFileHandle *end = [NSFileHandle fileHandleForWritingAtPath:file];
    [end seekToEndOfFile];
    [end writeData:[[text stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding]];
}
@interface Ardia : NSObject <NSApplicationDelegate>
@end
@implementation Ardia
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls { (void)app; for (NSURL *url in urls) note(url.absoluteString); }
- (void)applicationDidFinishLaunching:(NSNotification *)what { if ([what.userInfo[NSApplicationLaunchIsDefaultLaunchKey] boolValue]) note(@""); }
- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible { (void)app; (void)visible; note(@""); return NO; }
@end
int main(void) { @autoreleasepool {
    static Ardia *delegate;
    NSApplication.sharedApplication.delegate = delegate = [Ardia new];
    [NSApp run];
} return 0; }
