// Lusha Timer: a countdown in the Mac menu bar.
//
// The native side of the app: the menu bar item, the shortcut Control+Option+T, the timer window and the alarm. The
// countdown is TypeScript (src/timer-helper/host.ts) running in JavaScriptCore; the window is a small page
// (src/renderer/timer.*) in a web view, served only from the app bundle. No network, no microphone.
//
// Opened outside Applications it offers to move itself there, then asks the Mac to start it at login and again after
// a crash. It is removed the Mac's own way (hold Command and drag the icon out of the menu bar) or with a two-finger
// click on the icon, which shows a Remove button. The alarm plays through the Mac's own sound system.
#import <Carbon/Carbon.h>
#import <Cocoa/Cocoa.h>
#import <JavaScriptCore/JavaScriptCore.h>
#import <WebKit/WebKit.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <math.h>
#include <dlfcn.h>

static NSString *originalPath(NSString *path);
static NSString *agentFile(void);
static int launchctl(NSArray<NSString *> *arguments);
int lusha_audio_report(char *out, size_t size);
int lusha_audio_set(unsigned wanted, double volume, int muted_flag, char *out, size_t size);

static NSString *const PAGE = @"lusha-timer://app/timer.html";
// The login item.
static NSString *const PUBLIC_LABEL = @"com.lukajankovic.timer";

@interface TimerPanel : NSPanel
/** Told of every click before the window handles it (the alarm's clicks go to the diary). */
@property(copy) void (^mouseDown)(NSEvent *event);
@end
@implementation TimerPanel
- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)canBecomeMainWindow { return NO; }
- (void)sendEvent:(NSEvent *)event {
    if (self.mouseDown && (event.type == NSEventTypeLeftMouseDown || event.type == NSEventTypeRightMouseDown)) self.mouseDown(event);
    [super sendEvent:event];
}
@end

// The alarm opens without taking the keyboard, and the Mac spent the first click on such a window only on bringing it
// forward; the page never saw that click. The window now takes it at once.
@interface TimerWebView : WKWebView
@end
@implementation TimerWebView
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
@end

// Remove looks like the Mac's own: the word in a glass bubble, and a blue one inside only while the pointer is over it.
// Like the Mac's it is a click; Return does nothing. Rounded corners, about 11 points as on the Mac's; the blue sits 4
// points inside the glass rim and its corners follow the outside (11 - 4).
static const CGFloat RemoveCorner = 11, RemoveInset = 4, RemoveInnerCorner = RemoveCorner - RemoveInset;
@interface RemovePill : NSButton
@property BOOL hover;
@property(strong) NSTrackingArea *tracking;
@end
@implementation RemovePill
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (self.tracking) [self removeTrackingArea:self.tracking];
    self.tracking = [[NSTrackingArea alloc] initWithRect:NSZeroRect options:NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect owner:self userInfo:nil];
    [self addTrackingArea:self.tracking];
}
- (void)mouseEntered:(NSEvent *)event { (void)event; self.hover = YES; self.needsDisplay = YES; }
- (void)mouseExited:(NSEvent *)event { (void)event; self.hover = NO; self.needsDisplay = YES; }
- (void)drawRect:(NSRect)dirty {
    (void)dirty;
    NSRect bounds = self.bounds;
    BOOL lit = self.hover || self.isHighlighted;
    if (lit) {
        NSRect inner = NSInsetRect(bounds, RemoveInset, RemoveInset);
        [NSColor.controlAccentColor setFill];
        [[NSBezierPath bezierPathWithRoundedRect:inner xRadius:RemoveInnerCorner yRadius:RemoveInnerCorner] fill];
    }
    NSDictionary *look = @{NSFontAttributeName: [NSFont systemFontOfSize:13 weight:NSFontWeightMedium], NSForegroundColorAttributeName: lit ? NSColor.whiteColor : NSColor.labelColor};
    NSSize text = [self.title sizeWithAttributes:look];
    [self.title drawAtPoint:NSMakePoint(round((NSWidth(bounds) - text.width) / 2), round((NSHeight(bounds) - text.height) / 2)) withAttributes:look];
}
@end

// The Remove button, under the icon like the Mac's own; Escape or a click elsewhere closes it.
@interface RemoveBubble : TimerPanel
@end
@implementation RemoveBubble
- (void)cancelOperation:(id)sender { (void)sender; [self orderOut:nil]; }
@end

@interface TimerHelper : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKScriptMessageHandlerWithReply, WKURLSchemeHandler>
@property(strong) NSStatusItem *item;
@property(strong) TimerPanel *panel;
@property(strong) WKWebView *web;
@property(strong) JSContext *js;
@property(strong) JSValue *host;
@property(strong) NSMutableArray<NSString *> *pending;
@property(strong) NSMutableDictionary<NSString *, NSImage *> *icons;
@property(strong) NSString *resources;
@property(strong) NSString *dataDirectory;
@property(strong) NSTimer *ticker;
@property(strong) id<NSObject> activity;
@property(strong) dispatch_source_t terminateSource;
@property(strong) NSString *probe;
@property(strong) NSMutableDictionary *probeLog;
@property(strong) NSMutableArray *probeEvents;
@property(strong) NSString *probeAudio;
@property(strong) NSSound *alarmSound;
@property(strong) NSString *diaryDirectory;
@property(strong) RemoveBubble *removeBubble;
@property(strong) RemovePill *removePill;
@property BOOL removing;
@property IOPMAssertionID awakeAssertion;
@property BOOL loaded;
@property BOOL probed;
@end

static OSStatus hotKeyPressed(EventHandlerCallRef next, EventRef event, void *data) {
    (void)next; (void)event;
    TimerHelper *helper = (__bridge TimerHelper *)data;
    dispatch_async(dispatch_get_main_queue(), ^{ [helper.host invokeMethod:@"toggle" withArguments:@[@NO]]; });
    return noErr;
}

@implementation TimerHelper

