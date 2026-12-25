// macOS video surface for the app player: a CAOpenGLLayer that libmpv draws into with its Render API (vo=libmpv).
// Uses runtime-loaded mpv_render_* function pointers passed from Rust so no C headers are required.

#import <Cocoa/Cocoa.h>
#import <OpenGL/OpenGL.h>
#import <OpenGL/gl3.h>
#import <QuartzCore/QuartzCore.h>
#include <dlfcn.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

// Subset of mpv/render.h and mpv/render_gl.h ABI (stable across libmpv v2).
#define MPV_RENDER_PARAM_INVALID 0
#define MPV_RENDER_PARAM_API_TYPE 1
#define MPV_RENDER_PARAM_OPENGL_INIT_PARAMS 2
#define MPV_RENDER_PARAM_OPENGL_FBO 3
#define MPV_RENDER_PARAM_FLIP_Y 4

typedef struct mpv_render_param {
    int type;
    void *data;
} mpv_render_param;

typedef struct mpv_opengl_init_params {
    void *(*get_proc_address)(void *ctx, const char *name);
    void *get_proc_address_ctx;
} mpv_opengl_init_params;

typedef struct mpv_opengl_fbo {
    int fbo;
    int w;
    int h;
    int internal_format;
} mpv_opengl_fbo;

typedef int (*fn_render_context_create)(void **res, void *mpv, mpv_render_param *params);
typedef void (*fn_render_context_set_update_callback)(void *ctx, void (*cb)(void *), void *cb_ctx);
typedef int (*fn_render_context_render)(void *ctx, mpv_render_param *params);
typedef void (*fn_render_context_free)(void *ctx);

typedef struct VizorMpvRenderFns {
    fn_render_context_create create;
    fn_render_context_set_update_callback set_update_callback;
    fn_render_context_render render;
    fn_render_context_free free_ctx;
} VizorMpvRenderFns;

static void *gl_get_proc_address(void *ctx, const char *name) {
    (void)ctx;
    static void *gl_handle = NULL;
    if (!gl_handle) {
        gl_handle = dlopen("/System/Library/Frameworks/OpenGL.framework/OpenGL", RTLD_LAZY | RTLD_GLOBAL);
    }
    return dlsym(gl_handle ? gl_handle : RTLD_DEFAULT, name);
}

@interface VizorMpvLayer : CAOpenGLLayer {
@public
    // Set by mpv's update callback (any thread), cleared when the frame is drawn.
    _Atomic int needsRender;
    // A frame grab handed to the display thread: GRAB_IDLE, _ASKED (by the grab), _TAKEN (by a
    // draw, which then does it) or _DONE. Core Animation uses the GL context on its display thread
    // outside our draw callback too, so GL work from another thread at the same time can corrupt
    // the frame (a CI grab came out solid white). The grab therefore runs inside a draw.
    _Atomic int grabState;
    dispatch_semaphore_t grabDone;
    unsigned char *grabRGBA;
    int grabW, grabH;
    BOOL grabOK;
}
@property (nonatomic, assign) void *mpvHandle;
@property (nonatomic, assign) void *renderCtx;
@property (nonatomic, assign) CGLContextObj savedGlCtx;
@property (nonatomic, assign) VizorMpvRenderFns fns;
// The view is hidden (a menu is over the video), so no draw is coming for a grab to join.
@property (atomic, assign) BOOL viewHidden;
@end

// mpv waits (up to about 200 ms) for each new frame to be drawn before it reports a seek as
// done. Drawing therefore must not depend on the app's main thread, which runs the web view and
// may be busy: the layer is asynchronous, so Core Animation asks on its own display thread at
// every screen refresh whether to draw, and this callback only raises a flag.
static void on_mpv_render_update(void *ctx) {
    VizorMpvLayer *layer = (__bridge VizorMpvLayer *)ctx;
    atomic_store(&layer->needsRender, 1);
}

enum { GRAB_IDLE = 0, GRAB_ASKED = 1, GRAB_TAKEN = 2, GRAB_DONE = 3 };

@implementation VizorMpvLayer

