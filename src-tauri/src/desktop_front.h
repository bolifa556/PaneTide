// The foreground lane is serialized by Rust. A non-activating native panel
// keeps controls visible without redirecting keyboard focus to PaneTide.
static atomic_bool ptPaused = false, ptStopped = false;
static OSStatus emergency(EventHandlerCallRef handler, EventRef event, void *user) {
    (void)handler;
    (void)user;
    EventHotKeyID key;
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL, sizeof(key), NULL,
                          &key) == noErr &&
        key.signature == 'PTde' && key.id == 1) {
        atomic_store(&ptStopped, true);
        return noErr;
    }
    return eventNotHandledErr;
}
static NSColor *ptGuardColor(NSNumber *value, CGFloat alpha) {
    unsigned rgb = value.unsignedIntValue;
    return [NSColor colorWithSRGBRed:((rgb >> 16) & 255) / 255.
                               green:((rgb >> 8) & 255) / 255.
                                blue:(rgb & 255) / 255.
                               alpha:alpha];
}
@interface PTGuard : NSObject
@property(strong) NSPanel *panel;
@property(assign) EventHandlerRef handler;
@property(assign) EventHotKeyRef shortcut;
@end
@implementation PTGuard
- (void)pauseAction:(id)sender {
    atomic_store(&ptPaused, true);
}
- (void)stopAction:(id)sender {
    atomic_store(&ptStopped, true);
}
- (void)show:(NSString *)name palette:(NSDictionary *)palette {
    NSRect screen = (NSScreen.mainScreen ?: NSScreen.screens.firstObject).visibleFrame;
    NSRect r = NSMakeRect(NSMidX(screen) - 189, NSMaxY(screen) - 64, 378, 48);
    self.panel = [[NSPanel alloc]
        initWithContentRect:r
                  styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                    backing:NSBackingStoreBuffered
                      defer:NO];
    self.panel.opaque = NO;
    self.panel.backgroundColor = NSColor.clearColor;
    self.panel.level = NSStatusWindowLevel;
    self.panel.hidesOnDeactivate = NO;
    self.panel.collectionBehavior =
        NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary;
    NSVisualEffectView *v = [[NSVisualEffectView alloc] initWithFrame:NSMakeRect(0, 0, 378, 48)];
    v.wantsLayer = YES;
    v.layer.cornerRadius = 15;
    v.layer.masksToBounds = YES;
    v.material = NSVisualEffectMaterialHUDWindow;
    v.state = NSVisualEffectStateActive;
    v.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    self.panel.hasShadow = YES;
    if (palette) {
        self.panel.appearance =
            [NSAppearance appearanceNamed:[palette[@"light"] boolValue] ? NSAppearanceNameAqua
                                                                        : NSAppearanceNameDarkAqua];
        v.layer.backgroundColor = ptGuardColor(palette[@"panel"], .88).CGColor;
    }
    NSView *dot = [[NSView alloc] initWithFrame:NSMakeRect(15, 21, 7, 7)];
    dot.wantsLayer = YES;
    dot.layer.cornerRadius = 3.5;
    dot.layer.backgroundColor =
        (palette ? ptGuardColor(palette[@"accent"], 1) : NSColor.controlAccentColor).CGColor;
    [v addSubview:dot];
    NSTextField *title = [NSTextField labelWithString:[@"正在控制  " stringByAppendingString:name]];
    title.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
    title.lineBreakMode = NSLineBreakByTruncatingTail;
    title.frame = NSMakeRect(30, 15, 200, 18);
    [v addSubview:title];
    NSButton *pause = [NSButton buttonWithTitle:@"暂停" target:self action:@selector(pauseAction:)];
    NSButton *stop = [NSButton buttonWithTitle:@"停止" target:self action:@selector(stopAction:)];
    pause.frame = NSMakeRect(234, 9, 66, 30);
    stop.frame = NSMakeRect(298, 9, 70, 30);
    stop.contentTintColor = NSColor.systemRedColor;
    [v addSubview:pause];
    [v addSubview:stop];
    self.panel.contentView = v;
    [self.panel orderFrontRegardless];
    EventTypeSpec spec = {kEventClassKeyboard, kEventHotKeyPressed};
    EventHandlerRef handler = NULL;
    if (InstallEventHandler(GetApplicationEventTarget(), &emergency, 1, &spec, NULL, &handler) == noErr) {
        self.handler = handler;
        EventHotKeyRef key = NULL;
        if (RegisterEventHotKey(kVK_Escape, cmdKey | shiftKey, (EventHotKeyID){'PTde', 1},
                                GetApplicationEventTarget(), 0, &key) == noErr) {
            self.shortcut = key;
            stop.toolTip = @"停止  ⌘⇧Esc";
        }
    }
}
- (void)hide {
    if (self.shortcut)
        UnregisterEventHotKey(self.shortcut);
    if (self.handler)
        RemoveEventHandler(self.handler);
    [self.panel orderOut:nil];
    self.panel = nil;
}
@end
static BOOL interrupted(PTCancelled cancelled, const void *ctx, CFTimeInterval since) {
    if (cancelled(ctx) || atomic_load(&ptPaused) || atomic_load(&ptStopped))
        return YES;
    for (NSNumber *kind in @[
             @(kCGEventMouseMoved), @(kCGEventLeftMouseDown), @(kCGEventRightMouseDown), @(kCGEventKeyDown),
             @(kCGEventScrollWheel), @(kCGEventLeftMouseDragged)
         ]) {
        if (CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState,
                                                   kind.unsignedIntValue) < since)
            return YES;
    }
    return NO;
}
static BOOL stillTarget(AXUIElementRef application, AXUIElementRef win, pid_t pid) {
    if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != pid)
        return NO;
    id focused = attr(application, @"AXFocusedWindow");
    return focused && CFEqual(win, (__bridge CFTypeRef)focused);
}
static BOOL pointIsSafe(AXUIElementRef win, CGPoint point) {
    AXUIElementRef hit = NULL;
    AXUIElementRef all = AXUIElementCreateSystemWide();
    AXError e = AXUIElementCopyElementAtPosition(all, point.x, point.y, &hit);
    CFRelease(all);
    if (e != kAXErrorSuccess || !hit)
        return NO;
    id owner = attr(hit, @"AXWindow");
    // Empty content can hit the window itself, which has no AXWindow parent.
    BOOL match =
        (CFEqual(win, hit) || (owner && CFEqual(win, (__bridge CFTypeRef)owner))) && !sensitive(hit);
    CFRelease(hit);
    return match;
}
static NSNumber *desktopKey(NSString *key, CGEventFlags *flags) {
    NSDictionary *keys = @{
        @"tab" : @48,
        @"esc" : @53,
        @"left" : @123,
        @"right" : @124,
        @"down" : @125,
        @"up" : @126,
        @"pageup" : @116,
        @"pagedown" : @121,
        @"return" : @36,
        @"space" : @49,
        @"home" : @115,
        @"end" : @119,
        @"shift+tab" : @48,
        @"cmd+s" : @1,
        @"cmd+f" : @3,
        @"cmd+a" : @0,
        @"cmd+z" : @6,
        @"cmd+shift+z" : @6,
        @"cmd+up" : @126,
        @"cmd+down" : @125,
        @"cmd+left" : @123,
        @"cmd+right" : @124
    };
    *flags = 0;
    if ([key hasPrefix:@"cmd+"])
        *flags |= kCGEventFlagMaskCommand;
    if ([key containsString:@"shift+"])
        *flags |= kCGEventFlagMaskShift;
    return key ? keys[key] : nil;
}

