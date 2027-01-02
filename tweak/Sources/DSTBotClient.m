// Native Bot Client support (Documents/Distra/botclient.json + NSURLProtocol safety net
// + clean native Discord Bot REST helper).
//
// Most Discord API traffic runs through React Native's XMLHttpRequest, where Distra's JS
// BotClient engine rewrites Authorization/User-Agent headers and synthesizes composite
// user-only endpoints (/profile, /settings-proto, /threads/search, ...). This native layer:
//   1. loads botclient.json before Discord's bundle starts so JS has synchronous launch state,
//   2. catches any native iOS NSURLSession requests (push /devices, native /science, etc.)
//      carrying a bot token that bypassed JS, rewriting headers or stubbing bot-forbidden paths,
//   3. exposes `bot.fetchApi` on the native bridge so JS can validate bot tokens and query
//      Discord's REST API cleanly outside Discord's patched XHR stack.

#import "Distra.h"
#import <UserNotifications/UserNotifications.h>

static NSString *const kDSTBotHandledProperty = @"dev.distra.botclient.handled";
static NSString *const kDSTDefaultBotUserAgent = @"DiscordBot (https://github.com/Distra-client/Distra-iOS, " DISTRA_TWEAK_VERSION ")";

static NSDictionary *gBotConfig = nil;
static NSSet<NSString *> *gBotIds = nil;
static BOOL gBotEnabled = NO;
static NSString *gActiveBotId = nil;
static NSString *gBotUserAgent = nil;

static NSObject *DSTBotLock(void) {
    static NSObject *lock;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ lock = [NSObject new]; });
    return lock;
}

static NSURL *DSTBotConfigURL(void) {
    return [DSTRootURL() URLByAppendingPathComponent:@"botclient.json"];
}

static NSDictionary *DSTDefaultBotConfig(void) {
    return @{
        @"enabled": @NO,
        @"activeBotId": NSNull.null,
        @"botIds": @[],
        @"userAgent": kDSTDefaultBotUserAgent,
    };
}

static void DSTApplyBotConfigLocked(NSDictionary *raw) {
    NSMutableDictionary *merged = [DSTDefaultBotConfig() mutableCopy];
    if ([raw isKindOfClass:NSDictionary.class]) {
        if ([raw[@"enabled"] respondsToSelector:@selector(boolValue)]) {
            merged[@"enabled"] = @([raw[@"enabled"] boolValue]);
        }
        if ([raw[@"activeBotId"] isKindOfClass:NSString.class] && [(NSString *)raw[@"activeBotId"] length] > 0) {
            merged[@"activeBotId"] = raw[@"activeBotId"];
        } else {
            merged[@"activeBotId"] = NSNull.null;
        }
        if ([raw[@"botIds"] isKindOfClass:NSArray.class]) {
            NSMutableArray *cleanIds = [NSMutableArray array];
            for (id item in (NSArray *)raw[@"botIds"]) {
                if ([item isKindOfClass:NSString.class] && [(NSString *)item length] > 0) {
                    [cleanIds addObject:item];
                }
            }
            merged[@"botIds"] = cleanIds;
        }
        if ([raw[@"userAgent"] isKindOfClass:NSString.class] && [(NSString *)raw[@"userAgent"] length] > 0) {
            merged[@"userAgent"] = raw[@"userAgent"];
        }
    }
    gBotConfig = [merged copy];
    gBotEnabled = [merged[@"enabled"] boolValue];
    gActiveBotId = [merged[@"activeBotId"] isKindOfClass:NSString.class] ? merged[@"activeBotId"] : nil;
    gBotIds = [NSSet setWithArray:merged[@"botIds"]];
    gBotUserAgent = merged[@"userAgent"];
}

void DSTBotClientLoadSaved(void) {
    @synchronized (DSTBotLock()) {
        NSDictionary *saved = DSTReadJSONObject(DSTBotConfigURL());
        DSTApplyBotConfigLocked(saved);
    }
    [NSURLProtocol registerClass:NSClassFromString(@"DSTBotURLProtocol")];
}

NSDictionary *DSTBotClientConfig(void) {
    @synchronized (DSTBotLock()) {
        if (!gBotConfig) DSTApplyBotConfigLocked(DSTReadJSONObject(DSTBotConfigURL()));
        return gBotConfig;
    }
}

