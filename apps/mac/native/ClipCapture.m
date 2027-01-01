// Records one clip: screen, camera, microphone and computer sound into an MP4 that reaches the disk every two seconds.
// What is recorded, and when it begins and ends, is decided in src/clips.blood. Its plan comes here as JSON.
//
// The writer gives the MP4 in pieces and this file adds them, instead of leaving the file to the writer: so the first piece
// that can't be written is noticed, and what is on the disk can be played after any crash.
#import "ClipCapture.h"
#import <AVFoundation/AVFoundation.h>
#import <CoreImage/CoreImage.h>
#import <CoreImage/CIFilterBuiltins.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <VideoToolbox/VideoToolbox.h>
#import <fcntl.h>
#import <unistd.h>

enum { RATE = 48000, KEPT = RATE * 10, LATE = RATE * 2 / 5 };
static const double PIECE = 2;

static double now(void) { return CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())); }

@interface HelmClip : NSObject <SCStreamDelegate, SCStreamOutput, AVCaptureVideoDataOutputSampleBufferDelegate, AVCaptureAudioDataOutputSampleBufferDelegate, AVAssetWriterDelegate>
@property (readonly) AVCaptureSession *session;
@end

@implementation HelmClip {
    /// Everything below belongs to this queue. The clock of the screen, the camera and the sound is the computer's own,
    /// which stands still while it sleeps.
    dispatch_queue_t desk;
    dispatch_source_t beat;
    NSDictionary *plan;
    NSString *name;
    id<NSObject> awake;

    SCStream *stream;
    CGRect area;
    CGWindowID window;
    AVCaptureDevice *camera;
    CVPixelBufferRef screen, face, shown;
    /// Drawn since the last picture went into the video.
    BOOL fresh, silent, opened, rolling, paused, over, torn, pretended;
    double began, away, pausedAt, last, lastTick, lastLook;
    float loudest;

    AVAssetWriter *writer;
    AVAssetWriterInput *pictures, *sounds;
    AVAssetWriterInputPixelBufferAdaptor *into;
    CIContext *painter;
    CIImage *disc, *mask, *ring;
    CGRect circle;
    int video, voice;
    uint64_t bytes;
    NSMutableData *said;
    /// What an MP4 begins with. It waits for the first piece: alone it would look like a recording.
    NSData *head;
    NSString *picture;

    /// Ten seconds of sound at most, by its time in the clip: left, right, and the microphone alone for the transcript.
    float *mix;
    int64_t drained, next[2];
}

- (instancetype)initWithPlan:(NSDictionary *)wanted {
    if (!(self = [super init])) return nil;
    plan = wanted;
    name = wanted[@"id"] ?: @"";
    desk = dispatch_queue_create("dev.helm.clip", dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INITIATED, 0));
    video = voice = -1;
    said = [NSMutableData new];
    pretended = HelmClipsPretend();
    // The display must not go dark while someone talks to the camera.
    awake = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityIdleDisplaySleepDisabled | NSActivityUserInitiated reason:@"Recording a clip"];
    return self;
}
- (void)dealloc {
    CVPixelBufferRelease(screen);
    CVPixelBufferRelease(face);
    CVPixelBufferRelease(shown);
    free(mix);
}

- (BOOL)wants:(NSString *)what { return [plan[what] boolValue]; }
- (BOOL)hasScreen { return [plan[@"source"] length] > 0; }
- (void)post:(NSString *)kind with:(NSDictionary *)more {
    NSMutableDictionary *event = [@{@"id": name} mutableCopy];
    [event addEntriesFromDictionary:more];
    HelmPostJSON(@"clips", kind, event);
}
- (void)broken:(NSString *)why { if (!over) [self post:@"broken" with:@{@"why": why ?: @""}]; }
- (void)gone { if (!over) [self post:@"gone" with:@{}]; }
- (void)tornBecause:(NSError *)error {
    if (torn) return;
    torn = YES;
    [self post:@"torn" with:@{@"why": error.localizedDescription ?: @""}];
}

#pragma mark - Opening

- (void)open { dispatch_async(desk, ^{
    if (self->pretended) { [self pretend]; return; }
    NSString *why = [self openDevices];
    if (why) { [self broken:why]; return; }
    if ([self hasScreen]) [self findSource:0];
}); }