- (instancetype)init {
    self = [super init];
    if (self) {
        atomic_store(&needsRender, 1);
        atomic_store(&grabState, GRAB_IDLE);
        grabDone = dispatch_semaphore_create(0);
        self.asynchronous = YES;
        self.needsDisplayOnBoundsChange = YES;
        self.opaque = YES;
        self.backgroundColor = CGColorGetConstantColor(kCGColorBlack);
    }
    return self;
}

- (BOOL)canDrawInCGLContext:(CGLContextObj)ctx
                pixelFormat:(CGLPixelFormatObj)pf
               forLayerTime:(CFTimeInterval)t
                displayTime:(const CVTimeStamp *)ts {
    (void)ctx; (void)pf; (void)t; (void)ts;
    return atomic_load(&needsRender) != 0 || atomic_load(&grabState) == GRAB_ASKED;
}

- (void)setNeedsDisplay {
    atomic_store(&needsRender, 1);
    [super setNeedsDisplay];
}

- (CGLPixelFormatObj)copyCGLPixelFormatForDisplayMask:(uint32_t)mask {
    CGLPixelFormatAttribute attrs[] = {
        kCGLPFADoubleBuffer,
        kCGLPFAOpenGLProfile, (CGLPixelFormatAttribute)kCGLOGLPVersion_3_2_Core,
        kCGLPFAAccelerated,
        kCGLPFAAllowOfflineRenderers,
        kCGLPFADisplayMask, (CGLPixelFormatAttribute)mask,
        0
    };
    CGLPixelFormatObj pix = NULL;
    GLint npix = 0;
    if (CGLChoosePixelFormat(attrs, &pix, &npix) != kCGLNoError || !pix) {
        CGLPixelFormatAttribute fallback[] = {
            kCGLPFADoubleBuffer,
            kCGLPFAOpenGLProfile, (CGLPixelFormatAttribute)kCGLOGLPVersion_3_2_Core,
            0
        };
        CGLChoosePixelFormat(fallback, &pix, &npix);
    }
    return pix;
}

- (CGLContextObj)copyCGLContextForPixelFormat:(CGLPixelFormatObj)pf {
    // mpv's render context owns GL objects (textures, shaders) that live only in the context it
    // was created on. Core Animation may ask for a context more than once (first display, display
    // change, or after a caller created one early), so always hand back that same context;
    // otherwise mpv renders in a foreign context, consumes the frame without uploading it, and
    // every later draw or grab comes out black.
    if (self.savedGlCtx) {
        return CGLRetainContext(self.savedGlCtx);
    }
    CGLContextObj glCtx = [super copyCGLContextForPixelFormat:pf];
    if (glCtx && !self.renderCtx && self.mpvHandle && self.fns.create) {
        self.savedGlCtx = CGLRetainContext(glCtx);
        CGLLockContext(glCtx);
        CGLSetCurrentContext(glCtx);
        mpv_opengl_init_params gl_init = {
            .get_proc_address = gl_get_proc_address,
            .get_proc_address_ctx = NULL,
        };
        mpv_render_param params[] = {
            { MPV_RENDER_PARAM_API_TYPE, (void *)"opengl" },
            { MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, &gl_init },
            { MPV_RENDER_PARAM_INVALID, NULL },
        };
        void *rctx = NULL;
        if (self.fns.create(&rctx, self.mpvHandle, params) >= 0 && rctx) {
            self.renderCtx = rctx;
            if (self.fns.set_update_callback) {
                self.fns.set_update_callback(rctx, on_mpv_render_update, (__bridge void *)self);
            }
        }
        CGLUnlockContext(glCtx);
    }
    return glCtx;
}

