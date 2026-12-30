// Called only on an explicit, approved window capture. No screen fallback.
// Window and AX coordinates are in points, independent of backing scale.
static CGSize previewPixels(CGRect crop) {
    CGFloat ratio = MIN(1, 1280.0 / MAX(crop.size.width, crop.size.height));
    return CGSizeMake(MAX(1, round(crop.size.width * ratio)), MAX(1, round(crop.size.height * ratio)));
}
static NSString *previewScale(CGRect crop, size_t w, size_t h) {
    return [NSString
        stringWithFormat:@"%zu × %zu px · 窗口内区域 %.0f,%.0f,%.0f,%.0f pt · 每像素 %.4f,%.4f pt", w, h,
                         crop.origin.x, crop.origin.y, crop.size.width, crop.size.height,
                         crop.size.width / MAX(w, 1), crop.size.height / MAX(h, 1)];
}
static NSDictionary *captureWindow(pid_t pid, CGWindowID wid, CGRect rect, NSString *region) {
    if (!CGPreflightScreenCaptureAccess())
        return failure(@"需要屏幕录制权限");
    if (@available(macOS 14.0, *)) {
        CGRect crop = CGRectMake(0, 0, rect.size.width, rect.size.height);
        if (region.length) {
            NSArray *v = [region componentsSeparatedByString:@","];
            if (v.count != 4)
                return failure(@"截图区域需为 x,y,width,height");
            CGRect r =
                CGRectMake([v[0] doubleValue], [v[1] doubleValue], [v[2] doubleValue], [v[3] doubleValue]);
            if (!CGRectContainsRect(crop, r) || CGRectIsEmpty(r))
                return failure(@"截图超出目标窗口");
            crop = r;
        }
        __block NSDictionary *result = nil;
        dispatch_semaphore_t gate = dispatch_semaphore_create(0);
        [SCShareableContent
            getShareableContentExcludingDesktopWindows:YES
                                   onScreenWindowsOnly:YES
                                     completionHandler:^(SCShareableContent *content, NSError *err) {
                                         SCWindow *chosen = nil;
                                         for (SCWindow *candidate in content.windows) {
                                             if (candidate.windowID == wid &&
                                                 candidate.owningApplication.processID == pid &&
                                                 sameRect(candidate.frame, rect)) {
                                                 chosen = candidate;
                                                 break;
                                             }
                                         }
                                         if (!chosen || err) {
                                             dispatch_semaphore_signal(gate);
                                             return;
                                         }
                                         SCContentFilter *filter = [[SCContentFilter alloc]
                                             initWithDesktopIndependentWindow:chosen];
                                         SCStreamConfiguration *config = [SCStreamConfiguration new];
                                         CGSize pixels = previewPixels(crop);
                                         config.width = (size_t)pixels.width;
                                         config.height = (size_t)pixels.height;
                                         config.showsCursor = NO;
                                         config.ignoreShadowsSingleWindow = YES;
                                         config.sourceRect = crop;
                                         [SCScreenshotManager
                                             captureImageWithFilter:filter
                                                      configuration:config
                                                  completionHandler:^(CGImageRef image, NSError *error) {
                                                      if (image && !error) {
                                                          NSBitmapImageRep *rep = [[NSBitmapImageRep alloc]
                                                              initWithCGImage:image];
                                                          NSData *jpg = [rep
                                                              representationUsingType:
                                                                  NSBitmapImageFileTypeJPEG
                                                                           properties:@{
                                                                               NSImageCompressionFactor :
                                                                                   @0.73
                                                                           }];
                                                          if (jpg.length > 0 && jpg.length <= 540000) {
                                                              NSString *size =
                                                                  previewScale(crop, CGImageGetWidth(image),
                                                                               CGImageGetHeight(image));
                                                              result = @{
                                                                  @"text" : size,
                                                                  @"image" :
                                                                      [jpg base64EncodedStringWithOptions:0]
                                                              };
                                                          } else {
                                                              result = failure(@"截图过大，请缩小区域");
                                                          }
                                                      }
                                                      dispatch_semaphore_signal(gate);
                                                  }];
                                     }];
        if (dispatch_semaphore_wait(gate, dispatch_time(DISPATCH_TIME_NOW, 6 * NSEC_PER_SEC)))
            return failure(@"窗口截图超时");
        return result ?: failure(@"目标窗口不可用或没有屏幕录制权限");
    }
    return failure(@"窗口截图需要 macOS 14 或更新版本");
}
