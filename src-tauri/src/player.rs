//! The app's own video player on Windows and macOS: libmpv (LGPL, built by packaging/libmpv),
//! loaded at run time so it stays a separate library that can be replaced.
//!
//! One player per window. The page keeps a placeholder element where the video goes and sends its
//! position (player_bounds); the picture is a native surface above the page (a child window on
//! Windows, a layer-backed view on macOS). The page sends engine media links (/api/media/<token>),
//! never file paths: this side asks the engine which file a link stands for, with the secret it
//! started the engine with, so a page cannot open arbitrary files. Playback state reaches the page
//! as a stream of events on a channel the page passes to player_open.
//!
//! Linux keeps the web view's <video>: player_open reports the player as unavailable there.

// Linux builds only the commands' unavailable answer; the rest is for Windows and macOS.
#![cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code, unused_imports))]

use serde_json::{json, Value};
use crate::overlay::{self, CoverBox, TextKind};
use std::collections::{BTreeMap, HashMap};
use std::ffi::{c_char, c_double, c_int, c_void, CStr, CString};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::ipc::{Channel, Response};
use tauri::{Manager, Url, WebviewWindow};

// ---------------------------------------------------------------------------------------------
// Policy (pure functions, unit tested)

/// mpv shows frames up to 5 ms before an exact seek's target, so a target this far past the
/// previous frame still shows it.
const BACK_STEP_SLACK_S: f64 = 0.003;

/// Exact-seek targets for one frame back from `pos`: just past the previous frame (near), and 1.5
/// and 2.5 frames back. Timestamps can jump at a join between recordings, so the near target alone
/// can land inside the gap and not move.
fn back_step_targets(pos: f64, fps: f64) -> [f64; 3] {
    let fps = if fps.is_finite() && fps > 1.0 { fps } else { 25.0 };
    [
        (pos - 1.0 / fps + BACK_STEP_SLACK_S).max(0.0),
        (pos - 1.5 / fps).max(0.0),
        (pos - 2.5 / fps).max(0.0),
    ]
}

/// How far before the target the demuxer starts when stepping back from a keyframe: the frames
/// shown just before it can be decoded after it (open groups of pictures, common in HEVC).
fn back_step_retry_offset(fps: f64) -> f64 {
    let fps = if fps.is_finite() && fps > 1.0 { fps } else { 25.0 };
    (6.0 / fps).max(0.25)
}

/// How far before the target (seconds) mpv asks the demuxer to seek, by container. MPEG-TS has no
/// index and its demuxer can land after the target, so an exact seek could not reach back.
fn demuxer_offset_for(file_format: &str) -> &'static str {
    match file_format {
        "mpegts" => "3",
        _ => "0",
    }
}

/// Which decoder to use. Windows and Intel Macs decode in hardware. Apple Silicon decodes in
/// software, which seeks and steps faster there, and uses VideoToolbox while playing once frames
/// have dropped in software on this file.
fn hwdec_choice(apple_silicon: bool, playing: bool, dropped_in_software: bool) -> &'static str {
    if !apple_silicon {
        return if cfg!(target_os = "macos") { "videotoolbox" } else { "auto-safe" };
    }
    if playing && dropped_in_software {
        "videotoolbox"
    } else {
        "no"
    }
}

/// Frames dropped during the last check, at normal speed or faster, that mean software decoding
/// cannot keep up.
const DROPS_TO_SWITCH: i64 = 2;

/// The media token in an engine link, if `url` is one: /api/media/<token> or the HLS playlist the
/// engine made for the same video, /api/hls/<token>/..., on the engine's own address and port.
fn media_token(url: &str, engine_port: u16) -> Result<String, String> {
    let parsed = Url::parse(url).map_err(|_| "The player only opens VizorPlay's own video links.".to_string())?;
    let local = parsed.scheme() == "http" && parsed.host_str() == Some("127.0.0.1") && parsed.port() == Some(engine_port);
    let mut parts = parsed.path().trim_start_matches('/').split('/');
    let token = match (parts.next(), parts.next(), parts.next()) {
        (Some("api"), Some("media"), Some(token)) if parts.next().is_none() => token,
        (Some("api"), Some("hls"), Some(token)) => token,
        _ => "",
    };
    let valid = token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit());
    if local && valid {
        Ok(token.to_ascii_lowercase())
    } else {
        Err("The player only opens VizorPlay's own video links.".to_string())
    }
}

/// The file path in the engine's reply to /api/native/media/<token>, or its error message.
fn parse_engine_reply(raw: &str) -> Result<PathBuf, String> {
    let (head, body) = raw.split_once("\r\n\r\n").ok_or_else(|| "The engine sent no reply.".to_string())?;
    let status: u16 = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .ok_or_else(|| "The engine's reply could not be read.".to_string())?;
    let value: Value = serde_json::from_str(body.trim()).map_err(|_| "The engine's reply could not be read.".to_string())?;
    if status == 200 {
        value
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| "The engine did not say where the video is.".to_string())
    } else {
        Err(value.get("error").and_then(Value::as_str).unwrap_or("The video could not be opened.").to_string())
    }
}

/// A player setting the page may change, checked and turned into mpv's property and value.
fn setting(name: &str, value: &Value) -> Result<(&'static str, String), String> {
    let flag = |v: &Value| v.as_bool().map(|b| if b { "yes" } else { "no" }.to_string());
    let number = |v: &Value| v.as_f64().filter(|n| n.is_finite());
    let result = match name {
        "pause" => flag(value).map(|v| ("pause", v)),
        "mute" => flag(value).map(|v| ("mute", v)),
        "speed" => number(value).map(|n| ("speed", format!("{:.3}", n.clamp(0.0625, 16.0)))),
        "volume" => number(value).map(|n| ("volume", format!("{:.1}", (n * 100.0).clamp(0.0, 100.0)))),
        _ => return Err(format!("The player has no setting called {name}.")),
    };
    result.ok_or_else(|| format!("{name} was given an unusable value."))
}

/// The page's "pauseAt" value: a time to pause at (seconds, not negative), or null for none.
fn pause_point(value: &Value) -> Result<Option<f64>, String> {
    match value {
        Value::Null => Ok(None),
        _ => value
            .as_f64()
            .filter(|n| n.is_finite() && *n >= 0.0)
            .map(Some)
            .ok_or_else(|| "pauseAt was given an unusable value.".to_string()),
    }
}

/// Whether the frame now shown at `time` is the one at the pause point `at`: within half a frame
/// of it, so playback stops on the clip's last frame instead of the one after.
fn reaches_pause_point(time: f64, at: f64, fps: f64) -> bool {
    let fps = if fps.is_finite() && fps > 0.0 { fps } else { 25.0 };
    time >= at - 0.5 / fps
}

// ---------------------------------------------------------------------------------------------
// libmpv, loaded at run time (mpv/client.h, API v2)

const MPV_FORMAT_NONE: c_int = 0;
const MPV_FORMAT_STRING: c_int = 1;
const MPV_FORMAT_FLAG: c_int = 3;
const MPV_FORMAT_INT64: c_int = 4;
const MPV_FORMAT_DOUBLE: c_int = 5;

const MPV_FORMAT_NODE_MAP: c_int = 8;
const MPV_FORMAT_BYTE_ARRAY: c_int = 9;

const MPV_EVENT_NONE: c_int = 0;
const MPV_EVENT_SHUTDOWN: c_int = 1;
const MPV_EVENT_START_FILE: c_int = 6;
const MPV_EVENT_END_FILE: c_int = 7;
const MPV_EVENT_FILE_LOADED: c_int = 8;
const MPV_EVENT_SEEK: c_int = 20;
const MPV_EVENT_PLAYBACK_RESTART: c_int = 21;
const MPV_EVENT_PROPERTY_CHANGE: c_int = 22;

const MPV_END_FILE_REASON_ERROR: c_int = 4;

/// Properties sent to the page whenever they change, with their mpv format.
const WATCHED: [(&str, c_int); 12] = [
    ("time-pos", MPV_FORMAT_DOUBLE),
    ("duration", MPV_FORMAT_DOUBLE),
    ("pause", MPV_FORMAT_FLAG),
    ("speed", MPV_FORMAT_DOUBLE),
    ("mute", MPV_FORMAT_FLAG),
    ("volume", MPV_FORMAT_DOUBLE),
    ("eof-reached", MPV_FORMAT_FLAG),
    ("seeking", MPV_FORMAT_FLAG),
    ("width", MPV_FORMAT_INT64),
    ("height", MPV_FORMAT_INT64),
    ("container-fps", MPV_FORMAT_DOUBLE),
    ("hwdec-current", MPV_FORMAT_STRING),
];