/// The camera and the microphone. Gives what went wrong, or nothing.
- (NSString *)openDevices {
    BOOL cam = [self wants:@"camera"], mic = [self wants:@"mic"];
    if (!cam && !mic) return nil;
    AVCaptureSession *made = [AVCaptureSession new];
    for (int i = 0; i < 2; i++) {
        BOOL sees = i == 0;
        if (!(sees ? cam : mic)) continue;
        NSString *wanted = plan[sees ? @"cam" : @"micId"], *what = sees ? @"camera" : @"microphone";
        AVCaptureDevice *device = wanted.length ? [AVCaptureDevice deviceWithUniqueID:wanted] : [AVCaptureDevice defaultDeviceWithMediaType:sees ? AVMediaTypeVideo : AVMediaTypeAudio];
        if (!device) return [NSString stringWithFormat:@"No %@ was found.", what];
        NSError *error;
        AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:device error:&error];
        if (!input) return error.localizedDescription;
        if (![made canAddInput:input]) return [NSString stringWithFormat:@"The %@ can’t be used.", what];
        [made addInput:input];
        AVCaptureOutput *output;
        if (sees) {
            camera = device;
            AVCaptureSessionPreset size = [self hasScreen] ? AVCaptureSessionPreset640x480 : AVCaptureSessionPreset1280x720;
            if ([made canSetSessionPreset:size]) made.sessionPreset = size;
            AVCaptureVideoDataOutput *seen = [AVCaptureVideoDataOutput new];
            seen.videoSettings = @{(id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)};
            [seen setSampleBufferDelegate:self queue:desk];
            output = seen;
        } else {
            AVCaptureAudioDataOutput *heard = [AVCaptureAudioDataOutput new];
            heard.audioSettings = @{AVFormatIDKey: @(kAudioFormatLinearPCM), AVSampleRateKey: @(RATE), AVNumberOfChannelsKey: @1, AVLinearPCMBitDepthKey: @32,
                AVLinearPCMIsFloatKey: @YES, AVLinearPCMIsNonInterleaved: @NO, AVLinearPCMIsBigEndianKey: @NO};
            [heard setSampleBufferDelegate:self queue:desk];
            output = heard;
        }
        if (![made canAddOutput:output]) return [NSString stringWithFormat:@"The %@ can’t be used.", what];
        [made addOutput:output];
    }
    NSNotificationCenter *news = NSNotificationCenter.defaultCenter;
    [news addObserver:self selector:@selector(unplugged:) name:AVCaptureDeviceWasDisconnectedNotification object:nil];
    [news addObserver:self selector:@selector(failed:) name:AVCaptureSessionRuntimeErrorNotification object:made];
    _session = made;
    [made startRunning];
    return made.running ? nil : @"The camera or microphone did not start.";
}
/// With a screen in the clip the recording goes on without its camera or microphone.
- (void)unplugged:(NSNotification *)note { dispatch_async(desk, ^{ if (note.object == self->camera && ![self hasScreen]) [self gone]; }); }
- (void)failed:(NSNotification *)note { dispatch_async(desk, ^{
    if (!self->opened) [self broken:[note.userInfo[AVCaptureSessionErrorKey] localizedDescription]];
    else if (![self hasScreen]) [self gone];
}); }