- (void)drawInCGLContext:(CGLContextObj)ctx
             pixelFormat:(CGLPixelFormatObj)pf
            forLayerTime:(CFTimeInterval)t
             displayTime:(const CVTimeStamp *)ts {
    (void)pf; (void)t; (void)ts;
    atomic_store(&needsRender, 0);
    CGLLockContext(ctx);
    CGLSetCurrentContext(ctx);
    if (self.renderCtx && self.fns.render && ctx == self.savedGlCtx) {
        GLint fbo = 0;
        glGetIntegerv(GL_FRAMEBUFFER_BINDING, &fbo);
        GLint vp[4] = {0, 0, 0, 0};
        glGetIntegerv(GL_VIEWPORT, vp);
        int w = vp[2] > 0 ? vp[2] : (int)(self.bounds.size.width * self.contentsScale);
        int h = vp[3] > 0 ? vp[3] : (int)(self.bounds.size.height * self.contentsScale);
        if (w > 0 && h > 0) {
            mpv_opengl_fbo fbo_param = { .fbo = fbo, .w = w, .h = h, .internal_format = 0 };
            int flip_y = 1;
            mpv_render_param params[] = {
                { MPV_RENDER_PARAM_OPENGL_FBO, &fbo_param },
                { MPV_RENDER_PARAM_FLIP_Y, &flip_y },
                { MPV_RENDER_PARAM_INVALID, NULL },
            };
            self.fns.render(self.renderCtx, params);
        }
        int asked = GRAB_ASKED;
        if (atomic_compare_exchange_strong(&grabState, &asked, GRAB_TAKEN)) {
            grabOK = [self renderOffscreenRGBA:grabRGBA width:grabW height:grabH];
            atomic_store(&grabState, GRAB_DONE);
            dispatch_semaphore_signal(grabDone);
        }
    } else {
        glClearColor(0.0f, 0.0f, 0.0f, 1.0f);
        glClear(GL_COLOR_BUFFER_BIT);
    }
    glFlush();
    CGLUnlockContext(ctx);
}

/// Render the current frame into an offscreen RGBA buffer. The caller holds the context lock and
/// has made it current; framebuffer and viewport bindings are restored afterwards.
- (BOOL)renderOffscreenRGBA:(unsigned char *)rgba width:(int)w height:(int)h {
    GLint prevReadFbo = 0, prevDrawFbo = 0;
    glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &prevReadFbo);
    glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &prevDrawFbo);
    GLint prevVp[4] = {0, 0, 0, 0};
    glGetIntegerv(GL_VIEWPORT, prevVp);

    GLuint fbo = 0, tex = 0;
    glGenFramebuffers(1, &fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glGenTextures(1, &tex);
    glBindTexture(GL_TEXTURE_2D, tex);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);

    // VIZOR_GRAB_DEBUG=1 pre-fills the target with magenta and logs GL state, so a CI run can tell
    // "mpv never wrote here" (magenta) apart from "mpv drew the wrong thing".
    BOOL debug = getenv("VIZOR_GRAB_DEBUG") != NULL;
    GLenum fbStatus = glCheckFramebufferStatus(GL_FRAMEBUFFER);
    if (debug) {
        fprintf(stderr, "GRAB_DEBUG: renderer=%s version=%s fb_status=0x%x err_before=0x%x\n",
                (const char *)glGetString(GL_RENDERER), (const char *)glGetString(GL_VERSION),
                fbStatus, glGetError());
    }
    // Reset the state Core Animation's own draw may have left on this shared context, and start
    // from a known fill: without this the Apple Software Renderer grab came out solid white.
    glViewport(0, 0, w, h);
    if (debug) {
        glClearColor(1.0f, 0.0f, 1.0f, 1.0f);
    } else {
        glClearColor(0.0f, 0.0f, 0.0f, 1.0f);
    }
    glClear(GL_COLOR_BUFFER_BIT);

    BOOL ok = NO;
    if (fbStatus == GL_FRAMEBUFFER_COMPLETE) {
        mpv_opengl_fbo fbo_param = { .fbo = (int)fbo, .w = w, .h = h, .internal_format = GL_RGBA8 };
        int flip_y = 0; // Top-down so NSBitmapImageRep matches right-side-up.
        mpv_render_param params[] = {
            { MPV_RENDER_PARAM_OPENGL_FBO, &fbo_param },
            { MPV_RENDER_PARAM_FLIP_Y, &flip_y },
            { MPV_RENDER_PARAM_INVALID, NULL },
        };
        if (self.fns.render(self.renderCtx, params) >= 0) {
            glFinish();
            // mpv_render_context_render resets GL_FRAMEBUFFER_BINDING to 0 before returning,
            // so we must re-bind our offscreen FBO before glReadPixels.
            glBindFramebuffer(GL_READ_FRAMEBUFFER, fbo);
            glReadBuffer(GL_COLOR_ATTACHMENT0);
            glPixelStorei(GL_PACK_ALIGNMENT, 1);
            glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, rgba);
            ok = YES;
            if (debug) {
                GLint readFbo = 0;
                glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &readFbo);
                size_t row = (size_t)(h / 2) * (size_t)w * 4;
                size_t xs[3] = { (size_t)(w * 50 / 320), (size_t)(w / 2), (size_t)(w * 270 / 320) };
                fprintf(stderr, "GRAB_DEBUG: our_fbo=%u read_fbo=%d err_after=0x%x raw RGBA L=(%d,%d,%d,%d) M=(%d,%d,%d,%d) R=(%d,%d,%d,%d)\n",
                        fbo, readFbo, glGetError(),
                        rgba[row + xs[0]*4], rgba[row + xs[0]*4 + 1], rgba[row + xs[0]*4 + 2], rgba[row + xs[0]*4 + 3],
                        rgba[row + xs[1]*4], rgba[row + xs[1]*4 + 1], rgba[row + xs[1]*4 + 2], rgba[row + xs[1]*4 + 3],
                        rgba[row + xs[2]*4], rgba[row + xs[2]*4 + 1], rgba[row + xs[2]*4 + 2], rgba[row + xs[2]*4 + 3]);
            }
        } else if (debug) {
            fprintf(stderr, "GRAB_DEBUG: mpv render returned an error, gl err=0x%x\n", glGetError());
        }
    }

    glBindFramebuffer(GL_READ_FRAMEBUFFER, (GLuint)prevReadFbo);
    glBindFramebuffer(GL_DRAW_FRAMEBUFFER, (GLuint)prevDrawFbo);
    glViewport(prevVp[0], prevVp[1], prevVp[2], prevVp[3]);
    glDeleteTextures(1, &tex);
    glDeleteFramebuffers(1, &fbo);
    return ok;
}

