// Between the two files of the clips module: Clips.m shows, ClipCapture.m records.
#import "Helm.h"
@class AVCaptureSession;

/// The camera of the clip under way, for the bubble. From the core's thread.
AVCaptureSession *HelmClipSession(void);
/// The screen with the pointer without its menu bar and Dock, measured from the top left corner of the first screen. Main thread.
CGRect HelmPointerArea(void);
/// A test build that was started with HELM_CLIPS_PRETEND records pictures it makes itself. Never the released app.
BOOL HelmClipsPretend(void);