- (void)findSource:(int)tries {
    // A click on the desktop is part of a screen, so its windows count too.
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:NO completionHandler:^(SCShareableContent *found, NSError *error) {
        dispatch_async(self->desk, ^{
            if (self->over) return;
            if (!found) { [self broken:error.localizedDescription]; return; }
            NSArray<NSString *> *parts = [self->plan[@"source"] componentsSeparatedByString:@":"];
            uint32_t number = (uint32_t)[parts.lastObject longLongValue];
            SCContentFilter *filter;
            if ([parts[0] isEqualToString:@"window"]) {
                for (SCWindow *each in found.windows) if (each.windowID == number) filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:each];
                self->window = number;
            } else {
                NSArray<SCRunningApplication *> *own = [found.applications filteredArrayUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(SCRunningApplication *app, NSDictionary *more) { (void)more; return app.processID == getpid(); }]];
                // The pill has only just appeared, and this app isn't on the list before that.
                if (!own.count && tries < 10) { dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 10), self->desk, ^{ [self findSource:tries + 1]; }); return; }
                for (SCDisplay *each in found.displays) if (each.displayID == number) {
                    filter = [[SCContentFilter alloc] initWithDisplay:each excludingApplications:own exceptingWindows:@[]];
                    self->area = CGDisplayBounds(number);
                }
            }
            if (!filter) { [self broken:@""]; return; }
            [self startStream:filter sound:[self wants:@"sound"]];
        });
    }];
}
- (void)startStream:(SCContentFilter *)filter sound:(BOOL)sound {
    SCStreamConfiguration *how = [SCStreamConfiguration new];
    how.width = [plan[@"w"] unsignedLongValue];
    how.height = [plan[@"h"] unsignedLongValue];
    how.minimumFrameInterval = CMTimeMake(1, 30);
    how.queueDepth = 6;
    how.showsCursor = YES;
    how.ignoreShadowsSingleWindow = YES;
    how.colorSpaceName = kCGColorSpaceSRGB;
    how.pixelFormat = [self wants:@"camera"] ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    if (how.pixelFormat != kCVPixelFormatType_32BGRA) how.colorMatrix = kCGDisplayStreamYCbCrMatrix_ITU_R_709_2;
    if (sound) {
        how.capturesAudio = YES;
        how.excludesCurrentProcessAudio = YES;
        how.sampleRate = RATE;
        how.channelCount = 2;
    }
    SCStream *made = [[SCStream alloc] initWithFilter:filter configuration:how delegate:self];
    [made addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:desk error:nil];
    if (sound) [made addStreamOutput:self type:SCStreamOutputTypeAudio sampleHandlerQueue:desk error:nil];
    stream = made;
    [made startCaptureWithCompletionHandler:^(NSError *error) {
        dispatch_async(self->desk, ^{
            if (self->over) { [made stopCaptureWithCompletionHandler:nil]; return; }
            if (!error) return;
            // macOS can refuse the sound alone.
            if (sound) { self->silent = YES; [self startStream:filter sound:NO]; } else [self broken:error.localizedDescription];
        });
    }];
}
- (void)stream:(SCStream *)ended didStopWithError:(NSError *)error { dispatch_async(desk, ^{
    // Also when the person ends the sharing in the menu bar.
    if (ended != self->stream || self->over) return;
    if (self->opened) [self gone]; else if (!self->silent && ![self wants:@"sound"]) [self broken:error.localizedDescription];
}); }

/// Once there is a picture of everything, counting down can begin.
- (void)look {
    if (opened || over || ([self hasScreen] && !screen) || ([self wants:@"camera"] && !face)) return;
    opened = YES;
    size_t w = [plan[@"w"] unsignedLongValue], h = [plan[@"h"] unsignedLongValue];
    if (![self hasScreen]) { w = CVPixelBufferGetWidth(face) / 2 * 2; h = CVPixelBufferGetHeight(face) / 2 * 2; }
    CGRect place = area;
    // `mainScreen` and the pointer are AppKit's, and it is only for where the bubble goes.
    HelmMain(^{
        CGRect found = CGRectIsEmpty(place) ? HelmPointerArea() : place;
        [self post:@"opened" with:@{@"w": @(w), @"h": @(h), @"silent": @(self->silent),
            @"area": @{@"x": @((int64_t)found.origin.x), @"y": @((int64_t)found.origin.y), @"w": @((uint64_t)found.size.width), @"h": @((uint64_t)found.size.height)}}];
    });
}

#pragma mark - What comes in

- (void)keep:(CVPixelBufferRef)image in:(CVPixelBufferRef *)place { CVPixelBufferRetain(image); CVPixelBufferRelease(*place); *place = image; }

- (void)stream:(SCStream *)from didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (over || from != stream) return;
    double at = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample));
    if (type == SCStreamOutputTypeAudio) { [self hear:sample at:at as:1]; return; }
    CVPixelBufferRef image = CMSampleBufferGetImageBuffer(sample);
    NSArray *facts = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    if (!image || [[facts.firstObject objectForKey:SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete) return;
    [self keep:image in:&screen];
    fresh = YES;
    [self look];
    if (![self wants:@"camera"]) [self write:screen at:at];
}
- (void)captureOutput:(AVCaptureOutput *)output didOutputSampleBuffer:(CMSampleBufferRef)sample fromConnection:(AVCaptureConnection *)connection {
    (void)connection;
    if (over) return;
    double at = CMTimeGetSeconds(CMSyncConvertTime(CMSampleBufferGetPresentationTimeStamp(sample), _session.synchronizationClock ?: CMClockGetHostTimeClock(), CMClockGetHostTimeClock()));
    if ([output isKindOfClass:AVCaptureAudioDataOutput.class]) { [self hear:sample at:at as:0]; return; }
    CVPixelBufferRef image = CMSampleBufferGetImageBuffer(sample);
    if (!image) return;
    [self keep:image in:&face];
    fresh = YES;
    [self look];
    if (![self hasScreen]) [self write:face at:at];
}

/// `who`: 0 the microphone, 1 the computer.
- (void)hear:(CMSampleBufferRef)sample at:(double)at as:(int)who {
    if (!rolling || paused) return;
    struct { AudioBufferList list; AudioBuffer second; } room;
    CMBlockBufferRef block = NULL;
    if (CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, NULL, &room.list, sizeof room, NULL, NULL, 0, &block)) return;
    AudioBuffer *first = room.list.mBuffers;
    BOOL two = room.list.mNumberBuffers > 1;
    int step = two ? 1 : (int)MAX(first->mNumberChannels, 1u);
    const float *left = first->mData, *right = two ? first[1].mData : left + (step > 1);
    [self add:left and:right step:step count:CMSampleBufferGetNumSamples(sample) at:at as:who];
    CFRelease(block);
}
- (void)add:(const float *)left and:(const float *)right step:(int)step count:(int64_t)count at:(double)at as:(int)who {
    if (!mix) return;
    int64_t from = llround((at - began - away) * RATE);
    // Times shake a little from one buffer to the next. Only a real gap moves it, or there would be clicks.
    if (llabs(from - next[who]) < RATE / 20) from = next[who];
    next[who] = from + count;
    float sum = 0;
    for (int64_t i = 0; i < count; i++) {
        float l = left[i * step], r = right[i * step];
        sum += l * l;
        int64_t place = from + i;
        if (place < drained || place >= drained + KEPT) continue;
        float *to = mix + place % KEPT * 3;
        to[0] += l;
        to[1] += r;
        if (who == 0) to[2] += l;
    }
    if (who == 0 && count) loudest = MAX(loudest, MIN(1, sqrtf(sum / count) * 4.2f));
}