/// The picture as RGBA pixels, `*width` by `*height` (0 for the layer's own size; made smaller to fit
/// 1920 by 1080, and changed to what it came out as). The caller frees it; NULL if there is none.
/// Any thread, one grab at a time.
- (unsigned char *)grabRGBAWidth:(int *)width height:(int *)height {
    @synchronized (self) {
        return [self grabNowWidth:width height:height];
    }
}

- (unsigned char *)grabNowWidth:(int *)width height:(int *)height {
    int reqW = *width, reqH = *height;
    if (!self.renderCtx || !self.fns.render || !self.savedGlCtx) {
        return NULL;
    }
    int w = reqW > 0 ? reqW : (int)(self.bounds.size.width * self.contentsScale);
    int h = reqH > 0 ? reqH : (int)(self.bounds.size.height * self.contentsScale);
    if (w <= 0 || h <= 0) return NULL;
    if (w > 1920) { h = (int)((double)h * 1920.0 / (double)w); w = 1920; }
    if (h > 1080) { w = (int)((double)w * 1080.0 / (double)h); h = 1080; }

    size_t rgbaCount = (size_t)w * (size_t)h * 4;
    unsigned char *rgba = (unsigned char *)malloc(rgbaCount);
    if (!rgba) return NULL;

    // Hand the grab to the display thread, which owns the context while it draws. With no draw
    // coming (a hidden window, or headless CI where Core Animation never draws), take it back
    // and do it here: nothing else is using the context then.
    grabRGBA = rgba;
    grabW = w;
    grabH = h;
    grabOK = NO;
    while (dispatch_semaphore_wait(grabDone, DISPATCH_TIME_NOW) == 0) {}
    atomic_store(&grabState, GRAB_ASKED);
    if ([NSThread isMainThread]) {
        [self setNeedsDisplay];
    } else {
        atomic_store(&needsRender, 1); // the display thread looks at this at every screen refresh
    }
    BOOL ok = NO;
    // Hidden: only long enough for a draw already under way, as this wait can hold up the app's main thread.
    int64_t patience = (self.viewHidden ? 30 : 300) * (int64_t)NSEC_PER_MSEC;
    if (dispatch_semaphore_wait(grabDone, dispatch_time(DISPATCH_TIME_NOW, patience)) == 0) {
        ok = grabOK;
    } else {
        int asked = GRAB_ASKED;
        if (atomic_compare_exchange_strong(&grabState, &asked, GRAB_IDLE)) {
            CGLContextObj before = CGLGetCurrentContext();
            CGLLockContext(self.savedGlCtx);
            CGLSetCurrentContext(self.savedGlCtx);
            atomic_store(&needsRender, 0);
            ok = [self renderOffscreenRGBA:rgba width:w height:h];
            CGLUnlockContext(self.savedGlCtx);
            CGLSetCurrentContext(before);
        } else if (dispatch_semaphore_wait(grabDone, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) == 0) {
            ok = grabOK; // a draw took it just as we gave up waiting
        } else {
            // The draw that took it is stuck; leave the buffer to it rather than free it under it.
            atomic_store(&grabState, GRAB_IDLE);
            return NULL;
        }
    }
    atomic_store(&grabState, GRAB_IDLE);

    if (!ok) {
        free(rgba);
        return NULL;
    }
    *width = w;
    *height = h;
    return rgba;
}