- (void)applicationDidFinishLaunching:(NSNotification *)note {
    (void)note;
    // A self-check for the build (scripts/timer-helper-check.mjs): its own data folder, the window kept off screen, no
    // shortcut, and stand-ins for the Mac's volume, so nothing on the Mac is touched.
    NSDictionary *environment = NSProcessInfo.processInfo.environment;
    self.probe = environment[@"LUSHA_TIMER_PROBE"];
    if (self.probe && !environment[@"LUSHA_TIMER_DATA"]) exit(2);
    // Opened by hand, it first offers to move itself to Applications, then asks the Mac to start it at
    // login (and again after a crash) and hands over.
    BOOL fromLogin = [environment[@"XPC_SERVICE_NAME"] isEqualToString:PUBLIC_LABEL];
    if (!self.probe && !fromLogin) {
        NSString *executable = [self offerMove] ?: originalPath(NSBundle.mainBundle.executablePath);
        if ([self handOverToLogin:executable]) exit(0);
    }
    // One helper at a time. The copy the Mac started at login stays: the copy that handed over to it may still be
    // on its way out.
    NSString *bundleId = NSBundle.mainBundle.bundleIdentifier ?: @"";
    for (NSRunningApplication *other in [NSRunningApplication runningApplicationsWithBundleIdentifier:bundleId]) {
        if (self.probe || fromLogin || other.terminated) continue;
        if (other.processIdentifier != NSProcessInfo.processInfo.processIdentifier) { exit(0); }
    }
    self.resources = NSBundle.mainBundle.resourcePath;
    NSString *home = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/Lusha Timer"];
    self.dataDirectory = self.probe ? environment[@"LUSHA_TIMER_DATA"] : home;
    // A diary of what happened and when (no text), only when asked for with --diary.
    BOOL diary = [NSProcessInfo.processInfo.arguments containsObject:@"--diary"] || environment[@"LUSHA_TIMER_DIARY"];
    if (diary) self.diaryDirectory = [self.dataDirectory stringByAppendingPathComponent:@"diary"];
    self.probeLog = [NSMutableDictionary dictionary];
    self.probeEvents = [NSMutableArray array];
    self.probeAudio = @"{\"device\":7,\"transport\":\"speakers\",\"volume\":0.4,\"muted\":false,\"micInUse\":false}";
    [NSFileManager.defaultManager createDirectoryAtPath:self.dataDirectory withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions: @0700} error:nil];
    [self prepareDiary];
    // Sleep and wake go into the diary: a missed alarm can then be explained.
    NSNotificationCenter *workspace = NSWorkspace.sharedWorkspace.notificationCenter;
    [workspace addObserverForName:NSWorkspaceWillSleepNotification object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *n) { (void)n; [self diaryEvent:@"mac-sleep"]; }];
    [workspace addObserverForName:NSWorkspaceDidWakeNotification object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *n) { (void)n; [self diaryEvent:@"mac-wake"]; }];
    self.pending = [NSMutableArray array];
    self.icons = [NSMutableDictionary dictionary];
    // A timer must ring on time: macOS must not put this quiet helper to sleep (App Nap) while the Mac is awake.
    self.activity = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep reason:@"Lusha timer"];
    [self makeStatusItem];
    [self makePanel];
    [self makeScript];
    if (!self.probe) [self registerShortcut];
    self.ticker = [NSTimer timerWithTimeInterval:0.5 repeats:YES block:^(NSTimer *timer) { (void)timer; [self.host invokeMethod:@"tick" withArguments:@[]]; }];
    self.ticker.tolerance = 0.05;
    [NSRunLoop.mainRunLoop addTimer:self.ticker forMode:NSRunLoopCommonModes];
    // launchd stops the helper with SIGTERM: the volume goes back first.
    signal(SIGTERM, SIG_IGN);
    self.terminateSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.terminateSource, ^{ [NSApp terminate:nil]; });
    dispatch_resume(self.terminateSource);
}

- (void)applicationWillTerminate:(NSNotification *)note {
    (void)note;
    [self.host invokeMethod:@"close" withArguments:@[]];
    [self awake:NO];
    // Removed: its own folder goes last, after the countdown has written its final state.
    if (self.removing && !self.probe) [NSFileManager.defaultManager removeItemAtPath:self.dataDirectory error:nil];
}

#pragma mark Menu bar

