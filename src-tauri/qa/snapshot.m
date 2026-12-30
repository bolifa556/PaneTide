#import <WebKit/WebKit.h>
static BOOL hasBackdrop(NSView *view) {
  if ([view isKindOfClass:NSVisualEffectView.class] &&
      ((NSVisualEffectView *)view).blendingMode == NSVisualEffectBlendingModeBehindWindow)
    return YES;
  for (NSView *child in view.subviews)
    if (hasBackdrop(child)) return YES;
  return NO;
}

void panetide_snapshot(void *ptr, const char *path) {
  WKWebView *webview = (__bridge WKWebView *)ptr;
  NSString *destination = [NSString stringWithUTF8String:path];
  if ([destination.lastPathComponent isEqualToString:@"material.png"])
    NSLog(@"PaneTide glass: opaque=%d, behind-window=%d", webview.window.isOpaque, hasBackdrop(webview.window.contentView));
  if ([destination.lastPathComponent isEqualToString:@"window-opacity.png"])
    NSLog(@"PaneTide window opacity: %.2f", webview.window.alphaValue);
  WKSnapshotConfiguration *config = [WKSnapshotConfiguration new];
  config.afterScreenUpdates = YES;
  [webview takeSnapshotWithConfiguration:config completionHandler:^(NSImage *image, NSError *error) {
    if (error) { NSLog(@"Snapshot: %@",error); return; }
    NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    [png writeToFile:destination atomically:YES];
  }];
}

// Resize only the disposable QA window. Include a long pause in the middle:
// verify the character grid follows both legs before the final release.
void panetide_resize_probe(void *ptr) {
  WKWebView *webview = (__bridge WKWebView *)ptr;
  NSWindow *window = webview.window;
  NSRect start = window.frame;
  NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
  [center postNotificationName:NSWindowWillStartLiveResizeNotification object:window];
  for (NSInteger i = 1; i <= 16; i++) {
    NSTimeInterval delay = 0.15 + 0.025*i + (i > 8 ? 0.36 : 0);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delay * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      NSRect next = start;
      CGFloat amount = i > 8 ? 8 - (i - 8) * 0.5 : i;
      next.size.width -= 24 * amount;
      next.size.height -= 12 * amount;
      next.origin.y += 12 * amount;
      [window setFrame:next display:YES animate:NO];
      if (i == 16) [center postNotificationName:NSWindowDidEndLiveResizeNotification object:window];
    });
  }
}

// Local, synthetic events go only to this disposable application window.
// Neither the system pointer nor a window belonging to the user is moved.
void panetide_press_probe(void *ptr) {
  WKWebView *view = (__bridge WKWebView *)ptr;
  NSWindow *window = view.window;
  if (!window || NSEvent.pressedMouseButtons != 0) return;
  NSLog(@"PaneTide QA press in window=%ld active=%d key=%d",window.windowNumber, NSApp.active,window.keyWindow);

  NSPoint pos = [view convertPoint:NSMakePoint(NSMidX(view.bounds), NSMidY(view.bounds)) toView:nil];
  void (^post)(NSEventType) = ^(NSEventType type) {
    NSEvent *event = [NSEvent mouseEventWithType:type location:pos modifierFlags:0
      timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:window.windowNumber
      context:nil eventNumber:0 clickCount:1 pressure:1];
    [NSApp sendEvent:event];
  };
  post(NSEventTypeLeftMouseDown);
  // Inactive windows can discard synthetic input before WebKit sees it.
  // Exercise the JS hit test and IPC against the same app-local press.
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 90*NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    [view evaluateJavaScript:@"if(!window.pressHit) document.elementFromPoint(innerWidth/2,innerHeight/2).dispatchEvent(new PointerEvent('pointerdown',{pointerType:'mouse',button:0,isPrimary:true,bubbles:true,cancelable:true}))" completionHandler:nil];
  });
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 280*NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    post(NSEventTypeLeftMouseUp);
  });
}