BOOL DSTBotClientSetConfig(NSDictionary *config, NSError **error) {
    if (![config isKindOfClass:NSDictionary.class]) {
        if (error) *error = DSTError(@"Bot config must be an object");
        return NO;
    }
    @synchronized (DSTBotLock()) {
        DSTApplyBotConfigLocked(config);
        return DSTWriteJSONObject(gBotConfig, DSTBotConfigURL(), error);
    }
}

#pragma mark - Token & Route Helpers

/** Extracts the numeric Snowflake ID from the first base64url segment of a Discord token. */
static NSString *DSTExtractUserIdFromToken(NSString *authHeader, NSString **outRawToken) {
    if (![authHeader isKindOfClass:NSString.class] || authHeader.length == 0) return nil;
    NSString *trimmed = [authHeader stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if ([[trimmed lowercaseString] hasPrefix:@"bearer "]) return nil;
    if ([[trimmed lowercaseString] hasPrefix:@"bot "]) {
        trimmed = [[trimmed substringFromIndex:4] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    }
    if (outRawToken) *outRawToken = trimmed;

    NSRange dot = [trimmed rangeOfString:@"."];
    if (dot.location == NSNotFound || dot.location == 0) return nil;
    NSString *part = [trimmed substringToIndex:dot.location];
    part = [[part stringByReplacingOccurrencesOfString:@"-" withString:@"+"]
                  stringByReplacingOccurrencesOfString:@"_" withString:@"/"];
    NSUInteger rem = part.length % 4;
    if (rem > 0) {
        part = [part stringByPaddingToLength:part.length + (4 - rem) withString:@"=" startingAtIndex:0];
    }
    NSData *decoded = [[NSData alloc] initWithBase64EncodedString:part options:0];
    if (!decoded.length) return nil;
    NSString *uid = [[NSString alloc] initWithData:decoded encoding:NSUTF8StringEncoding];
    if (!uid.length) return nil;
    NSCharacterSet *nonDigits = [NSCharacterSet.decimalDigitCharacterSet invertedSet];
    if ([uid rangeOfCharacterFromSet:nonDigits].location != NSNotFound) return nil;
    return uid;
}

static BOOL DSTIsDiscordAPIURL(NSURL *url) {
    NSString *host = url.host.lowercaseString;
    if (!host) return NO;
    BOOL isDiscordHost = [host isEqualToString:@"discord.com"]
        || [host isEqualToString:@"canary.discord.com"]
        || [host isEqualToString:@"ptb.discord.com"]
        || [host isEqualToString:@"discordapp.com"];
    if (!isDiscordHost) return NO;
    NSString *path = url.path;
    return [path hasPrefix:@"/api/"];
}

/** True when `authHeader` belongs to an active or known Bot token (never matches Bearer or normal user tokens). */
static BOOL DSTShouldTreatAuthAsBot(NSString *authHeader, NSString **outRawToken, NSString **outUserAgent) {
    if (!authHeader.length) return NO;
    NSString *trimmed = [authHeader stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if ([[trimmed lowercaseString] hasPrefix:@"bearer "]) return NO;
    BOOL alreadyPrefixed = [[trimmed lowercaseString] hasPrefix:@"bot "];
    NSString *rawToken = nil;
    NSString *uid = DSTExtractUserIdFromToken(trimmed, &rawToken);

    @synchronized (DSTBotLock()) {
        if (outUserAgent) *outUserAgent = gBotUserAgent ?: kDSTDefaultBotUserAgent;
        if (alreadyPrefixed) {
            if (outRawToken) *outRawToken = rawToken;
            return YES;
        }
        if (uid && [gBotIds containsObject:uid]) {
            if (outRawToken) *outRawToken = rawToken;
            return YES;
        }
        if (gBotEnabled && rawToken.length > 0) {
            if (!gActiveBotId || (uid && [uid isEqualToString:gActiveBotId])) {
                if (outRawToken) *outRawToken = rawToken;
                return YES;
            }
        }
    }
    return NO;
}

/** Endpoints that native iOS modules may hit directly which Discord rejects with 20001 for bots. */
static NSData *DSTNativeBlacklistedStubBody(NSString *path) {
    static NSArray<NSString *> *emptyObjectFragments;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        emptyObjectFragments = @[
            @"/science",
            @"/users/@me/devices",
            @"/users/@me/remote-auth",
            @"/outbound-promotions",
            @"/ack",
            @"/explicit-media",
            @"/cdn-cgi/challenge-platform",
            @"/users/@me/mfa",
            @"/users/@me/phone",
            @"/users/@me/disable",
            @"/users/@me/delete",
            @"/premium/subscriptions",
            @"/auth/conditional/",
            @"/messages-log/",
        ];
    });
    for (NSString *frag in emptyObjectFragments) {
        if ([path containsString:frag]) {
            return [@"{}" dataUsingEncoding:NSUTF8StringEncoding];
        }
    }
    if ([path containsString:@"/users/@me/relationships"] || [path containsString:@"/users/@me/connections"]) {
        return [@"[]" dataUsingEncoding:NSUTF8StringEncoding];
    }
    return nil;
}

#pragma mark - NSURLProtocol Safety Net

@interface DSTBotURLProtocol : NSURLProtocol
@property (nonatomic, strong) NSURLSessionDataTask *task;
@end

@implementation DSTBotURLProtocol

+ (NSURLSession *)forwardingSession {
    static NSURLSession *session;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
        // Exclude ourselves so forwarded requests never loop even without the request property.
        NSMutableArray *protocols = [NSMutableArray arrayWithArray:cfg.protocolClasses ?: @[]];
        [protocols removeObject:DSTBotURLProtocol.class];
        cfg.protocolClasses = protocols;
        session = [NSURLSession sessionWithConfiguration:cfg];
    });
    return session;
}