- (void)makeStatusItem {
    self.item = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    self.item.autosaveName = @"lusha-timer";
    NSStatusBarButton *button = self.item.button;
    button.imagePosition = NSImageLeft;
    button.font = [NSFont monospacedDigitSystemFontOfSize:NSFont.systemFontSize weight:NSFontWeightRegular];
    button.toolTip = @"Lusha timer";
    button.target = self;
    button.action = @selector(clicked:);
    [button sendActionOn:NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp];
    // The icon may be dragged out of the menu bar with Command held, as the Mac allows for its own icons; that removes
    // the timer (removeFromMac). The Mac remembers a removed icon, so it is shown again at every start.
    self.item.behavior = NSStatusItemBehaviorRemovalAllowed;
    self.item.visible = YES;
    [self.item addObserver:self forKeyPath:@"visible" options:NSKeyValueObservingOptionNew context:NULL];
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object change:(NSDictionary *)change context:(void *)context {
    (void)change; (void)context;
    if (object == self.item && [keyPath isEqualToString:@"visible"] && !self.item.visible) [self removeFromMac];
}

- (void)clicked:(id)sender {
    (void)sender;
    // A two-finger click (or Control-click) on the icon shows the Remove button.
    NSEvent *event = NSApp.currentEvent;
    if ((event.type == NSEventTypeRightMouseUp || (event.modifierFlags & NSEventModifierFlagControl))) {
        [self showRemove];
        return;
    }
    [self.host invokeMethod:@"toggle" withArguments:@[@YES]];
}

- (void)showRemove {
    if (!self.removeBubble) {
        RemoveBubble *bubble = [[RemoveBubble alloc] initWithContentRect:NSMakeRect(0, 0, 120, 48) styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
        bubble.level = NSPopUpMenuWindowLevel;
        bubble.opaque = NO;
        bubble.backgroundColor = NSColor.clearColor;
        bubble.hasShadow = YES;
        bubble.floatingPanel = YES;
        bubble.hidesOnDeactivate = NO;
        bubble.releasedWhenClosed = NO;
        bubble.animationBehavior = NSWindowAnimationBehaviorNone;
        bubble.collectionBehavior = self.panel.collectionBehavior;
        bubble.delegate = self;
        // The Mac's size, measured on its own Remove: 84 x 33 points.
        NSRect frame = NSMakeRect(0, 0, 84, 33);
        RemovePill *pill = [[RemovePill alloc] initWithFrame:frame];
        pill.title = @"Remove";
        pill.bordered = NO;
        pill.target = self;
        pill.action = @selector(removeClicked:);
        pill.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        if (@available(macOS 26.0, *)) {
            NSGlassEffectView *glass = [[NSGlassEffectView alloc] initWithFrame:frame];
            glass.cornerRadius = RemoveCorner;
            glass.contentView = pill;
            bubble.contentView = glass;
        } else {
            // Before macOS 26 there is no glass: the same shape on the menu's own frosted background.
            NSVisualEffectView *frost = [[NSVisualEffectView alloc] initWithFrame:frame];
            frost.material = NSVisualEffectMaterialMenu;
            frost.blendingMode = NSVisualEffectBlendingModeBehindWindow;
            frost.state = NSVisualEffectStateActive;
            frost.wantsLayer = YES;
            frost.layer.cornerRadius = RemoveCorner;
            frost.layer.cornerCurve = kCACornerCurveContinuous;
            frost.layer.masksToBounds = YES;
            [frost addSubview:pill];
            bubble.contentView = frost;
        }
        [bubble setContentSize:frame.size];
        self.removePill = pill;
        self.removeBubble = bubble;
    }
    NSWindow *bar = self.item.button.window;
    NSScreen *screen = bar.screen ?: NSScreen.mainScreen;
    NSRect area = screen.visibleFrame, anchor = bar ? bar.frame : NSMakeRect(NSMaxX(area) - 40, NSMaxY(area), 30, 22);
    NSSize size = self.removeBubble.frame.size;
    CGFloat x = MIN(MAX(NSMidX(anchor) - size.width / 2, NSMinX(area) + 6), NSMaxX(area) - size.width - 6);
    if (self.probe) {
        x = -20000;
        [self.probeEvents addObject:@"remove button"];
        [self.probeEvents addObject:[self.removeBubble.contentView isKindOfClass:NSVisualEffectView.class] ? @"remove frost" : @"remove glass"];
    }
    // As the Mac's: blue only once the pointer is over it.
    self.removePill.hover = NO;
    self.removePill.needsDisplay = YES;
    [self.removeBubble setFrameOrigin:NSMakePoint(round(x), NSMaxY(area) - 4 - size.height)];
    // The timer's own window closes, as when anything else is clicked.
    [self.removeBubble makeKeyAndOrderFront:nil];
}

- (void)removeClicked:(id)sender {
    (void)sender;
    [self removeFromMac];
}

// Remove takes the timer off this Mac: the icon leaves the menu bar, the Mac stops starting it at login, its folder goes
// and it quits. Opening the app again brings it back; the app itself goes to the Trash by hand, like any app.
- (void)removeFromMac {
    if (self.removing) return;
    self.removing = YES;
    [self.removeBubble orderOut:nil];
    [self.panel orderOut:nil];
    [self diaryEvent:@"user-remove"];
    if (self.probe) { [self.probeEvents addObject:@"removed"]; return; }
    if (self.item.visible) self.item.visible = NO;
    [NSFileManager.defaultManager removeItemAtPath:agentFile() error:nil];
    // The login item ends this copy too (SIGTERM, handled below as a normal quit); it is not waited for here.
    NSTask *bootout = [NSTask new];
    bootout.executableURL = [NSURL fileURLWithPath:@"/bin/launchctl"];
    bootout.arguments = @[@"bootout", [NSString stringWithFormat:@"gui/%u/%@", getuid(), PUBLIC_LABEL]];
    bootout.standardOutput = NSFileHandle.fileHandleWithNullDevice;
    bootout.standardError = NSFileHandle.fileHandleWithNullDevice;
    [bootout launchAndReturnError:nil];
    [NSApp terminate:nil];
}

- (void)setTitle:(NSString *)title {
    self.item.button.title = title.length ? [@" " stringByAppendingString:title] : @"";
}

// The icon's pixels come from src/main/timer-icon.ts (alpha only); red is the alarm red, everything else follows the
// menu bar's own light or dark color (a template image).
- (void)setIcon:(NSString *)key alpha:(JSValue *)alpha red:(BOOL)red {
    NSImage *image = self.icons[key];
    if (!image && alpha.isArray) {
        NSArray<NSNumber *> *values = alpha.toArray;
        const NSInteger size = 36;
        if ((NSInteger)values.count != size * size) return;
        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:size pixelsHigh:size bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:size * 4 bitsPerPixel:32];
        unsigned char *pixels = bitmap.bitmapData;
        for (NSInteger index = 0; index < size * size; index++) {
            unsigned a = values[index].unsignedIntValue & 0xff;
            pixels[index * 4] = red ? (unsigned char)(0xe5 * a / 255) : 0;
            pixels[index * 4 + 1] = red ? (unsigned char)(0x48 * a / 255) : 0;
            pixels[index * 4 + 2] = red ? (unsigned char)(0x4d * a / 255) : 0;
            pixels[index * 4 + 3] = (unsigned char)a;
        }
        image = [[NSImage alloc] initWithSize:NSMakeSize(18, 18)];
        [image addRepresentation:bitmap];
        image.template = !red;
        self.icons[key] = image;
    }
    if (image) self.item.button.image = image;
    if (self.probe) [self.probeEvents addObject:[@"icon " stringByAppendingString:key]];
}

- (void)registerShortcut {
    EventTypeSpec spec = {kEventClassKeyboard, kEventHotKeyPressed};
    InstallApplicationEventHandler(&hotKeyPressed, 1, &spec, (__bridge void *)self, NULL);
    EventHotKeyID identifier = {'LTmr', 1};
    EventHotKeyRef reference = NULL;
    if (RegisterEventHotKey(kVK_ANSI_T, controlKey | optionKey, identifier, GetApplicationEventTarget(), 0, &reference) != noErr)
        NSLog(@"Lusha timer: Control+Option+T is taken; the menu bar item still opens the timer");
}

#pragma mark Window

- (void)makePanel {
    self.panel = [[TimerPanel alloc] initWithContentRect:NSMakeRect(0, 0, 340, 206) styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
    self.panel.level = NSPopUpMenuWindowLevel;
    self.panel.opaque = NO;
    self.panel.backgroundColor = NSColor.clearColor;
    self.panel.hasShadow = YES;
    self.panel.floatingPanel = YES;
    self.panel.hidesOnDeactivate = NO;
    self.panel.becomesKeyOnlyIfNeeded = NO;
    __weak TimerHelper *weakSelf = self;
    self.panel.mouseDown = ^(NSEvent *event) { [weakSelf noteAlarmClick:event]; };
    self.panel.releasedWhenClosed = NO;
    // Shows and hides at once, no fading.
    self.panel.animationBehavior = NSWindowAnimationBehaviorNone;
    self.panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorTransient;
    self.panel.delegate = self;
    NSView *content = self.panel.contentView;
    content.wantsLayer = YES;
    // The same corners as the page (src/renderer/timer.css), so the shadow follows them.
    content.layer.cornerRadius = 18;
    content.layer.masksToBounds = YES;

    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    [config setURLSchemeHandler:self forURLScheme:@"lusha-timer"];
    NSString *bridge = [NSString stringWithContentsOfFile:[self.resources stringByAppendingPathComponent:@"timer/bridge.js"] encoding:NSUTF8StringEncoding error:nil];
    if (bridge) [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:bridge injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"timer"];
    self.web = [[TimerWebView alloc] initWithFrame:content.bounds configuration:config];
    self.web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    @try { [self.web setValue:@NO forKey:@"drawsBackground"]; } @catch (NSException *error) { (void)error; }
    self.web.navigationDelegate = self;
    [content addSubview:self.web];
    [self.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:PAGE]]];
}

