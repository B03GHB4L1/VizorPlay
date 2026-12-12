//! Proof-of-concept dynamic libmpv bridge for Tauri 2.
//!
//! Loads `libmpv-2.dll` (Windows) at runtime via `libloading` so there are no compile-time C header
//! dependencies and the library stays cleanly separable (LGPL-compatible).

use base64::Engine as _;
use libloading::{Library, Symbol};
use serde::Serialize;
use std::ffi::{c_char, c_double, c_int, c_void, CStr, CString};
use std::path::PathBuf;
use std::ptr;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;
use tauri::{Manager, WebviewWindow};

// Subset of libmpv C ABI constants (mpv/client.h, API v2).
const MPV_FORMAT_STRING: c_int = 1;
const MPV_FORMAT_FLAG: c_int = 3;
const MPV_FORMAT_INT64: c_int = 4;
const MPV_FORMAT_DOUBLE: c_int = 5;

const MPV_EVENT_NONE: c_int = 0;
const MPV_EVENT_SHUTDOWN: c_int = 1;
const MPV_EVENT_SEEK: c_int = 20;
const MPV_EVENT_PLAYBACK_RESTART: c_int = 21;

#[repr(C)]
struct MpvEvent {
    event_id: c_int,
    error: c_int,
    reply_userdata: u64,
    data: *mut c_void,
}

type FnMpvCreate = unsafe extern "C" fn() -> *mut c_void;
type FnMpvInitialize = unsafe extern "C" fn(*mut c_void) -> c_int;
type FnMpvTerminateDestroy = unsafe extern "C" fn(*mut c_void);
type FnMpvSetOption = unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void) -> c_int;
type FnMpvSetOptionString = unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type FnMpvCommand = unsafe extern "C" fn(*mut c_void, *const *const c_char) -> c_int;
type FnMpvGetProperty = unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void) -> c_int;
type FnMpvGetPropertyString = unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_char;
type FnMpvSetPropertyString = unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type FnMpvWaitEvent = unsafe extern "C" fn(*mut c_void, c_double) -> *mut MpvEvent;
type FnMpvFree = unsafe extern "C" fn(*mut c_void);
type FnMpvErrorString = unsafe extern "C" fn(c_int) -> *const c_char;

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Copy, Clone)]
struct VizorMpvRenderFns {
    create: *const c_void,
    set_update_callback: *const c_void,
    render: *const c_void,
    free_ctx: *const c_void,
}

#[cfg(target_os = "macos")]
mod mac_host {
    use super::VizorMpvRenderFns;
    use std::ffi::c_void;

    extern "C" {
        pub fn vizor_macos_create_mpv_view(
            ns_window: *mut c_void,
            mpv_ctx: *mut c_void,
            fns: *const VizorMpvRenderFns,
        ) -> *mut c_void;
        pub fn vizor_macos_set_bounds(
            ns_window: *mut c_void,
            ns_view: *mut c_void,
            x: f64,
            y: f64,
            w: f64,
            h: f64,
        );
        pub fn vizor_macos_client_to_screen(
            ns_window: *mut c_void,
            x: f64,
            y: f64,
            w: f64,
            h: f64,
            out_x: *mut f64,
            out_y: *mut f64,
        );
        pub fn vizor_macos_attach_overlay(parent_ns_window: *mut c_void, overlay_ns_window: *mut c_void, attach: i32);
        pub fn vizor_macos_is_minimized(ns_window: *mut c_void) -> i32;
        pub fn vizor_macos_grab_frame(ns_view: *mut c_void, out_path: *const std::ffi::c_char, w: i32, h: i32) -> i32;
        pub fn vizor_macos_destroy_mpv_view(ns_view: *mut c_void);
    }
}

struct MpvApi {
    _lib: Library,
    mpv_create: FnMpvCreate,
    mpv_initialize: FnMpvInitialize,
    mpv_terminate_destroy: FnMpvTerminateDestroy,
    mpv_set_option: FnMpvSetOption,
    mpv_set_option_string: FnMpvSetOptionString,
    mpv_command: FnMpvCommand,
    mpv_get_property: FnMpvGetProperty,
    mpv_get_property_string: FnMpvGetPropertyString,
    mpv_set_property_string: FnMpvSetPropertyString,
    mpv_wait_event: FnMpvWaitEvent,
    mpv_free: FnMpvFree,
    mpv_error_string: FnMpvErrorString,
    #[cfg(target_os = "macos")]
    render_fns: VizorMpvRenderFns,
}

