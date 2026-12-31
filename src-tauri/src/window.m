#import <WebKit/WebKit.h>
#import <SystemConfiguration/SystemConfiguration.h>

bool panetide_computer_name(unsigned char *dst, size_t length) {
    CFStringRef name = SCDynamicStoreCopyComputerName(NULL, NULL);
    if (!name) return false;
    bool ok = CFStringGetCString(name, (char *)dst, length, kCFStringEncodingUTF8);
    CFRelease(name);
    return ok;
}
#import <objc/runtime.h>
#include <unistd.h>

// Local macOS distribution already uses WebKit SPI for translucency.
// Opt this view into the screen's own cadence before the first document.
// Never change Safari, global defaults, throttling or power preferences.
// If WebKit drops the feature, keep the platform's normal scheduling.
@protocol PaneTideWebFeature <NSObject>
@property(nonatomic, readonly) NSString *key;
@end
@interface WKPreferences (PaneTideFramePacing)
+ (NSArray<id<PaneTideWebFeature>> *)_features;
- (void)_setEnabled:(BOOL)enabled forFeature:(id<PaneTideWebFeature>)feature;
@end

static void followDisplay(WKWebView *view) {
    WKPreferences *prefs = view.configuration.preferences;
    if (![WKPreferences respondsToSelector:@selector(_features)] ||
        ![prefs respondsToSelector:@selector(_setEnabled:forFeature:)]) return;
    for (id<PaneTideWebFeature> feature in [WKPreferences _features]) {
        if ([feature respondsToSelector:@selector(key)] &&
            [feature.key isEqualToString:@"PreferPageRenderingUpdatesNear60FPSEnabled"]) {
            [prefs _setEnabled:NO forFeature:feature];
            return;
        }
    }
}

// Keep only the active left press of this window. WKWebView hit testing
// happens asynchronously, so NSApp.currentEvent can already be nil by the
// time the JS command arrives. Never observe global or keyboard events.
static char observerKey;
@interface PaneTideResizeObserver : NSObject
@property(nonatomic, weak) WKWebView *view;
@property(nonatomic, strong) NSEvent *press;
@property(nonatomic, strong) id localMonitor;
@property(nonatomic, strong) dispatch_source_t pressure;
@end
@implementation PaneTideResizeObserver
- (void)begin:(NSNotification *)note {
    [self.view evaluateJavaScript:@"window.dispatchEvent(new Event('panetide:resize-start'))" completionHandler:nil];
}
- (void)end:(NSNotification *)note {
    [self.view evaluateJavaScript:@"window.dispatchEvent(new Event('panetide:resize-end'))" completionHandler:nil];
}
- (void)dealloc {
    if (_localMonitor) [NSEvent removeMonitor:_localMonitor];
    if (_pressure) dispatch_source_cancel(_pressure);
    [NSNotificationCenter.defaultCenter removeObserver:self];
}
@end

// Cmd+Q, the Dock and an application quit event use AppKit's delegate,
// bypassing the in-app quit button. Give WebKit one chance to commit local
// edits. Do not replace a delegate implementation supplied by the runtime.
static __weak WKWebView *quitView;
static NSApplicationTerminateReply beforeQuit(id delegate, SEL cmd, NSApplication *app) {
    (void)delegate;
    (void)cmd;
    WKWebView *view = quitView;
    if (!view) return NSTerminateNow;
    __block BOOL answered = NO, prompting = NO;
    void (^finish)(BOOL) = ^(BOOL ready) {
        if (answered) return;
        answered = YES;
        if (ready) [view.window orderOut:nil];
        else [view.window makeKeyAndOrderFront:nil];
        [app replyToApplicationShouldTerminate:ready];
    };
    [view callAsyncJavaScript:@"return (await window.panetideFlush?.()) === false ? -1 : (window.panetideJobs || 0)"
                    arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld
            completionHandler:^(id result, NSError *error) {
        if (answered) return;
        NSInteger count = error || !result ? 0 : [result integerValue];
        if (count <= 0) { finish(count == 0); return; }
        prompting = YES;
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"退出 PaneTide？";
        alert.informativeText = [NSString stringWithFormat:@"还有 %ld 个对话正在执行任务或等待确认，退出可能中断任务。", (long)count];
        [alert addButtonWithTitle:@"取消"];
        [alert addButtonWithTitle:@"退出 PaneTide"];
        [NSApp activateIgnoringOtherApps:YES];
        finish([alert runModal] == NSAlertSecondButtonReturn);

    }];
    // A lost web process cannot hold up quitting.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 1500 * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{ if (!prompting) finish(YES); });
    return NSTerminateLater;
}

