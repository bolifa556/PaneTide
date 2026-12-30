// macOS application automation. No AppleScript, pasteboard, screen-wide
// capture or global synthetic input. All AX traffic runs off the UI thread.
#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <Carbon/Carbon.h>
#import <stdatomic.h>

typedef bool (*PTCancelled)(const void *);
static NSDictionary *failure(NSString *message) { return @{@"error" : message}; }
static NSString *shortText(id value) {
    if (![value isKindOfClass:NSString.class])
        return @"";
    NSString *text = [value stringByReplacingOccurrencesOfString:@"\n" withString:@" "];
    return text.length > 160
               ? [text substringToIndex:[text rangeOfComposedCharacterSequencesForRange:NSMakeRange(0, 160)]
                                            .length]
               : text;
}
static id attr(AXUIElementRef element, NSString *name) {
    CFTypeRef value = NULL;
    if (!element ||
        AXUIElementCopyAttributeValue(element, (__bridge CFStringRef)name, &value) != kAXErrorSuccess)
        return nil;
    return CFBridgingRelease(value);
}
static AXUIElementRef element(id obj) {
    if (!obj || CFGetTypeID((__bridge CFTypeRef)obj) != AXUIElementGetTypeID())
        return NULL;
    return (__bridge AXUIElementRef)obj;
}
static CGRect bounds(AXUIElementRef win) {
    id p = attr(win, @"AXPosition"), s = attr(win, @"AXSize");
    CGRect rect = CGRectZero;
    if (p && s && CFGetTypeID((__bridge CFTypeRef)p) == AXValueGetTypeID() &&
        CFGetTypeID((__bridge CFTypeRef)s) == AXValueGetTypeID()) {
        AXValueGetValue((__bridge AXValueRef)p, kAXValueCGPointType, &rect.origin);
        AXValueGetValue((__bridge AXValueRef)s, kAXValueCGSizeType, &rect.size);
    }
    return rect;
}
static NSArray *frame(CGRect r) {
    return @[ @(r.origin.x), @(r.origin.y), @(r.size.width), @(r.size.height) ];
}
static bool sameRect(CGRect a, CGRect b) {
    return fabs(a.origin.x - b.origin.x) < 2 && fabs(a.origin.y - b.origin.y) < 2 &&
           fabs(a.size.width - b.size.width) < 2 && fabs(a.size.height - b.size.height) < 2;
}
static NSArray *listedWindows(pid_t pid, CGWindowID requested) {
    CGWindowListOption scope =
        requested == kCGNullWindowID ? kCGWindowListOptionOnScreenOnly : kCGWindowListOptionIncludingWindow;
    NSArray *raw = CFBridgingRelease(
        CGWindowListCopyWindowInfo(scope | kCGWindowListExcludeDesktopElements, requested));
    NSMutableArray *matches = [NSMutableArray array];
    for (NSDictionary *d in raw) {
        if ([d[@"kCGWindowOwnerPID"] intValue] == pid && [d[@"kCGWindowLayer"] intValue] == 0 &&
            (requested ? [d[@"kCGWindowNumber"] unsignedIntValue] == requested
                       : [d[@"kCGWindowAlpha"] doubleValue] > 0))
            [matches addObject:d];
    }
    return matches;
}
static NSArray *cgWindows(pid_t pid) { return listedWindows(pid, kCGNullWindowID); }
static CGWindowID identify(CGRect rect, NSArray *windows) {
    CGWindowID result = 0;
    for (NSDictionary *item in windows) {
        CGRect r;
        if (CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)item[@"kCGWindowBounds"],
                                                   &r) &&
            sameRect(rect, r)) {
            if (result)
                return 0; // ambiguous overlap; never guess
            result = [item[@"kCGWindowNumber"] unsignedIntValue];
        }
    }
    return result;
}
// Stage Manager can shrink a window into a thumbnail while AXMinimized
// remains false. Retain only the exact AX object we minimized, never infer a
// restore target by title or by the order of the application's windows.
static NSCache<NSString *, id> *minimizedWindows(void) {
    static NSCache *cache;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        cache = [NSCache new];
        cache.countLimit = 96;
    });
    return cache;
}
static BOOL stagedWindow(CGRect original, CGWindowID requested, NSArray *matches) {
    if (matches.count != 1 || !requested || CGRectIsEmpty(original))
        return NO;
    NSDictionary *item = matches.firstObject;
    CGRect r;
    if ([item[@"kCGWindowNumber"] unsignedIntValue] != requested ||
        !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)item[@"kCGWindowBounds"], &r) ||
        CGRectIsEmpty(r))
        return NO;
    return r.size.width < original.size.width * 0.8 && r.size.height < original.size.height * 0.8;
}
static NSArray *installedApps(void) {
    NSMutableDictionary *names = [NSMutableDictionary dictionary];
    for (NSString *dir in @[
             @"/Applications", @"/System/Applications", @"/System/Applications/Utilities",
             [@"~/Applications" stringByExpandingTildeInPath]
         ]) {
        for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:dir error:nil]) {
            if (![name.pathExtension isEqualToString:@"app"])
                continue;
            NSBundle *bundle = [NSBundle bundleWithPath:[dir stringByAppendingPathComponent:name]];
            if (bundle.bundleIdentifier)
                names[bundle.bundleIdentifier] = name.stringByDeletingPathExtension;
        }
    }
    NSMutableSet *live = [NSMutableSet set];
    for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
        if (app.activationPolicy != NSApplicationActivationPolicyRegular || !app.bundleIdentifier ||
            !app.localizedName)
            continue;
        names[app.bundleIdentifier] = app.localizedName;
        [live addObject:app.bundleIdentifier];
    }
    NSMutableArray *out = [NSMutableArray array];
    for (NSString *bid in names) {
        [out addObject:@{
            @"id" : bid,
            @"name" : shortText(names[bid]),
            @"running" : @([live containsObject:bid])
        }];
    }
    return out;
}
static NSDictionary *status(BOOL apps) {
    BOOL captureSupported = NO;
    if (@available(macOS 14.0, *))
        captureSupported = YES;
    return @{
        @"accessibility" : (AXIsProcessTrusted() ? @YES : @NO),
        @"screen" : (CGPreflightScreenCaptureAccess() ? @YES : @NO),
        @"canCapture" : @(captureSupported),
        @"applications" : apps ? installedApps() : @[]
    };
}
static BOOL sensitive(AXUIElementRef node) {
    NSString *sub = attr(node, @"AXSubrole");
    if ([sub isEqualToString:@"AXSecureTextField"])
        return YES;
    NSString *role = attr(node, @"AXRole");
    if ([role isEqualToString:@"AXTextField"] || [role isEqualToString:@"AXTextArea"] ||
        [role isEqualToString:@"AXComboBox"]) {
        NSString *name =
            [NSString stringWithFormat:@"%@ %@ %@", attr(node, @"AXTitle"), attr(node, @"AXDescription"),
                                       attr(node, @"AXPlaceholderValue")];
        return [name rangeOfString:@"password|verification code|one.time|otp|token|密码|验证码|密钥|支付"
                           options:NSRegularExpressionSearch | NSCaseInsensitiveSearch]
                   .location != NSNotFound;
    }
    return NO;
}
static NSDictionary *describeNode(AXUIElementRef node, NSArray *path) {
    NSString *role = shortText(attr(node, @"AXRole"));
    NSString *name = shortText(attr(node, @"AXTitle"));
    if (!name.length)
        name = shortText(attr(node, @"AXDescription"));
    if (!name.length && [role isEqualToString:@"AXStaticText"])
        name = shortText(attr(node, @"AXValue"));
    if (!name.length)
        name = shortText(attr(node, @"AXPlaceholderValue"));
    return @{
        @"role" : role,
        @"name" : name,
        @"path" : path,
        @"identity" : shortText(attr(node, @"AXIdentifier"))
    };
}
static NSArray *children(AXUIElementRef node) {
    id list = attr(node, @"AXChildren");
    return [list isKindOfClass:NSArray.class] ? list : @[];
}
static BOOL scan(AXUIElementRef node, NSArray *path, NSMutableArray *rows, int *budget,
                 CFAbsoluteTime until, BOOL guard, BOOL *incomplete, NSString *filter) {
    if (!node)
        return NO;
    if ((*budget)-- <= 0 || path.count > 16 || CFAbsoluteTimeGetCurrent() > until) {
        *incomplete = YES;
        return NO;
    }
    if (sensitive(node))
        return YES;
    NSString *role = attr(node, @"AXRole");
    if ([role isEqualToString:@"AXWebArea"]) {
        *incomplete = YES;
        return NO;
    }
    if (!guard && rows.count < 80 && [@[
            @"AXButton", @"AXMenuButton", @"AXPopUpButton", @"AXTextField", @"AXTextArea", @"AXCheckBox",
            @"AXRadioButton", @"AXLink", @"AXStaticText", @"AXComboBox", @"AXScrollArea", @"AXSlider",
            @"AXMenuItem", @"AXTabGroup", @"AXDisclosureTriangle"
        ] containsObject:role ?: @""]) {
        NSDictionary *entry = describeNode(node, path);
        if ((![role isEqualToString:@"AXStaticText"] || [entry[@"name"] length]) &&
            (!filter.length || [entry[@"name"] localizedCaseInsensitiveContainsString:filter]))
            [rows addObject:entry];
    }
    NSArray *items = children(node);
    for (NSUInteger i = 0; i < items.count; i++) {
        if (scan(element(items[i]), [path arrayByAddingObject:@(i)], rows, budget, until, guard, incomplete,
                 filter))
            return YES;
        if (*budget <= 0 || CFAbsoluteTimeGetCurrent() > until) {
            *incomplete = YES;
            break;
        }
    }
    return NO;
}
static id findNode(AXUIElementRef window, NSDictionary *ref) {
    if (![ref[@"path"] isKindOfClass:NSArray.class])
        return nil;
    id current = (__bridge id)window;
    for (NSNumber *index in ref[@"path"]) {
        NSArray *list = children(element(current));
        if (index.unsignedIntegerValue >= list.count)
            return nil;
        current = list[index.unsignedIntegerValue];
    }
    AXUIElementRef node = element(current);
    if (!node || sensitive(node) || ![describeNode(node, ref[@"path"]) isEqual:ref])
        return nil;
    id owner = attr(node, @"AXWindow");
    if (!owner || !CFEqual(window, (__bridge CFTypeRef)owner))
        return nil;
    return current;
}
static NSDictionary *actOn(AXUIElementRef window, NSDictionary *request) {
    NSDictionary *args = request[@"args"];
    __attribute__((objc_precise_lifetime)) id target = findNode(window, request[@"node"]);
    AXUIElementRef node = element(target);
    if (!node)
        return failure(@"控件已变化，请重新读取窗口");
    NSNumber *enabled = attr(node, @"AXEnabled");
    if (enabled && !enabled.boolValue)
        return failure(@"控件不可用");
    NSString *op = request[@"op"];
    AXError result = kAXErrorFailure;
    if ([op isEqualToString:@"desktop_press"]) {
        result = AXUIElementPerformAction(node, kAXPressAction);
    } else if ([op isEqualToString:@"desktop_fill"]) {
        NSString *role = attr(node, @"AXRole");
        if (![@[ @"AXTextField", @"AXTextArea", @"AXComboBox" ] containsObject:role ?: @""])
            return failure(@"仅支持普通文本控件");
        Boolean writable = false;
        AXUIElementIsAttributeSettable(node, kAXValueAttribute, &writable);
        if (writable)
            result =
                AXUIElementSetAttributeValue(node, kAXValueAttribute, (__bridge CFStringRef)args[@"text"]);
        if (result == kAXErrorSuccess && ![attr(node, @"AXValue") isEqualToString:args[@"text"]])
            return failure(@"应用未确认输入，请检查，勿重复提交");
    } else if ([op isEqualToString:@"desktop_scroll"]) {
        id bar = attr(node, @"AXVerticalScrollBar");
        AXUIElementRef scroll = element(bar);
        NSNumber *current = attr(scroll, @"AXValue");
        if (scroll && [current isKindOfClass:NSNumber.class]) {
            double value =
                MIN(1.0, MAX(0.0, current.doubleValue +
                                      ([args[@"direction"] isEqualToString:@"up"] ? -0.18 : 0.18)));
            result =
                AXUIElementSetAttributeValue(scroll, kAXValueAttribute, (__bridge CFNumberRef) @(value));
        }
    }
    return result == kAXErrorSuccess ? @{@"text" : @"控件已响应"}
                                     : failure(@"应用未接受此动作，请重新读取或手动操作");
}
static NSDictionary *resizeWindow(AXUIElementRef win, NSDictionary *args) {
    CGPoint p = CGPointMake([args[@"x"] doubleValue], [args[@"y"] doubleValue]);
    CGSize s = CGSizeMake([args[@"width"] doubleValue], [args[@"height"] doubleValue]);
    CGDirectDisplayID screen;
    uint32_t count = 0;
    if (CGGetDisplaysWithPoint(CGPointMake(p.x + 30, p.y + 10), 1, &screen, &count) != kCGErrorSuccess ||
        !count)
        return failure(@"标题栏必须位于可见屏幕内");
    AXValueRef pos = AXValueCreate(kAXValueCGPointType, &p), size = AXValueCreate(kAXValueCGSizeType, &s);
    AXError move = AXUIElementSetAttributeValue(win, kAXPositionAttribute, pos);
    AXError res = move == kAXErrorSuccess ? AXUIElementSetAttributeValue(win, kAXSizeAttribute, size)
                                          : kAXErrorFailure;
    CFRelease(pos);
    CFRelease(size);
    return res == kAXErrorSuccess ? @{@"text" : @"已调整窗口", @"frame" : frame(bounds(win))}
                                  : failure(@"窗口不支持此位置或尺寸，请检查实际窗口");
}