unsafe impl Send for MpvApi {}
unsafe impl Sync for MpvApi {}

impl MpvApi {
    fn load() -> Result<(Arc<Self>, String), String> {
        let candidates = dll_candidates();
        let mut errors = Vec::new();
        for candidate in candidates {
            let result = unsafe { Library::new(&candidate) };
            match result {
                Ok(lib) => {
                    let api = unsafe {
                        let get = |name: &[u8]| -> Result<*const c_void, String> {
                            let sym: Symbol<*const c_void> = lib
                                .get(name)
                                .map_err(|e| format!("missing symbol {:?}: {e}", String::from_utf8_lossy(name)))?;
                            Ok(*sym)
                        };
                        let mpv_create: FnMpvCreate = std::mem::transmute(get(b"mpv_create\0")?);
                        let mpv_initialize: FnMpvInitialize = std::mem::transmute(get(b"mpv_initialize\0")?);
                        let mpv_terminate_destroy: FnMpvTerminateDestroy =
                            std::mem::transmute(get(b"mpv_terminate_destroy\0")?);
                        let mpv_set_option: FnMpvSetOption = std::mem::transmute(get(b"mpv_set_option\0")?);
                        let mpv_set_option_string: FnMpvSetOptionString =
                            std::mem::transmute(get(b"mpv_set_option_string\0")?);
                        let mpv_command: FnMpvCommand = std::mem::transmute(get(b"mpv_command\0")?);
                        let mpv_get_property: FnMpvGetProperty = std::mem::transmute(get(b"mpv_get_property\0")?);
                        let mpv_get_property_string: FnMpvGetPropertyString =
                            std::mem::transmute(get(b"mpv_get_property_string\0")?);
                        let mpv_set_property_string: FnMpvSetPropertyString =
                            std::mem::transmute(get(b"mpv_set_property_string\0")?);
                        let mpv_wait_event: FnMpvWaitEvent = std::mem::transmute(get(b"mpv_wait_event\0")?);
                        let mpv_free: FnMpvFree = std::mem::transmute(get(b"mpv_free\0")?);
                        let mpv_error_string: FnMpvErrorString = std::mem::transmute(get(b"mpv_error_string\0")?);
                        #[cfg(target_os = "macos")]
                        let render_fns = VizorMpvRenderFns {
                            create: get(b"mpv_render_context_create\0")?,
                            set_update_callback: get(b"mpv_render_context_set_update_callback\0")?,
                            render: get(b"mpv_render_context_render\0")?,
                            free_ctx: get(b"mpv_render_context_free\0")?,
                        };
                        MpvApi {
                            _lib: lib,
                            mpv_create,
                            mpv_initialize,
                            mpv_terminate_destroy,
                            mpv_set_option,
                            mpv_set_option_string,
                            mpv_command,
                            mpv_get_property,
                            mpv_get_property_string,
                            mpv_set_property_string,
                            mpv_wait_event,
                            mpv_free,
                            mpv_error_string,
                            #[cfg(target_os = "macos")]
                            render_fns,
                        }
                    };
                    return Ok((Arc::new(api), candidate.to_string_lossy().to_string()));
                }
                Err(e) => errors.push(format!("{}: {e}", candidate.display())),
            }
        }
        Err(format!("Could not load libmpv. Tried:\n{}", errors.join("\n")))
    }

    fn err_text(&self, code: c_int) -> String {
        unsafe {
            let ptr = (self.mpv_error_string)(code);
            if ptr.is_null() {
                format!("mpv error {code}")
            } else {
                CStr::from_ptr(ptr).to_string_lossy().to_string()
            }
        }
    }
}

fn dll_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    let names: &[&str] = if cfg!(windows) {
        &["libmpv-2.dll", "mpv-2.dll", "mpv-1.dll"]
    } else if cfg!(target_os = "macos") {
        &["libmpv.2.dylib", "libmpv.dylib"]
    } else {
        &["libmpv.so.2", "libmpv.so"]
    };
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in names {
                out.push(dir.join(name));
                out.push(dir.join("lib").join(name));
                out.push(dir.join("../Frameworks").join(name));
                out.push(dir.join("../Resources").join(name));
            }
        }
    }
    if cfg!(target_os = "macos") {
        for base in ["/opt/homebrew/lib", "/usr/local/lib"] {
            for name in names {
                out.push(PathBuf::from(base).join(name));
            }
        }
    }
    for name in names {
        out.push(PathBuf::from(name));
    }
    out
}