+ (BOOL)canInitWithRequest:(NSURLRequest *)request {
    if ([NSURLProtocol propertyForKey:kDSTBotHandledProperty inRequest:request]) return NO;
    if (!DSTIsDiscordAPIURL(request.URL)) return NO;

    NSString *auth = [request valueForHTTPHeaderField:@"Authorization"];
    if (!auth.length) return NO;

    NSString *rawToken = nil;
    NSString *ua = nil;
    if (!DSTShouldTreatAuthAsBot(auth, &rawToken, &ua)) return NO;

    // Native blacklisted endpoint -> intercept and return stub 200 OK.
    if (DSTNativeBlacklistedStubBody(request.URL.path) != nil) return YES;

    // If JS already rewrote Authorization to "Bot ...", let NSURLSession execute the
    // request directly without routing through NSURLProtocol (iOS NSURLSession strips
    // POST HTTPBody when handed to a custom NSURLProtocol, causing HTTP 400 code 50109).
    BOOL authReady = [[auth lowercaseString] hasPrefix:@"bot "];
    if (authReady) return NO;

    return YES;
}

+ (NSURLRequest *)canonicalRequestForRequest:(NSURLRequest *)request {
    return request;
}

- (void)startLoading {
    NSURLRequest *original = self.request;
    NSData *stub = DSTNativeBlacklistedStubBody(original.URL.path);
    if (stub) {
        NSHTTPURLResponse *resp = [[NSHTTPURLResponse alloc] initWithURL:original.URL
                                                              statusCode:200
                                                             HTTPVersion:@"HTTP/1.1"
                                                            headerFields:@{ @"Content-Type": @"application/json" }];
        [self.client URLProtocol:self didReceiveResponse:resp cacheStoragePolicy:NSURLCacheStorageNotAllowed];
        [self.client URLProtocol:self didLoadData:stub];
        [self.client URLProtocolDidFinishLoading:self];
        return;
    }

    NSString *rawToken = nil;
    NSString *botUA = nil;
    NSString *auth = [original valueForHTTPHeaderField:@"Authorization"];
    DSTShouldTreatAuthAsBot(auth, &rawToken, &botUA);

    NSMutableURLRequest *rewritten = [original mutableCopy];
    [NSURLProtocol setProperty:@YES forKey:kDSTBotHandledProperty inRequest:rewritten];
    if (rawToken.length) {
        [rewritten setValue:[@"Bot " stringByAppendingString:rawToken] forHTTPHeaderField:@"Authorization"];
    }
    if (botUA.length) {
        [rewritten setValue:botUA forHTTPHeaderField:@"User-Agent"];
    }
    [rewritten setValue:nil forHTTPHeaderField:@"Cookie"];
    [rewritten setValue:nil forHTTPHeaderField:@"Origin"];
    [rewritten setValue:nil forHTTPHeaderField:@"Referer"];

    __weak typeof(self) weakSelf = self;
    self.task = [[DSTBotURLProtocol forwardingSession] dataTaskWithRequest:rewritten completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (!strongSelf) return;
        if (error) {
            [strongSelf.client URLProtocol:strongSelf didFailWithError:error];
            return;
        }
        if ([response isKindOfClass:NSHTTPURLResponse.class]) {
            NSInteger status = ((NSHTTPURLResponse *)response).statusCode;
            if (status >= 400 && ([original.URL.path containsString:@"/attachments"] || [original.URL.path containsString:@"/messages"])) {
                NSString *snippet = data.length ? [[NSString alloc] initWithData:[data subdataWithRange:NSMakeRange(0, MIN((NSUInteger)240, data.length))] encoding:NSUTF8StringEncoding] : @"";
                DSTLogNative(@"Bot native HTTP %ld on %@ %@: %@", (long)status, original.HTTPMethod, original.URL.path, snippet ?: @"");
            }
        }
        if (response) {
            [strongSelf.client URLProtocol:strongSelf didReceiveResponse:response cacheStoragePolicy:NSURLCacheStorageNotAllowed];
        }
        if (data.length) {
            [strongSelf.client URLProtocol:strongSelf didLoadData:data];
        }
        [strongSelf.client URLProtocolDidFinishLoading:strongSelf];
    }];
    [self.task resume];
}

