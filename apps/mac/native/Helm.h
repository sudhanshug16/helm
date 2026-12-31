// What the Objective-C files share. Blood sees only the C functions named helm_*; see apps/mac/README.md.
//
// Threads: AppKit has the main thread. Blood's core runs on a thread of its own and calls helm_* from there, so every
// function that touches AppKit goes through HelmMain. Nothing here keeps state the core should know about.
#import <AppKit/AppKit.h>
#include <stddef.h>
#include <stdint.h>

/// Tells the core something: `to` is the module, `kind` what happened, `data` plain text or JSON, as the kind says.
void HelmPost(NSString *to, NSString *kind, NSString *data);
void HelmPostJSON(NSString *to, NSString *kind, id json);

/// Text the core lent for this one call.
NSString *HelmText(const uint8_t *bytes, size_t length);
id HelmJSON(const uint8_t *bytes, size_t length);
/// Copies an answer into the core's buffer and says how long it is. Longer than `room` means: ask again with more.
int64_t HelmGive(NSString *text, uint8_t *out, size_t room);

/// Runs on the main thread, soon. Also while a menu is open or a dialog is up.
void HelmMain(dispatch_block_t work);
/// Runs on the main thread and waits. For short questions only.
void HelmMainSync(dispatch_block_t work);

/// Called on the main thread before the app starts to run, once per file that needs it.
void HelmTrayStart(void);
void HelmNoticesStart(void);
void HelmPowerStart(void);