#[cfg(windows)]
mod win_host {
    use std::ffi::c_void;
    use std::ptr;

    pub type Hwnd = *mut c_void;
    type Hinstance = *mut c_void;
    type Hbrush = *mut c_void;
    type Hicon = *mut c_void;
    type Hcursor = *mut c_void;
    type Hmenu = *mut c_void;

    const WS_CHILD: u32 = 0x40000000;
    const WS_VISIBLE: u32 = 0x10000000;
    const WS_CLIPSIBLINGS: u32 = 0x04000000;
    const WS_DISABLED: u32 = 0x08000000;

    const HWND_TOP: Hwnd = 0 as Hwnd;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_ASYNCWINDOWPOS: u32 = 0x4000;
    const BLACK_BRUSH: i32 = 4;

    #[repr(C)]
    pub struct Point {
        pub x: i32,
        pub y: i32,
    }

    #[repr(C)]
    struct WndClassW {
        style: u32,
        lpfn_wnd_proc: extern "system" fn(Hwnd, u32, usize, isize) -> isize,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: Hinstance,
        h_icon: Hicon,
        h_cursor: Hcursor,
        hbr_background: Hbrush,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterClassW(wc: *const WndClassW) -> u16;
        fn DefWindowProcW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            parent: Hwnd,
            menu: Hmenu,
            instance: Hinstance,
            param: *mut c_void,
        ) -> Hwnd;
        fn SetWindowPos(
            hwnd: Hwnd,
            insert_after: Hwnd,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
        fn DestroyWindow(hwnd: Hwnd) -> i32;
        fn ClientToScreen(hwnd: Hwnd, pt: *mut Point) -> i32;
        fn IsIconic(hwnd: Hwnd) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(name: *const u16) -> Hinstance;
    }

    #[link(name = "gdi32")]
    extern "system" {
        fn GetStockObject(index: i32) -> Hbrush;
    }