- (void)stopLoading {
    [self.task cancel];
    self.task = nil;
}

@end

NSURLSessionConfiguration *DSTBotClientWrapSessionConfiguration(NSURLSessionConfiguration *configuration) {
    if (!configuration) return configuration;
    Class proto = DSTBotURLProtocol.class;
    NSArray *existing = configuration.protocolClasses ?: @[];
    if ([existing containsObject:proto]) return configuration;
    NSMutableArray *updated = [NSMutableArray arrayWithObject:proto];
    [updated addObjectsFromArray:existing];
    configuration.protocolClasses = updated;
    return configuration;
}

#pragma mark - Clean Native Bot REST Call (Bridge `bot.fetchApi`)

void DSTBotClientFetchAPI(NSDictionary *options, void (^done)(id result, NSString *error)) {
    if (![options isKindOfClass:NSDictionary.class]) {
        return done(nil, @"Options must be an object");
    }
    NSString *urlString = [options[@"url"] isKindOfClass:NSString.class] ? options[@"url"] : nil;
    NSString *token = [options[@"token"] isKindOfClass:NSString.class] ? options[@"token"] : nil;
    NSString *method = [options[@"method"] isKindOfClass:NSString.class] ? options[@"method"] : @"GET";
    NSString *body = [options[@"body"] isKindOfClass:NSString.class] ? options[@"body"] : nil;

    NSURL *url = urlString ? [NSURL URLWithString:urlString] : nil;
    if (!url || !DSTIsDiscordAPIURL(url)) {
        return done(nil, @"Expected a Discord API URL");
    }

    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:15.0];
    req.HTTPMethod = method;
    [NSURLProtocol setProperty:@YES forKey:kDSTBotHandledProperty inRequest:req];

    if (token.length) {
        NSString *clean = [token stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if ([[clean lowercaseString] hasPrefix:@"bot "]) {
            clean = [[clean substringFromIndex:4] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        }
        [req setValue:[@"Bot " stringByAppendingString:clean] forHTTPHeaderField:@"Authorization"];
    }

    NSString *ua = nil;
    @synchronized (DSTBotLock()) {
        ua = gBotUserAgent ?: kDSTDefaultBotUserAgent;
    }
    [req setValue:ua forHTTPHeaderField:@"User-Agent"];
    if (body != nil) {
        [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
        req.HTTPBody = [body dataUsingEncoding:NSUTF8StringEncoding];
    }

    [[[DSTBotURLProtocol forwardingSession] dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        if (error) {
            return done(nil, error.localizedDescription ?: @"Network error");
        }
        NSInteger status = [response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response).statusCode : 0;
        NSString *text = data ? ([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"") : @"";
        done(@{
            @"status": @(status),
            @"ok": @(status >= 200 && status < 300),
            @"body": text,
        }, nil);
    }] resume];
}

void DSTBotClientPostLocalNotification(NSString *title, NSString *body) {
    if (![title isKindOfClass:NSString.class] && ![body isKindOfClass:NSString.class]) return;
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge)
                          completionHandler:^(BOOL granted, NSError *error) {
        if (!granted) return;
        UNMutableNotificationContent *content = [UNMutableNotificationContent new];
        content.title = [title isKindOfClass:NSString.class] ? title : @"Discord Bot";
        content.body = [body isKindOfClass:NSString.class] ? body : @"New message";
        content.sound = [UNNotificationSound defaultSound];
        NSString *identifier = [NSString stringWithFormat:@"distra-bot-%@", NSUUID.UUID.UUIDString];
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:identifier content:content trigger:nil];
        [center addNotificationRequest:request withCompletionHandler:nil];
    }];
}