#pragma mark - Writing

- (void)roll:(NSDictionary *)how { dispatch_async(desk, ^{
    if (self->over || self->rolling) return;
    [self begin:how];
}); }
- (void)begin:(NSDictionary *)how {
    int w = [how[@"w"] intValue], h = [how[@"h"] intValue];
    BOOL both = [self hasScreen] && [self wants:@"camera"];
    video = open([how[@"video"] fileSystemRepresentation], O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    if (video < 0) { [self tornBecause:[NSError errorWithDomain:NSPOSIXErrorDomain code:errno userInfo:nil]]; return; }
    if ([how[@"sound"] length]) {
        voice = open([how[@"sound"] fileSystemRepresentation], O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
        // The header. src/clip_files.blood fills it in when all of it is there.
        [said setLength:44];
    }
    picture = how[@"picture"];

    writer = [[AVAssetWriter alloc] initWithContentType:UTTypeMPEG4Movie];
    writer.outputFileTypeProfile = AVFileTypeProfileMPEG4AppleHLS;
    writer.preferredOutputSegmentInterval = CMTimeMakeWithSeconds(PIECE, 600);
    writer.initialSegmentStartTime = kCMTimeZero;
    writer.delegate = self;
    pictures = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo outputSettings:@{
        AVVideoCodecKey: AVVideoCodecTypeH264, AVVideoWidthKey: @(w), AVVideoHeightKey: @(h),
        AVVideoColorPropertiesKey: @{AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2, AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2, AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2},
        AVVideoCompressionPropertiesKey: @{
            // The first is only what the encoder aims for: a screen full of moving text goes far over it. The second is a limit.
            AVVideoAverageBitRateKey: how[@"rate"], (id)kVTCompressionPropertyKey_DataRateLimits: @[@([how[@"most"] doubleValue] / 8 * PIECE), @(PIECE)],
            AVVideoMaxKeyFrameIntervalDurationKey: @(PIECE),
            AVVideoExpectedSourceFrameRateKey: @30, AVVideoAllowFrameReorderingKey: @NO, AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
        },
    }];
    pictures.expectsMediaDataInRealTime = YES;
    into = [AVAssetWriterInputPixelBufferAdaptor assetWriterInputPixelBufferAdaptorWithAssetWriterInput:pictures sourcePixelBufferAttributes:both
        ? @{(id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA), (id)kCVPixelBufferWidthKey: @(w), (id)kCVPixelBufferHeightKey: @(h), (id)kCVPixelBufferIOSurfacePropertiesKey: @{}} : nil];
    [writer addInput:pictures];
    if ([self wants:@"mic"] || ([self wants:@"sound"] && !silent)) {
        sounds = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeAudio outputSettings:@{AVFormatIDKey: @(kAudioFormatMPEG4AAC), AVSampleRateKey: @(RATE), AVNumberOfChannelsKey: @2, AVEncoderBitRateKey: @128000}];
        sounds.expectsMediaDataInRealTime = YES;
        [writer addInput:sounds];
        mix = calloc(KEPT * 3, sizeof(float));
    }
    if (both) [self paint:how[@"circle"] height:h];
    if (![writer startWriting]) { [self tornBecause:writer.error]; return; }
    [writer startSessionAtSourceTime:kCMTimeZero];
    began = now();
    last = -1;
    rolling = YES;
    [self show:0];

    beat = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, desk);
    dispatch_source_set_timer(beat, DISPATCH_TIME_NOW, NSEC_PER_SEC / 30, NSEC_PER_MSEC);
    __weak HelmClip *weak = self;
    dispatch_source_set_event_handler(beat, ^{ [weak tick]; });
    dispatch_resume(beat);
}