- (BOOL)grabFrameToJpegPath:(NSString *)path width:(int)w height:(int)h {
    unsigned char *rgba = [self grabRGBAWidth:&w height:&h];
    if (!rgba) return NO;
    size_t rgbCount = (size_t)w * (size_t)h * 3;

    // Strip alpha into packed 24-bit RGB so alpha=0 can never whiten the JPEG.
    unsigned char *rgb = (unsigned char *)malloc(rgbCount);
    if (!rgb) {
        free(rgba);
        return NO;
    }
    size_t pixelCount = (size_t)w * (size_t)h;
    for (size_t i = 0; i < pixelCount; i++) {
        rgb[i * 3 + 0] = rgba[i * 4 + 0];
        rgb[i * 3 + 1] = rgba[i * 4 + 1];
        rgb[i * 3 + 2] = rgba[i * 4 + 2];
    }
    free(rgba);

    unsigned char *planes[1] = { rgb };
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc]
        initWithBitmapDataPlanes:planes
                      pixelsWide:w
                      pixelsHigh:h
                   bitsPerSample:8
                 samplesPerPixel:3
                        hasAlpha:NO
                        isPlanar:NO
                  colorSpaceName:NSCalibratedRGBColorSpace
                     bytesPerRow:w * 3
                    bitsPerPixel:24];
    NSData *jpeg = [rep representationUsingType:NSBitmapImageFileTypeJPEG
                                     properties:@{ NSImageCompressionFactor: @(0.88) }];
    BOOL wrote = jpeg && [jpeg writeToFile:path atomically:YES];
    free(rgb);
    return wrote;
}

- (void)teardownRender {
    if (self.renderCtx && self.fns.free_ctx) {
        if (self.fns.set_update_callback) {
            self.fns.set_update_callback(self.renderCtx, NULL, NULL);
        }
        if (self.savedGlCtx) {
            CGLLockContext(self.savedGlCtx);
            CGLSetCurrentContext(self.savedGlCtx);
        }
        self.fns.free_ctx(self.renderCtx);
        self.renderCtx = NULL;
        if (self.savedGlCtx) {
            CGLUnlockContext(self.savedGlCtx);
        }
    }
    if (self.savedGlCtx) {
        CGLReleaseContext(self.savedGlCtx);
        self.savedGlCtx = NULL;
    }
}

@end

static void run_on_main_sync(dispatch_block_t block) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

// Compute the exact video frame in contentView coordinates from CSS (x, y, w, h) relative to WKWebView.
// Using contentLayoutRect avoids shifting up by the macOS title bar height.
static NSRect css_rect_in_content_view(NSWindow *win, double x, double y, double w, double h) {
    NSRect layout = win.contentLayoutRect;
    CGFloat nw = w > 1.0 ? w : 1.0;
    CGFloat nh = h > 1.0 ? h : 1.0;
    CGFloat nx = layout.origin.x + x;
    CGFloat ny = layout.origin.y + layout.size.height - y - nh;
    return NSMakeRect(nx, ny, nw, nh);
}

