// Disposable AX and window-only capture fixture. No access to user documents.
#import <Cocoa/Cocoa.h>
@interface Fixture : NSObject <NSApplicationDelegate>
@property(strong) NSWindow *window;
@property(strong) NSTextField *input;
@property(strong) NSTextField *label;
@end
@implementation Fixture
- (void)apply:(id)sender {
    self.label.stringValue = [@"已收到 " stringByAppendingString:self.input.stringValue];
}
- (void)menuTest:(NSMenuItem *)sender {
    self.label.stringValue = sender.title;
}
- (void)protect:(id)sender {
    NSSecureTextField *secure = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(200, 60, 200, 30)];
    secure.stringValue = @"private-test-value";
    [self.window.contentView addSubview:secure];
}
- (void)applicationDidFinishLaunching:(NSNotification *)note {
    NSRect frame = NSMakeRect(60, 70, 460, 248);
    self.window =
        [[NSWindow alloc] initWithContentRect:frame
                                    styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                                              NSWindowStyleMaskResizable | NSWindowStyleMaskMiniaturizable
                                      backing:NSBackingStoreBuffered
                                        defer:NO];
    self.window.title = @"PaneTide QA";
    self.window.acceptsMouseMovedEvents = YES;
    NSMenu *root = [NSMenu new];
    // AppKit reserves the first item for the application menu and renames
    // it to the bundle name. Keep our named menu in the ordinary second slot.
    NSMenuItem *application = [root addItemWithTitle:@"PaneTide Fixture" action:NULL keyEquivalent:@""];
    application.submenu = [[NSMenu alloc] initWithTitle:@"PaneTide Fixture"];
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:@"测试菜单" action:NULL keyEquivalent:@""];
    [root addItem:item];
    NSMenu *submenu = [[NSMenu alloc] initWithTitle:@"测试菜单"];
    [submenu addItemWithTitle:@"项目选项" action:@selector(menuTest:) keyEquivalent:@""];
    [submenu itemAtIndex:0].target = self;
    [submenu addItemWithTitle:@"保存快捷键" action:@selector(menuTest:) keyEquivalent:@"s"];
    [submenu itemAtIndex:1].target = self;
    item.submenu = submenu;
    NSApp.mainMenu = root;
    self.window.backgroundColor = [NSColor colorWithSRGBRed:0.12 green:0.22 blue:0.33 alpha:1];
    self.input = [[NSTextField alloc] initWithFrame:NSMakeRect(22, 166, 260, 32)];
    self.input.placeholderString = @"测试文本";
    [self.window.contentView addSubview:self.input];
    NSButton *button = [NSButton buttonWithTitle:@"测试按钮" target:self action:@selector(apply:)];
    button.frame = NSMakeRect(296, 165, 144, 34);
    [self.window.contentView addSubview:button];
    self.label = [NSTextField labelWithString:@"等待操作"];
    self.label.textColor = NSColor.whiteColor;
    self.label.frame = NSMakeRect(25, 114, 390, 26);
    [self.window.contentView addSubview:self.label];
    NSButton *lock = [NSButton buttonWithTitle:@"加入保护字段" target:self action:@selector(protect:)];
    lock.frame = NSMakeRect(18, 58, 168, 34);
    [self.window.contentView addSubview:lock];
    [self.window center];
    self.window.collectionBehavior =
        NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary;
    self.window.releasedWhenClosed = NO;
    self.window.hidesOnDeactivate = NO;
    for (NSNotificationName event in
         @[ NSWindowDidMiniaturizeNotification, NSWindowDidDeminiaturizeNotification ]) {
        [NSNotificationCenter.defaultCenter
            addObserverForName:event
                        object:self.window
                         queue:nil
                    usingBlock:^(NSNotification *note) {
                        fprintf(stderr, "fixture-window %s\n", note.name.UTF8String);
                    }];
    }

    [NSEvent addLocalMonitorForEventsMatchingMask:(NSEventMaskLeftMouseDown | NSEventMaskLeftMouseDragged |
                                                   NSEventMaskLeftMouseUp | NSEventMaskKeyDown |
                                                   NSEventMaskMouseMoved | NSEventMaskRightMouseDown |
                                                   NSEventMaskRightMouseUp)
                                          handler:^NSEvent *(NSEvent *event) {
                                              if (event.type == NSEventTypeLeftMouseDown &&
                                                  event.clickCount == 2)
                                                  fprintf(stderr, "fixture-second-click\n");
                                              fprintf(stderr, "fixture-received %ld %.0f %.0f %ld\n",
                                                      (long)event.type, event.locationInWindow.x,
                                                      event.locationInWindow.y, (long)event.windowNumber);
                                              return event;
                                          }];
    [self.window makeKeyAndOrderFront:nil];
    [self.window orderFrontRegardless];
    printf("%d\n", getpid());
    fflush(stdout);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [NSApp terminate:nil];
    });
}
@end
int main(void) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        __attribute__((objc_precise_lifetime)) Fixture *delegate = [Fixture new];
        app.delegate = delegate;
        [app run];
    }
}
