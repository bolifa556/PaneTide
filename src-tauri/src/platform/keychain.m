// Only the signed, hardened PaneTide parent can request a single operation.
// The socket is created before spawn. Its peer audit token is kernel supplied.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <sys/socket.h>
#import <sys/un.h>
#import <unistd.h>

static BOOL validCode(NSDictionary *attributes, NSString *rule) {
    SecCodeRef code = NULL;
    SecRequirementRef requirement = NULL;
    CFDictionaryRef info = NULL;
    BOOL valid = SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, 0, &code) == 0 &&
        SecRequirementCreateWithString((__bridge CFStringRef)rule, 0, &requirement) == 0 &&
        SecCodeCheckValidity(code, 0, requirement) == 0 &&
        SecCodeCopySigningInformation(code, kSecCSDefaultFlags, &info) == 0 &&
        ([((__bridge NSDictionary *)info)[(__bridge id)kSecCodeInfoFlags] unsignedIntValue] & kSecCodeSignatureRuntime);
    if (info) CFRelease(info);
    if (requirement) CFRelease(requirement);
    if (code) CFRelease(code);
    return valid;
}

#ifndef PT_VAULT_PARENT
// No secret is sent until the launched child matches the embedded code hash.
int panetide_check_vault(int pid, const char *hash) {
    @autoreleasepool {
        return validCode(@{(__bridge id)kSecGuestAttributePid: @(pid)},
                         [NSString stringWithFormat:@"cdhash H\"%s\"", hash]);
    }
}
#else
static BOOL trustedParent(void) {
    audit_token_t token;
    socklen_t len = sizeof(token);
    pid_t pid;
    socklen_t n = sizeof(pid);
    if (getsockopt(0, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &len) || len != sizeof(token) ||
        getsockopt(0, SOL_LOCAL, LOCAL_PEERPID, &pid, &n) || n != sizeof(pid) ||
        pid <= 1 || pid != getppid()) return NO;
    NSData *audit = [NSData dataWithBytes:&token length:sizeof(token)];
    return validCode(@{(__bridge id)kSecGuestAttributeAudit: audit}, @PT_VAULT_PARENT);
}

static OSStatus operation(NSData *request, NSData **output) {
    if (request.length < 3) return errSecParam;
    const uint8_t *bytes = request.bytes;
    NSUInteger length = bytes[2], header = 3 + length;
    if (request.length < header || bytes[1] > 1) return errSecParam;
    NSString *key = [[NSString alloc] initWithBytes:bytes + 3 length:length encoding:NSASCIIStringEncoding];
    if (key.length < 36 || ![[NSUUID alloc] initWithUUIDString:[key substringToIndex:36]]) return errSecParam;
    NSString *suffix = [key substringFromIndex:36];
    if (suffix.length && (!bytes[1] || (![suffix isEqual:@".internet"] && ![suffix isEqual:@".activity"])))
        return errSecParam;
    NSString *service = bytes[1] ? @"dev.panetide.desktop.node.v1" : @"dev.panetide.desktop.login.v1";
    NSMutableDictionary *query = [@{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService:service, (__bridge id)kSecAttrAccount:key} mutableCopy];
#ifdef PT_TEST_KEYCHAIN
    // The integration test binary cannot access a login item, even on a miss.
    SecKeychainRef test = NULL;
    if (SecKeychainOpen(PT_TEST_KEYCHAIN, &test)) return errSecNotAvailable;
    query[(__bridge id)kSecMatchSearchList] = @[CFBridgingRelease(test)];
#endif
    switch (bytes[0]) {
        case 0: {
            query[(__bridge id)kSecReturnData] = @YES;
            CFTypeRef value = NULL;
            OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &value);
            *output = CFBridgingRelease(value);
            return status;
        }
        case 1: {
            NSData *data = [request subdataWithRange:NSMakeRange(header, request.length - header)];
            NSMutableDictionary *add = [query mutableCopy];
#ifdef PT_TEST_KEYCHAIN
            [add removeObjectForKey:(__bridge id)kSecMatchSearchList];
            add[(__bridge id)kSecUseKeychain] = (__bridge id)test;
#endif
            add[(__bridge id)kSecValueData] = data;
            OSStatus status = SecItemAdd((__bridge CFDictionaryRef)add, NULL);
            if (status != errSecDuplicateItem) return status;
            NSDictionary *patch = @{(__bridge id)kSecValueData:data};
            return SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)patch);
        }
        case 2: return SecItemDelete((__bridge CFDictionaryRef)query);
        default: return errSecParam;
    }
}

int main(void) {
    @autoreleasepool {
#ifdef PT_TEST_KEYCHAIN
        if (SecKeychainSetUserInteractionAllowed(false)) return 1;
#endif
        if (!trustedParent()) return 1;
        NSFileHandle *socket = [NSFileHandle fileHandleWithStandardInput];
        NSData *request = [socket readDataToEndOfFile], *result = nil;
        OSStatus status = operation(request, &result);
        [socket writeData:[NSData dataWithBytes:&status length:sizeof(status)]];
        if (!status && result) [socket writeData:result];
        return 0;
    }
}
#endif