static NSPoint localPoint(CGRect rect, CGPoint p, CGFloat axis) {
    return NSMakePoint(p.x - rect.origin.x, axis - (p.y - rect.origin.y));
}

static BOOL mouseEvent(pid_t pid, CGWindowID wid, CGRect rect, CGEventType type, CGPoint p,
                       NSInteger count) {
    NSEventType nativeType = type == kCGEventLeftMouseDown    ? NSEventTypeLeftMouseDown
                             : type == kCGEventLeftMouseUp    ? NSEventTypeLeftMouseUp
                             : type == kCGEventRightMouseDown ? NSEventTypeRightMouseDown
                             : type == kCGEventRightMouseUp   ? NSEventTypeRightMouseUp
                             : type == kCGEventMouseMoved     ? NSEventTypeMouseMoved
                                                              : NSEventTypeLeftMouseDragged;
    // With an explicit window number, NSEvent converts its input using
    // the main display's vertical axis. Give it window-relative offsets.
    NSPoint local = localPoint(rect, p, CGDisplayBounds(CGMainDisplayID()).size.height);
    NSEvent *mouse =
        [NSEvent mouseEventWithType:nativeType
                           location:local
                      modifierFlags:0
                          timestamp:NSProcessInfo.processInfo.systemUptime
                       windowNumber:wid
                            context:nil
                        eventNumber:1
                         clickCount:count
                           pressure:(type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown ||
                                     type == kCGEventLeftMouseDragged)
                                        ? 1
                                        : 0];
    CGEventRef event = mouse.CGEvent ? CGEventCreateCopy(mouse.CGEvent) : NULL;
    if (!event)
        return NO;
    CGEventSetIntegerValueField(event, kCGMouseEventClickState, count);
    CGEventSetIntegerValueField(event, kCGMouseEventWindowUnderMousePointer, wid);
    CGEventSetIntegerValueField(event, kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent, wid);
    CGEventSetIntegerValueField(event, kCGMouseEventNumber, 1);
    CGEventSetFlags(event, 0);
    CGEventPostToPid(pid, event);
    CFRelease(event);
    return YES;
}
static NSDictionary *gesture(NSRunningApplication *app, AXUIElementRef application, AXUIElementRef win,
                             NSDictionary *req, PTCancelled cancelled, const void *ctx,
                             CFAbsoluteTime start) {
    pid_t pid = app.processIdentifier;
    NSDictionary *args = req[@"args"];
    NSString *op = req[@"op"];
    if ([op isEqualToString:@"desktop_focus"])
        return @{@"text" : @"已切换到指定窗口"};
    if ([op isEqualToString:@"desktop_menu_press"])
        return desktopMenu(application, win, args, pid, cancelled, ctx, start);
    if ([op isEqualToString:@"desktop_key"]) {
        id focused = attr(application, @"AXFocusedUIElement");
        if (!element(focused) || sensitive(element(focused)))
            return failure(@"请手动操作敏感输入框");

        CGEventFlags flags;
        NSNumber *key = desktopKey(args[@"key"], &flags);
        if (!key)
            return failure(@"不支持此按键");
        if (interrupted(cancelled, ctx, CFAbsoluteTimeGetCurrent() - start) ||
            !stillTarget(application, win, pid))
            return failure(@"已停止输入");

        for (int down = 1; down >= 0; down--) {
            CGEventRef event = CGEventCreateKeyboardEvent(NULL, key.unsignedShortValue, down);
            if (!event)
                return failure(@"无法发送按键");
            CGEventSetFlags(event, flags);
            CGEventPostToPid(pid, event);
            CFRelease(event);
        }
        return @{@"text" : @"已向目标窗口发送按键，请检查结果"};
    }
    CGRect r = bounds(win);
    CGPoint p = CGPointMake(r.origin.x + [args[@"x"] doubleValue], r.origin.y + [args[@"y"] doubleValue]);
    BOOL drag = [op isEqualToString:@"desktop_drag"];
    CGPoint end =
        drag ? CGPointMake(r.origin.x + [args[@"toX"] doubleValue], r.origin.y + [args[@"toY"] doubleValue])
             : p;
    if (!CGRectContainsPoint(r, p) || !CGRectContainsPoint(r, end) || !pointIsSafe(win, p) ||
        !pointIsSafe(win, end))
        return failure(@"目标被遮挡或不属于此窗口");
    if (interrupted(cancelled, ctx, CFAbsoluteTimeGetCurrent() - start) ||
        !stillTarget(application, win, pid))
        return failure(@"已停止操作");
    CGWindowID wid = identify(r, cgWindows(pid));
    if (!wid)
        return failure(@"目标窗口已关闭");
    if ([op isEqualToString:@"desktop_hover"]) {
        if (!mouseEvent(pid, wid, r, kCGEventMouseMoved, p, 0))
            return failure(@"悬停未发送");
        return @{@"text" : @"已向目标窗口发送悬停事件，请检查结果"};
    }
    if ([op isEqualToString:@"desktop_right_click"]) {
        if (!mouseEvent(pid, wid, r, kCGEventRightMouseDown, p, 1))
            return failure(@"无法发送右键事件");
        usleep(20000);
        mouseEvent(pid, wid, r, kCGEventRightMouseUp, p, 1);
        return @{@"text" : @"已向目标窗口发送右键，请检查结果"};
    }
    if (!mouseEvent(pid, wid, r, kCGEventLeftMouseDown, p, 1))
        return failure(@"无法发送鼠标事件");
    BOOL stop = NO;
    CGPoint last = p;
    if (drag)
        for (int i = 1; i <= 16; i++) {
            usleep(12000);
            CGPoint next = CGPointMake(p.x + (end.x - p.x) * i / 16., p.y + (end.y - p.y) * i / 16.);
            if (interrupted(cancelled, ctx, CFAbsoluteTimeGetCurrent() - start) ||
                !stillTarget(application, win, pid) || !pointIsSafe(win, next)) {
                stop = YES;
                break;
            }
            if (!mouseEvent(pid, wid, r, kCGEventLeftMouseDragged, next, 1)) {
                stop = YES;
                break;
            }
            last = next;
        }
    usleep(28000);
    mouseEvent(pid, wid, r, kCGEventLeftMouseUp, last, 1);
    if ([op isEqualToString:@"desktop_double_click"]) {
        usleep(56000);
        if (interrupted(cancelled, ctx, CFAbsoluteTimeGetCurrent() - start) ||
            !stillTarget(application, win, pid) || !sameRect(r, bounds(win)) || !pointIsSafe(win, p))
            return failure(@"操作已中断，仅发送了第一次点击，请检查窗口");
        if (!mouseEvent(pid, wid, r, kCGEventLeftMouseDown, p, 2))
            return failure(@"未能发送第二次点击");
        usleep(20000);
        mouseEvent(pid, wid, r, kCGEventLeftMouseUp, p, 2);
    }
    return stop ? failure(@"已中断手势，请检查窗口") : @{@"text" : @"已向目标窗口发送手势，请检查结果"};
}
static NSDictionary *foreground(NSRunningApplication *app, AXUIElementRef application, AXUIElementRef win,
                                NSDictionary *request, PTCancelled cancelled, const void *ctx) {
    if (atomic_load(&ptPaused))
        return failure(@"电脑控制已暂停，请前往插件详情恢复");
    atomic_store(&ptStopped, false);
    PTGuard *guard = [PTGuard new];
    NSRunningApplication *previous = NSWorkspace.sharedWorkspace.frontmostApplication;
    dispatch_sync(dispatch_get_main_queue(), ^{
        [guard show:app.localizedName ?: @"电脑控制" palette:request[@"appearance"]];
    });
    NSDictionary *result = nil;
    CFAbsoluteTime start = CFAbsoluteTimeGetCurrent();
    @try {
        if (!guard.shortcut)
            return failure(@"紧急停止快捷键不可用，已取消前台操作");
        for (int i = 0; i < 15; i++) {
            usleep(20000);
            if (interrupted(cancelled, ctx, CFAbsoluteTimeGetCurrent() - start))
                return failure(@"用户已接管，已停止操作");
        }
        if (!app.active) {
            dispatch_sync(dispatch_get_main_queue(), ^{
                if (@available(macOS 14.0, *)) {
                    if (NSApp.active)
                        [NSApp yieldActivationToApplication:app];
                }
                [app activateWithOptions:0];
            });
        }
        AXUIElementPerformAction(win, kAXRaiseAction);
        for (int i = 0; i < 60 && !stillTarget(application, win, app.processIdentifier); i++) {
            if (interrupted(cancelled, ctx, CFAbsoluteTimeGetCurrent() - start))
                return failure(@"用户已接管，已停止操作");
            usleep(20000);
        }
        if (!stillTarget(application, win, app.processIdentifier))
            return failure(@"不能确认前台窗口，已停止操作");
        result = gesture(app, application, win, request, cancelled, ctx, start);
    } @finally {
        dispatch_sync(dispatch_get_main_queue(), ^{
            [guard hide];
        });
        if (![request[@"op"] isEqualToString:@"desktop_focus"] && app.active && previous &&
            !interrupted(cancelled, ctx, CFAbsoluteTimeGetCurrent() - start))
            [previous activateWithOptions:0];
    }
    return result;
}