// Holds the video view and shows only the part of it the page's fixed bars leave free. Clicks go
// through it to the page underneath, as they do on Windows.
@interface VizorClipView : NSView
@end
@implementation VizorClipView
- (NSView *)hitTest:(NSPoint)point {
    return nil;
}
@end

void *vizor_macos_create_mpv_view(void *ns_window_ptr, void *mpv_ctx, const VizorMpvRenderFns *fns) {
    __block void *result = NULL;
    VizorMpvRenderFns copy = *fns;
    run_on_main_sync(^{
        NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
        NSView *content = win.contentView;
        if (!content) return;
        NSView *host = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 1, 1)];
        VizorMpvLayer *layer = [[VizorMpvLayer alloc] init];
        layer.mpvHandle = mpv_ctx;
        layer.fns = copy;
        layer.contentsScale = win.backingScaleFactor > 0 ? win.backingScaleFactor : 2.0;
        host.layer = layer;
        host.wantsLayer = YES;
        VizorClipView *clip = [[VizorClipView alloc] initWithFrame:NSMakeRect(0, 0, 1, 1)];
        clip.wantsLayer = YES;
        clip.layer.masksToBounds = YES;
        [clip addSubview:host];
        [content addSubview:clip positioned:NSWindowAbove relativeTo:nil];
        result = (__bridge_retained void *)host;
    });
    return result;
}

// top and bottom: how much of the picture is cut off there. Its own size stays the same.
void vizor_macos_set_bounds(void *ns_window_ptr, void *ns_view_ptr, double x, double y, double w, double h,
                            double top, double bottom) {
    if (!ns_window_ptr || !ns_view_ptr) return;
    // Held here, not looked up in the block: the view may be destroyed before the block runs.
    NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
    NSView *host = (__bridge NSView *)ns_view_ptr;
    dispatch_async(dispatch_get_main_queue(), ^{
        NSView *clip = host.superview;
        if (!win.contentView || !clip) return;
        NSRect rect = css_rect_in_content_view(win, x, y, w, h);
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        clip.frame = css_rect_in_content_view(win, x, y + top, w, h - top - bottom);
        clip.layer.masksToBounds = YES;
        host.frame = [clip convertRect:rect fromView:win.contentView];
        host.layer.contentsScale = win.backingScaleFactor > 0 ? win.backingScaleFactor : 2.0;
        [CATransaction commit];
        [host.layer setNeedsDisplay];
    });
}

void vizor_macos_client_to_screen(void *ns_window_ptr, double x, double y, double w, double h, double *out_x, double *out_y) {
    __block double sx = 0.0, sy = 0.0;
    run_on_main_sync(^{
        NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
        NSView *content = win.contentView;
        if (!content) return;
        NSRect rect = css_rect_in_content_view(win, x, y, w, h);
        NSRect winRect = [content convertRect:rect toView:nil];
        NSRect scrRect = [win convertRectToScreen:winRect];
        CGFloat primaryH = NSScreen.screens.count > 0 ? NSScreen.screens[0].frame.size.height : 0.0;
        sx = scrRect.origin.x;
        sy = primaryH - (scrRect.origin.y + scrRect.size.height);
    });
    if (out_x) *out_x = sx;
    if (out_y) *out_y = sy;
}