// Only a single exact, enabled, leaf menu item is actionable. A submenu
// and an ambiguous title are never interpreted as a click on the first match.
static NSDictionary *desktopMenu(AXUIElementRef application, AXUIElementRef win, NSDictionary *args,
                                 pid_t pid, PTCancelled cancelled, const void *ctx, CFAbsoluteTime start);
#import "desktop_capture.h"
#import "desktop_front.h"

static NSDictionary *desktopMenu(AXUIElementRef application, AXUIElementRef win, NSDictionary *args,
                                 pid_t pid, PTCancelled cancelled, const void *ctx, CFAbsoluteTime start) {
    __attribute__((objc_precise_lifetime)) id bar = attr(application, @"AXMenuBar");
    if (!element(bar))
        return failure(@"此应用未提供菜单");
    NSMutableArray *labels = [NSMutableArray array];
    NSString *target = args[@"title"], *desired = args[@"item"];
    __attribute__((objc_precise_lifetime)) id match = nil;
    for (id section in children(element(bar))) {
        if (cancelled(ctx))
            return failure(@"任务已取消");
        if (!element(section))
            continue;
        NSString *name = shortText(attr(element(section), @"AXTitle"));
        if (!name.length || [name isEqualToString:@"Apple"] || [name isEqualToString:@""])
            continue;
        if (!target.length) {
            [labels addObject:name];
            continue;
        }
        if (![name isEqualToString:target] || ![attr(element(section), @"AXTitle") isEqual:target])
            continue;
        for (id menu in children(element(section))) {
            if (!element(menu))
                continue;
            for (id item in children(element(menu))) {
                if (cancelled(ctx))
                    return failure(@"任务已取消");
                if (!element(item))
                    continue;
                NSString *label = shortText(attr(element(item), @"AXTitle"));
                if (!label.length)
                    continue;
                if (labels.count < 64)
                    [labels addObject:label];
                if (desired.length && [label isEqualToString:desired]) {
                    if (match)
                        return failure(@"有多个同名菜单项，请在目标应用确认");
                    match = item;
                }
            }
        }
    }
    if (!desired.length)
        return @{@"text" : labels.count ? [labels componentsJoinedByString:@"\n"] : @"未找到可读菜单"};
    AXUIElementRef item = element(match);
    if (!item || ![attr(item, @"AXTitle") isEqual:desired] || ![attr(item, @"AXEnabled") boolValue] ||
        children(item).count)
        return failure(@"未找到可用菜单项，请重新读取菜单");
    if (interrupted(cancelled, ctx, CFAbsoluteTimeGetCurrent() - start) ||
        !stillTarget(application, win, pid))
        return failure(@"用户已接管，已取消菜单操作");
    return AXUIElementPerformAction(item, kAXPressAction) == kAXErrorSuccess
               ? @{@"text" : @"已选择菜单项，请检查结果"}
               : failure(@"无法选择此菜单项");
}

