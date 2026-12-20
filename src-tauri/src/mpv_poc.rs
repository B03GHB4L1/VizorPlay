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
const MPV_EVENT_LOG_MESSAGE: c_int = 2;
const MPV_EVENT_FILE_LOADED: c_int = 8;
const MPV_EVENT_VIDEO_RECONFIG: c_int = 17;
const MPV_EVENT_AUDIO_RECONFIG: c_int = 18;
const MPV_EVENT_SEEK: c_int = 20;
const MPV_EVENT_PLAYBACK_RESTART: c_int = 21;

const UNUSED_SCRIPTS: [(&str, &str); 7] = [
    ("ytdl", "no"),
    ("load-stats-overlay", "no"),
    ("load-console", "no"),
    ("load-auto-profiles", "no"),
    ("load-select", "no"),
    ("load-commands", "no"),
    ("load-positioning", "no"),
];

/// Per-file options for a lean open: no subtitle, external file or cover-art lookups.
/// Match videos need none of them. The second value restores mpv's default.
const LEAN_OPEN: [(&str, &str, &str); 4] = [
    ("sid", "no", "auto"),
    ("sub-auto", "no", "exact"),
    ("audio-file-auto", "no", "no"),
    ("cover-art-auto", "no", "exact"),
];

/// How far before the target (seconds) mpv asks the demuxer to seek, by container.
/// MPEG-TS has no index, and its demuxer can land after the target; an exact seek then cannot
/// reach back, so a back step showed the same frame again. On a 1080i broadcast with a keyframe
/// every 2.2 s, 1 s was not enough, 2 s fixed it and 3 s leaves room at about 140 ms a step.
/// Indexed containers (MKV, MP4) land correctly and would only decode more.
fn demuxer_offset_for(file_format: &str) -> &'static str {
    match file_format {
        "mpegts" => "3",
        _ => "0",
    }
}

/// mpv shows frames up to 5 ms before an exact seek's target, so a target this far past the
/// previous frame still shows it.
const BACK_STEP_SLACK_S: f64 = 0.003;

/// Where a one-frame back step seeks to, tried in this order (an exact seek shows the first frame
/// at or after its target):
/// - near: just past the previous frame. The demuxer starts at the last keyframe at or before the
///   target, so when the previous frame is itself a keyframe nothing before it is decoded: on an
///   MKV with 10 s between keyframes the step onto one went from 487 ms to 22 ms.
/// - mid: 1.5 frames back, for timestamps that drift from the frame rate.
/// - far: 2.5 frames back, when the frame before is further away, as at a join between two
///   recordings (a 41 ms gap at 50 fps). mpv's own frame-back-step finds it too, but decodes
///   without dropping frames: 714-780 ms there against 406 ms for this.
/// mpv's frame-back-step is also a "very exact" seek that starts the demuxer 0.5 s early, often
/// decoding the whole previous group of pictures as well: 815-976 ms a step on 4K HEVC against
/// 52-91 ms for these targets.
fn back_step_targets(pos: f64, fps: f64) -> [f64; 3] {
    let fps = if fps.is_finite() && fps > 1.0 { fps } else { 25.0 };
    [
        (pos - 1.0 / fps + BACK_STEP_SLACK_S).max(0.0),
        (pos - 1.5 / fps).max(0.0),
        (pos - 2.5 / fps).max(0.0),
    ]
}

/// How far back the demuxer starts when a back step did not move. That happens stepping back
/// from a keyframe in files with open groups of pictures (common in HEVC): the frames shown
/// just before the keyframe are decoded after it and need the group before, and a demuxer that
/// seeks straight to the keyframe cannot show them. 6 frames covers the reordering; it is used
/// only for that retry, because starting early on every step would decode a whole extra group
/// whenever the target falls just after a keyframe (80 ms became 386 ms a step on 4K HEVC).
fn back_step_retry_offset(fps: f64) -> f64 {
    let fps = if fps.is_finite() && fps > 1.0 { fps } else { 25.0 };
    (6.0 / fps).max(0.25)
}

/// The hardware decoding the player uses, and goes back to after software decoding.
#[cfg(target_os = "macos")]
const HWDEC_DEFAULT: &str = "videotoolbox";
#[cfg(not(target_os = "macos"))]
const HWDEC_DEFAULT: &str = "auto-safe";