// Right under the timer in the menu bar.
- (void)showWidth:(double)width height:(double)height focus:(BOOL)focus {
    NSWindow *bar = self.item.button.window;
    NSScreen *screen = bar.screen ?: NSScreen.mainScreen;
    NSRect area = screen.visibleFrame, anchor = bar ? bar.frame : NSMakeRect(NSMaxX(area) - 40, NSMaxY(area), 30, 22);
    CGFloat x = NSMidX(anchor) - width / 2;
    x = MIN(MAX(x, NSMinX(area) + 6), NSMaxX(area) - width - 6);
    if (self.probe) { x = -20000; focus = NO; [self.probeEvents addObject:[NSString stringWithFormat:@"show %.0fx%.0f", width, height]]; }
    [self.panel setFrame:NSMakeRect(round(x), NSMaxY(area) - 6 - height, width, height) display:YES];
    if (focus) {
        [self.panel makeKeyAndOrderFront:nil];
        [self.panel makeFirstResponder:self.web];
    } else {
        // The alarm: in front, without taking the keyboard from the app in use.
        [self.panel orderFrontRegardless];
    }
    [self.panel invalidateShadow];
}

- (void)windowDidResignKey:(NSNotification *)note {
    if (note.object == self.removeBubble) { [self.removeBubble orderOut:nil]; return; }
    [self.host invokeMethod:@"blurred" withArguments:@[]];
}

- (void)emit:(NSString *)channel json:(NSString *)json {
    if (![@[@"state", @"opened", @"beep", @"hush"] containsObject:channel]) return;
    NSString *script = [NSString stringWithFormat:@"window.__lushaTimerEmit&&window.__lushaTimerEmit('%@',%@)", channel, json.length ? json : @"null"];
    if (self.loaded) [self.web evaluateJavaScript:script completionHandler:nil];
    else [self.pending addObject:script];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)webView; (void)navigation;
    self.loaded = YES;
    if (self.probe && !self.probed) { self.probed = YES; dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.4 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{ [self runProbe]; }); }
    for (NSString *script in self.pending) [self.web evaluateJavaScript:script completionHandler:nil];
    [self.pending removeAllObjects];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decision {
    (void)webView;
    decision([action.request.URL.absoluteString isEqualToString:PAGE] && action.targetFrame.isMainFrame ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    self.loaded = NO;
    [webView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:PAGE]]];
}

// Only the three files of the timer page, from this bundle.
- (void)webView:(WKWebView *)webView startURLSchemeTask:(id<WKURLSchemeTask>)task {
    (void)webView;
    NSURL *url = task.request.URL;
    NSDictionary<NSString *, NSString *> *types = @{@"/timer.html": @"text/html", @"/timer.css": @"text/css", @"/timer.js": @"text/javascript"};
    NSString *type = [url.host isEqualToString:@"app"] ? types[url.path] : nil;
    NSData *data = type ? [NSData dataWithContentsOfFile:[[self.resources stringByAppendingPathComponent:@"timer"] stringByAppendingPathComponent:url.path.lastPathComponent]] : nil;
    if (!data) { [task didFailWithError:[NSError errorWithDomain:NSURLErrorDomain code:NSURLErrorFileDoesNotExist userInfo:nil]]; return; }
    NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc] initWithURL:url statusCode:200 HTTPVersion:@"HTTP/1.1"
        headerFields:@{@"Content-Type": [type stringByAppendingString:@"; charset=utf-8"], @"Content-Length": [NSString stringWithFormat:@"%lu", (unsigned long)data.length], @"Cache-Control": @"no-store"}];
    [task didReceiveResponse:response];
    [task didReceiveData:data];
    [task didFinish];
}