/// The time in the clip.
- (double)time { return (paused ? pausedAt : now()) - began - away; }

- (void)tick {
    if (over || !rolling) return;
    double t = [self time];
    if (!paused) {
        // A screen where nothing moves sends no pictures, but the video goes on.
        if (([self hasScreen] && [self wants:@"camera"] && fresh) || t - last > 0.5) [self show:t];
        [self drain:(int64_t)(t * RATE) - LATE];
    }
    if (t - lastTick >= 0.15 && !paused) {
        lastTick = t;
        [self post:@"tick" with:@{@"ms": @((uint64_t)(t * 1000)), @"level": @((int)lroundf(loudest * 100))}];
        loudest = 0;
    }
    // A window that was closed just stops sending pictures.
    if (window && now() - lastLook > 1) {
        lastLook = now();
        NSArray *there = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, window));
        if (!there.count) [self gone];
    }
}

/// Puts what is there now into the video.
- (void)show:(double)t {
    if ([self hasScreen] && [self wants:@"camera"]) {
        CVPixelBufferRef made = [self together];
        if (made) { [self append:made at:t]; CVPixelBufferRelease(made); }
    } else [self append:[self hasScreen] ? screen : face at:t];
}
- (void)write:(CVPixelBufferRef)image at:(double)host {
    if (rolling && !paused && host - began - away > 0) [self append:image at:MIN(host - began - away, [self time])];
}
- (void)append:(CVPixelBufferRef)image at:(double)t {
    if (torn || !image || t < 0 || t < last + 0.008 || !pictures.readyForMoreMediaData) return;
    if ([into appendPixelBuffer:image withPresentationTime:CMTimeMakeWithSeconds(t, 90000)]) { last = t; fresh = NO; [self keep:image in:&shown]; }
    else [self tornBecause:writer.error];
}

/// Hands on the sound up to there, which is a little behind: what the microphone sends is late.
- (void)drain:(int64_t)to {
    int64_t count = (to - drained) / 3 * 3;
    if (!sounds || torn || count < RATE / 10 || !sounds.readyForMoreMediaData) return;
    count = MIN(count, KEPT);
    NSMutableData *stereo = [NSMutableData dataWithLength:(NSUInteger)count * 8];
    float *out = stereo.mutableBytes;
    for (int64_t i = 0; i < count; i++) {
        float *from = mix + (drained + i) % KEPT * 3;
        out[i * 2] = MAX(-1, MIN(1, from[0]));
        out[i * 2 + 1] = MAX(-1, MIN(1, from[1]));
    }
    // 16 000 a second is what the transcript wants: a third.
    if (voice >= 0) for (int64_t i = 0; i < count; i += 3) {
        float sum = 0;
        for (int k = 0; k < 3; k++) sum += mix[(drained + i + k) % KEPT * 3 + 2];
        int16_t one = (int16_t)lroundf(MAX(-1, MIN(1, sum / 3)) * 32767);
        [said appendBytes:&one length:2];
    }
    for (int64_t i = 0; i < count; i++) memset(mix + (drained + i) % KEPT * 3, 0, 3 * sizeof(float));

    AudioStreamBasicDescription form = {.mSampleRate = RATE, .mFormatID = kAudioFormatLinearPCM, .mFormatFlags = kAudioFormatFlagsNativeFloatPacked,
        .mBytesPerPacket = 8, .mFramesPerPacket = 1, .mBytesPerFrame = 8, .mChannelsPerFrame = 2, .mBitsPerChannel = 32};
    CMFormatDescriptionRef described = NULL;
    CMBlockBufferRef block = NULL;
    CMSampleBufferRef sample = NULL;
    CMAudioFormatDescriptionCreate(NULL, &form, 0, NULL, 0, NULL, NULL, &described);
    CMBlockBufferCreateWithMemoryBlock(NULL, NULL, stereo.length, NULL, NULL, 0, stereo.length, kCMBlockBufferAssureMemoryNowFlag, &block);
    if (block) CMBlockBufferReplaceDataBytes(stereo.bytes, block, 0, stereo.length);
    if (block && described) CMAudioSampleBufferCreateReadyWithPacketDescriptions(NULL, block, described, count, CMTimeMake(drained, RATE), NULL, &sample);
    if (sample && ![sounds appendSampleBuffer:sample]) [self tornBecause:writer.error];
    if (sample) CFRelease(sample);
    if (block) CFRelease(block);
    if (described) CFRelease(described);
    drained += count;
}