/// Options VizorPlay needs from libmpv, set before it starts (besides vo and hwdec, which depend on
/// the system). packaging/libmpv/check_options.py sets each one against a new build before it is
/// packaged, so a build without one fails there instead of in the app.
const PLAYER_OPTIONS: [(&str, &str); 18] = [
    ("keep-open", "yes"),
    ("idle", "yes"),
    ("osd-level", "0"),
    ("input-default-bindings", "no"),
    ("input-vo-keyboard", "no"),
    ("input-cursor", "no"),
    ("cursor-autohide", "no"),
    ("hr-seek", "yes"),
    ("hr-seek-framedrop", "yes"),
    ("video-sync", "audio"),
    // A match video never needs subtitles, external audio or cover art: skipping the lookups
    // opens files faster.
    ("sid", "no"),
    ("sub-auto", "no"),
    ("audio-file-auto", "no"),
    ("cover-art-auto", "no"),
    ("screenshot-format", "png"),
    ("screenshot-png-compression", "1"),
    // A captured frame is the decoded picture, without the cover boxes or texts the player draws on it
    // (Frame to Annotate paints the covers itself, as the export does). `shown` turns it off for its copy.
    ("screenshot-sw", "yes"),
    // The caption and badge the player draws (src/overlay.rs) sit in a filled box, as the page drew them.
    ("osd-border-style", "opaque-box"),
];

/// Built-in mpv scripts VizorPlay never uses.
const UNUSED_SCRIPTS: [(&str, &str); 8] = [
    ("osc", "no"),
    ("ytdl", "no"),
    ("load-stats-overlay", "no"),
    ("load-console", "no"),
    ("load-auto-profiles", "no"),
    ("load-select", "no"),
    ("load-commands", "no"),
    ("load-positioning", "no"),
];

#[repr(C)]
struct MpvEvent {
    event_id: c_int,
    error: c_int,
    reply_userdata: u64,
    data: *mut c_void,
}

#[repr(C)]
struct MpvEventProperty {
    name: *const c_char,
    format: c_int,
    data: *mut c_void,
}

/// A value with parts (mpv_node): what `screenshot-raw` answers with. `data` holds the value itself or a
/// pointer to it, as `format` says.
#[repr(C)]
struct MpvNode {
    data: u64,
    format: c_int,
}

#[repr(C)]
struct MpvNodeList {
    num: c_int,
    values: *const MpvNode,
    keys: *const *const c_char,
}

#[repr(C)]
struct MpvByteArray {
    data: *const c_void,
    size: usize,
}

#[repr(C)]
struct MpvEventStartFile {
    playlist_entry_id: i64,
}

#[repr(C)]
struct MpvEventEndFile {
    reason: c_int,
    error: c_int,
}

type FnCreate = unsafe extern "C" fn() -> *mut c_void;
type FnInitialize = unsafe extern "C" fn(*mut c_void) -> c_int;
type FnTerminateDestroy = unsafe extern "C" fn(*mut c_void);
type FnSetOption = unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void) -> c_int;
type FnSetOptionString = unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type FnCommand = unsafe extern "C" fn(*mut c_void, *const *const c_char) -> c_int;
type FnCommandRet = unsafe extern "C" fn(*mut c_void, *const *const c_char, *mut MpvNode) -> c_int;
type FnFreeNodeContents = unsafe extern "C" fn(*mut MpvNode);
type FnGetProperty = unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void) -> c_int;
type FnGetPropertyString = unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_char;
type FnSetPropertyString = unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type FnObserveProperty = unsafe extern "C" fn(*mut c_void, u64, *const c_char, c_int) -> c_int;
type FnWaitEvent = unsafe extern "C" fn(*mut c_void, c_double) -> *mut MpvEvent;
type FnWakeup = unsafe extern "C" fn(*mut c_void);
type FnFree = unsafe extern "C" fn(*mut c_void);
type FnErrorString = unsafe extern "C" fn(c_int) -> *const c_char;

#[cfg(target_os = "macos")]
#[repr(C)]
#[derive(Copy, Clone)]
struct RenderFns {
    create: *const c_void,
    set_update_callback: *const c_void,
    render: *const c_void,
    free_ctx: *const c_void,
}

struct Api {
    _lib: libloading::Library,
    path: String,
    create: FnCreate,
    initialize: FnInitialize,
    terminate_destroy: FnTerminateDestroy,
    set_option: FnSetOption,
    set_option_string: FnSetOptionString,
    command: FnCommand,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    command_ret: FnCommandRet,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    free_node_contents: FnFreeNodeContents,
    get_property: FnGetProperty,
    get_property_string: FnGetPropertyString,
    set_property_string: FnSetPropertyString,
    observe_property: FnObserveProperty,
    wait_event: FnWaitEvent,
    wakeup: FnWakeup,
    free: FnFree,
    error_string: FnErrorString,
    #[cfg(target_os = "macos")]
    render: RenderFns,
}

unsafe impl Send for Api {}
unsafe impl Sync for Api {}

/// Where the bundled libmpv may be: beside the executable (Windows), in the app's Frameworks or
/// Resources (macOS). Never a system copy, which could be a GPL build.
fn library_candidates() -> Vec<PathBuf> {
    let name = if cfg!(windows) { "libmpv-2.dll" } else { "libmpv.2.dylib" };
    let mut out = Vec::new();
    if let Some(dir) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(PathBuf::from)) {
        out.push(dir.join(name));
        out.push(dir.join("../Frameworks").join(name));
        out.push(dir.join("../Resources").join(name));
        out.push(dir.join("libmpv").join(name));
    }
    if let Some(dir) = std::env::var_os("VIZORPLAY_LIBMPV_DIR") {
        out.insert(0, PathBuf::from(dir).join(name));
    }
    out
}

impl Api {
    fn load() -> Result<Arc<Self>, String> {
        let mut tried = Vec::new();
        for path in library_candidates() {
            if !path.is_file() {
                continue;
            }
            match unsafe { Self::load_from(&path) } {
                Ok(api) => return Ok(Arc::new(api)),
                Err(error) => tried.push(format!("{}: {error}", path.display())),
            }
        }
        if tried.is_empty() {
            Err("The video player library (libmpv) is not installed with VizorPlay.".to_string())
        } else {
            Err(format!("The video player library (libmpv) could not be loaded. {}", tried.join("; ")))
        }
    }

    unsafe fn load_from(path: &std::path::Path) -> Result<Self, String> {
        // Windows: the DLLs libmpv needs are found in its own folder and the system's, never in
        // the current folder or on PATH, where another program's copy could be picked up.
        #[cfg(windows)]
        let lib: libloading::Library = {
            const LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR: u32 = 0x0000_0100;
            const LOAD_LIBRARY_SEARCH_DEFAULT_DIRS: u32 = 0x0000_1000;
            libloading::os::windows::Library::load_with_flags(
                path,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
            )
            .map_err(|e| e.to_string())?
            .into()
        };
        #[cfg(not(windows))]
        let lib = libloading::Library::new(path).map_err(|e| e.to_string())?;
        let get = |name: &[u8]| -> Result<*const c_void, String> {
            let symbol: libloading::Symbol<*const c_void> =
                lib.get(name).map_err(|e| format!("missing {}: {e}", String::from_utf8_lossy(&name[..name.len() - 1])))?;
            Ok(*symbol)
        };
        Ok(Self {
            path: path.display().to_string(),
            create: std::mem::transmute(get(b"mpv_create\0")?),
            initialize: std::mem::transmute(get(b"mpv_initialize\0")?),
            terminate_destroy: std::mem::transmute(get(b"mpv_terminate_destroy\0")?),
            set_option: std::mem::transmute(get(b"mpv_set_option\0")?),
            set_option_string: std::mem::transmute(get(b"mpv_set_option_string\0")?),
            command: std::mem::transmute(get(b"mpv_command\0")?),
            command_ret: std::mem::transmute(get(b"mpv_command_ret\0")?),
            free_node_contents: std::mem::transmute(get(b"mpv_free_node_contents\0")?),
            get_property: std::mem::transmute(get(b"mpv_get_property\0")?),
            get_property_string: std::mem::transmute(get(b"mpv_get_property_string\0")?),
            set_property_string: std::mem::transmute(get(b"mpv_set_property_string\0")?),
            observe_property: std::mem::transmute(get(b"mpv_observe_property\0")?),
            wait_event: std::mem::transmute(get(b"mpv_wait_event\0")?),
            wakeup: std::mem::transmute(get(b"mpv_wakeup\0")?),
            free: std::mem::transmute(get(b"mpv_free\0")?),
            error_string: std::mem::transmute(get(b"mpv_error_string\0")?),
            #[cfg(target_os = "macos")]
            render: RenderFns {
                create: get(b"mpv_render_context_create\0")?,
                set_update_callback: get(b"mpv_render_context_set_update_callback\0")?,
                render: get(b"mpv_render_context_render\0")?,
                free_ctx: get(b"mpv_render_context_free\0")?,
            },
            _lib: lib,
        })
    }

    fn err_text(&self, code: c_int) -> String {
        unsafe { c_text((self.error_string)(code)) }.unwrap_or_else(|| format!("mpv error {code}"))
    }
}

unsafe fn c_text(text: *const c_char) -> Option<String> {
    (!text.is_null()).then(|| CStr::from_ptr(text).to_string_lossy().into_owned())
}

// ---------------------------------------------------------------------------------------------
// The video surface on each system

#[cfg(windows)]
mod surface {
    use std::ffi::c_void;
    use std::ptr;

    pub type Hwnd = *mut c_void;
    const WS_CHILD: u32 = 0x4000_0000;
    const WS_CLIPSIBLINGS: u32 = 0x0400_0000;
    const WS_DISABLED: u32 = 0x0800_0000;
    const WS_VISIBLE: u32 = 0x1000_0000;
    const HWND_TOP: Hwnd = ptr::null_mut();
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_ASYNCWINDOWPOS: u32 = 0x4000;
    const SW_HIDE: i32 = 0;
    const SW_SHOWNA: i32 = 8;
    const BLACK_BRUSH: i32 = 4;