- (void)webView:(WKWebView *)webView stopURLSchemeTask:(id<WKURLSchemeTask>)task { (void)webView; (void)task; }

// The page asks the countdown (state, start, stop, pause, …); only the timer page itself may ask.
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message replyHandler:(void (^)(id, NSString *))reply {
    (void)controller;
    NSDictionary *body = [message.body isKindOfClass:NSDictionary.class] ? message.body : nil;
    if (!message.frameInfo.isMainFrame || ![message.frameInfo.request.URL.absoluteString isEqualToString:PAGE] || ![body[@"action"] isKindOfClass:NSString.class]) {
        reply(nil, @"TIMER_FORBIDDEN");
        return;
    }
    id value = [body[@"value"] isKindOfClass:NSNumber.class] ? body[@"value"] : NSNull.null;
    self.js.exception = nil;
    JSValue *result = [self.host invokeMethod:@"call" withArguments:@[body[@"action"], value]];
    if (self.js.exception || !result.isString) { self.js.exception = nil; reply(nil, @"TIMER_FORBIDDEN"); return; }
    reply(result.toString, nil);
}

#pragma mark Awake

// While a timer counts down the Mac does not fall asleep by itself, so the alarm comes on time on battery too. The
// screen may still turn off, and a closed lid still puts the Mac to sleep.
- (void)awake:(BOOL)on {
    if (self.probe) [self.probeEvents addObject:on ? @"awake on" : @"awake off"];
    if (on == (self.awakeAssertion != kIOPMNullAssertionID)) return;
    if (on) {
        IOPMAssertionID assertion = kIOPMNullAssertionID;
        if (IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep, kIOPMAssertionLevelOn, CFSTR("Lusha timer is counting down"), &assertion) == kIOReturnSuccess)
            self.awakeAssertion = assertion;
    } else {
        IOPMAssertionRelease(self.awakeAssertion);
        self.awakeAssertion = kIOPMNullAssertionID;
    }
}

static void writePrivate(NSString *file, NSString *text) {
    NSString *temporary = [file stringByAppendingString:@".tmp"];
    if ([text writeToFile:temporary atomically:NO encoding:NSUTF8StringEncoding error:nil]) {
        chmod(temporary.fileSystemRepresentation, 0600);
        rename(temporary.fileSystemRepresentation, file.fileSystemRepresentation);
    }
}

#pragma mark Countdown (JavaScriptCore)

- (void)makeScript {
    self.js = [JSContext new];
    self.js.exceptionHandler = ^(JSContext *context, JSValue *error) { context.exception = error; NSLog(@"Lusha timer: %@", error); };
    __weak TimerHelper *weak = self;
    JSValue *native = [JSValue valueWithNewObjectInContext:self.js];
    NSString *file = [self.dataDirectory stringByAppendingPathComponent:@"timer.json"];
    native[@"load"] = ^NSString *{ return [NSString stringWithContentsOfFile:file encoding:NSUTF8StringEncoding error:nil] ?: @""; };
    native[@"save"] = ^(NSString *json) { writePrivate(file, json); };
    // What the alarm changed in the volume, for as long as it is raised (a crash must not leave the Mac loud).
    NSString *raised = [self.dataDirectory stringByAppendingPathComponent:@"timer-volume.json"];
    native[@"loadRaised"] = ^NSString *{ return [NSString stringWithContentsOfFile:raised encoding:NSUTF8StringEncoding error:nil] ?: @""; };
    native[@"saveRaised"] = ^(NSString *json) {
        if (json.length) writePrivate(raised, json);
        else unlink(raised.fileSystemRepresentation);
    };
    native[@"awake"] = ^(BOOL on) { [weak awake:on]; };
    native[@"alarm"] = ^BOOL(BOOL on) { return [weak alarm:on]; };
    native[@"log"] = ^(NSString *json) { [weak diaryWrite:json]; };
    native[@"title"] = ^(NSString *title) { [weak setTitle:title]; };
    native[@"icon"] = ^(NSString *key, JSValue *alpha, BOOL red) { [weak setIcon:key alpha:alpha red:red]; };
    native[@"show"] = ^(double width, double height, BOOL focus) { [weak showWidth:width height:height focus:focus]; };
    native[@"hide"] = ^{ [weak.panel orderOut:nil]; };
    native[@"visible"] = ^BOOL { return weak.panel.visible; };
    native[@"panel"] = ^(NSString *channel, NSString *json) { [weak emit:channel json:json]; };
    native[@"audioRoute"] = ^NSString *{
        if (weak.probe) return weak.probeAudio;
        char out[256];
        return lusha_audio_report(out, sizeof out) == 0 ? @(out) : @"";
    };
    native[@"audioSet"] = ^NSString *(double device, double volume, BOOL muted) {
        if (weak.probe) {
            [weak.probeEvents addObject:[NSString stringWithFormat:@"volume %.2f %@", volume, muted ? @"muted" : @"on"]];
            weak.probeAudio = [NSString stringWithFormat:@"{\"device\":%.0f,\"transport\":\"speakers\",\"volume\":%.4f,\"muted\":%@,\"micInUse\":false}", device, volume, muted ? @"true" : @"false"];
            return weak.probeAudio;
        }
        char out[256];
        return device >= 0 && device <= UINT32_MAX && lusha_audio_set((unsigned)device, volume, muted ? 1 : 0, out, sizeof out) == 0 ? @(out) : @"";
    };
    self.js[@"native"] = native;
    NSString *source = [NSString stringWithContentsOfFile:[self.resources stringByAppendingPathComponent:@"timer/host.js"] encoding:NSUTF8StringEncoding error:nil];
    [self.js evaluateScript:source ?: @"" withSourceURL:[NSURL URLWithString:@"lusha-timer://app/host.js"]];
    self.host = self.js[@"lushaHost"];
    if (self.host.isUndefined) { NSLog(@"Lusha timer: the countdown did not load"); exit(1); }
}