- (void)assetWriter:(AVAssetWriter *)from didOutputSegmentData:(NSData *)data segmentType:(AVAssetSegmentType)type {
    (void)from;
    dispatch_async(desk, ^{
        if (type == AVAssetSegmentTypeInitialization) { self->head = data; return; }
        NSMutableData *whole = [NSMutableData dataWithData:self->head ?: NSData.data];
        [whole appendData:data];
        self->head = nil;
        [self put:whole];
    });
}
/// All of it or nothing: with a piece cut off in the middle at its end, macOS can neither remake nor trim an MP4.
- (BOOL)put:(NSData *)data to:(int)file {
    off_t from = lseek(file, 0, SEEK_CUR);
    for (size_t at = 0; at < data.length;) {
        ssize_t n = write(file, (const char *)data.bytes + at, data.length - at);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            [self tornBecause:[NSError errorWithDomain:NSPOSIXErrorDomain code:errno userInfo:nil]];
            if (from >= 0) ftruncate(file, from);
            return NO;
        }
        at += (size_t)n;
    }
    return YES;
}
/// Nothing is added after a piece that failed.
- (void)put:(NSData *)piece {
    if (torn || video < 0 || !(piece ? [self put:piece to:video] : YES)) return;
    bytes += piece.length;
    if (voice >= 0 && said.length && [self put:said to:voice]) [said setLength:0];
    if (picture && shown) [self savePicture];
    if (!over) [self post:@"piece" with:@{@"ms": @((uint64_t)(self.time * 1000)), @"bytes": @(bytes)}];
}

- (void)pause:(BOOL)on { dispatch_async(desk, ^{
    if (!self->rolling || self->over || self->paused == on) return;
    if (on) {
        double t = [self time];
        [self show:t];
        [self drain:(int64_t)(t * RATE)];
        self->pausedAt = now();
    } else self->away += now() - self->pausedAt;
    self->paused = on;
}); }

/// Ends it. `stopped` comes when nothing is written any more, also when it never began.
- (void)stop:(BOOL)save { dispatch_async(desk, ^{
    if (self->over) return;
    double t = self->rolling ? [self time] : 0;
    if (self->rolling && save && !self->torn) { [self show:t]; [self drain:(int64_t)(t * RATE)]; }
    self->over = YES;
    if (self->beat) dispatch_source_cancel(self->beat);
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [self->stream stopCaptureWithCompletionHandler:nil];
    [self->_session stopRunning];
    [NSProcessInfo.processInfo endActivity:self->awake];
    void (^done)(void) = ^{
        if (self->video >= 0) { fsync(self->video); close(self->video); }
        if (self->voice >= 0) close(self->voice);
        [self post:@"stopped" with:@{@"ms": @((uint64_t)(t * 1000)), @"bytes": @(save ? self->bytes : 0)}];
    };
    if (self->writer.status != AVAssetWriterStatusWriting) { done(); return; }
    if (!save) { self->torn = YES; [self->writer cancelWriting]; done(); return; }
    [self->pictures markAsFinished];
    [self->sounds markAsFinished];
    if (self->last >= 0) [self->writer endSessionAtSourceTime:CMTimeMakeWithSeconds(MAX(t, self->last + 0.01), 90000)];
    [self->writer finishWritingWithCompletionHandler:^{
        dispatch_async(self->desk, ^{
            if (self->writer.status == AVAssetWriterStatusFailed) [self tornBecause:self->writer.error];
            [self put:nil];
            done();
        });
    }];
}); }

#pragma mark - The camera in the picture

