#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>

// No prompt at launch. System Settings owns consent. Unbundled CLI/test
// executables must not initialize UNUserNotificationCenter on macOS.
typedef void (*PTOpenTask)(const char *);
@interface PTTaskDelegate : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic, assign) PTOpenTask open;
@end
@implementation PTTaskDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
  willPresentNotification:(UNNotification *)notification
  withCompletionHandler:(void (^)(UNNotificationPresentationOptions))complete {
    complete(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
  didReceiveNotificationResponse:(UNNotificationResponse *)response
  withCompletionHandler:(void (^)(void))complete {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
        NSString *key = response.notification.request.identifier;
        dispatch_async(dispatch_get_main_queue(), ^{ self.open(key.UTF8String); });
    }
    complete();
}
@end

bool panetide_task_alert(const char *key, const char *title, const char *text, PTOpenTask open) {
    @autoreleasepool {
        NSBundle *bundle = NSBundle.mainBundle;
        if (!bundle.bundleIdentifier || ![bundle.bundlePath hasSuffix:@".app"]) return false;
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        static PTTaskDelegate *delegate;
        static NSMutableDictionary<NSString *, UNNotificationRequest *> *pending;
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            pending = [NSMutableDictionary dictionary];
            delegate = [PTTaskDelegate new];
            delegate.open = open;
            center.delegate = delegate;
        });
        NSString *identifier = [NSString stringWithUTF8String:key];
        if (!title) {
            @synchronized(pending) {
                [pending removeObjectForKey:identifier];
                [center removePendingNotificationRequestsWithIdentifiers:@[identifier]];
                [center removeDeliveredNotificationsWithIdentifiers:@[identifier]];
            }
            return true;
        }
        UNMutableNotificationContent *content = [UNMutableNotificationContent new];
        content.title = [NSString stringWithUTF8String:title];
        content.body = [NSString stringWithUTF8String:text];
        UNNotificationRequest *request = [UNNotificationRequest
            requestWithIdentifier:identifier content:content trigger:nil];
        @synchronized(pending) { pending[identifier] = request; }
        [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert completionHandler:^(BOOL ok, NSError *error) {
            @synchronized(pending) {
                // A user may open or delete the chat while the system prompt is up.
                if (pending[identifier] != request) return;
                [pending removeObjectForKey:identifier];
                if (ok && !error) [center addNotificationRequest:request withCompletionHandler:nil];
            }
        }];
        return true;
    }
}