#pragma mark Self-check

- (void)probe:(NSString *)name script:(NSString *)body then:(void (^)(void))next {
    [self.web callAsyncJavaScript:body arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id result, NSError *error) {
        self.probeLog[name] = error ? [@"error: " stringByAppendingString:error.localizedDescription] : (result ?: NSNull.null);
        next();
    }];
}

- (void)after:(double)seconds run:(void (^)(void))next {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(seconds * NSEC_PER_SEC)), dispatch_get_main_queue(), next);
}

// Goes on once the condition holds (looked at every 0.1 s), or after `seconds` at the latest.
- (void)until:(BOOL (^)(void))condition within:(double)seconds run:(void (^)(void))next {
    if (condition() || seconds <= 0) { next(); return; }
    [self after:0.1 run:^{ [self until:condition within:seconds - 0.1 run:next]; }];
}

- (void)note:(NSString *)name {
    self.probeLog[name] = @{@"title": self.item.button.title ?: @"", @"visible": @(self.panel.visible), @"events": [self.probeEvents copy]};
    [self.probeEvents removeAllObjects];
}

// What the page shows, read from its own elements.
static NSString *const LOOK = @"const $=id=>document.getElementById(id);return JSON.stringify({alarm:!$('alarm').hidden,title:$('alarm-title').textContent,ok:!$('alarm-ok').hidden,extend:!$('extend').hidden,flash:$('card').classList.contains('flash'),reset:$('reset').hidden?'hidden':$('reset').disabled?'dimmed':'on',line:$('line').textContent})";

- (void)runProbe {
    [self probe:@"bridge" script:@"return typeof window.lushaTimer+','+typeof window.__lushaTimerEmit" then:^{
    [self probe:@"audio" script:@"const c=new AudioContext();try{await c.resume()}catch(e){}const s=c.state;await c.close();return s" then:^{
    [self after:2.6 run:^{
    [self note:@"warn-native"];
    [self probe:@"warn" script:LOOK then:^{
    [self probe:@"ok" script:@"document.getElementById('alarm-ok').click();await new Promise(r=>setTimeout(r,300));return JSON.stringify(await window.lushaTimer.call('state'))" then:^{
    [self note:@"ok-native"];
    [self probe:@"after-ok" script:LOOK then:^{
    [self probe:@"stopped" script:@"await window.lushaTimer.call('stop');document.getElementById('card').dispatchEvent(new Event('x'));window.__lushaTimerEmit('opened',await window.lushaTimer.call('state'));await new Promise(r=>setTimeout(r,100));const $=id=>document.getElementById(id);const a=$('reset').disabled;document.querySelector('.quick[data-minutes=\"30\"]').click();const b=$('reset').disabled;$('reset').click();const c=$('reset').disabled;return JSON.stringify({hidden:$('reset').hidden,before:a,afterChip:b,afterReset:c,line:$('line').textContent})" then:^{
    [self note:@"stop-native"];
    [self probe:@"end-start" script:@"return JSON.stringify(await window.lushaTimer.call('start-at',Date.now()+1500))" then:^{
    // Waits for the end's second red blink (at most 6 s). A fixed 2.8 s missed it on a busy Mac: the icon turns red at
    // the end, normal half a second later and red again a second after the end, which with the half-second tick can
    // fall just after 2.8 s, and that blink then landed in the +5 step.
    [self until:^BOOL{ return [self.probeEvents indexesOfObjectsPassingTest:^BOOL(NSString *event, NSUInteger index, BOOL *stop) { (void)index; (void)stop; return [event isEqualToString:@"icon red"]; }].count >= 2; } within:6 run:^{
    [self note:@"end-native"];
    [self probe:@"end" script:LOOK then:^{
    // A click on the alarm, as the Mac delivers one, while the alarm window has no keyboard: it silences at once.
    [self.probeEvents removeAllObjects];
    self.probeLog[@"first-click-key"] = @(self.panel.isKeyWindow);
    [self sendClickToPanel];
    [self after:0.5 run:^{
    [self note:@"first-click-native"];
    [self probe:@"first-click" script:@"return JSON.stringify(await window.lushaTimer.call('state'))" then:^{
    // Only what follows the +5 click counts for extend-native; until then the icon is still blinking.
    [self.probeEvents removeAllObjects];
    [self probe:@"extend" script:@"document.querySelector('#extend .quick[data-minutes=\"5\"]').click();await new Promise(r=>setTimeout(r,300));return JSON.stringify(await window.lushaTimer.call('state'))" then:^{
    [self after:0.6 run:^{
    [self note:@"extend-native"];
    [self probe:@"forbidden" script:@"try{await window.lushaTimer.call('format-disk');return 'allowed'}catch(e){return String(e)}" then:^{
        // A two-finger click shows Remove, and Remove takes the timer away.
        [self showRemove]; [self removeClicked:nil]; [self note:@"remove-native"];
        NSData *json = [NSJSONSerialization dataWithJSONObject:self.probeLog options:NSJSONWritingPrettyPrinted | NSJSONWritingSortedKeys error:nil];
        [json writeToFile:self.probe atomically:YES];
        [NSApp terminate:nil];
    }]; }]; }]; }]; }]; }]; }]; }]; }]; }]; }]; }]; }]; }]; }];
}

// A mouse click in the middle of the timer window, handed to the window as the Mac hands over a real one.
- (void)sendClickToPanel {
    NSPoint point = NSMakePoint(NSMidX(self.panel.contentView.bounds), NSMidY(self.panel.contentView.bounds));
    for (NSNumber *type in @[@(NSEventTypeLeftMouseDown), @(NSEventTypeLeftMouseUp)]) {
        NSEvent *event = [NSEvent mouseEventWithType:(NSEventType)type.unsignedIntegerValue location:point modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
            windowNumber:self.panel.windowNumber context:nil eventNumber:0 clickCount:1 pressure:type.integerValue == NSEventTypeLeftMouseDown ? 1 : 0];
        [self.panel sendEvent:event];
    }
}