/// The `hwdec` value for software decoding (on) or the player's usual hardware decoding (off).
fn hwdec_for(software: bool) -> &'static str {
    if software {
        "no"
    } else {
        HWDEC_DEFAULT
    }
}

/// Log lines kept while a file opens, to find where the wait goes.
const OPEN_LOG_LIMIT: usize = 4000;
/// A pause between two log lines at least this long is reported as a slow step.
const SLOW_STEP_MS: f64 = 100.0;

#[repr(C)]
#[allow(dead_code)] // mirrors the C struct; level fields unused
struct MpvEventLogMessage {
    prefix: *const c_char,
    level: *const c_char,
    text: *const c_char,
    log_level: c_int,
}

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
type FnMpvRequestLogMessages = unsafe extern "C" fn(*mut c_void, *const c_char) -> c_int;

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
    mpv_request_log_messages: FnMpvRequestLogMessages,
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
                        let mpv_request_log_messages: FnMpvRequestLogMessages =
                            std::mem::transmute(get(b"mpv_request_log_messages\0")?);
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
                            mpv_request_log_messages,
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

/// How long opening the last file took, stage by stage, counted from `loadfile`.
#[derive(Clone, Default, Serialize)]
pub struct OpenReport {
    path: String,
    lean: bool,
    opening: bool,
    file_loaded_ms: Option<f64>,
    video_ready_ms: Option<f64>,
    audio_ready_ms: Option<f64>,
    first_frame_ms: Option<f64>,
    /// The longest pauses in mpv's log while opening, longest first.
    slow_steps: Vec<String>,
    log_lines: usize,
    option_errors: Vec<String>,
}

/// Seek and open timing, filled in by the event thread. Opening a file is not a seek.
struct SeekTiming {
    started: Option<Instant>,
    /// mpv has reported the timed seek as begun. A playback restart counts as its end only
    /// after this: a late restart left over from an earlier seek or back step comes first.
    seek_began: bool,
    last_ms: Option<f64>,
    seek_count: u64,
    /// Every playback restart, timed or not (back steps are seeks and restart too).
    restarts: u64,
    /// Seeks mpv has reported as begun, and the restart count when the latest began, so a
    /// restart can be matched to the seek that came before it.
    seeks_begun: u64,
    restarts_at_seek: u64,
    open_started: Option<Instant>,
    open: OpenReport,
    open_log: Vec<(f64, String)>,
}

impl SeekTiming {
    fn new() -> Self {
        Self {
            started: None,
            seek_began: false,
            last_ms: None,
            seek_count: 0,
            restarts: 0,
            seeks_begun: 0,
            restarts_at_seek: 0,
            open_started: None,
            open: OpenReport::default(),
            open_log: Vec::new(),
        }
    }

    fn open_elapsed_ms(&self) -> Option<f64> {
        self.open_started.map(|t| t.elapsed().as_secs_f64() * 1000.0)
    }
}

/// The longest pauses between consecutive log lines, longest first: where opening waited.
/// Each entry names the line before the pause and the line that ended it.
pub(crate) fn slow_steps(log: &[(f64, String)], min_gap_ms: f64, limit: usize) -> Vec<String> {
    let mut gaps: Vec<(f64, String)> = log
        .windows(2)
        .filter_map(|w| {
            let gap = w[1].0 - w[0].0;
            (gap >= min_gap_ms).then(|| {
                (
                    gap,
                    format!("{gap:.0} ms at {:.0} ms, after \"{}\" until \"{}\"", w[0].0, w[0].1, w[1].1),
                )
            })
        })
        .collect();
    gaps.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    gaps.into_iter().take(limit).map(|(_, s)| s).collect()
}

unsafe fn c_text(ptr: *const c_char) -> String {
    if ptr.is_null() {
        String::new()
    } else {
        CStr::from_ptr(ptr).to_string_lossy().trim_end().to_string()
    }
}

