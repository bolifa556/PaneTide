// Exercises the native conversions without posting any input, reading a
// user's windows, or opening applications. No display access required.
#import "../src-tauri/src/desktop.m"
#import <assert.h>
static bool keepRunning(const void *ctx) { return false; }

int main(void) {
    @autoreleasepool {
        CGEventFlags flags = 0;
        assert(desktopKey(@"cmd+shift+z", &flags).integerValue == 6);
        assert(flags == (kCGEventFlagMaskCommand | kCGEventFlagMaskShift));
        assert(desktopKey(@"cmd+s", &flags).integerValue == 1);
        assert(flags == kCGEventFlagMaskCommand);
        assert(desktopKey(@"shift+tab", &flags).integerValue == 48);
        assert(flags == kCGEventFlagMaskShift);
        assert(!desktopKey(@"cmd+q", &flags));
        assert(!desktopKey(@"cmd+v", &flags));
        assert(!desktopKey(@"cmd+tab", &flags));
        assert(desktopKey(@"right", &flags).integerValue == 124 && flags == 0);
        for (NSNumber *x in @[ @-1800, @0, @1800 ]) {
            for (NSNumber *y in @[ @-1440, @0, @920 ]) {
                CGRect win = CGRectMake(x.doubleValue, y.doubleValue, 1024, 740);
                CGPoint p = CGPointMake(win.origin.x + 153, win.origin.y + 88);
                NSPoint normalized = localPoint(win, p, 1080);
                assert(normalized.x == 153 && normalized.y == 992);
                NSDictionary *first = @{
                    @"kCGWindowNumber" : @2,
                    @"kCGWindowBounds" : CFBridgingRelease(CGRectCreateDictionaryRepresentation(win))
                };
                assert(identify(win, @[ first ]) == 2);
                assert(identify(win, (@[ first, first ])) == 0);
                assert(identify(CGRectOffset(win, 20, 0), @[ first ]) == 0);
                assert(!stagedWindow(win, 2, @[ first ]));
                NSDictionary *side = @{
                    @"kCGWindowNumber" : @2,
                    @"kCGWindowBounds" : CFBridgingRelease(
                        CGRectCreateDictionaryRepresentation(CGRectMake(16, 931, 100, 108)))
                };
                assert(stagedWindow(win, 2, @[ side ]));
                assert(!stagedWindow(win, 1, @[ side ]));
                assert(!stagedWindow(win, 2, @[ side, first ]));
            }
        }
        CGSize large = previewPixels(CGRectMake(10, 50, 2560, 1440));
        assert(large.width == 1280 && large.height == 720);
        assert([previewScale(CGRectMake(10, 50, 2560, 1440), 1280, 720) containsString:@"2.0000,2.0000"]);
        CGSize small = previewPixels(CGRectMake(0, 0, 400, 750));
        assert(small.width == 400 && small.height == 750);
        assert([previewScale(CGRectMake(15, 32, 400, 750), 800, 1500) containsString:@"0.5000,0.5000"]);
        printf("PASS native key map, point offsets on nine screen layouts, ambiguous windows and capture "
               "scale\n");
        NSDictionary *status = execute(@{@"op" : @"available"}, keepRunning, NULL);
        if (status[@"error"]) {
            assert([status[@"error"] containsString:@"解锁"]);
            for (NSString *op in @[
                     @"desktop_capture", @"desktop_menu_press", @"desktop_key", @"desktop_click",
                     @"desktop_windows", @"desktop_minimize", @"desktop_restore"
                 ]) {
                NSDictionary *reply =
                    execute(@{@"op" : op, @"app" : @"dev.panetide.fixture.nonexistent"}, keepRunning, NULL);
                assert([reply[@"error"] containsString:@"解锁"]);
            }
            printf("PASS device locked: all test operations refused by session guard\n");
        } else {
            printf("Desktop available\n");
        }
    }
}