    extern "system" fn wnd_proc(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize {
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn create_child(parent: Hwnd) -> Result<Hwnd, String> {
        unsafe {
            let hinst = GetModuleHandleW(ptr::null());
            let class_name = wide("VizorPlayMpvPocHost");
            let wc = WndClassW {
                style: 0,
                lpfn_wnd_proc: wnd_proc,
                cb_cls_extra: 0,
                cb_wnd_extra: 0,
                h_instance: hinst,
                h_icon: ptr::null_mut(),
                h_cursor: ptr::null_mut(),
                hbr_background: GetStockObject(BLACK_BRUSH),
                lpsz_menu_name: ptr::null(),
                lpsz_class_name: class_name.as_ptr(),
            };
            let _ = RegisterClassW(&wc);
            let title = wide("");
            let hwnd = CreateWindowExW(
                0,
                class_name.as_ptr(),
                title.as_ptr(),
                WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | WS_DISABLED,
                0,
                0,
                1,
                1,
                parent,
                ptr::null_mut(),
                hinst,
                ptr::null_mut(),
            );
            if hwnd.is_null() {
                return Err("CreateWindowExW failed for mpv child window".to_string());
            }
            SetWindowPos(hwnd, HWND_TOP, 0, 0, 1, 1, SWP_NOACTIVATE);
            Ok(hwnd)
        }
    }

    pub fn set_bounds(hwnd: Hwnd, x: i32, y: i32, w: i32, h: i32) {
        unsafe {
            SetWindowPos(
                hwnd,
                HWND_TOP,
                x,
                y,
                w.max(1),
                h.max(1),
                SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
            );
        }
    }

    pub fn destroy(hwnd: Hwnd) {
        if !hwnd.is_null() {
            unsafe {
                DestroyWindow(hwnd);
            }
        }
    }

    pub fn client_to_screen(owner: Hwnd, x: i32, y: i32) -> (i32, i32) {
        unsafe {
            let mut pt = Point { x, y };
            ClientToScreen(owner, &mut pt);
            (pt.x, pt.y)
        }
    }

    pub fn is_minimized(owner: Hwnd) -> bool {
        unsafe { IsIconic(owner) != 0 }
    }
}

struct SeekTiming {
    started: Option<Instant>,
    last_ms: Option<f64>,
    seek_count: u64,
}

struct MpvInstance {
    app: tauri::AppHandle,
    api: Arc<MpvApi>,
    ctx: *mut c_void,
    loaded_dll: String,
    #[cfg(windows)]
    parent_hwnd: win_host::Hwnd,
    #[cfg(windows)]
    child_hwnd: win_host::Hwnd,
    #[cfg(target_os = "macos")]
    ns_window: *mut c_void,
    #[cfg(target_os = "macos")]
    ns_view: *mut c_void,
    bounds: (i32, i32, i32, i32),
    bounds_logical: (f64, f64, f64, f64),
    overlay_visible: bool,
    timing: Arc<Mutex<SeekTiming>>,
}

unsafe impl Send for MpvInstance {}
unsafe impl Sync for MpvInstance {}

impl MpvInstance {
    fn set_opt_str(&self, key: &str, val: &str) -> Result<(), String> {
        let k = CString::new(key).map_err(|e| e.to_string())?;
        let v = CString::new(val).map_err(|e| e.to_string())?;
        let rc = unsafe { (self.api.mpv_set_option_string)(self.ctx, k.as_ptr(), v.as_ptr()) };
        if rc < 0 {
            Err(format!("mpv_set_option_string({key}={val}): {}", self.api.err_text(rc)))
        } else {
            Ok(())
        }
    }

    fn set_prop_str(&self, key: &str, val: &str) -> Result<(), String> {
        let k = CString::new(key).map_err(|e| e.to_string())?;
        let v = CString::new(val).map_err(|e| e.to_string())?;
        let rc = unsafe { (self.api.mpv_set_property_string)(self.ctx, k.as_ptr(), v.as_ptr()) };
        if rc < 0 {
            Err(format!("mpv_set_property_string({key}={val}): {}", self.api.err_text(rc)))
        } else {
            Ok(())
        }
    }

    fn command(&self, args: &[&str]) -> Result<(), String> {
        let cargs: Vec<CString> = args
            .iter()
            .map(|s| CString::new(*s).map_err(|e| e.to_string()))
            .collect::<Result<_, _>>()?;
        let mut ptrs: Vec<*const c_char> = cargs.iter().map(|s| s.as_ptr()).collect();
        ptrs.push(ptr::null());
        let rc = unsafe { (self.api.mpv_command)(self.ctx, ptrs.as_ptr()) };
        if rc < 0 {
            Err(format!("mpv_command({}): {}", args.join(" "), self.api.err_text(rc)))
        } else {
            Ok(())
        }
    }

    fn get_double(&self, key: &str) -> Option<f64> {
        let k = CString::new(key).ok()?;
        let mut val: c_double = 0.0;
        let rc = unsafe {
            (self.api.mpv_get_property)(
                self.ctx,
                k.as_ptr(),
                MPV_FORMAT_DOUBLE,
                &mut val as *mut c_double as *mut c_void,
            )
        };
        if rc == 0 { Some(val) } else { None }
    }

    fn get_flag(&self, key: &str) -> bool {
        let Some(k) = CString::new(key).ok() else {
            return false;
        };
        let mut val: c_int = 0;
        let rc = unsafe {
            (self.api.mpv_get_property)(
                self.ctx,
                k.as_ptr(),
                MPV_FORMAT_FLAG,
                &mut val as *mut c_int as *mut c_void,
            )
        };
        rc == 0 && val != 0
    }

    fn get_i64(&self, key: &str) -> Option<i64> {
        let k = CString::new(key).ok()?;
        let mut val: i64 = 0;
        let rc = unsafe {
            (self.api.mpv_get_property)(
                self.ctx,
                k.as_ptr(),
                MPV_FORMAT_INT64,
                &mut val as *mut i64 as *mut c_void,
            )
        };
        if rc == 0 { Some(val) } else { None }
    }

    fn get_string(&self, key: &str) -> String {
        let Some(k) = CString::new(key).ok() else {
            return String::new();
        };
        let ptr = unsafe { (self.api.mpv_get_property_string)(self.ctx, k.as_ptr()) };
        if ptr.is_null() {
            return String::new();
        }
        let s = unsafe { CStr::from_ptr(ptr).to_string_lossy().to_string() };
        unsafe { (self.api.mpv_free)(ptr as *mut c_void) };
        s
    }
    fn sync_overlay(&self) -> String {
        #[cfg(windows)]
        if let Some(ov) = self.app.get_webview_window("overlay") {
            let (x, y, w, h) = self.bounds;
            if !self.overlay_visible || win_host::is_minimized(self.parent_hwnd) || w <= 1 || h <= 1 {
                let _ = ov.hide();
                return format!("hidden (visible={}, bounds={w}x{h})", self.overlay_visible);
            }
            let (sx, sy) = win_host::client_to_screen(self.parent_hwnd, x, y);
            let p_res = ov.set_position(tauri::PhysicalPosition::new(sx, sy));
            let s_res = ov.set_size(tauri::PhysicalSize::new(w as u32, h as u32));
            let sh_res = ov.show();
            return format!(
                "shown at ({sx},{sy}) {w}x{h} [pos={:?}, size={:?}, show={:?}]",
                p_res.is_ok(),
                s_res.is_ok(),
                sh_res.is_ok()
            );
        }
        #[cfg(target_os = "macos")]
        if let Some(ov) = self.app.get_webview_window("overlay") {
            let (x, y, w, h) = self.bounds_logical;
            let mini = unsafe { mac_host::vizor_macos_is_minimized(self.ns_window) != 0 };
            let ov_ns = ov.ns_window().ok();
            if !self.overlay_visible || mini || w <= 1.0 || h <= 1.0 {
                if let Some(ov_ptr) = ov_ns {
                    unsafe { mac_host::vizor_macos_attach_overlay(self.ns_window, ov_ptr, 0); }
                }
                let _ = ov.hide();
                return format!("hidden (visible={}, bounds={w:.0}x{h:.0})", self.overlay_visible);
            }
            let (mut sx, mut sy) = (0.0, 0.0);
            unsafe {
                mac_host::vizor_macos_client_to_screen(self.ns_window, x, y, w, h, &mut sx, &mut sy);
            }
            let p_res = ov.set_position(tauri::LogicalPosition::new(sx, sy));
            let s_res = ov.set_size(tauri::LogicalSize::new(w, h));
            let sh_res = ov.show();
            if let Some(ov_ptr) = ov_ns {
                unsafe { mac_host::vizor_macos_attach_overlay(self.ns_window, ov_ptr, 1); }
            }
            return format!(
                "shown at ({sx:.0},{sy:.0}) {w:.0}x{h:.0} [pos={:?}, size={:?}, show={:?}]",
                p_res.is_ok(),
                s_res.is_ok(),
                sh_res.is_ok()
            );
        }
        "no overlay window".to_string()
    }
}

pub struct MpvState(Mutex<Option<MpvInstance>>);

impl MpvState {
    pub fn new() -> Self {
        Self(Mutex::new(None))
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(inst) = guard.take() {
                #[cfg(target_os = "macos")]
                unsafe {
                    mac_host::vizor_macos_destroy_mpv_view(inst.ns_view);
                }
                unsafe {
                    (inst.api.mpv_terminate_destroy)(inst.ctx);
                }
                #[cfg(windows)]
                win_host::destroy(inst.child_hwnd);
            }
        }
    }

    pub fn sync_overlay_now(&self) {
        if let Ok(guard) = self.0.lock() {
            if let Some(inst) = guard.as_ref() {
                inst.sync_overlay();
            }
        }
    }
}

#[derive(Serialize)]
pub struct MpvStatus {
    ready: bool,
    dll: String,
    time_pos: f64,
    duration: f64,
    paused: bool,
    seeking: bool,
    speed: f64,
    width: i64,
    height: i64,
    video_codec: String,
    audio_codec: String,
    hwdec: String,
    last_seek_ms: Option<f64>,
    seek_count: u64,
}

#[derive(Serialize)]
pub struct MpvFrame {
    data_url: String,
    elapsed_ms: f64,
    bytes: usize,
}

#[tauri::command]
pub fn mpv_init(window: WebviewWindow, state: tauri::State<'_, MpvState>) -> Result<String, String> {
    let mut guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    if let Some(existing) = guard.as_ref() {
        return Ok(existing.loaded_dll.clone());
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = window;
        return Err("Linux native host wiring is not part of this PoC.".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        let (api, loaded_dll) = MpvApi::load()?;
        let ns_window = window.ns_window().map_err(|e| format!("window.ns_window failed: {e}"))?;
        let ctx = unsafe { (api.mpv_create)() };
        if ctx.is_null() {
            return Err("mpv_create returned null".to_string());
        }

        let timing = Arc::new(Mutex::new(SeekTiming {
            started: None,
            last_ms: None,
            seek_count: 0,
        }));

        let mut inst = MpvInstance {
            app: window.app_handle().clone(),
            api: api.clone(),
            ctx,
            loaded_dll: loaded_dll.clone(),
            ns_window,
            ns_view: ptr::null_mut(),
            bounds: (0, 0, 1, 1),
            bounds_logical: (0.0, 0.0, 1.0, 1.0),
            overlay_visible: false,
            timing: timing.clone(),
        };

        for (k, v) in [
            ("vo", "libmpv"),
            ("hwdec", "videotoolbox"),
            ("keep-open", "yes"),
            ("osc", "no"),
            ("osd-level", "0"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("hr-seek", "yes"),
            ("hr-seek-framedrop", "yes"),
            ("video-sync", "audio"),
        ] {
            if let Err(e) = inst.set_opt_str(k, v) {
                unsafe { (api.mpv_terminate_destroy)(ctx) };
                return Err(e);
            }
        }

        let rc = unsafe { (api.mpv_initialize)(ctx) };
        if rc < 0 {
            unsafe { (api.mpv_terminate_destroy)(ctx) };
            return Err(format!("mpv_initialize failed: {}", api.err_text(rc)));
        }

        let ns_view = unsafe { mac_host::vizor_macos_create_mpv_view(ns_window, ctx, &api.render_fns) };
        if ns_view.is_null() {
            unsafe { (api.mpv_terminate_destroy)(ctx) };
            return Err("vizor_macos_create_mpv_view returned null".to_string());
        }
        inst.ns_view = ns_view;

        let ev_api = api.clone();
        let ev_ctx = ctx as usize;
        let ev_timing = timing.clone();
        thread::spawn(move || loop {
            let ev_ptr = unsafe { (ev_api.mpv_wait_event)(ev_ctx as *mut c_void, 0.1) };
            if ev_ptr.is_null() {
                break;
            }
            let event_id = unsafe { (*ev_ptr).event_id };
            match event_id {
                MPV_EVENT_SHUTDOWN => break,
                MPV_EVENT_PLAYBACK_RESTART => {
                    if let Ok(mut t) = ev_timing.lock() {
                        if let Some(started) = t.started.take() {
                            t.last_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
                            t.seek_count += 1;
                        }
                    }
                }
                MPV_EVENT_NONE | MPV_EVENT_SEEK => {}
                _ => {}
            }
        });

        *guard = Some(inst);
        return Ok(loaded_dll);
    }

    #[cfg(windows)]
    {
        let (api, loaded_dll) = MpvApi::load()?;
        let parent_hwnd = window.hwnd().map_err(|e| format!("window.hwnd failed: {e}"))?.0 as win_host::Hwnd;
        let child_hwnd = win_host::create_child(parent_hwnd)?;
        let ctx = unsafe { (api.mpv_create)() };
        if ctx.is_null() {
            win_host::destroy(child_hwnd);
            return Err("mpv_create returned null".to_string());
        }

        let timing = Arc::new(Mutex::new(SeekTiming {
            started: None,
            last_ms: None,
            seek_count: 0,
        }));

        let inst = MpvInstance {
            app: window.app_handle().clone(),
            api: api.clone(),
            ctx,
            loaded_dll: loaded_dll.clone(),
            parent_hwnd,
            child_hwnd,
            bounds: (0, 0, 1, 1),
            bounds_logical: (0.0, 0.0, 1.0, 1.0),
            overlay_visible: false,
            timing: timing.clone(),
        };

        // Attach libmpv to our child HWND behind WebView2.
        let mut wid: i64 = child_hwnd as isize as i64;
        let wid_key = CString::new("wid").unwrap();
        let rc = unsafe {
            (api.mpv_set_option)(
                ctx,
                wid_key.as_ptr(),
                MPV_FORMAT_INT64,
                &mut wid as *mut i64 as *mut c_void,
            )
        };
        if rc < 0 {
            unsafe { (api.mpv_terminate_destroy)(ctx) };
            win_host::destroy(child_hwnd);
            return Err(format!("mpv_set_option(wid): {}", api.err_text(rc)));
        }

        for (k, v) in [
            ("vo", "gpu"),
            ("hwdec", "auto-safe"),
            ("keep-open", "yes"),
            ("osc", "no"),
            ("osd-level", "0"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("hr-seek", "yes"),
            ("hr-seek-framedrop", "yes"),
            ("video-sync", "audio"),
        ] {
            if let Err(e) = inst.set_opt_str(k, v) {
                unsafe { (api.mpv_terminate_destroy)(ctx) };
                win_host::destroy(child_hwnd);
                return Err(e);
            }
        }

        let rc = unsafe { (api.mpv_initialize)(ctx) };
        if rc < 0 {
            unsafe { (api.mpv_terminate_destroy)(ctx) };
            win_host::destroy(child_hwnd);
            return Err(format!("mpv_initialize failed: {}", api.err_text(rc)));
        }

        // Drain mpv's event queue and capture exact seek completion timestamps.
        let ev_api = api.clone();
        let ev_ctx = ctx as usize;
        let ev_timing = timing.clone();
        thread::spawn(move || loop {
            let ev_ptr = unsafe { (ev_api.mpv_wait_event)(ev_ctx as *mut c_void, 0.1) };
            if ev_ptr.is_null() {
                break;
            }
            let event_id = unsafe { (*ev_ptr).event_id };
            match event_id {
                MPV_EVENT_SHUTDOWN => break,
                MPV_EVENT_PLAYBACK_RESTART => {
                    if let Ok(mut t) = ev_timing.lock() {
                        if let Some(started) = t.started.take() {
                            t.last_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
                            t.seek_count += 1;
                        }
                    }
                }
                MPV_EVENT_NONE | MPV_EVENT_SEEK => {}
                _ => {}
            }
        });

        *guard = Some(inst);
        Ok(loaded_dll)
    }
}

#[tauri::command]
pub fn mpv_set_bounds(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    dpr: f64,
    state: tauri::State<'_, MpvState>,
) -> Result<(), String> {
    let mut guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let Some(inst) = guard.as_mut() else {
        return Ok(());
    };
    #[cfg(windows)]
    {
        let scale = if dpr.is_finite() && dpr > 0.0 { dpr } else { 1.0 };
        let px = (x * scale).round() as i32;
        let py = (y * scale).round() as i32;
        let pw = (width * scale).round() as i32;
        let ph = (height * scale).round() as i32;
        inst.bounds = (px, py, pw, ph);
        win_host::set_bounds(inst.child_hwnd, px, py, pw, ph);
        inst.sync_overlay();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = dpr;
        inst.bounds_logical = (x, y, width, height);
        unsafe {
            mac_host::vizor_macos_set_bounds(inst.ns_window, inst.ns_view, x, y, width, height);
        }
        let _ = inst.sync_overlay();
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (inst, x, y, width, height, dpr);
    }
    Ok(())
}

#[tauri::command]
pub fn mpv_forward_key(app: tauri::AppHandle, code: String, key: String) -> Result<(), String> {
    use tauri::Emitter;
    app.emit_to("main", "poc-key", serde_json::json!({ "code": code, "key": key }))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn mpv_set_overlay_visible(visible: bool, state: tauri::State<'_, MpvState>) -> Result<String, String> {
    let mut guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let Some(inst) = guard.as_mut() else {
        return Ok("mpv not initialised".to_string());
    };
    inst.overlay_visible = visible;
    Ok(inst.sync_overlay())
}

#[tauri::command]
pub fn mpv_load(path: String, state: tauri::State<'_, MpvState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    if let Ok(mut t) = inst.timing.lock() {
        t.started = Some(Instant::now());
        t.last_ms = None;
    }
    inst.command(&["loadfile", &path, "replace"])?;
    let _ = inst.set_prop_str("pause", "no");
    Ok(())
}

#[tauri::command]
pub fn mpv_seek(seconds: f64, exact: bool, state: tauri::State<'_, MpvState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    if let Ok(mut t) = inst.timing.lock() {
        t.started = Some(Instant::now());
    }
    let mode = if exact { "absolute+exact" } else { "absolute+keyframes" };
    inst.command(&["seek", &format!("{seconds:.3}"), mode])
}

#[tauri::command]
pub fn mpv_step(forward: bool, state: tauri::State<'_, MpvState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    inst.command(&[if forward { "frame-step" } else { "frame-back-step" }])
}

#[tauri::command]
pub fn mpv_set_pause(paused: bool, state: tauri::State<'_, MpvState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    inst.set_prop_str("pause", if paused { "yes" } else { "no" })
}

#[tauri::command]
pub fn mpv_set_speed(speed: f64, state: tauri::State<'_, MpvState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    inst.set_prop_str("speed", &format!("{:.2}", speed.clamp(0.1, 8.0)))
}

#[tauri::command]
pub fn mpv_status(state: tauri::State<'_, MpvState>) -> Result<MpvStatus, String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let Some(inst) = guard.as_ref() else {
        return Ok(MpvStatus {
            ready: false,
            dll: String::new(),
            time_pos: 0.0,
            duration: 0.0,
            paused: true,
            seeking: false,
            speed: 1.0,
            width: 0,
            height: 0,
            video_codec: String::new(),
            audio_codec: String::new(),
            hwdec: String::new(),
            last_seek_ms: None,
            seek_count: 0,
        });
    };
    let (last_seek_ms, seek_count) = inst
        .timing
        .lock()
        .map(|t| (t.last_ms, t.seek_count))
        .unwrap_or((None, 0));
    Ok(MpvStatus {
        ready: true,
        dll: inst.loaded_dll.clone(),
        time_pos: inst.get_double("time-pos").unwrap_or(0.0),
        duration: inst.get_double("duration").unwrap_or(0.0),
        paused: inst.get_flag("pause"),
        seeking: inst.get_flag("seeking"),
        speed: inst.get_double("speed").unwrap_or(1.0),
        width: inst.get_i64("width").unwrap_or(0),
        height: inst.get_i64("height").unwrap_or(0),
        video_codec: inst.get_string("video-codec"),
        audio_codec: inst.get_string("audio-codec"),
        hwdec: inst.get_string("hwdec-current"),
        last_seek_ms,
        seek_count,
    })
}

#[tauri::command]
pub async fn mpv_pick_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .add_filter(
            "Match videos",
            &["mp4", "mkv", "ts", "mov", "avi", "webm", "m4v", "mts", "m2ts", "mpg", "mpeg", "wmv", "flv"],
        )
        .pick_file(move |picked| {
            let _ = tx.send(picked);
        });
    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv())
        .await
        .map_err(|e| format!("Dialog task failed: {e}"))?
        .map_err(|e| format!("Dialog cancelled: {e}"))?;
    match picked {
        Some(fp) => {
            let path = fp.into_path().map_err(|e| format!("Invalid file path: {e}"))?;
            Ok(Some(path.to_string_lossy().to_string()))
        }
        None => Ok(None),
    }
}