#pragma mark Alarm sound

// The alarm: four quick beeps, then a rest; one round is 1.2 s, played through the Mac's own sound system in a loop
// until the countdown silences it. `soft` is a clean, rounder tone (1568 Hz with a little second harmonic) and a little
// quieter; without it the beeps are a 2093 Hz square, like a digital watch.
static NSData *digitalAlarm(BOOL soft) {
    const int rate = 44100, frames = (int)(rate * 1.2);
    NSMutableData *pcm = [NSMutableData dataWithLength:(NSUInteger)frames * 2];
    int16_t *samples = pcm.mutableBytes;
    const double starts[4] = {0, 0.13, 0.26, 0.39}, length = 0.07;
    const double pitch = soft ? 1568 : 2093, level = soft ? 0.24 : 0.32;
    const int count = (int)(length * rate), ramp = (int)((soft ? 0.006 : 0.003) * rate);
    for (int beep = 0; beep < 4; beep++) {
        int from = (int)(starts[beep] * rate);
        for (int i = 0; i < count && from + i < frames; i++) {
            double t = (double)i / rate;
            double wave = soft ? sin(2 * M_PI * pitch * t) + 0.1 * sin(4 * M_PI * pitch * t) : (fmod(t * pitch, 1.0) < 0.5 ? 1.0 : -1.0);
            double edge = fmin(1.0, (double)MIN(i, count - i) / ramp);
            samples[from + i] = (int16_t)(wave * level * edge * 32767.0);
        }
    }
    NSMutableData *wav = [NSMutableData data];
    uint32_t size = (uint32_t)pcm.length, riff = 36 + size, chunk = 16, sampleRate = rate, byteRate = rate * 2;
    uint16_t format = 1, channels = 1, align = 2, bits = 16;
    [wav appendBytes:"RIFF" length:4]; [wav appendBytes:&riff length:4]; [wav appendBytes:"WAVEfmt " length:8];
    [wav appendBytes:&chunk length:4]; [wav appendBytes:&format length:2]; [wav appendBytes:&channels length:2];
    [wav appendBytes:&sampleRate length:4]; [wav appendBytes:&byteRate length:4]; [wav appendBytes:&align length:2];
    [wav appendBytes:&bits length:2]; [wav appendBytes:"data" length:4]; [wav appendBytes:&size length:4];
    [wav appendData:pcm];
    return wav;
}

- (BOOL)alarm:(BOOL)on {
    if (self.probe) { [self.probeEvents addObject:on ? @"alarm on" : @"alarm off"]; return YES; }
    [self.alarmSound stop];
    self.alarmSound = nil;
    if (!on) return YES;
    NSSound *sound = [[NSSound alloc] initWithData:digitalAlarm(YES)];
    if (!sound) return NO;
    sound.loops = YES;
    self.alarmSound = sound;
    return [sound play];
}

#pragma mark Diary

// One JSON line per event, one file per day, 30 days kept, only on this Mac; never sent anywhere.
- (void)prepareDiary {
    if (!self.diaryDirectory) return;
    NSFileManager *files = NSFileManager.defaultManager;
    [files createDirectoryAtPath:self.diaryDirectory withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions: @0700} error:nil];
    NSDate *cutoff = [NSDate dateWithTimeIntervalSinceNow:-30 * 24 * 3600];
    for (NSString *name in [files contentsOfDirectoryAtPath:self.diaryDirectory error:nil] ?: @[]) {
        if (![name hasSuffix:@".jsonl"]) continue;
        NSString *path = [self.diaryDirectory stringByAppendingPathComponent:name];
        NSDate *changed = [files attributesOfItemAtPath:path error:nil].fileModificationDate;
        if (changed && [changed compare:cutoff] == NSOrderedAscending) [files removeItemAtPath:path error:nil];
    }
}