static NSDictionary *execute(NSDictionary *req, PTCancelled cancelled, const void *ctx) {
    NSString *op = req[@"op"];
    if ([op isEqualToString:@"status"]) {
        NSMutableDictionary *info = [status([req[@"apps"] boolValue]) mutableCopy];
        info[@"paused"] = @(atomic_load(&ptPaused));
        return info;
    }
    if ([op isEqualToString:@"resume"]) {
        atomic_store(&ptPaused, false);
        return @{};
    }
    NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    if (![session[@"kCGSSessionOnConsoleKey"] boolValue] ||
        [session[@"CGSSessionScreenIsLocked"] boolValue] || CGDisplayIsAsleep(CGMainDisplayID()))
        return failure(@"桌面不可用，请解锁目标设备");
    if ([op isEqualToString:@"available"])
        return @{};
    if (cancelled(ctx))
        return failure(@"任务已取消");
    NSString *bid = req[@"app"];
    NSArray<NSRunningApplication *> *instances =
        [NSRunningApplication runningApplicationsWithBundleIdentifier:bid];
    if (!AXIsProcessTrusted())
        return failure(@"请先授权 macOS 辅助功能");
    if (!instances.count && [op isEqualToString:@"desktop_windows"] && req[@"args"][@"timeout"])
        return @{@"windows" : @[]};
    if (instances.count != 1)
        return failure(@"请确保目标应用已打开且只有一个实例");
    NSRunningApplication *app = instances.firstObject;
    pid_t pid = app.processIdentifier;
    if (pid < 2 || pid == getpid())
        return failure(@"目标不可用");
    __attribute__((objc_precise_lifetime)) id process =
        CFBridgingRelease(AXUIElementCreateApplication(pid));
    AXUIElementRef application = element(process);
    AXUIElementSetMessagingTimeout(application, 0.45);
    NSArray *windows = attr(application, @"AXWindows");
    if (![windows isKindOfClass:NSArray.class])
        return failure(@"应用未提供可访问的窗口");
    NSDictionary *args = req[@"args"];
    BOOL restore = [op isEqualToString:@"desktop_restore"];
    CGWindowID requested =
        restore ? (CGWindowID)[[args[@"window"] componentsSeparatedByString:@"."].lastObject longLongValue]
                : 0;
    if (restore && !requested)
        return failure(@"窗口标识无效");
    NSArray *matches = listedWindows(pid, requested);
    __attribute__((objc_precise_lifetime)) id previous =
        restore ? [minimizedWindows() objectForKey:args[@"window"]] : nil;
    NSMutableArray *listed = [NSMutableArray array];
    for (id obj in windows) {
        AXUIElementRef win = element(obj);
        if (!win)
            continue;
        CGRect rect = bounds(win);
        BOOL staged = previous && CFEqual(win, (__bridge CFTypeRef)previous) &&
                      stagedWindow(rect, requested, matches);
        if (!staged && [attr(win, @"AXMinimized") boolValue] != restore)
            continue;
        CGWindowID wid = staged ? requested : identify(rect, matches);
        if (!wid)
            continue;
        NSString *key = [NSString stringWithFormat:@"%d.%u", pid, wid];
        NSString *title = shortText(attr(win, @"AXTitle"));
        if ([op isEqualToString:@"desktop_windows"]) {
            NSString *filter = args[@"title"];
            if (filter.length && ![title localizedCaseInsensitiveContainsString:filter])
                continue;
            [listed addObject:@{@"window" : key, @"title" : title, @"frame" : frame(rect)}];
            if (listed.count == 32)
                break;
            continue;
        }
        if (![key isEqualToString:args[@"window"]])
            continue;
        if (cancelled(ctx))
            return failure(@"任务已取消");
        if (![title isEqualToString:req[@"title"]])
            return failure(@"窗口标题已变化，请重新选择");
        if ([op isEqualToString:@"desktop_resize"])
            return resizeWindow(win, args);
        BOOL search = [op isEqualToString:@"desktop_find"] || [op isEqualToString:@"desktop_wait"];
        BOOL read = search || [op isEqualToString:@"desktop_read"],
             capture = [op isEqualToString:@"desktop_capture"];
        int budget = 400;
        BOOL incomplete = NO;
        NSMutableArray *rows = [NSMutableArray array];
        if (scan(win, @[], rows, &budget, CFAbsoluteTimeGetCurrent() + 2.0, !read, &incomplete,
                 search ? args[@"text"] : nil))
            return failure(@"窗口包含敏感字段，请手动操作");
        if (cancelled(ctx))
            return failure(@"任务已取消");
        if (read)
            return
                @{@"rows" : rows,
                  @"partial" : @(incomplete || rows.count >= 80),
                  @"frame" : frame(rect)};
        if (incomplete)
            return failure(@"无法确认全部控件的权限范围，请手动操作");
        if ([op isEqualToString:@"desktop_menu"]) {
            if (args[@"item"])
                return failure(@"请先确认菜单操作");
            return desktopMenu(application, win, args, pid, cancelled, ctx, 0);
        }
        if (restore || [op isEqualToString:@"desktop_minimize"]) {
            if (previous && !CFEqual(win, (__bridge CFTypeRef)previous))
                return failure(@"原窗口已改变，已取消恢复");
            for (id other in windows) {
                if (element(other) && !CFEqual(win, element(other)) &&
                    [attr(element(other), @"AXMinimized") boolValue] == restore &&
                    sameRect(rect, bounds(element(other))) &&
                    [title isEqualToString:shortText(attr(element(other), @"AXTitle"))])
                    return failure(@"存在同名重叠窗口，已取消操作");
            }
            Boolean writable = false;
            if (cancelled(ctx) ||
                AXUIElementIsAttributeSettable(win, kAXMinimizedAttribute, &writable) != kAXErrorSuccess ||
                !writable ||
                AXUIElementSetAttributeValue(win, kAXMinimizedAttribute,
                                             restore ? kCFBooleanFalse : kCFBooleanTrue) != kAXErrorSuccess)
                return failure(@"此窗口无法最小化或恢复");
            // WindowServer may finish the animation after AXSet returns.
            // Bound confirmation by wall time even for slow AX responses.
            CFAbsoluteTime began = CFAbsoluteTimeGetCurrent(), end = began + 2.0;
            while (!cancelled(ctx) && CFAbsoluteTimeGetCurrent() < end) {
                NSNumber *minimized = attr(win, @"AXMinimized");
                if (minimized && restore && !minimized.boolValue &&
                    identify(bounds(win), cgWindows(pid)) == wid) {
                    [minimizedWindows() removeObjectForKey:key];
                    return @{@"text" : @"窗口已恢复"};
                }
                if (minimized && !restore &&
                    (minimized.boolValue ||
                     (CFAbsoluteTimeGetCurrent() - began > 0.3 && sameRect(rect, bounds(win)) &&
                      stagedWindow(rect, wid, listedWindows(pid, wid))))) {
                    [minimizedWindows() setObject:obj forKey:key];
                    return @{@"text" : minimized.boolValue ? @"窗口已最小化" : @"窗口已收至侧边"};
                }
                usleep(50000);
            }
            if (cancelled(ctx))
                return failure(@"任务已取消");
            return failure(@"未能确认窗口状态，请重新查看");
        }
        if (capture) {
            NSDictionary *shot = captureWindow(pid, wid, rect, args[@"region"]);
            if (cancelled(ctx) || !sameRect(rect, bounds(win)) ||
                ![title isEqualToString:shortText(attr(win, @"AXTitle"))])
                return failure(@"窗口已变化，请重新确认截图");
            if ([req[@"preview"] boolValue] && shot[@"image"]) {
                NSArray *point = args[@"pointer"];
                if ([point isKindOfClass:NSArray.class] && point.count == 2 &&
                    [point[0] isKindOfClass:NSNumber.class] && [point[1] isKindOfClass:NSNumber.class] &&
                    rect.size.width > 0 && rect.size.height > 0) {
                    double x = [point[0] doubleValue] / rect.size.width;
                    double y = [point[1] doubleValue] / rect.size.height;
                    if(x>=0 && x<=1 && y>=0 && y<=1)
                        return @{@"image":shot[@"image"], @"pointer":@[@(x),@(y)]};
                }
            }
            return shot;
        }
        if (req[@"node"])
            return actOn(win, req);
        if ([@[
                @"desktop_click", @"desktop_hover", @"desktop_double_click", @"desktop_right_click",
                @"desktop_key", @"desktop_menu_press", @"desktop_drag", @"desktop_focus"
            ] containsObject:op])
            return foreground(app, application, win, req, cancelled, ctx);
        return failure(@"暂不支持该操作");
    }
    if ([op isEqualToString:@"desktop_windows"])
        return @{@"windows" : listed};
    return failure(@"目标窗口已变化或不可见，请重新选择");
}