/// Drain mpv's events: time seeks to the picture they show, and time each stage of opening.
fn spawn_event_thread(api: Arc<MpvApi>, ctx: *mut c_void, timing: Arc<Mutex<SeekTiming>>) {
    let ctx = ctx as usize;
    thread::spawn(move || loop {
        let ev_ptr = unsafe { (api.mpv_wait_event)(ctx as *mut c_void, 0.1) };
        if ev_ptr.is_null() {
            break;
        }
        let (event_id, data) = unsafe { ((*ev_ptr).event_id, (*ev_ptr).data) };
        if event_id == MPV_EVENT_SHUTDOWN {
            break;
        }
        if event_id == MPV_EVENT_NONE {
            continue;
        }
        let Ok(mut t) = timing.lock() else { continue };
        let open_ms = t.open_elapsed_ms();
        match event_id {
            MPV_EVENT_SEEK => {
                t.seeks_begun += 1;
                t.restarts_at_seek = t.restarts;
                if t.started.is_some() {
                    t.seek_began = true;
                }
            }
            MPV_EVENT_LOG_MESSAGE => {
                if let (Some(ms), false) = (open_ms, data.is_null()) {
                    if t.open_log.len() < OPEN_LOG_LIMIT {
                        let msg = unsafe { &*(data as *const MpvEventLogMessage) };
                        let line = unsafe { format!("[{}] {}", c_text(msg.prefix), c_text(msg.text)) };
                        t.open_log.push((ms, line));
                    }
                }
            }
            MPV_EVENT_FILE_LOADED => {
                let key = CString::new("file-format").unwrap();
                let ptr = unsafe { (api.mpv_get_property_string)(ctx as *mut c_void, key.as_ptr()) };
                let format = if ptr.is_null() {
                    String::new()
                } else {
                    let f = unsafe { CStr::from_ptr(ptr).to_string_lossy().to_string() };
                    unsafe { (api.mpv_free)(ptr as *mut c_void) };
                    f
                };
                let (k, v) = (CString::new("hr-seek-demuxer-offset").unwrap(), CString::new(demuxer_offset_for(&format)).unwrap());
                unsafe { (api.mpv_set_property_string)(ctx as *mut c_void, k.as_ptr(), v.as_ptr()) };
                if let Some(ms) = open_ms {
                    t.open.file_loaded_ms = Some(ms);
                    t.open_log.push((ms, "(file loaded)".to_string()));
                }
            }
            MPV_EVENT_VIDEO_RECONFIG => {
                if let (Some(ms), None) = (open_ms, t.open.video_ready_ms) {
                    t.open.video_ready_ms = Some(ms);
                    t.open_log.push((ms, "(video ready)".to_string()));
                }
            }
            MPV_EVENT_AUDIO_RECONFIG => {
                if let (Some(ms), None) = (open_ms, t.open.audio_ready_ms) {
                    t.open.audio_ready_ms = Some(ms);
                    t.open_log.push((ms, "(audio ready)".to_string()));
                }
            }
            MPV_EVENT_PLAYBACK_RESTART => {
                t.restarts += 1;
                if let Some(ms) = open_ms {
                    // The first picture of a newly opened file. Not a seek.
                    t.open_log.push((ms, "(first picture shown)".to_string()));
                    t.open.first_frame_ms = Some(ms);
                    t.open.opening = false;
                    t.open.log_lines = t.open_log.len();
                    t.open.slow_steps = slow_steps(&t.open_log, SLOW_STEP_MS, 8);
                    t.open_started = None;
                    let off = CString::new("no").unwrap();
                    unsafe { (api.mpv_request_log_messages)(ctx as *mut c_void, off.as_ptr()) };
                } else if t.seek_began {
                    if let Some(started) = t.started.take() {
                        t.last_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
                        t.seek_count += 1;
                    }
                    t.seek_began = false;
                }
            }
            _ => {}
        }
    });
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
            // Not ov.show(): on macOS that makes the overlay the key window, so the player
            // window's buttons then took an extra click each, and hiding the overlay again
            // could hand focus to another app. Attaching orders it in without taking focus.
            let sh_res: Result<(), String> = match ov_ns {
                Some(ov_ptr) => {
                    unsafe { mac_host::vizor_macos_attach_overlay(self.ns_window, ov_ptr, 1); }
                    Ok(())
                }
                None => Err("no overlay NSWindow".to_string()),
            };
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
    opening: bool,
    avsync: Option<f64>,
    frame_drops: i64,
    decoder_drops: i64,
    file_format: String,
    pixel_format: String,
    fps: f64,
    file_size: i64,
    interlaced: bool,
    deinterlace_active: bool,
    demuxer_offset: f64,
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

        let timing = Arc::new(Mutex::new(SeekTiming::new()));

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
            ("hwdec", HWDEC_DEFAULT),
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

        // Built-in mpv scripts VizorPlay never uses. Older libmpv builds lack some of these
        // options, so a failure here is not fatal.
        for (k, v) in UNUSED_SCRIPTS {
            let _ = inst.set_opt_str(k, v);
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

        spawn_event_thread(api.clone(), ctx, timing.clone());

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

        let timing = Arc::new(Mutex::new(SeekTiming::new()));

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
            ("hwdec", HWDEC_DEFAULT),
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

        // Built-in mpv scripts VizorPlay never uses. Older libmpv builds lack some of these
        // options, so a failure here is not fatal.
        for (k, v) in UNUSED_SCRIPTS {
            let _ = inst.set_opt_str(k, v);
        }

        let rc = unsafe { (api.mpv_initialize)(ctx) };
        if rc < 0 {
            unsafe { (api.mpv_terminate_destroy)(ctx) };
            win_host::destroy(child_hwnd);
            return Err(format!("mpv_initialize failed: {}", api.err_text(rc)));
        }

        spawn_event_thread(api.clone(), ctx, timing.clone());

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

#[tauri::command(async)]
pub fn mpv_load(
    path: String,
    lean: bool,
    paused: Option<bool>,
    state: tauri::State<'_, MpvState>,
) -> Result<(), String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    let mut option_errors = Vec::new();
    for (key, lean_value, default_value) in LEAN_OPEN {
        if let Err(e) = inst.set_prop_str(key, if lean { lean_value } else { default_value }) {
            option_errors.push(e);
        }
    }
    let _ = inst.set_prop_str("pause", if paused.unwrap_or(false) { "yes" } else { "no" });
    if let Ok(mut t) = inst.timing.lock() {
        // Opening is timed on its own; it is not counted as a seek.
        t.started = None;
        t.seek_began = false;
        t.last_ms = None;
        t.open_log.clear();
        t.open = OpenReport {
            path: path.clone(),
            lean,
            opening: true,
            option_errors,
            ..OpenReport::default()
        };
        t.open_started = Some(Instant::now());
    }
    let level = CString::new("v").unwrap();
    unsafe { (inst.api.mpv_request_log_messages)(inst.ctx, level.as_ptr()) };
    inst.command(&["loadfile", &path, "replace"])
}

/// Stage-by-stage timing of the last file opened.
#[tauri::command(async)]
pub fn mpv_open_report(state: tauri::State<'_, MpvState>) -> Result<OpenReport, String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    let t = inst.timing.lock().map_err(|_| "timing lock poisoned".to_string())?;
    let mut report = t.open.clone();
    if report.opening {
        report.log_lines = t.open_log.len();
        report.slow_steps = slow_steps(&t.open_log, SLOW_STEP_MS, 8);
    }
    Ok(report)
}

#[derive(Serialize)]
pub struct StepTiming {
    /// Time until the new frame's position is reported, or None after 3 s.
    ms: Option<f64>,
    from: f64,
    to: f64,
}

/// Run `f` on the mpv instance under the lock, releasing it straight after.
fn with_inst<T>(state: &tauri::State<'_, MpvState>, f: impl FnOnce(&MpvInstance) -> T) -> Result<T, String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    Ok(f(inst))
}

fn frame_rate(inst: &MpvInstance) -> f64 {
    inst.get_double("container-fps")
        .filter(|f| *f > 1.0)
        .or_else(|| inst.get_double("estimated-vf-fps"))
        .unwrap_or(25.0)
}

/// Exact seek to `target` and wait for it; see seek_and_wait.
fn exact_seek_and_wait(state: &tauri::State<'_, MpvState>, target: f64, offset: Option<f64>) -> Result<f64, String> {
    seek_and_wait(state, &["seek", &format!("{target:.6}"), "absolute+exact"], offset)
}

/// Run a seeking command and wait (up to 3 s, the mpv lock released while waiting) for that
/// seek's playback restart. `offset` sets hr-seek-demuxer-offset first. Returns where it landed.
fn seek_and_wait(state: &tauri::State<'_, MpvState>, args: &[&str], offset: Option<f64>) -> Result<f64, String> {
    let begun_before = with_inst(state, |inst| {
        if let Some(o) = offset {
            let _ = inst.set_prop_str("hr-seek-demuxer-offset", &format!("{o:.3}"));
        }
        let begun = inst.timing.lock().map(|t| t.seeks_begun).unwrap_or(0);
        inst.command(args).map(|_| begun)
    })??;
    let started = Instant::now();
    while started.elapsed().as_secs_f64() < 3.0 {
        thread::sleep(std::time::Duration::from_millis(2));
        let (pos, done) = with_inst(state, |inst| {
            let done = inst
                .timing
                .lock()
                .map(|t| t.seeks_begun > begun_before && t.restarts > t.restarts_at_seek)
                .unwrap_or(false);
            (inst.get_double("time-pos"), done && !inst.get_flag("seeking"))
        })?;
        if done {
            return pos.ok_or_else(|| "no position after the seek".to_string());
        }
    }
    Err("the seek did not finish within 3 s".to_string())
}

/// Step back one frame and leave playback paused, with exact seeks to back_step_targets. Away
/// from a keyframe the near target does it. From a keyframe the frames shown just before it can
/// be decoded after it (open groups of pictures, common in HEVC), so the demuxer must start
/// earlier (back_step_retry_offset) and the near target is skipped: mid, then far. Whatever none
/// of them moves, mpv's frame-back-step does.
fn back_step(state: &tauri::State<'_, MpvState>) -> Result<(), String> {
    let (from, fps, old_offset, at_keyframe) = with_inst(state, |inst| {
        let _ = inst.set_prop_str("pause", "yes");
        (
            inst.get_double("time-pos"),
            frame_rate(inst),
            inst.get_double("hr-seek-demuxer-offset").unwrap_or(0.0),
            inst.get_string("video-frame-info/picture-type") == "I",
        )
    })?;
    let from = from.ok_or_else(|| "no position to step back from".to_string())?;
    let [near, mid, far] = back_step_targets(from, fps);
    let moved = |pos: f64| (pos - from).abs() > 1e-6;
    if !at_keyframe && moved(exact_seek_and_wait(state, near, None)?) {
        return Ok(());
    }
    let early = Some(old_offset.max(back_step_retry_offset(fps)));
    let mut result = Ok(false);
    for target in [mid, far] {
        result = exact_seek_and_wait(state, target, early).map(moved);
        if !matches!(result, Ok(false)) {
            break;
        }
    }
    with_inst(state, |inst| {
        let _ = inst.set_prop_str("hr-seek-demuxer-offset", &format!("{old_offset:.3}"));
    })?;
    if result? {
        return Ok(());
    }
    if (seek_and_wait(state, &["frame-back-step"], None)? - from).abs() > 1e-6 {
        Ok(())
    } else {
        Err("the back step did not move".to_string())
    }
}

/// Step one frame and time it. The caller pauses first. Runs off the main thread and holds the
/// mpv lock only briefly while polling, so drawing and other commands are not held up. A back
/// step waits for its own seek's playback restart, so no late restart is left to end the
/// caller's next timed seek. `framedrop: Some(false)` turns off hr-seek frame dropping for this
/// step only.
#[tauri::command(async)]
pub fn mpv_step_timed(
    forward: bool,
    framedrop: Option<bool>,
    state: tauri::State<'_, MpvState>,
) -> Result<StepTiming, String> {
    let no_drop = framedrop == Some(false);
    let from = with_inst(&state, |inst| {
        if no_drop {
            let _ = inst.set_prop_str("hr-seek-framedrop", "no");
        }
        inst.get_double("time-pos").unwrap_or(-1.0)
    })?;
    let started = Instant::now();
    let mut result = StepTiming { ms: None, from, to: from };
    if forward {
        with_inst(&state, |inst| inst.command(&["frame-step"]))??;
        while started.elapsed().as_secs_f64() < 3.0 {
            thread::sleep(std::time::Duration::from_millis(2));
            let (to, seeking) =
                with_inst(&state, |inst| (inst.get_double("time-pos").unwrap_or(from), inst.get_flag("seeking")))?;
            result.to = to;
            if (to - from).abs() > 1e-6 && !seeking {
                result.ms = Some(started.elapsed().as_secs_f64() * 1000.0);
                break;
            }
        }
    } else {
        let stepped = back_step(&state);
        result.to = with_inst(&state, |inst| inst.get_double("time-pos").unwrap_or(from))?;
        if stepped.is_ok() {
            result.ms = Some(started.elapsed().as_secs_f64() * 1000.0);
        }
    }
    if no_drop {
        with_inst(&state, |inst| {
            let _ = inst.set_prop_str("hr-seek-framedrop", "yes");
        })?;
    }
    Ok(result)
}

#[derive(Serialize)]
pub struct DecoderSwitch {
    /// Time until mpv reports the new decoder and is no longer seeking.
    ms: f64,
    /// mpv's hwdec-current afterwards ("no" when decoding in software).
    hwdec: String,
}

/// Switch between software decoding and the player's usual hardware decoding, for the Full
/// Test to time seeks both ways: on the M4, VideoToolbox took 555 ms a typical exact seek in an
/// MKV with 10 s between keyframes, against 203 ms with D3D11 on Windows. mpv reopens the decoder
/// at the current frame; this waits for that, up to 3 s. A file the hardware cannot decode stays
/// in software, so going back reports "no" rather than failing.
#[tauri::command(async)]
pub fn mpv_set_software_decoding(on: bool, state: tauri::State<'_, MpvState>) -> Result<DecoderSwitch, String> {
    with_inst(&state, |inst| inst.set_prop_str("hwdec", hwdec_for(on)))??;
    let started = Instant::now();
    let mut hwdec = String::new();
    while started.elapsed().as_secs_f64() < 3.0 {
        thread::sleep(std::time::Duration::from_millis(5));
        let (cur, seeking) = with_inst(&state, |inst| (inst.get_string("hwdec-current"), inst.get_flag("seeking")))?;
        let software_now = cur.is_empty() || cur == "no";
        hwdec = if software_now { "no".to_string() } else { cur };
        if software_now == on && !seeking {
            break;
        }
    }
    Ok(DecoderSwitch { ms: started.elapsed().as_secs_f64() * 1000.0, hwdec })
}

/// A report file name: letters, digits, dot, dash and underscore only, ending in .txt.
pub(crate) fn valid_report_name(name: &str) -> bool {
    name.len() <= 80
        && name.ends_with(".txt")
        && !name.starts_with('.')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

/// Save the test report to the Downloads folder and return its path.
#[tauri::command(async)]
pub fn mpv_save_report(app: tauri::AppHandle, name: String, text: String) -> Result<String, String> {
    if !valid_report_name(&name) {
        return Err("Invalid report name".to_string());
    }
    if text.len() > 2_000_000 {
        return Err("Report is too large".to_string());
    }
    let dir = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let target = dir.join(&name);
    let tmp = dir.join(format!(".{name}.part"));
    std::fs::write(&tmp, text.as_bytes()).map_err(|e| format!("Could not write report: {e}"))?;
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not save report: {e}")
    })?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command(async)]