/// What stays the same in each picture: the dark disc with its shadow, the shape of the face, and the ring around it.
- (void)paint:(NSDictionary *)at height:(int)h {
    double r = [at[@"r"] doubleValue], x = [at[@"x"] doubleValue], y = h - [at[@"y"] doubleValue], room = 40;
    circle = CGRectMake(x - r, y - r, r * 2, r * 2);
    painter = [CIContext contextWithOptions:@{kCIContextWorkingColorSpace: NSNull.null, kCIContextCacheIntermediates: @NO}];
    CIImage *(^draw)(void (^)(CGContextRef, CGRect)) = ^(void (^what)(CGContextRef, CGRect)) {
        size_t side = (size_t)ceil((r + room) * 2);
        CGColorSpaceRef colors = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef to = CGBitmapContextCreate(NULL, side, side, 8, 0, colors, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
        what(to, CGRectMake(room, room, r * 2, r * 2));
        CGImageRef made = CGBitmapContextCreateImage(to);
        CIImage *image = [[CIImage imageWithCGImage:made options:@{kCIImageColorSpace: NSNull.null}] imageByApplyingTransform:CGAffineTransformMakeTranslation(x - r - room, y - r - room)];
        CGImageRelease(made);
        CGContextRelease(to);
        CGColorSpaceRelease(colors);
        return image;
    };
    disc = draw(^(CGContextRef to, CGRect place) {
        CGColorRef dark = CGColorCreateSRGB(0, 0, 0, 0.45);
        CGContextSetShadowWithColor(to, CGSizeZero, 18, dark);
        CGContextSetRGBFillColor(to, 0x11 / 255.0, 0x13 / 255.0, 0x18 / 255.0, 1);
        CGContextFillEllipseInRect(to, place);
        CGColorRelease(dark);
    });
    mask = draw(^(CGContextRef to, CGRect place) { CGContextSetRGBFillColor(to, 1, 1, 1, 1); CGContextFillEllipseInRect(to, place); });
    ring = draw(^(CGContextRef to, CGRect place) {
        CGContextSetRGBStrokeColor(to, 1, 1, 1, 0.9);
        CGContextSetLineWidth(to, MAX(3, round(r * 0.04)));
        CGContextStrokeEllipseInRect(to, place);
    });
}
- (CVPixelBufferRef)together CF_RETURNS_RETAINED {
    CVPixelBufferRef made = NULL;
    if (!screen || !into.pixelBufferPool || CVPixelBufferPoolCreatePixelBuffer(NULL, into.pixelBufferPool, &made)) return NULL;
    NSDictionary *plain = @{kCIImageColorSpace: NSNull.null};
    CIImage *all = [disc imageByCompositingOverImage:[CIImage imageWithCVPixelBuffer:screen options:plain]];
    if (face) {
        CIImage *seen = [CIImage imageWithCVPixelBuffer:face options:plain];
        CGFloat w = seen.extent.size.width, h = seen.extent.size.height, side = MIN(w, h), scale = circle.size.width / side;
        // The middle of it, seen as in a mirror.
        CGAffineTransform place = CGAffineTransformMakeTranslation(-w / 2, -h / 2);
        place = CGAffineTransformConcat(place, CGAffineTransformMakeScale(-scale, scale));
        place = CGAffineTransformConcat(place, CGAffineTransformMakeTranslation(CGRectGetMidX(circle), CGRectGetMidY(circle)));
        CIFilter<CIBlendWithMask> *cut = CIFilter.blendWithAlphaMaskFilter;
        cut.inputImage = [seen imageByApplyingTransform:place];
        cut.backgroundImage = all;
        cut.maskImage = mask;
        all = cut.outputImage;
    }
    [painter render:[ring imageByCompositingOverImage:all] toCVPixelBuffer:made bounds:CGRectMake(0, 0, CVPixelBufferGetWidth(made), CVPixelBufferGetHeight(made)) colorSpace:nil];
    return made;
}

/// 480 pixels wide, of what is in the video.
- (void)savePicture {
    CIImage *seen = [CIImage imageWithCVPixelBuffer:shown];
    CGFloat w = seen.extent.size.width, h = MAX(180, round(480 * seen.extent.size.height / w));
    seen = [seen imageByApplyingTransform:CGAffineTransformMakeScale(480 / w, h / seen.extent.size.height)];
    CIContext *once = [CIContext contextWithOptions:nil];
    CGColorSpaceRef colors = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGImageRef image = [once createCGImage:seen fromRect:CGRectMake(0, 0, 480, h) format:kCIFormatRGBA8 colorSpace:colors];
    if (image) {
        NSData *png = [[[NSBitmapImageRep alloc] initWithCGImage:image] representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        // The file is there already, for this person only.
        NSFileHandle *file = [NSFileHandle fileHandleForWritingAtPath:picture];
        [file writeData:png error:nil];
        [file closeAndReturnError:nil];
        CGImageRelease(image);
    }
    CGColorSpaceRelease(colors);
    picture = nil;
}

#pragma mark - For a test

/// A test build can record without any permission: pictures and a tone made here take the way of the real ones.
- (void)pretend {
    size_t w = [plan[@"w"] unsignedLongValue] ?: 1280, h = [plan[@"h"] unsignedLongValue] ?: 720;
    __block int n = 0;
    __weak HelmClip *weak = self;
    dispatch_source_t each = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, desk);
    dispatch_source_set_timer(each, DISPATCH_TIME_NOW, NSEC_PER_SEC / 30, 0);
    dispatch_source_set_event_handler(each, ^{
        HelmClip *me = weak;
        if (!me || me->over) { dispatch_source_cancel(each); return; }
        double at = now();
        n++;
        // After five seconds the screen stands still, as most screens do.
        for (int cam = 0; cam < 2; cam++) {
            if (cam ? ![me wants:@"camera"] : (![me hasScreen] || (n > 150 && me->opened))) continue;
            CVPixelBufferRef made = NULL;
            CVPixelBufferCreate(NULL, cam ? 640 : w, cam ? 480 : h, kCVPixelFormatType_32BGRA, (__bridge CFDictionaryRef)@{(id)kCVPixelBufferIOSurfacePropertiesKey: @{}}, &made);
            if (!made) continue;
            CVPixelBufferLockBaseAddress(made, 0);
            size_t row = CVPixelBufferGetBytesPerRow(made), high = CVPixelBufferGetHeight(made), wide = CVPixelBufferGetWidth(made);
            uint8_t *to = CVPixelBufferGetBaseAddress(made);
            for (size_t y = 0; y < high; y++) for (size_t x = 0; x < wide; x++) {
                uint32_t color = cam ? (x < wide / 2 ? 0xff20c040 : 0xffd0a020) : (x / 40 == (size_t)n % (wide / 40) ? 0xffffffff : 0xff203060);
                memcpy(to + y * row + x * 4, &color, 4);
            }
            CVPixelBufferUnlockBaseAddress(made, 0);
            [me keep:made in:cam ? &me->face : &me->screen];
            CVPixelBufferRelease(made);
            me->fresh = YES;
            if (cam ? ![me hasScreen] : ![me wants:@"camera"]) [me write:cam ? me->face : me->screen at:at];
        }
        [me look];
        if ([me wants:@"mic"] && me->rolling && !me->paused) {
            float tone[RATE / 30];
            for (int i = 0; i < RATE / 30; i++) tone[i] = 0.2f * sinf((float)(2 * M_PI * 440 * ((n * (RATE / 30) + i) % RATE) / RATE));
            [me add:tone and:tone step:1 count:RATE / 30 at:at as:0];
        }
    });
    dispatch_resume(each);
}
@end

#pragma mark - Called from Blood, on the core's thread only

static HelmClip *current;

AVCaptureSession *HelmClipSession(void) { return current.session; }

void helm_clips_open(const uint8_t *json, size_t length) { @autoreleasepool { current = [[HelmClip alloc] initWithPlan:HelmJSON(json, length)]; [current open]; } }
void helm_clips_roll(const uint8_t *json, size_t length) { @autoreleasepool { [current roll:HelmJSON(json, length)]; } }
void helm_clips_pause(int32_t on) { @autoreleasepool { [current pause:on != 0]; } }
void helm_clips_stop(int32_t save) { @autoreleasepool { [current stop:save != 0]; current = nil; } }

/// Makes an MP4 again. Without a cut nothing is encoded twice. With one it is: a copy can only begin at a key frame.
int32_t helm_clips_remake(const uint8_t *from, size_t from_length, const uint8_t *to, size_t to_length, uint64_t start, uint64_t end) { @autoreleasepool {
    AVURLAsset *clip = [AVURLAsset URLAssetWithURL:[NSURL fileURLWithPath:HelmText(from, from_length)] options:@{AVURLAssetPreferPreciseDurationAndTimingKey: @YES}];
    BOOL cut = start > 0 || end > 0;
    AVAssetExportSession *work = [AVAssetExportSession exportSessionWithAsset:clip presetName:cut ? AVAssetExportPresetHighestQuality : AVAssetExportPresetPassthrough];
    if (!work) return 0;
    work.outputURL = [NSURL fileURLWithPath:HelmText(to, to_length)];
    work.outputFileType = AVFileTypeMPEG4;
    work.shouldOptimizeForNetworkUse = YES;
    if (cut) work.timeRange = CMTimeRangeFromTimeToTime(CMTimeMake((int64_t)start, 1000), end > start ? CMTimeMake((int64_t)end, 1000) : kCMTimePositiveInfinity);
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [work exportAsynchronouslyWithCompletionHandler:^{ dispatch_semaphore_signal(done); }];
    dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
    return work.status == AVAssetExportSessionStatusCompleted;
}}