- (void)diaryWrite:(NSString *)line {
    if (!self.diaryDirectory || !line.length || [line containsString:@"\n"]) return;
    NSDateFormatter *day = [NSDateFormatter new];
    day.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    day.dateFormat = @"yyyy-MM-dd";
    NSString *file = [self.diaryDirectory stringByAppendingPathComponent:[[day stringFromDate:NSDate.date] stringByAppendingString:@".jsonl"]];
    int fd = open(file.fileSystemRepresentation, O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (fd < 0) return;
    NSData *data = [[line stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
    (void)write(fd, data.bytes, data.length);
    close(fd);
}

- (void)diaryEvent:(NSString *)event { [self diaryEvent:event fields:@{}]; }

- (void)diaryEvent:(NSString *)event fields:(NSDictionary *)fields {
    NSISO8601DateFormatter *iso = [NSISO8601DateFormatter new];
    iso.formatOptions = NSISO8601DateFormatWithInternetDateTime | NSISO8601DateFormatWithFractionalSeconds;
    NSMutableDictionary *line = [fields mutableCopy];
    [line addEntriesFromDictionary:@{@"at": [iso stringFromDate:NSDate.date], @"kind": @"timer", @"event": event}];
    NSData *json = [NSJSONSerialization dataWithJSONObject:line options:0 error:nil];
    if (json) [self diaryWrite:[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]];
}

#pragma mark Login

static int launchctl(NSArray<NSString *> *arguments) {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@"/bin/launchctl"];
    task.arguments = arguments;
    task.standardOutput = NSFileHandle.fileHandleWithNullDevice;
    task.standardError = NSFileHandle.fileHandleWithNullDevice;
    if (![task launchAndReturnError:nil]) return -1;
    [task waitUntilExit];
    return task.terminationStatus;
}

static NSString *agentFile(void) {
    return [NSHomeDirectory() stringByAppendingPathComponent:[NSString stringWithFormat:@"Library/LaunchAgents/%@.plist", PUBLIC_LABEL]];
}

// An app opened straight from Downloads (or anywhere it was not moved to with Finder) runs from a hidden temporary copy
// the Mac makes (App Translocation); the login item and the move need where the app really is.
static NSString *originalPath(NSString *path) {
    if (![path containsString:@"/AppTranslocation/"]) return path;
    void *security = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY);
    CFURLRef (*original)(CFURLRef, CFErrorRef *) = security ? (CFURLRef (*)(CFURLRef, CFErrorRef *))dlsym(security, "SecTranslocateCreateOriginalPathForURL") : NULL;
    CFURLRef url = original ? original((__bridge CFURLRef)[NSURL fileURLWithPath:path], NULL) : NULL;
    return url ? ((__bridge_transfer NSURL *)url).path : path;
}

// Opened outside the Applications folder, it asks once to move itself there, as many Mac apps do. Returns the program
// inside the moved copy, or nil when it stays where it is. An older copy already in Applications goes to the Trash.
- (NSString *)offerMove {
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *bundle = originalPath(NSBundle.mainBundle.bundlePath);
    NSString *inside = [NSBundle.mainBundle.executablePath substringFromIndex:NSBundle.mainBundle.bundlePath.length];
    NSString *userApps = [NSHomeDirectory() stringByAppendingPathComponent:@"Applications"];
    for (NSString *apps in @[@"/Applications", userApps]) {
        if ([bundle hasPrefix:[apps stringByAppendingString:@"/"]]) return nil;
    }
    if ([NSUserDefaults.standardUserDefaults boolForKey:@"moveDeclined"]) return nil;
    [NSApp activateIgnoringOtherApps:YES];
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Move to Applications folder?";
    alert.informativeText = @"Lusha Timer starts by itself when you log in. Keep it in Applications so it is still there after a restart.";
    [alert addButtonWithTitle:@"Move to Applications"];
    [alert addButtonWithTitle:@"Do Not Move"];
    BOOL fromDisk = [files isWritableFileAtPath:bundle.stringByDeletingLastPathComponent];
    if ([alert runModal] != NSAlertFirstButtonReturn) {
        // A disk image is asked about again next time: the timer cannot stay on it.
        if (fromDisk) [NSUserDefaults.standardUserDefaults setBool:YES forKey:@"moveDeclined"];
        return nil;
    }
    NSString *apps = [files isWritableFileAtPath:@"/Applications"] ? @"/Applications" : userApps;
    [files createDirectoryAtPath:apps withIntermediateDirectories:YES attributes:nil error:nil];
    NSString *target = [apps stringByAppendingPathComponent:bundle.lastPathComponent];
    // An older copy there stops first, so the Mac starts the new one.
    launchctl(@[@"bootout", [NSString stringWithFormat:@"gui/%u/%@", getuid(), PUBLIC_LABEL]]);
    if ([files fileExistsAtPath:target]) [files trashItemAtURL:[NSURL fileURLWithPath:target] resultingItemURL:nil error:nil];
    NSError *error = nil;
    if (![files copyItemAtPath:bundle toPath:target error:&error]) {
        NSAlert *failed = [NSAlert new];
        failed.messageText = @"Could not move Lusha Timer";
        failed.informativeText = [NSString stringWithFormat:@"%@ It keeps running from where it is now.", error.localizedDescription ?: @""];
        [failed runModal];
        return nil;
    }
    if (fromDisk) [files trashItemAtURL:[NSURL fileURLWithPath:bundle] resultingItemURL:nil error:nil];
    return [target stringByAppendingString:inside];
}

// Downloaded, opened once, and then it stays: it asks the Mac to start it at login and
// again after a crash. YES when the Mac now runs it, so this copy (opened by hand) can quit. If the Mac refuses, the
// timer simply runs here until logout.
- (BOOL)handOverToLogin:(NSString *)executable {
    NSString *file = agentFile(), *agents = file.stringByDeletingLastPathComponent;
    NSDictionary *agent = @{@"Label": PUBLIC_LABEL, @"ProgramArguments": @[executable],
                            @"RunAtLoad": @YES, @"KeepAlive": @{@"SuccessfulExit": @NO},
                            @"LimitLoadToSessionType": @"Aqua", @"ProcessType": @"Interactive"};
    NSString *domain = [NSString stringWithFormat:@"gui/%u", getuid()];
    NSString *service = [NSString stringWithFormat:@"%@/%@", domain, PUBLIC_LABEL];
    if (![[NSDictionary dictionaryWithContentsOfFile:file] isEqualToDictionary:agent]) {
        launchctl(@[@"bootout", service]);
        [NSFileManager.defaultManager createDirectoryAtPath:agents withIntermediateDirectories:YES attributes:nil error:nil];
        if (![agent writeToURL:[NSURL fileURLWithPath:file] error:nil]) return NO;
    }
    if (launchctl(@[@"print", service]) == 0) { launchctl(@[@"kickstart", service]); return YES; }
    return launchctl(@[@"bootstrap", domain, file]) == 0;
}


// Every click on an alarm goes to the diary: which alarm, was it still sounding, was the window already taking clicks
// (key). A click that silences is followed by user-hush; one that is not shows where it was lost.
- (void)noteAlarmClick:(NSEvent *)event {
    if (!self.diaryDirectory) return;
    JSValue *result = [self.host invokeMethod:@"call" withArguments:@[@"state", NSNull.null]];
    NSData *json = result.isString ? [result.toString dataUsingEncoding:NSUTF8StringEncoding] : nil;
    NSDictionary *state = json ? [NSJSONSerialization JSONObjectWithData:json options:0 error:nil] : nil;
    if (![state isKindOfClass:NSDictionary.class] || ![state[@"alert"] isKindOfClass:NSString.class]) return;
    [self diaryEvent:@"alarm-click" fields:@{@"alert": state[@"alert"], @"sounding": @([state[@"beeping"] boolValue]), @"key": @(self.panel.isKeyWindow),
        @"button": event.type == NSEventTypeRightMouseDown ? @"right" : @"left"}];
}


@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        app.activationPolicy = NSApplicationActivationPolicyAccessory;
        TimerHelper *helper = [TimerHelper new];
        app.delegate = helper;
        [app run];
    }
    return 0;
}