pub fn mpv_seek(seconds: f64, exact: bool, state: tauri::State<'_, MpvState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    if let Ok(mut t) = inst.timing.lock() {
        t.started = Some(Instant::now());
        t.seek_began = false;
    }
    let mode = if exact { "absolute+exact" } else { "absolute+keyframes" };
    inst.command(&["seek", &format!("{seconds:.3}"), mode])
}

#[tauri::command(async)]
pub fn mpv_step(forward: bool, state: tauri::State<'_, MpvState>) -> Result<(), String> {
    if forward {
        with_inst(&state, |inst| inst.command(&["frame-step"]))?
    } else {
        back_step(&state)
    }
}

#[tauri::command(async)]
pub fn mpv_set_pause(paused: bool, state: tauri::State<'_, MpvState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    inst.set_prop_str("pause", if paused { "yes" } else { "no" })
}

#[tauri::command(async)]
pub fn mpv_set_speed(speed: f64, state: tauri::State<'_, MpvState>) -> Result<(), String> {
    let guard = state.0.lock().map_err(|_| "mpv lock poisoned".to_string())?;
    let inst = guard.as_ref().ok_or_else(|| "mpv is not initialised".to_string())?;
    inst.set_prop_str("speed", &format!("{:.2}", speed.clamp(0.1, 8.0)))
}

