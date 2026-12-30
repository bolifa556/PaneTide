#import <Cocoa/Cocoa.h>
extern char *panetide_desktop(const char *, bool (*)(const void *), const void *);
static bool running(const void *ctx) { return false; }
int main(void) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            char *line = NULL;
            size_t size = 0;
            while (getline(&line, &size, stdin) > 0) {
                char *result = panetide_desktop(line, running, NULL);
                puts(result ?: "{}");
                fflush(stdout);
                free(result);
            }
            free(line);
            exit(0);
        });
        [app run];
    }
}
