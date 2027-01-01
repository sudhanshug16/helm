// Which addresses macOS gives to Helm, and the one folder a page may open. Rules: src/links.blood.
#import "Helm.h"

/// `helm://` belongs to this copy, also when another one took it.
void helm_links_register(void) { @autoreleasepool {
    NSURL *now = [NSWorkspace.sharedWorkspace URLForApplicationToOpenURL:[NSURL URLWithString:@"helm://chat"]];
    if ([now.URLByStandardizingPath isEqual:NSBundle.mainBundle.bundleURL.URLByStandardizingPath]) return;
    [NSWorkspace.sharedWorkspace setDefaultApplicationAtURL:NSBundle.mainBundle.bundleURL toOpenURLsWithScheme:@"helm" completionHandler:^(NSError *error) {
        if (error) HelmPost(@"links", @"refused", error.localizedDescription);
    }];
}}

/// 0 when it can't be opened. Only for a folder.
int32_t helm_links_folder(const uint8_t *path, size_t length) { @autoreleasepool {
    return [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:HelmText(path, length) isDirectory:YES]];
}}