#[tauri::command(async)]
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
            opening: false,
            avsync: None,
            frame_drops: 0,
            decoder_drops: 0,
            file_format: String::new(),
            pixel_format: String::new(),
            fps: 0.0,
            file_size: 0,
            interlaced: false,
            deinterlace_active: false,
            demuxer_offset: 0.0,
        });
    };
    let (last_seek_ms, seek_count, opening) = inst
        .timing
        .lock()
        .map(|t| (t.last_ms, t.seek_count, t.open.opening))
        .unwrap_or((None, 0, false));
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
        opening,
        avsync: inst.get_double("avsync"),
        frame_drops: inst.get_i64("frame-drop-count").unwrap_or(0),
        decoder_drops: inst.get_i64("decoder-frame-drop-count").unwrap_or(0),
        file_format: inst.get_string("file-format"),
        pixel_format: inst.get_string("video-params/pixelformat"),
        fps: inst.get_double("container-fps").unwrap_or(0.0),
        file_size: inst.get_i64("file-size").unwrap_or(0),
        interlaced: inst.get_flag("video-frame-info/interlaced"),
        deinterlace_active: inst.get_flag("deinterlace-active"),
        demuxer_offset: inst.get_double("hr-seek-demuxer-offset").unwrap_or(0.0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn back_step_targets_fall_just_past_one_one_and_a_half_and_two_and_a_half_frames_back() {
        // At 50 fps frames are 20 ms apart: from 100.00 s the previous frame is 99.98 s.
        let [near, mid, far] = back_step_targets(100.0, 50.0);
        assert!((near - 99.983).abs() < 1e-9, "{near}");
        assert!(near - 99.98 < 0.005, "within mpv's 5 ms, so the previous frame still shows");
        assert!((mid - 99.97).abs() < 1e-9, "{mid}");
        assert!((far - 99.95).abs() < 1e-9, "{far}");
        assert_eq!(back_step_targets(0.01, 25.0), [0.0, 0.0, 0.0]);
        let [near, _, _] = back_step_targets(10.0, f64::NAN);
        assert!((near - 9.963).abs() < 1e-9, "unknown fps falls back to 25");
    }

    #[test]
    fn a_back_step_that_did_not_move_retries_six_frames_or_a_quarter_second_early() {
        assert!((back_step_retry_offset(50.0) - 0.25).abs() < 1e-9);
        assert!((back_step_retry_offset(24.0) - 0.25).abs() < 1e-9);
        assert!((back_step_retry_offset(12.0) - 0.5).abs() < 1e-9);
        assert!((back_step_retry_offset(0.0) - 0.25).abs() < 1e-9);
    }

    #[test]
    fn software_decoding_turns_hwdec_off_and_back_to_the_platform_default() {
        assert_eq!(hwdec_for(true), "no");
        assert_eq!(hwdec_for(false), HWDEC_DEFAULT);
        assert_ne!(HWDEC_DEFAULT, "no");
    }

    #[test]
    fn only_mpeg_ts_seeks_the_demuxer_early() {
        assert_eq!(demuxer_offset_for("mpegts"), "3");
        for f in ["mkv", "mov,mp4,m4a,3gp,3g2,mj2", "avi", ""] {
            assert_eq!(demuxer_offset_for(f), "0", "{f}");
        }
    }

    #[test]
    fn slow_steps_lists_longest_pauses_first() {
        let log = vec![
            (0.0, "a".to_string()),
            (20.0, "b".to_string()),
            (420.0, "c".to_string()),
            (560.0, "d".to_string()),
            (3400.0, "(first picture shown)".to_string()),
        ];
        let steps = slow_steps(&log, 100.0, 8);
        assert_eq!(steps.len(), 3);
        assert!(steps[0].starts_with("2840 ms at 560 ms, after \"d\""), "{}", steps[0]);
        assert!(steps[1].starts_with("400 ms at 20 ms"), "{}", steps[1]);
        assert!(steps[2].starts_with("140 ms"), "{}", steps[2]);
        assert_eq!(slow_steps(&log, 100.0, 1).len(), 1);
        assert!(slow_steps(&log[..2], 100.0, 8).is_empty());
    }

    #[test]
    fn report_names_cannot_leave_the_downloads_folder() {
        assert!(valid_report_name("VizorPlay-mpv-test-20261220-141500.txt"));
        assert!(!valid_report_name("../escape.txt"));
        assert!(!valid_report_name("sub/dir.txt"));
        assert!(!valid_report_name(".hidden.txt"));
        assert!(!valid_report_name("report.sh"));
        assert!(!valid_report_name(&format!("{}.txt", "a".repeat(80))));
    }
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
