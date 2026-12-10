// Minimal macOS CAOpenGLLayer host for libmpv's official Render API (vo=libmpv).
// Uses runtime-loaded mpv_render_* function pointers passed from Rust so no C headers are required.

#import <Cocoa/Cocoa.h>
#import <OpenGL/gl3.h>
#import <QuartzCore/QuartzCore.h>
#include <dlfcn.h>
#include <stdint.h>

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
    void *sym = dlsym(gl_handle ? gl_handle : RTLD_DEFAULT, name);
    return sym;
}

@interface VizorMpvLayer : CAOpenGLLayer
@property (nonatomic, assign) void *mpvHandle;
@property (nonatomic, assign) void *renderCtx;
@property (nonatomic, assign) VizorMpvRenderFns fns;
@end

static void on_mpv_render_update(void *ctx) {
    VizorMpvLayer *layer = (__bridge VizorMpvLayer *)ctx;
    dispatch_async(dispatch_get_main_queue(), ^{
        [layer setNeedsDisplay];
    });
}

@implementation VizorMpvLayer

- (instancetype)init {
    self = [super init];
    if (self) {
        self.asynchronous = NO;
        self.opaque = YES;
        self.backgroundColor = CGColorGetConstantColor(kCGColorBlack);
    }
    return self;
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
    CGLContextObj glCtx = [super copyCGLContextForPixelFormat:pf];
    if (glCtx && !self.renderCtx && self.mpvHandle && self.fns.create) {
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
    }
    return glCtx;
}

- (void)drawInCGLContext:(CGLContextObj)ctx
             pixelFormat:(CGLPixelFormatObj)pf
            forLayerTime:(CFTimeInterval)t
             displayTime:(const CVTimeStamp *)ts {
    (void)pf; (void)t; (void)ts;
    CGLSetCurrentContext(ctx);
    if (self.renderCtx && self.fns.render) {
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
    } else {
        glClearColor(0.0f, 0.0f, 0.0f, 1.0f);
        glClear(GL_COLOR_BUFFER_BIT);
    }
    glFlush();
}

- (void)teardownRender {
    if (self.renderCtx && self.fns.free_ctx) {
        if (self.fns.set_update_callback) {
            self.fns.set_update_callback(self.renderCtx, NULL, NULL);
        }
        self.fns.free_ctx(self.renderCtx);
        self.renderCtx = NULL;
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
        [content addSubview:host positioned:NSWindowAbove relativeTo:nil];
        result = (__bridge_retained void *)host;
    });
    return result;
}

void vizor_macos_set_bounds(void *ns_window_ptr, void *ns_view_ptr, double x, double y, double w, double h) {
    if (!ns_window_ptr || !ns_view_ptr) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
        NSView *host = (__bridge NSView *)ns_view_ptr;
        NSView *content = win.contentView;
        if (!content) return;
        CGFloat ch = content.bounds.size.height;
        CGFloat nw = w > 1.0 ? w : 1.0;
        CGFloat nh = h > 1.0 ? h : 1.0;
        CGFloat ny = ch - y - nh;
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        host.frame = NSMakeRect(x, ny, nw, nh);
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
        CGFloat ch = content.bounds.size.height;
        CGFloat ny = ch - y - h;
        NSRect winRect = [content convertRect:NSMakeRect(x, ny, w, h) toView:nil];
        NSRect scrRect = [win convertRectToScreen:winRect];
        // Tauri LogicalPosition uses top-left origin relative to the primary screen height.
        CGFloat primaryH = NSScreen.screens.count > 0 ? NSScreen.screens[0].frame.size.height : 0.0;
        sx = scrRect.origin.x;
        sy = primaryH - (scrRect.origin.y + scrRect.size.height);
    });
    if (out_x) *out_x = sx;
    if (out_y) *out_y = sy;
}

int vizor_macos_is_minimized(void *ns_window_ptr) {
    __block int mini = 0;
    run_on_main_sync(^{
        NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
        mini = win.isMiniaturized ? 1 : 0;
    });
    return mini;
}

void vizor_macos_destroy_mpv_view(void *ns_view_ptr) {
    if (!ns_view_ptr) return;
    run_on_main_sync(^{
        NSView *host = (__bridge_transfer NSView *)ns_view_ptr;
        if ([host.layer isKindOfClass:[VizorMpvLayer class]]) {
            [(VizorMpvLayer *)host.layer teardownRender];
        }
        [host removeFromSuperview];
    });
}