char *panetide_desktop(const char *raw, PTCancelled cancelled, const void *ctx) {
    @autoreleasepool {
        @try {
            NSData *bytes = [NSData dataWithBytes:raw length:strlen(raw)];
            NSDictionary *request = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
            NSDictionary *result = execute(request, cancelled, ctx);
            NSData *out = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
            if (!out)
                return NULL;
            return strndup(out.bytes, out.length);
        } @catch (NSException *ex) {
            return NULL;
        }
    }
}

static NSData *controlIcon(NSURL *url) {
    NSImage *icon = [NSWorkspace.sharedWorkspace iconForFile:url.path];
            NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL
                                                                            pixelsWide:64
                                                                            pixelsHigh:64
                                                                         bitsPerSample:8
                                                                       samplesPerPixel:4
                                                                              hasAlpha:YES
                                                                              isPlanar:NO
                                                                        colorSpaceName:NSDeviceRGBColorSpace
                                                                           bytesPerRow:0
                                                                          bitsPerPixel:0];
            [NSGraphicsContext saveGraphicsState];
            [NSGraphicsContext setCurrentContext:[NSGraphicsContext graphicsContextWithBitmapImageRep:rep]];
            [icon drawInRect:NSMakeRect(0, 0, 64, 64)];
            [NSGraphicsContext restoreGraphicsState];
            NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    return png;
}
// Only use a running application's bundle. Never start an executable or open
// a URL from the card. Activation is a separate, local user gesture.
char *pt_control_badge(const char *raw, bool activate) {
    @autoreleasepool {
        NSString *identifier = [NSString stringWithUTF8String:raw];
        NSRunningApplication *app = [NSRunningApplication runningApplicationsWithBundleIdentifier:identifier].firstObject;
        if (!app || !app.bundleURL || app.terminated) return NULL;
        if (activate) {
            if (![app activateWithOptions:0]) return NULL;
            return strdup("{}");
        }
        NSData *png=controlIcon(app.bundleURL);
        if (!png) return NULL;
        NSDictionary *badge=@{@"name":app.localizedName?:@"", @"icon":[png base64EncodedStringWithOptions:0]};
        NSData *data=[NSJSONSerialization dataWithJSONObject:badge options:0 error:nil];
        return data?strndup(data.bytes,data.length):NULL;
    }
}
// Read the actual application artwork and HTTP handler, including apps installed outside /Applications.
char *pt_browser_info(void) {
    @autoreleasepool {
        NSWorkspace *ws = NSWorkspace.sharedWorkspace;
        NSURL *handler = [ws URLForApplicationToOpenURL:[NSURL URLWithString:@"https://example.org"]];
        NSMutableDictionary *info = [NSMutableDictionary dictionary];
        NSDictionary *ids = @{@"edge" : @"com.microsoft.edgemac", @"chrome" : @"com.google.Chrome"};
        for (NSString *name in ids) {
            NSURL *url = [ws URLForApplicationWithBundleIdentifier:ids[name]];
            if (!url || ![NSFileManager.defaultManager fileExistsAtPath:url.path])
                continue;
            info[name] = url.path;
            if ([url isEqual:handler])
                info[@"default"] = name;
            NSData *png=controlIcon(url);
            if (png)
                info[[name stringByAppendingString:@"Icon"]] = [png base64EncodedStringWithOptions:0];
        }
        NSData *data = [NSJSONSerialization dataWithJSONObject:info options:0 error:nil];
        return strdup([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding].UTF8String
                          ?: "{}");
    }
}