#[tauri::command]
pub fn mpv_grab_frame(state: tauri::State<'_, MpvState>) -> Result<MpvFrame, String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    let started = Instant::now();
    let out_path = std::env::temp_dir().join(format!("vizorplay-mpv-poc-{}.jpg", std::process::id()));
    let out_str = out_path.to_string_lossy().to_string();
    #[cfg(target_os = "macos")]
    {
        let c_path = CString::new(out_str.as_str()).map_err(|e| e.to_string())?;
        let w = inst.get_i64("width").unwrap_or(0) as i32;
        let h = inst.get_i64("height").unwrap_or(0) as i32;
        let ok = unsafe { mac_host::vizor_macos_grab_frame(inst.ns_view, c_path.as_ptr(), w, h) != 0 };
        if !ok {
            return Err("macOS OpenGL frame grab failed (is a video loaded?)".to_string());
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = inst.set_prop_str("screenshot-format", "jpg");
        let _ = inst.set_prop_str("screenshot-jpeg-quality", "88");
        inst.command(&["screenshot-to-file", &out_str, "video"])?;
    }
    let bytes = std::fs::read(&out_path).map_err(|e| format!("Failed reading frame: {e}"))?;
    let _ = std::fs::remove_file(&out_path);
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(MpvFrame {
        data_url: format!("data:image/jpeg;base64,{b64}"),
        elapsed_ms,
        bytes: bytes.len(),
    })
}