// Shows the annotate overlay above the player window (attach = 1) or hides it (0) without
// making it the key window, so the player window keeps keyboard focus and its clicks. The
// overlay still takes the mouse: Tauri's window accepts the first click. If a click on it did
// make it key, focus goes back to the player window before it is hidden, so AppKit does not
// pick another app's window.
void vizor_macos_attach_overlay(void *parent_ns_window_ptr, void *overlay_ns_window_ptr, int attach) {
    if (!parent_ns_window_ptr || !overlay_ns_window_ptr) return;
    run_on_main_sync(^{
        NSWindow *parent = (__bridge NSWindow *)parent_ns_window_ptr;
        NSWindow *overlay = (__bridge NSWindow *)overlay_ns_window_ptr;
        if (attach) {
            if (overlay.parentWindow != parent) {
                [parent addChildWindow:overlay ordered:NSWindowAbove];
            }
            if (!overlay.isVisible) {
                [overlay orderWindow:NSWindowAbove relativeTo:parent.windowNumber];
            }
        } else {
            if (overlay.isKeyWindow && parent.isVisible) {
                [parent makeKeyWindow];
            }
            if (overlay.parentWindow == parent) {
                [parent removeChildWindow:overlay];
            }
            [overlay orderOut:nil];
        }
    });
}

int vizor_macos_is_minimized(void *ns_window_ptr) {
    __block int mini = 0;
    run_on_main_sync(^{
        NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
        mini = (win.isMiniaturized || !win.isVisible) ? 1 : 0;
    });
    return mini;
}

int vizor_macos_grab_frame(void *ns_view_ptr, const char *out_path, int w, int h) {
    if (!ns_view_ptr || !out_path) return 0;
    __block int ok = 0;
    NSString *path = [NSString stringWithUTF8String:out_path];
    run_on_main_sync(^{
        NSView *host = (__bridge NSView *)ns_view_ptr;
        if ([host.layer isKindOfClass:[VizorMpvLayer class]]) {
            ok = [(VizorMpvLayer *)host.layer grabFrameToJpegPath:path width:w height:h] ? 1 : 0;
        }
    });
    return ok;
}

// The layer of a video view, to be used off the main thread (which has the page's scrolling to do).
void *vizor_macos_mpv_layer(void *ns_view_ptr) {
    if (!ns_view_ptr) return NULL;
    __block void *layer = NULL;
    run_on_main_sync(^{
        CALayer *own = ((__bridge NSView *)ns_view_ptr).layer;
        if ([own isKindOfClass:[VizorMpvLayer class]]) layer = (__bridge void *)own;
    });
    return layer; // the view keeps it alive
}

// The picture on show as RGBA pixels, into `out` (`*w` by `*h` pixels of room, and at most 1920 by 1080 used).
// `*w` and `*h` become the size it came out as. Any thread; does not wait for the main one.
int vizor_macos_shown(void *layer_ptr, unsigned char *out, int *w, int *h) {
    if (!layer_ptr || !out || !w || !h || *w <= 0 || *h <= 0) return 0;
    @autoreleasepool {
        VizorMpvLayer *layer = (__bridge VizorMpvLayer *)layer_ptr;
        unsigned char *rgba = [layer grabRGBAWidth:w height:h];
        if (!rgba) return 0;
        size_t count = (size_t)*w * (size_t)*h * 4;
        for (size_t i = 3; i < count; i += 4) rgba[i] = 255; // the view is opaque; its alpha may not say so
        memcpy(out, rgba, count);
        free(rgba);
    }
    return 1;
}

void vizor_macos_destroy_mpv_view(void *ns_view_ptr) {
    if (!ns_view_ptr) return;
    run_on_main_sync(^{
        NSView *host = (__bridge_transfer NSView *)ns_view_ptr;
        if ([host.layer isKindOfClass:[VizorMpvLayer class]]) {
            [(VizorMpvLayer *)host.layer teardownRender];
        }
        [host.superview removeFromSuperview]; // the clip view, with the host in it
        [host removeFromSuperview];
    });
}

// Shows (visible = 1) or hides (0) the video surface without destroying it, for a page that has
// no video yet or covers it with a still picture.
void vizor_macos_set_visible(void *ns_view_ptr, int visible) {
    if (!ns_view_ptr) return;
    NSView *host = (__bridge NSView *)ns_view_ptr; // kept alive by the block
    dispatch_async(dispatch_get_main_queue(), ^{
        host.hidden = visible ? NO : YES;
        if ([host.layer isKindOfClass:[VizorMpvLayer class]]) {
            ((VizorMpvLayer *)host.layer).viewHidden = host.hidden;
        }
    });
}
