// What the updates module (src/install.blood) needs from macOS: one download over Apple's networking, and a file's SHA-256.
#import "Helm.h"
#import <CommonCrypto/CommonDigest.h>
#import <fcntl.h>
#import <unistd.h>

/// Writes what comes to the end of a file. Only the answer that was asked for: 200, or 206 for the rest of a file.
@interface HelmDownload : NSObject <NSURLSessionDataDelegate>
@end
@implementation HelmDownload {
    @public int file;
    NSInteger wanted;
    uint64_t got;
    NSString *trouble;
    NSHTTPURLResponse *answer;
    dispatch_semaphore_t done;
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSURLSessionResponseDisposition))go {
    (void)session; (void)task;
    answer = [response isKindOfClass:NSHTTPURLResponse.class] ? (NSHTTPURLResponse *)response : nil;
    go(answer.statusCode == wanted ? NSURLSessionResponseAllow : NSURLSessionResponseCancel);
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
    (void)session;
    [data enumerateByteRangesUsingBlock:^(const void *bytes, NSRange range, BOOL *stop) {
        for (size_t at = 0; at < range.length;) {
            ssize_t n = write(self->file, (const char *)bytes + at, range.length - at);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) { self->trouble = @(strerror(errno)); *stop = YES; [task cancel]; return; }
            at += (size_t)n;
            self->got += (uint64_t)n;
        }
    }];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    (void)session; (void)task;
    // An answer that wasn't wanted was cancelled here. Its status says enough.
    if (error && !trouble && !(answer && answer.statusCode != wanted)) trouble = error.localizedDescription;
    dispatch_semaphore_signal(done);
}
@end

/// Asks for `{url, path, from, silence_ms, most_ms}` and waits for the end. `path` gets what comes after its first `from` bytes.
/// Gives `{status, url, etag, range, size, got, error}`.
int64_t helm_updates_fetch(const uint8_t *json, size_t length, uint8_t *out, size_t room) { @autoreleasepool {
    NSDictionary *ask = HelmJSON(json, length);
    uint64_t from = [ask[@"from"] unsignedLongLongValue];
    HelmDownload *one = [HelmDownload new];
    one->wanted = from ? 206 : 200;
    one->done = dispatch_semaphore_create(0);
    one->file = open([ask[@"path"] fileSystemRepresentation], O_CREAT | O_WRONLY | O_CLOEXEC, 0600);
    NSURL *url = [NSURL URLWithString:ask[@"url"]];
    if (one->file < 0) one->trouble = @(strerror(errno));
    else if (!url) one->trouble = @"That isn't an address.";
    else if (ftruncate(one->file, (off_t)from) || lseek(one->file, (off_t)from, SEEK_SET) < 0) one->trouble = @(strerror(errno));
    else {
        NSURLSessionConfiguration *how = NSURLSessionConfiguration.ephemeralSessionConfiguration;
        how.timeoutIntervalForRequest = [ask[@"silence_ms"] doubleValue] / 1000;
        how.timeoutIntervalForResource = [ask[@"most_ms"] doubleValue] / 1000;
        NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:how.timeoutIntervalForRequest];
        [request setValue:@"identity" forHTTPHeaderField:@"Accept-Encoding"];
        if (from) [request setValue:[NSString stringWithFormat:@"bytes=%llu-", from] forHTTPHeaderField:@"Range"];
        NSURLSession *session = [NSURLSession sessionWithConfiguration:how delegate:one delegateQueue:nil];
        [[session dataTaskWithRequest:request] resume];
        dispatch_semaphore_wait(one->done, DISPATCH_TIME_FOREVER);
        [session finishTasksAndInvalidate];
    }
    if (one->file >= 0) close(one->file);
    NSHTTPURLResponse *answer = one->answer;
    NSString *(^header)(NSString *) = ^(NSString *name) { return [answer valueForHTTPHeaderField:name] ?: @""; };
    // The length says something only about a file that comes as it is.
    BOOL plain = !header(@"Content-Encoding").length && answer.expectedContentLength > 0;
    NSData *said = [NSJSONSerialization dataWithJSONObject:@{
        @"status": @(answer.statusCode), @"url": answer.URL.absoluteString ?: @"", @"etag": header(@"ETag"), @"range": header(@"Content-Range"),
        @"size": @(plain ? answer.expectedContentLength : 0), @"got": @(one->got), @"error": one->trouble ?: @"",
    } options:0 error:nil];
    return HelmGive([[NSString alloc] initWithData:said encoding:NSUTF8StringEncoding], out, room);
}}

/// The SHA-256 of a file in small letters, or nothing when it can't be read.
int64_t helm_updates_sha256(const uint8_t *path, size_t length, uint8_t *out, size_t room) { @autoreleasepool {
    int file = open(HelmText(path, length).fileSystemRepresentation, O_RDONLY | O_CLOEXEC);
    if (file < 0) return 0;
    CC_SHA256_CTX sum;
    CC_SHA256_Init(&sum);
    NSMutableData *piece = [NSMutableData dataWithLength:1 << 20];
    ssize_t n;
    while ((n = read(file, piece.mutableBytes, piece.length)) > 0) CC_SHA256_Update(&sum, piece.bytes, (CC_LONG)n);
    close(file);
    if (n < 0) return 0;
    unsigned char hash[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256_Final(hash, &sum);
    NSMutableString *text = [NSMutableString new];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) [text appendFormat:@"%02x", hash[i]];
    return HelmGive(text, out, room);
}}

int32_t helm_updates_unpack(const uint8_t *zip, size_t zip_len,
                            const uint8_t *sha256, size_t sha256_len,
                            const uint8_t *dst, size_t dst_len) {
    (void)zip; (void)zip_len; (void)sha256; (void)sha256_len; (void)dst; (void)dst_len;
    return 0;
}

int64_t helm_updates_check_sig(const uint8_t *cur, size_t cur_len,
                               const uint8_t *next, size_t next_len,
                               uint8_t *out, size_t room) {
    (void)cur; (void)cur_len; (void)next; (void)next_len; (void)out; (void)room;
    return 0;
}