void panetide_request_quit(void) {
    dispatch_async(dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
}

void panetide_observe_resize(void *ptr) {
    WKWebView *view = (__bridge WKWebView *)ptr;
    followDisplay(view);
    quitView = view;
    id delegate = NSApp.delegate;
    SEL quit = @selector(applicationShouldTerminate:);
    if (delegate && ![delegate respondsToSelector:quit]) {
        struct objc_method_description method =
            protocol_getMethodDescription(@protocol(NSApplicationDelegate), quit, NO, YES);
        if (method.types) class_addMethod([delegate class], quit, (IMP)beforeQuit, method.types);
    }
    if (!view.window) return;
    PaneTideResizeObserver *observer = [PaneTideResizeObserver new];
    observer.view = view;
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    [center addObserver:observer selector:@selector(begin:) name:NSWindowWillStartLiveResizeNotification object:view.window];
    [center addObserver:observer selector:@selector(end:) name:NSWindowDidEndLiveResizeNotification object:view.window];
    __weak PaneTideResizeObserver *weakObserver = observer;
    observer.pressure = dispatch_source_create(DISPATCH_SOURCE_TYPE_MEMORYPRESSURE, 0,
        DISPATCH_MEMORYPRESSURE_WARN | DISPATCH_MEMORYPRESSURE_CRITICAL, dispatch_get_main_queue());
    if (observer.pressure) {
        dispatch_source_set_event_handler(observer.pressure, ^{
            [weakObserver.view evaluateJavaScript:@"window.dispatchEvent(new Event('panetide:memory-pressure'))" completionHandler:nil];
        });
        dispatch_resume(observer.pressure);
    }
    observer.localMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:
            NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp
        handler:^NSEvent *(NSEvent *event) {
            PaneTideResizeObserver *owner = weakObserver;
            owner.press = (event.type == NSEventTypeLeftMouseDown && event.window == owner.view.window)
                ? event : nil;
            return event;
        }];
    objc_setAssociatedObject(view, &observerKey, observer, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

bool panetide_drag(void *ptr) {
    WKWebView *view = (__bridge WKWebView *)ptr;
    PaneTideResizeObserver *observer = objc_getAssociatedObject(view, &observerKey);
    NSEvent *press = observer.press;
    observer.press = nil;
    if (!press || press.window != view.window) return false;
    if (NSEvent.pressedMouseButtons & 1)
        [view.window performWindowDragWithEvent:press];
    return true;
}

void panetide_alpha(void *ptr, double alpha) {
    WKWebView *view = (__bridge WKWebView *)ptr;
    view.window.alphaValue = alpha;
}

// WKWebView exposes the dropped file name only. Accept exactly that Finder item.
char *panetide_dropped_path(const char *name) {
    @autoreleasepool {
        NSPasteboard *board = [NSPasteboard pasteboardWithName:NSPasteboardNameDrag];
        NSArray *files = [board readObjectsForClasses:@[NSURL.class] options:@{NSPasteboardURLReadingFileURLsOnlyKey:@YES}];
        if (files.count != 1) return NULL;
        NSURL *file = files.firstObject;
        if (![file.lastPathComponent isEqualToString:[NSString stringWithUTF8String:name]]) return NULL;
        return strdup(file.fileSystemRepresentation);
    }
}