    #[repr(C)]
    struct WndClassW {
        style: u32,
        wnd_proc: extern "system" fn(Hwnd, u32, usize, isize) -> isize,
        cls_extra: i32,
        wnd_extra: i32,
        instance: *mut c_void,
        icon: *mut c_void,
        cursor: *mut c_void,
        background: *mut c_void,
        menu_name: *const u16,
        class_name: *const u16,
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterClassW(class: *const WndClassW) -> u16;
        fn DefWindowProcW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize;
        #[allow(clippy::too_many_arguments)]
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
            menu: *mut c_void,
            instance: *mut c_void,
            param: *mut c_void,
        ) -> Hwnd;
        fn SetWindowPos(hwnd: Hwnd, after: Hwnd, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
        fn ShowWindow(hwnd: Hwnd, cmd: i32) -> i32;
        fn DestroyWindow(hwnd: Hwnd) -> i32;
        fn GetParent(hwnd: Hwnd) -> Hwnd;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(name: *const u16) -> *mut c_void;
    }
    #[link(name = "gdi32")]
    extern "system" {
        fn GetStockObject(index: i32) -> *mut c_void;
    }

    extern "system" fn wnd_proc(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> isize {
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// The window mpv draws into, inside a hidden child window of `parent` above the web view. The
    /// outer one shows only the part of the picture the page's fixed bars leave free: Windows cuts a
    /// child window off at its parent's edges. Disabled, so the mouse goes to the window underneath.
    pub fn create(parent: Hwnd) -> Result<Hwnd, String> {
        unsafe {
            let instance = GetModuleHandleW(ptr::null());
            let class_name = wide("VizorPlayVideo");
            let class = WndClassW {
                style: 0,
                wnd_proc,
                cls_extra: 0,
                wnd_extra: 0,
                instance,
                icon: ptr::null_mut(),
                cursor: ptr::null_mut(),
                background: GetStockObject(BLACK_BRUSH),
                menu_name: ptr::null(),
                class_name: class_name.as_ptr(),
            };
            RegisterClassW(&class); // fails harmlessly once the class exists
            let title = wide("");
            let child = |parent: Hwnd, style: u32| {
                CreateWindowExW(
                    0,
                    class_name.as_ptr(),
                    title.as_ptr(),
                    WS_CHILD | WS_CLIPSIBLINGS | WS_DISABLED | style,
                    0,
                    0,
                    1,
                    1,
                    parent,
                    ptr::null_mut(),
                    instance,
                    ptr::null_mut(),
                )
            };
            let outer = child(parent, 0);
            let picture = if outer.is_null() { outer } else { child(outer, WS_VISIBLE) };
            if picture.is_null() {
                if !outer.is_null() {
                    DestroyWindow(outer);
                }
                return Err("Windows could not make the video window.".to_string());
            }
            Ok(picture)
        }
    }

    /// `top` and `bottom` are how much of the picture is cut off there; its size stays the same.
    #[allow(clippy::too_many_arguments)]
    pub fn place(picture: Hwnd, x: i32, y: i32, w: i32, h: i32, top: i32, bottom: i32, visible: bool) {
        const FLAGS: u32 = SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS;
        unsafe {
            let outer = GetParent(picture);
            SetWindowPos(outer, HWND_TOP, x, y + top, w.max(1), (h - top - bottom).max(1), FLAGS);
            SetWindowPos(picture, HWND_TOP, 0, -top, w.max(1), h.max(1), FLAGS);
            ShowWindow(outer, if visible { SW_SHOWNA } else { SW_HIDE });
        }
    }

    pub fn destroy(picture: Hwnd) {
        unsafe {
            DestroyWindow(GetParent(picture)); // and the picture's window in it
        }
    }
}

#[cfg(target_os = "macos")]
mod surface {
    use super::RenderFns;
    use std::ffi::{c_char, c_void};

    extern "C" {
        pub fn vizor_macos_create_mpv_view(ns_window: *mut c_void, mpv: *mut c_void, fns: *const RenderFns) -> *mut c_void;
        #[allow(clippy::too_many_arguments)]
        pub fn vizor_macos_set_bounds(
            ns_window: *mut c_void,
            ns_view: *mut c_void,
            x: f64,
            y: f64,
            w: f64,
            h: f64,
            top: f64,
            bottom: f64,
        );
        pub fn vizor_macos_set_visible(ns_view: *mut c_void, visible: i32);
        pub fn vizor_macos_mpv_layer(ns_view: *mut c_void) -> *mut c_void;
        pub fn vizor_macos_shown(layer: *mut c_void, out: *mut u8, w: *mut i32, h: *mut i32) -> i32;
        pub fn vizor_macos_grab_frame(ns_view: *mut c_void, out_path: *const c_char, w: i32, h: i32) -> i32;
        pub fn vizor_macos_destroy_mpv_view(ns_view: *mut c_void);
    }
}

// ---------------------------------------------------------------------------------------------
// One player

/// Seeks mpv has reported as begun, and playback restarts (a seek's picture is shown), so a
/// restart can be matched to the seek that came before it.
#[derive(Default)]
struct SeekCount {
    begun: u64,
    restarts: u64,
    restarts_at_seek: u64,
}

/// Which video the player's events belong to. The page numbers every video it opens; mpv numbers every
/// playlist entry. An event is passed on with the page's number of the file mpv is on, or 0 for a file
/// that has since been replaced, so the page can tell a new video's events from those of the one before.
#[derive(Default)]
struct Files {
    /// Counts the pages this window has shown, so a load asked for by a page that has gone is dropped.
    page: u64,
    wanted_entry: i64,
    wanted: u64,
    current: u64,
}

impl Files {
    fn asked(&mut self, entry: i64, number: u64) {
        self.wanted_entry = entry;
        self.wanted = number;
    }

    fn started(&mut self, entry: i64) {
        self.current = if entry == self.wanted_entry { self.wanted } else { 0 };
    }

    fn new_page(&mut self) -> u64 {
        *self = Self { page: self.page + 1, ..Self::default() };
        self.page
    }
}

/// Apple Silicon decoding state for the open file.
#[derive(Default)]
struct Decoding {
    dropped_in_software: bool,
    last_drops: i64,
    current: String,
}

struct Player {
    api: Arc<Api>,
    ctx: *mut c_void,
    #[cfg(windows)]
    hwnd: surface::Hwnd,
    #[cfg(target_os = "macos")]
    ns_window: *mut c_void,
    #[cfg(target_os = "macos")]
    ns_view: *mut c_void,
    /// The view's layer, for reading the picture without going through the main thread.
    #[cfg(target_os = "macos")]
    ns_layer: *mut c_void,
    events: Mutex<Option<Channel<Value>>>,
    seeks: Mutex<SeekCount>,
    decoding: Mutex<Decoding>,
    files: Mutex<Files>,
    /// The app is closing: the event thread and any command still waiting let go of the player.
    closing: AtomicBool,
    /// Where playback pauses by itself (the end of a clip); checked on every frame in the event thread,
    /// so the stop does not wait for the page.
    pause_at: Mutex<Option<f64>>,
    /// What the player draws on the picture (src/overlay.rs).
    drawn: Mutex<Drawn>,
    /// Held for a capture: `shown` and `frame` need `screenshot-sw` set differently.
    capture: Mutex<()>,
}

/// The cover shader's file and the texts on show, kept so they can be drawn again at a new size and
/// taken off for a captured frame.
#[derive(Default)]
struct Drawn {
    boxes: Vec<CoverBox>,
    shader: Option<PathBuf>,
    serial: u64,
    texts: BTreeMap<TextKind, String>,
    /// The video box in CSS pixels, which the texts are sized to.
    size: (f64, f64),
}

unsafe impl Send for Player {}
unsafe impl Sync for Player {}

const APPLE_SILICON: bool = cfg!(all(target_os = "macos", target_arch = "aarch64"));

impl Player {
    fn create(window: &WebviewWindow) -> Result<Arc<Self>, String> {
        let api = Api::load()?;
        let ctx = unsafe { (api.create)() };
        if ctx.is_null() {
            return Err("The video player could not start.".to_string());
        }
        #[cfg(windows)]
        let hwnd = match window.hwnd() {
            Ok(parent) => match surface::create(parent.0 as surface::Hwnd) {
                Ok(hwnd) => hwnd,
                Err(error) => {
                    unsafe { (api.terminate_destroy)(ctx) };
                    return Err(error);
                }
            },
            Err(error) => {
                unsafe { (api.terminate_destroy)(ctx) };
                return Err(format!("The window could not hold the video: {error}"));
            }
        };
        #[cfg(target_os = "macos")]
        let ns_window = match window.ns_window() {
            Ok(ns_window) => ns_window,
            Err(error) => {
                unsafe { (api.terminate_destroy)(ctx) };
                return Err(format!("The window could not hold the video: {error}"));
            }
        };
        #[cfg(not(any(windows, target_os = "macos")))]
        let _ = window;

        let player = Arc::new(Self {
            api: api.clone(),
            ctx,
            #[cfg(windows)]
            hwnd,
            #[cfg(target_os = "macos")]
            ns_window,
            #[cfg(target_os = "macos")]
            ns_view: ptr::null_mut(),
            #[cfg(target_os = "macos")]
            ns_layer: ptr::null_mut(),
            events: Mutex::new(None),
            seeks: Mutex::new(SeekCount::default()),
            decoding: Mutex::new(Decoding::default()),
            files: Mutex::new(Files::default()),
            closing: AtomicBool::new(false),
            pause_at: Mutex::new(None),
            drawn: Mutex::new(Drawn { size: (1280.0, 720.0), ..Drawn::default() }),
            capture: Mutex::new(()),
        });
        if let Err(error) = player.configure() {
            player.destroy();
            return Err(error);
        }
        Ok(player)
    }

    /// Options set before mpv starts. On Windows mpv draws into the child window; on macOS the
    /// view draws mpv's frames with the render API.
    fn configure(self: &Arc<Self>) -> Result<(), String> {
        #[cfg(windows)]
        {
            let mut wid = self.hwnd as isize as i64;
            let key = CString::new("wid").unwrap();
            let rc = unsafe { (self.api.set_option)(self.ctx, key.as_ptr(), MPV_FORMAT_INT64, &mut wid as *mut i64 as *mut c_void) };
            if rc < 0 {
                return Err(format!("mpv could not use the video window: {}", self.api.err_text(rc)));
            }
        }
        let vo = if cfg!(target_os = "macos") { "libmpv" } else { "gpu" };
        let hwdec = hwdec_choice(APPLE_SILICON, false, false);
        self.set_option("vo", vo)?;
        self.set_option("hwdec", hwdec)?;
        for (key, value) in PLAYER_OPTIONS {
            self.set_option(key, value)?;
        }
        for (key, value) in UNUSED_SCRIPTS {
            // VizorPlay's LGPL build has no scripting (-Dlua=disabled), so it has none of these options.
            let _ = self.set_option(key, value);
        }
        let rc = unsafe { (self.api.initialize)(self.ctx) };
        if rc < 0 {
            return Err(format!("The video player could not start: {}", self.api.err_text(rc)));
        }
        for (index, (name, format)) in WATCHED.iter().enumerate() {
            let key = CString::new(*name).unwrap();
            unsafe { (self.api.observe_property)(self.ctx, index as u64 + 1, key.as_ptr(), *format) };
        }
        if let Ok(mut decoding) = self.decoding.lock() {
            decoding.current = hwdec.to_string();
        }
        #[cfg(target_os = "macos")]
        {
            let view = unsafe { surface::vizor_macos_create_mpv_view(self.ns_window, self.ctx, &self.api.render) };
            if view.is_null() {
                return Err("macOS could not make the video view.".to_string());
            }
            // Set once here, before the event thread or any command can read it.
            let this = Arc::as_ptr(self) as *mut Self;
            unsafe { (*this).ns_view = view };
            unsafe { (*this).ns_layer = surface::vizor_macos_mpv_layer(view) };
            unsafe { surface::vizor_macos_set_visible(view, 0) };
        }
        Ok(())
    }

    fn set_option(&self, key: &str, value: &str) -> Result<(), String> {
        let (k, v) = (CString::new(key).map_err(|e| e.to_string())?, CString::new(value).map_err(|e| e.to_string())?);
        let rc = unsafe { (self.api.set_option_string)(self.ctx, k.as_ptr(), v.as_ptr()) };
        if rc < 0 {
            Err(format!("mpv option {key}={value}: {}", self.api.err_text(rc)))
        } else {
            Ok(())
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        let (k, v) = (CString::new(key).map_err(|e| e.to_string())?, CString::new(value).map_err(|e| e.to_string())?);
        let rc = unsafe { (self.api.set_property_string)(self.ctx, k.as_ptr(), v.as_ptr()) };
        if rc < 0 {
            Err(format!("{key}: {}", self.api.err_text(rc)))
        } else {
            Ok(())
        }
    }

    fn command(&self, args: &[&str]) -> Result<(), String> {
        let owned: Vec<CString> = args.iter().map(|a| CString::new(*a).map_err(|e| e.to_string())).collect::<Result<_, _>>()?;
        let mut pointers: Vec<*const c_char> = owned.iter().map(|a| a.as_ptr()).collect();
        pointers.push(ptr::null());
        let rc = unsafe { (self.api.command)(self.ctx, pointers.as_ptr()) };
        if rc < 0 {
            Err(format!("{}: {}", args[0], self.api.err_text(rc)))
        } else {
            Ok(())
        }
    }

    fn double(&self, key: &str) -> Option<f64> {
        let k = CString::new(key).ok()?;
        let mut value: c_double = 0.0;
        let rc = unsafe { (self.api.get_property)(self.ctx, k.as_ptr(), MPV_FORMAT_DOUBLE, &mut value as *mut f64 as *mut c_void) };
        (rc >= 0).then_some(value)
    }

    fn int(&self, key: &str) -> Option<i64> {
        let k = CString::new(key).ok()?;
        let mut value: i64 = 0;
        let rc = unsafe { (self.api.get_property)(self.ctx, k.as_ptr(), MPV_FORMAT_INT64, &mut value as *mut i64 as *mut c_void) };
        (rc >= 0).then_some(value)
    }

    fn flag(&self, key: &str) -> bool {
        let Ok(k) = CString::new(key) else { return false };
        let mut value: c_int = 0;
        let rc = unsafe { (self.api.get_property)(self.ctx, k.as_ptr(), MPV_FORMAT_FLAG, &mut value as *mut c_int as *mut c_void) };
        rc >= 0 && value != 0
    }

    fn string(&self, key: &str) -> String {
        let Ok(k) = CString::new(key) else { return String::new() };
        let text = unsafe { (self.api.get_property_string)(self.ctx, k.as_ptr()) };
        let value = unsafe { c_text(text) }.unwrap_or_default();
        if !text.is_null() {
            unsafe { (self.api.free)(text as *mut c_void) };
        }
        value
    }

    fn fps(&self) -> f64 {
        self.double("container-fps").filter(|f| *f > 1.0).or_else(|| self.double("estimated-vf-fps")).unwrap_or(25.0)
    }

    fn send(&self, event: Value) {
        if let Ok(events) = self.events.lock() {
            if let Some(channel) = events.as_ref() {
                let _ = channel.send(event);
            }
        }
    }

    fn hide(&self) {
        self.show([0.0, 0.0, 1.0, 1.0], [0.0, 0.0], 1.0, false);
    }

    /// Place the picture (x, y, width, height), cut off at the top and bottom by `cut`.
    fn show(&self, [x, y, width, height]: [f64; 4], [top, bottom]: [f64; 2], scale: f64, visible: bool) {
        if visible {
            self.resize_texts(width, height);
        }
        #[cfg(windows)]
        {
            let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
            let r = |v: f64| (v * scale).round() as i32;
            surface::place(self.hwnd, r(x), r(y), r(width), r(height), r(top), r(bottom), visible);
        }
        #[cfg(target_os = "macos")]
        unsafe {
            let _ = scale;
            let points = |v: f64| v * page_units();
            surface::vizor_macos_set_bounds(self.ns_window, self.ns_view, points(x), points(y), points(width), points(height),
                points(top), points(bottom));
            surface::vizor_macos_set_visible(self.ns_view, visible as i32);
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        let _ = (x, y, width, height, top, bottom, scale, visible);
    }

    /// Switch decoders when the Apple Silicon rule says so (see hwdec_choice).
    fn apply_decoding(&self, playing: bool) {
        if !APPLE_SILICON {
            return;
        }
        let Ok(mut decoding) = self.decoding.lock() else { return };
        let wanted = hwdec_choice(true, playing, decoding.dropped_in_software);
        if decoding.current != wanted && self.set("hwdec", wanted).is_ok() {
            decoding.current = wanted.to_string();
        }
    }

    /// Called about once a second while playing: frames dropped in software at normal speed or faster
    /// switch this file's playback to VideoToolbox.
    fn check_drops(&self) {
        if !APPLE_SILICON || self.flag("pause") {
            return;
        }
        let drops = self.int("frame-drop-count").unwrap_or(0) + self.int("decoder-frame-drop-count").unwrap_or(0);
        let speed = self.double("speed").unwrap_or(1.0);
        let switch = {
            let Ok(mut decoding) = self.decoding.lock() else { return };
            let new = drops - decoding.last_drops;
            decoding.last_drops = drops;
            let switch = decoding.current == "no" && speed >= 1.0 && new >= DROPS_TO_SWITCH && !decoding.dropped_in_software;
            if switch {
                decoding.dropped_in_software = true;
            }
            switch
        };
        if switch {
            self.apply_decoding(true);
        }
    }

    /// Draw the match's cover boxes on the picture (none: no shader at all). The shader is written to
    /// a new file each time, so mpv loads the new one; the old file goes.
    fn set_cover(&self, boxes: Vec<CoverBox>) -> Result<(), String> {
        let mut drawn = self.drawn.lock().map_err(|_| "The video player stopped working.".to_string())?;
        if drawn.boxes == boxes && (boxes.is_empty() || drawn.shader.is_some()) {
            return Ok(());
        }
        let old = drawn.shader.take();
        drawn.boxes.clear();
        let result = match overlay::cover_shader(&boxes) {
            None => self.set("glsl-shaders", ""),
            Some(source) => {
                drawn.serial += 1;
                let file = std::env::temp_dir().join(format!(
                    "vizorplay-cover-{}-{:x}-{}.glsl",
                    std::process::id(),
                    self.ctx as usize,
                    drawn.serial
                ));
                std::fs::write(&file, source)
                    .map_err(|error| format!("The cover boxes could not be drawn: {error}"))
                    .and_then(|()| self.set("glsl-shaders", &file.to_string_lossy()))
                    .map(|()| drawn.shader = Some(file.clone()))
                    .inspect_err(|_| {
                        let _ = std::fs::remove_file(&file);
                    })
            }
        };
        if let Some(old) = old {
            let _ = std::fs::remove_file(old);
        }
        if result.is_ok() {
            drawn.boxes = boxes;
        } else {
            let _ = self.set("glsl-shaders", "");
        }
        result
    }

    /// Show `text` as the caption or badge, or take it away (None).
    fn set_text(&self, kind: TextKind, text: Option<String>) -> Result<(), String> {
        let mut drawn = self.drawn.lock().map_err(|_| "The video player stopped working.".to_string())?;
        match text {
            Some(text) => {
                if drawn.texts.get(&kind) == Some(&text) {
                    return Ok(());
                }
                self.draw_text(kind, &text, drawn.size)?;
                drawn.texts.insert(kind, text);
            }
            None => {
                drawn.texts.remove(&kind);
                self.clear_text(kind)?;
            }
        }
        Ok(())
    }

    fn draw_text(&self, kind: TextKind, text: &str, (width, height): (f64, f64)) -> Result<(), String> {
        let (event, res_x) = overlay::ass_event(kind, text, width, height);
        let (res_x, res_y) = (res_x.to_string(), (overlay::OSD_HEIGHT as i64).to_string());
        self.command(&["osd-overlay", kind.id(), "ass-events", &event, &res_x, &res_y, "0", "no", "no"])
    }

    fn clear_text(&self, kind: TextKind) -> Result<(), String> {
        self.command(&["osd-overlay", kind.id(), "none", "", "0", "0", "0", "no", "no"])
    }

    /// The video box changed size: the texts are sized to it, so draw them again.
    fn resize_texts(&self, width: f64, height: f64) {
        let Ok(mut drawn) = self.drawn.lock() else { return };
        if width < 1.0 || height < 1.0 || ((drawn.size.0 - width).abs() < 0.5 && (drawn.size.1 - height).abs() < 0.5) {
            return;
        }
        drawn.size = (width, height);
        for (kind, text) in &drawn.texts {
            let _ = self.draw_text(*kind, text, (width, height));
        }
    }

    /// Take everything drawn off (a page that goes away), and its shader file.
    fn clear_drawn(&self) {
        let _ = self.set_cover(Vec::new());
        for kind in [TextKind::Caption, TextKind::Badge] {
            let _ = self.set_text(kind, None);
        }
    }

    fn set_pause_point(&self, at: Option<f64>) {
        if let Ok(mut pause_at) = self.pause_at.lock() {
            *pause_at = at;
        }
    }

    /// Pause if the frame at `time` reached the pause point; returns the point it paused at.
    fn pause_if_reached(&self, time: f64, fps: f64) -> Option<f64> {
        let mut pause_at = self.pause_at.lock().ok()?;
        let at = (*pause_at).filter(|at| reaches_pause_point(time, *at, fps))?;
        *pause_at = None;
        drop(pause_at);
        self.set("pause", "yes").ok()?;
        Some(at)
    }

    /// Open `path` as the page's video `number`, unless the page that asked (`page`) has gone.
    fn load(&self, path: &str, start: Option<f64>, paused: bool, number: u64, page: u64) -> Result<(), String> {
        // Held until mpv's entry is noted, so the event thread cannot meet the new file before it is.
        let mut files = self.files.lock().map_err(|_| "The video player stopped working.".to_string())?;
        if files.page != page {
            return Ok(());
        }
        self.set_pause_point(None);
        if let Ok(mut decoding) = self.decoding.lock() {
            *decoding = Decoding { current: decoding.current.clone(), ..Decoding::default() };
        }
        self.apply_decoding(false);
        self.set("pause", if paused { "yes" } else { "no" })?;
        let start = start.filter(|s| s.is_finite() && *s > 0.0).map(|s| format!("{s:.6}")).unwrap_or_else(|| "none".to_string());
        self.set("start", &start)?;
        self.command(&["loadfile", path, "replace"])?;
        files.asked(self.int("playlist/0/id").unwrap_or(0), number);
        Ok(())
    }

    fn page(&self) -> u64 {
        self.files.lock().map(|files| files.page).unwrap_or(0)
    }

    fn new_page(&self) -> u64 {
        self.files.lock().map(|mut files| files.new_page()).unwrap_or(0)
    }

    /// Run a seeking command and wait (up to 3 s) for that seek's picture. Returns where it landed.
    fn seek_and_wait(&self, args: &[&str]) -> Result<f64, String> {
        let begun_before = self.seeks.lock().map(|s| s.begun).unwrap_or(0);
        self.command(args)?;
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(3) {
            thread::sleep(Duration::from_millis(2));
            if self.closing.load(Ordering::SeqCst) {
                return Err("The video player is closing.".to_string());
            }
            let done = self.seeks.lock().map(|s| s.begun > begun_before && s.restarts > s.restarts_at_seek).unwrap_or(false);
            if done && !self.flag("seeking") {
                return self.double("time-pos").ok_or_else(|| "No position after the seek.".to_string());
            }
        }
        Err("The seek did not finish within 3 seconds.".to_string())
    }

    fn exact_seek_and_wait(&self, target: f64) -> Result<f64, String> {
        self.seek_and_wait(&["seek", &format!("{target:.6}"), "absolute+exact"])
    }

    /// One frame back, paused. Away from a keyframe the near target does it. From a keyframe the
    /// demuxer starts earlier and the 1.5- and 2.5-frame targets are tried. Whatever none of them
    /// moves, mpv's frame-back-step does (slow: it decodes without dropping frames).
    fn back_step(&self) -> Result<(), String> {
        self.set("pause", "yes")?;
        let from = self.double("time-pos").ok_or_else(|| "There is no position to step back from.".to_string())?;
        let fps = self.fps();
        let old_offset = self.double("hr-seek-demuxer-offset").unwrap_or(0.0);
        let at_keyframe = self.string("video-frame-info/picture-type") == "I";
        let [near, mid, far] = back_step_targets(from, fps);
        let moved = |pos: f64| (pos - from).abs() > 1e-6;
        if !at_keyframe && moved(self.exact_seek_and_wait(near)?) {
            return Ok(());
        }
        let _ = self.set("hr-seek-demuxer-offset", &format!("{:.3}", old_offset.max(back_step_retry_offset(fps))));
        let mut result = Ok(false);
        for target in [mid, far] {
            result = self.exact_seek_and_wait(target).map(moved);
            if !matches!(result, Ok(false)) {
                break;
            }
        }
        let _ = self.set("hr-seek-demuxer-offset", &format!("{old_offset:.3}"));
        if result? {
            return Ok(());
        }
        if moved(self.seek_and_wait(&["frame-back-step"])?) {
            Ok(())
        } else {
            Err("The step back did not move.".to_string())
        }
    }

    /// The picture on show as an encoded image, without the cover boxes or texts the player draws on it:
    /// the decoded frame as PNG (screenshot-sw), or on macOS with nothing drawn the view's picture as JPEG.
    fn frame(&self) -> Result<Vec<u8>, String> {
        let _capture = self.capture.lock().map_err(|_| "The video player stopped working.".to_string())?;
        let file = std::env::temp_dir().join(format!("vizorplay-frame-{}-{:x}", std::process::id(), self.ctx as usize));
        #[cfg(target_os = "macos")]
        if self.drawn.lock().map(|d| !d.boxes.is_empty() || !d.texts.is_empty()).unwrap_or(false) {
            // The view's picture has the covers and texts on it; the decoded frame (screenshot-sw) has not.
            let file = file.with_extension("png");
            self.command(&["screenshot-to-file", &file.to_string_lossy(), "video"])?;
            let bytes = std::fs::read(&file).map_err(|e| e.to_string());
            let _ = std::fs::remove_file(&file);
            return bytes;
        }
        #[cfg(target_os = "macos")]
        return self.view_jpeg(self.int("width").unwrap_or(0) as i32, self.int("height").unwrap_or(0) as i32);
        #[cfg(not(target_os = "macos"))]
        {
            let file = file.with_extension("png");
            self.command(&["screenshot-to-file", &file.to_string_lossy(), "video"])?;
            let bytes = std::fs::read(&file).map_err(|e| e.to_string());
            let _ = std::fs::remove_file(&file);
            bytes
        }
    }

    /// The picture as it is on screen, with the cover boxes and texts the player draws, at the size it is shown:
    /// its width and height (4 bytes each, little endian) and then its rows of RGBA pixels. macOS makes it
    /// `width` by `height` pixels, or smaller (see grabRGBAWidth); on Windows it has the window's size.
    /// Fast enough (a few milliseconds) for the page to stand it in for the picture while that moves.
    fn shown(&self, width: i32, height: i32) -> Result<Vec<u8>, String> {
        #[cfg(target_os = "macos")]
        {
            let (mut w, mut h): (c_int, c_int) = (width, height);
            // Never more pixels than 1920 by 1080, whatever is asked for.
            let mut out = vec![0u8; 8 + (w as usize * h as usize).min(1920 * 1080) * 4];
            if unsafe { surface::vizor_macos_shown(self.ns_layer, out[8..].as_mut_ptr(), &mut w, &mut h) } == 0 {
                return Err("There is no picture to show yet.".to_string());
            }
            out[..4].copy_from_slice(&(w as u32).to_le_bytes());
            out[4..8].copy_from_slice(&(h as u32).to_le_bytes());
            out.truncate(8 + w as usize * h as usize * 4);
            Ok(out)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (width, height); // the window's own size
            let owned: Vec<CString> = ["screenshot-raw", "window", "rgba"].iter().map(|a| CString::new(*a).unwrap()).collect();
            let mut pointers: Vec<*const c_char> = owned.iter().map(|a| a.as_ptr()).collect();
            pointers.push(ptr::null());
            let mut node = MpvNode { data: 0, format: 0 };
            // From the renderer, so the copy is the screen's pixels. mpv's software path leaves the cover boxes
            // out, and in a small window takes HD video for SD, which changes its colours.
            let rc = {
                let _capture = self.capture.lock().map_err(|_| "The video player stopped working.".to_string())?;
                self.set("screenshot-sw", "no")?;
                let rc = unsafe { (self.api.command_ret)(self.ctx, pointers.as_ptr(), &mut node) };
                self.set("screenshot-sw", "yes")?;
                rc
            };
            if rc < 0 {
                return Err(format!("There is no picture to show yet: {}", self.api.err_text(rc)));
            }
            let bytes = unsafe { shown_pixels(&node) };
            unsafe { (self.api.free_node_contents)(&mut node) };
            bytes.ok_or_else(|| "The picture could not be read.".to_string())
        }
    }

    #[cfg(target_os = "macos")]
    fn view_jpeg(&self, width: i32, height: i32) -> Result<Vec<u8>, String> {
        let file = std::env::temp_dir().join(format!("vizorplay-frame-{}-{:x}.jpg", std::process::id(), self.ctx as usize));
        let c_path = CString::new(file.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?;
        if unsafe { surface::vizor_macos_grab_frame(self.ns_view, c_path.as_ptr(), width, height) } == 0 {
            return Err("There is no picture to capture yet.".to_string());
        }
        let bytes = std::fs::read(&file).map_err(|e| e.to_string());
        let _ = std::fs::remove_file(&file);
        bytes
    }

    /// Close the player. mpv must not be taken away while the event thread or a command still uses it, so
    /// those are given a moment to let go; if one does not, mpv is left to end with the app.
    fn destroy(self: Arc<Self>) {
        if let Ok(mut drawn) = self.drawn.lock() {
            if let Some(file) = drawn.shader.take() {
                let _ = std::fs::remove_file(file);
            }
        }
        self.closing.store(true, Ordering::SeqCst);
        unsafe { (self.api.wakeup)(self.ctx) };
        let until = Instant::now() + Duration::from_secs(1);
        while Arc::strong_count(&self) > 1 {
            if Instant::now() >= until {
                return;
            }
            thread::sleep(Duration::from_millis(5));
        }
        unsafe {
            #[cfg(target_os = "macos")]
            if !self.ns_view.is_null() {
                surface::vizor_macos_destroy_mpv_view(self.ns_view);
            }
            (self.api.terminate_destroy)(self.ctx);
            #[cfg(windows)]
            surface::destroy(self.hwnd);
        }
    }
}

/// Read mpv's events and pass them to the page. Ends when mpv shuts down.
fn spawn_events(player: Arc<Player>) {
    thread::spawn(move || {
        let mut last_drop_check = Instant::now();
        let (mut playing, mut fps) = (false, 0.0);
        while !player.closing.load(Ordering::SeqCst) {
            let event = unsafe { (player.api.wait_event)(player.ctx, 0.25) };
            if event.is_null() {
                break;
            }
            let (id, data) = unsafe { ((*event).event_id, (*event).data) };
            if id == MPV_EVENT_SHUTDOWN {
                break;
            }
            if last_drop_check.elapsed() >= Duration::from_secs(1) {
                last_drop_check = Instant::now();
                player.check_drops();
            }
            if id == MPV_EVENT_START_FILE && !data.is_null() {
                let start = unsafe { &*(data as *const MpvEventStartFile) };
                if let Ok(mut files) = player.files.lock() {
                    files.started(start.playlist_entry_id);
                }
            }
            let load = player.files.lock().map(|files| files.current).unwrap_or(0);
            match id {
                MPV_EVENT_NONE => {}
                MPV_EVENT_PROPERTY_CHANGE if !data.is_null() => {
                    let change = unsafe { &*(data as *const MpvEventProperty) };
                    let name = unsafe { c_text(change.name) }.unwrap_or_default();
                    let value = unsafe { property_value(change.format, change.data) };
                    if name == "pause" {
                        playing = value == Value::Bool(false);
                        player.apply_decoding(playing);
                    } else if name == "container-fps" {
                        fps = value.as_f64().unwrap_or(0.0);
                    }
                    player.send(json!({ "type": "property", "name": name, "value": value, "load": load }));
                    if let (true, "time-pos", Some(time)) = (playing, name.as_str(), value.as_f64()) {
                        if let Some(at) = player.pause_if_reached(time, fps) {
                            playing = false;
                            player.send(json!({ "type": "paused-at", "time": at, "load": load }));
                        }
                    }
                }
                MPV_EVENT_FILE_LOADED => {
                    let format = player.string("file-format");
                    let _ = player.set("hr-seek-demuxer-offset", demuxer_offset_for(&format));
                    player.send(json!({ "type": "loaded", "load": load }));
                }
                MPV_EVENT_END_FILE if !data.is_null() => {
                    let end = unsafe { &*(data as *const MpvEventEndFile) };
                    if end.reason == MPV_END_FILE_REASON_ERROR {
                        player.send(json!({ "type": "error", "message": player.api.err_text(end.error), "load": load }));
                    }
                }
                MPV_EVENT_SEEK => {
                    if let Ok(mut seeks) = player.seeks.lock() {
                        seeks.begun += 1;
                        seeks.restarts_at_seek = seeks.restarts;
                    }
                    player.send(json!({ "type": "seeking", "load": load }));
                }
                MPV_EVENT_PLAYBACK_RESTART => {
                    if let Ok(mut seeks) = player.seeks.lock() {
                        seeks.restarts += 1;
                    }
                    player.send(json!({ "type": "seeked", "load": load }));
                }
                _ => {}
            }
        }
    });
}

/// `screenshot-raw`'s answer as width and height (4 bytes each, little endian) and then the rows of RGBA
/// pixels, without the padding mpv leaves at the end of each row. None if it is not such a picture.
#[cfg_attr(target_os = "macos", allow(dead_code))]
unsafe fn shown_pixels(node: &MpvNode) -> Option<Vec<u8>> {
    if node.format != MPV_FORMAT_NODE_MAP || node.data == 0 {
        return None;
    }
    let list = &*(node.data as usize as *const MpvNodeList);
    let (mut width, mut height, mut stride, mut pixels) = (0usize, 0usize, 0usize, None);
    for index in 0..usize::try_from(list.num).ok()? {
        let value = &*list.values.add(index);
        let size = || usize::try_from(value.data as i64).ok();
        match (CStr::from_ptr(*list.keys.add(index)).to_bytes(), value.format) {
            (b"w", MPV_FORMAT_INT64) => width = size()?,
            (b"h", MPV_FORMAT_INT64) => height = size()?,
            (b"stride", MPV_FORMAT_INT64) => stride = size()?,
            (b"data", MPV_FORMAT_BYTE_ARRAY) if value.data != 0 => {
                let bytes = &*(value.data as usize as *const MpvByteArray);
                if !bytes.data.is_null() {
                    pixels = Some(std::slice::from_raw_parts(bytes.data as *const u8, bytes.size));
                }
            }
            _ => {}
        }
    }
    let (pixels, row) = (pixels?, width.checked_mul(4)?);
    if row == 0 || height == 0 || stride < row || pixels.len() < stride.checked_mul(height - 1)?.checked_add(row)? {
        return None;
    }
    let mut out = Vec::with_capacity(8 + row * height);
    out.extend_from_slice(&u32::try_from(width).ok()?.to_le_bytes());
    out.extend_from_slice(&u32::try_from(height).ok()?.to_le_bytes());
    for line in 0..height {
        out.extend_from_slice(&pixels[line * stride..line * stride + row]);
    }
    Some(out)
}

unsafe fn property_value(format: c_int, data: *mut c_void) -> Value {
    if data.is_null() {
        return Value::Null;
    }
    match format {
        MPV_FORMAT_FLAG => Value::Bool(*(data as *const c_int) != 0),
        MPV_FORMAT_INT64 => json!(*(data as *const i64)),
        MPV_FORMAT_DOUBLE => {
            let v = *(data as *const f64);
            if v.is_finite() { json!(v) } else { Value::Null }
        }
        MPV_FORMAT_STRING => c_text(*(data as *const *const c_char)).map(Value::String).unwrap_or(Value::Null),
        MPV_FORMAT_NONE | _ => Value::Null,
    }
}

// ---------------------------------------------------------------------------------------------
// State and commands

/// How this side reaches the engine: its port, and the secret it was started with.
pub struct EngineLink {
    pub port: u16,
    pub secret: String,
}

impl EngineLink {
    /// A secret no page can guess, made from the system's random hash keys.
    pub fn new_secret() -> String {
        use std::collections::hash_map::RandomState;
        use std::hash::{BuildHasher, Hasher};
        (0..4)
            .map(|i| {
                let mut hasher = RandomState::new().build_hasher();
                hasher.write_u64(i);
                hasher.write_u128(Instant::now().elapsed().as_nanos());
                format!("{:016x}", hasher.finish())
            })
            .collect()
    }

    /// Ask the engine which file a media link stands for.
    fn resolve(&self, token: &str) -> Result<String, String> {
        let address = std::net::SocketAddr::from(([127, 0, 0, 1], self.port));
        let mut stream = std::net::TcpStream::connect_timeout(&address, Duration::from_secs(2))
            .map_err(|_| "The engine did not answer.".to_string())?;
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        write!(
            stream,
            "GET /api/native/media/{token} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-VizorPlay-App: {}\r\nConnection: close\r\n\r\n",
            self.port, self.secret
        )
        .map_err(|_| "The engine did not answer.".to_string())?;
        let mut reply = String::new();
        stream.read_to_string(&mut reply).map_err(|_| "The engine's reply could not be read.".to_string())?;
        parse_engine_reply(&reply).map(|path| path.to_string_lossy().into_owned())
    }
}

pub struct Players {
    players: Mutex<HashMap<String, Arc<Player>>>,
    /// Why the player could not start, once it has failed, so every page shows the same reason.
    failure: Mutex<Option<String>>,
}

impl Players {
    pub fn new() -> Self {
        Self { players: Mutex::new(HashMap::new()), failure: Mutex::new(None) }
    }

    fn get(&self, window: &WebviewWindow) -> Result<Arc<Player>, String> {
        self.players
            .lock()
            .map_err(|_| "The video player stopped working.".to_string())?
            .get(window.label())
            .cloned()
            .ok_or_else(|| "The video player is not open in this window.".to_string())
    }

    /// Close every player, before the app exits.
    pub fn shutdown(&self) {
        if let Ok(mut players) = self.players.lock() {
            for (_, player) in players.drain() {
                player.destroy();
            }
        }
    }
}

/// Open the player for this window, or take it over for a newly loaded page: whatever the previous
/// page was playing stops and the video is hidden. Reports {available, library} or {available:
/// false, reason} (always on Linux, where the page keeps <video>).
#[tauri::command]
pub fn player_open(window: WebviewWindow, events: Channel<Value>, players: tauri::State<'_, Players>) -> Value {
    if !cfg!(any(windows, target_os = "macos")) {
        return json!({ "available": false, "reason": "" });
    }
    if let Some(reason) = players.failure.lock().ok().and_then(|f| f.clone()) {
        return json!({ "available": false, "reason": reason });
    }
    let existing = players.players.lock().ok().and_then(|p| p.get(window.label()).cloned());
    let player = match existing {
        Some(player) => {
            let _ = player.command(&["stop"]);
            player.hide();
            player
        }
        None => match Player::create(&window) {
            Ok(player) => {
                eprintln!("VizorPlay player: libmpv loaded from {}", player.api.path);
                spawn_events(player.clone());
                if let Ok(mut map) = players.players.lock() {
                    map.insert(window.label().to_string(), player.clone());
                }
                player
            }
            Err(reason) => {
                eprintln!("VizorPlay player: libmpv could not start: {reason}");
                if let Ok(mut failure) = players.failure.lock() {
                    *failure = Some(reason.clone());
                }
                return json!({ "available": false, "reason": reason });
            }
        },
    };
    let page = player.new_page();
    if let Ok(mut slot) = player.events.lock() {
        *slot = Some(events);
    }
    json!({ "available": true, "library": player.api.path, "page": page })
}

/// Open an engine media link. `start` is where to begin (seconds); `paused` keeps it paused there; `load` is
/// the page's own number for this video, which comes back with the video's events.
#[tauri::command(async)]
pub fn player_load(
    window: WebviewWindow,
    url: String,
    start: Option<f64>,
    paused: bool,
    load: Option<u64>,
    players: tauri::State<'_, Players>,
    engine: tauri::State<'_, EngineLink>,
) -> Result<(), String> {
    let player = players.get(&window)?;
    let page = player.page();
    let token = media_token(&url, engine.port)?;
    let path = engine.resolve(&token)?;
    player.load(&path, start, paused, load.unwrap_or(0), page)
}

/// Change one setting: pause, mute (true/false), speed (rate), volume (0 to 1), or pauseAt (a time
/// to pause at by itself, or null).
#[tauri::command]
pub fn player_set(window: WebviewWindow, name: String, value: Value, players: tauri::State<'_, Players>) -> Result<(), String> {
    if name == "pauseAt" {
        let at = pause_point(&value)?;
        players.get(&window)?.set_pause_point(at);
        return Ok(());
    }
    if name == "cover" {
        let boxes = overlay::parse_boxes(&value)?;
        return players.get(&window)?.set_cover(boxes);
    }
    if name == "text" {
        let (kind, text) = overlay::parse_text(&value)?;
        return players.get(&window)?.set_text(kind, text);
    }
    let (key, value) = setting(&name, &value)?;
    players.get(&window)?.set(key, &value)
}

/// Seek to `seconds`: to the exact frame, or to the nearest keyframe (faster, for scrubbing).
#[tauri::command]
pub fn player_seek(window: WebviewWindow, seconds: f64, exact: bool, players: tauri::State<'_, Players>) -> Result<(), String> {
    if !seconds.is_finite() {
        return Err("The time to seek to is not a number.".to_string());
    }
    let mode = if exact { "absolute+exact" } else { "absolute+keyframes" };
    players.get(&window)?.command(&["seek", &format!("{:.6}", seconds.max(0.0)), mode])
}

/// One frame forward or back, leaving playback paused.
#[tauri::command(async)]
pub fn player_step(window: WebviewWindow, forward: bool, players: tauri::State<'_, Players>) -> Result<(), String> {
    let player = players.get(&window)?;
    if forward {
        player.command(&["frame-step"])
    } else {
        player.back_step()
    }
}

/// How much larger than drawn the page is shown (see fit_page in lib.rs), as an f64's bits; 0 until it is set.
static PAGE_ZOOM: AtomicU64 = AtomicU64::new(0);

/// Returns what it was before.
pub fn set_page_zoom(zoom: f64) -> f64 {
    f64::from_bits(PAGE_ZOOM.swap(zoom.to_bits(), Ordering::SeqCst))
}

/// What the page's CSS pixels are to be multiplied by for the system's own units. On Windows the page's
/// device pixel ratio has the zoom in it already; on macOS it does not, and views are placed in points.
fn page_units() -> f64 {
    let zoom = f64::from_bits(PAGE_ZOOM.load(Ordering::SeqCst));
    if cfg!(target_os = "macos") && zoom >= 1.0 {
        zoom
    } else {
        1.0
    }
}

/// Where the video goes, in CSS pixels from the page's top left, and the page's device pixel
/// ratio. `top` and `bottom` are how much of it is under the page's fixed bars, and so cut off.
/// `visible: false` hides it (no video yet, or covered by a still picture).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn player_bounds(
    window: WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    top: f64,
    bottom: f64,
    scale: f64,
    visible: bool,
    players: tauri::State<'_, Players>,
) -> Result<(), String> {
    if ![x, y, width, height, top, bottom, scale].iter().all(|v| v.is_finite()) {
        return Err("The video's place on the page is not a number.".to_string());
    }
    let (top, bottom) = (top.max(0.0), bottom.max(0.0));
    let visible = visible && width >= 1.0 && height - top - bottom >= 1.0;
    players.get(&window)?.show([x, y, width, height], [top, bottom], scale, visible);
    Ok(())
}

/// What the player is drawing on the picture: how many cover boxes, which texts, and the render
/// passes mpv ran for its last frame ("vo-passes"), where the cover shader's passes are named. The
/// launch test reads it to check the shader compiled and ran on the system's GPU.
#[tauri::command]
pub fn player_drawn(window: WebviewWindow, players: tauri::State<'_, Players>) -> Result<Value, String> {
    let player = players.get(&window)?;
    let (boxes, texts) = {
        let drawn = player.drawn.lock().map_err(|_| "The video player stopped working.".to_string())?;
        let texts: Vec<&str> = drawn.texts.keys().map(|kind| match kind {
            TextKind::Caption => "caption",
            TextKind::Badge => "badge",
        }).collect();
        (drawn.boxes.len(), json!(texts))
    };
    let passes = serde_json::from_str::<Value>(&player.string("vo-passes")).unwrap_or(Value::Null);
    let names: Vec<Value> = ["fresh", "redraw"]
        .iter()
        .flat_map(|list| passes.get(*list).and_then(Value::as_array).cloned().unwrap_or_default())
        .filter_map(|pass| pass.get("desc").cloned())
        .collect();
    Ok(json!({ "boxes": boxes, "texts": texts, "passes": names }))
}

/// Stop and hide the video (the page closed it or chose another).
#[tauri::command]
pub fn player_stop(window: WebviewWindow, players: tauri::State<'_, Players>) -> Result<(), String> {
    let player = players.get(&window)?;
    player.set_pause_point(None);
    player.hide();
    player.command(&["stop"])
}

/// The picture on screen, as an encoded image the page can draw.
#[tauri::command(async)]
pub fn player_frame(window: WebviewWindow, players: tauri::State<'_, Players>) -> Result<Response, String> {
    players.get(&window)?.frame().map(Response::new)
}

/// The picture as it is on screen, for the page to show in its place while it moves or a menu is over it.
/// `width` and `height` are its size in the display's pixels.
#[tauri::command(async)]
pub fn player_shown(window: WebviewWindow, width: f64, height: f64, players: tauri::State<'_, Players>) -> Result<Response, String> {
    let side = |v: f64| if v.is_finite() { v.round().clamp(1.0, 8192.0) as i32 } else { 1 };
    players.get(&window)?.shown(side(width * page_units()), side(height * page_units())).map(Response::new)
}

/// A new page is loading in this window: stop and hide what the last page played, and send its
/// events nowhere until the new page opens the player.
pub fn page_changed(window: &WebviewWindow) {
    let Some(players) = window.try_state::<Players>() else { return };
    let Some(player) = players.players.lock().ok().and_then(|p| p.get(window.label()).cloned()) else { return };
    if let Ok(mut events) = player.events.lock() {
        *events = None;
    }
    player.new_page();
    player.hide();
    let _ = player.command(&["stop"]);
    player.clear_drawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn back_step_targets_fall_just_past_one_one_and_a_half_and_two_and_a_half_frames_back() {
        let [near, mid, far] = back_step_targets(10.0, 50.0);
        assert!((near - (10.0 - 0.02 + 0.003)).abs() < 1e-9);
        assert!((mid - 9.97).abs() < 1e-9);
        assert!((far - 9.95).abs() < 1e-9);
        assert_eq!(back_step_targets(0.01, 50.0), [0.0, 0.0, 0.0]);
        assert_eq!(back_step_targets(1.0, f64::NAN)[1], 1.0 - 1.5 / 25.0);
        assert!((back_step_retry_offset(50.0) - 0.25).abs() < 1e-9);
        assert!((back_step_retry_offset(10.0) - 0.6).abs() < 1e-9);
    }

    #[test]
    fn events_are_matched_to_the_video_the_page_asked_for_last() {
        let mut files = Files::default();
        files.asked(1, 700);
        files.started(1);
        assert_eq!(files.current, 700);
        files.asked(2, 701); // asked for, not open yet: events are still the first video's
        assert_eq!(files.current, 700);
        files.asked(3, 702); // the second was replaced before it opened
        files.started(2);
        assert_eq!(files.current, 0);
        files.started(3);
        assert_eq!(files.current, 702);
        assert_eq!(files.new_page(), 1);
        assert_eq!((files.current, files.wanted, files.wanted_entry), (0, 0, 0));
        assert_eq!(files.new_page(), 2);
    }

    #[test]
    fn the_shown_picture_is_its_size_and_its_rows_without_padding() {
        // 2 by 2 pixels, each row followed by 4 bytes of padding (the last one's left out, as mpv may).
        let pixels: Vec<u8> = (0..20).collect();
        let bytes = MpvByteArray { data: pixels.as_ptr() as *const c_void, size: pixels.len() };
        let names: Vec<CString> = ["w", "h", "stride", "format", "data"].iter().map(|n| CString::new(*n).unwrap()).collect();
        let keys: Vec<*const c_char> = names.iter().map(|n| n.as_ptr()).collect();
        let number = |v: u64| MpvNode { data: v, format: MPV_FORMAT_INT64 };
        let picture = |stride: u64| {
            let values = vec![number(2), number(2), number(stride), MpvNode { data: 0, format: 1 },
                MpvNode { data: &bytes as *const MpvByteArray as usize as u64, format: MPV_FORMAT_BYTE_ARRAY }];
            let list = MpvNodeList { num: 5, values: values.as_ptr(), keys: keys.as_ptr() };
            let node = MpvNode { data: &list as *const MpvNodeList as usize as u64, format: MPV_FORMAT_NODE_MAP };
            unsafe { shown_pixels(&node) }
        };
        assert_eq!(picture(12).unwrap(), [2, 0, 0, 0, 2, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 12, 13, 14, 15, 16, 17, 18, 19]);
        assert!(picture(4).is_none()); // rows shorter than the picture
        assert!(picture(16).is_none()); // more rows than there are bytes
        assert!(unsafe { shown_pixels(&MpvNode { data: 0, format: MPV_FORMAT_NODE_MAP }) }.is_none());
    }

    #[test]
    fn only_mpeg_ts_seeks_the_demuxer_early() {
        assert_eq!(demuxer_offset_for("mpegts"), "3");
        assert_eq!(demuxer_offset_for("matroska,webm"), "0");
    }

    #[test]
    fn apple_silicon_decodes_in_software_until_playback_drops_frames() {
        assert_eq!(hwdec_choice(true, false, false), "no");
        assert_eq!(hwdec_choice(true, true, false), "no");
        assert_eq!(hwdec_choice(true, true, true), "videotoolbox");
        assert_eq!(hwdec_choice(true, false, true), "no"); // paused: back to software for seeks and steps
        let other = if cfg!(target_os = "macos") { "videotoolbox" } else { "auto-safe" };
        for (playing, dropped) in [(false, false), (true, true)] {
            assert_eq!(hwdec_choice(false, playing, dropped), other);
        }
    }

    #[test]
    fn only_the_engines_own_media_links_are_opened() {
        let token = "0123456789abcdef0123456789ABCDEF";
        assert_eq!(media_token(&format!("http://127.0.0.1:5000/api/media/{token}"), 5000).unwrap(), token.to_ascii_lowercase());
        assert!(media_token(&format!("http://127.0.0.1:5000/api/hls/{token}/index.m3u8"), 5000).is_ok());
        for bad in [
            format!("http://127.0.0.1:5001/api/media/{token}"),   // another port
            format!("http://localhost:5000/api/media/{token}"),   // another host name
            format!("https://127.0.0.1:5000/api/media/{token}"),  // another scheme
            format!("http://127.0.0.1:5000/api/media/{token}/x"), // more after the token
            "http://127.0.0.1:5000/api/media/short".to_string(),
            "http://127.0.0.1:5000/api/media/../../etc/passwd".to_string(),
            "file:///C:/Windows/win.ini".to_string(),
            "C:\\video.mp4".to_string(),
        ] {
            assert!(media_token(&bad, 5000).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_engines_reply_gives_the_path_or_its_error() {
        let ok = "HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"path\": \"C:\\\\m\\\\match.mkv\"}";
        assert_eq!(parse_engine_reply(ok).unwrap(), PathBuf::from("C:\\m\\match.mkv"));
        let gone = "HTTP/1.0 404 Not Found\r\n\r\n{\"error\": \"Video is no longer available\"}";
        assert_eq!(parse_engine_reply(gone).unwrap_err(), "Video is no longer available");
        assert!(parse_engine_reply("garbage").is_err());
        assert!(parse_engine_reply("HTTP/1.0 200 OK\r\n\r\n{\"path\": \"\"}").is_err());
    }

    #[test]
    fn settings_are_checked_and_kept_in_range() {
        assert_eq!(setting("pause", &json!(true)).unwrap(), ("pause", "yes".to_string()));
        assert_eq!(setting("mute", &json!(false)).unwrap(), ("mute", "no".to_string()));
        assert_eq!(setting("speed", &json!(2)).unwrap(), ("speed", "2.000".to_string()));
        assert_eq!(setting("speed", &json!(100)).unwrap().1, "16.000");
        assert_eq!(setting("volume", &json!(0.5)).unwrap(), ("volume", "50.0".to_string()));
        assert!(setting("pause", &json!("yes")).is_err());
        assert!(setting("speed", &json!(null)).is_err());
        assert!(setting("loadfile", &json!("x")).is_err());
    }

    #[test]
    fn pause_points_are_a_time_or_none() {
        assert_eq!(pause_point(&json!(12.5)).unwrap(), Some(12.5));
        assert_eq!(pause_point(&json!(0)).unwrap(), Some(0.0));
        assert_eq!(pause_point(&json!(null)).unwrap(), None);
        assert!(pause_point(&json!(-1)).is_err());
        assert!(pause_point(&json!("10")).is_err());
    }

    #[test]
    fn playback_pauses_on_the_frame_at_the_pause_point() {
        // 25 fps: frames every 0.04 s. The frame shown at 9.98 is the one at 10.0, give or take
        // rounding; the frame before it (9.96) plays on.
        assert!(!reaches_pause_point(9.96, 10.0, 25.0));
        assert!(reaches_pause_point(9.981, 10.0, 25.0));
        assert!(reaches_pause_point(10.04, 10.0, 25.0));
        // 60 fps footage stops within half of its shorter frame.
        assert!(!reaches_pause_point(9.99, 10.0, 60.0));
        assert!(reaches_pause_point(9.992, 10.0, 60.0));
        // An unknown frame rate is taken as 25.
        assert!(reaches_pause_point(9.981, 10.0, 0.0));
        assert!(reaches_pause_point(9.981, 10.0, f64::NAN));
    }

    #[test]
    fn secrets_differ_and_are_long() {
        let (a, b) = (EngineLink::new_secret(), EngineLink::new_secret());
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
    }
}
