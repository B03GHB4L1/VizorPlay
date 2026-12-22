use std::net::{TcpListener, TcpStream};
use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
use tauri::path::BaseDirectory;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewWindow, WebviewWindowBuilder, WindowEvent};

// The app's own video player (libmpv) on Windows and macOS.
mod player;
// What that player draws on the picture itself: cover boxes and short texts.
mod overlay;
use tauri_plugin_updater::UpdaterExt;

struct BackendProcess(Mutex<Option<(Child, u16)>>);

struct UpdateStatus {
    state: String,
    detail: String,
    download_task: Option<tauri::async_runtime::JoinHandle<()>>,
    cancellable: bool,
}

struct UpdateState(Mutex<UpdateStatus>);

/// The page asks to start or cancel an update by navigating here (ui/update.js);
/// the engine answers 204 for both paths, so nothing happens outside the desktop app.
const INSTALL_UPDATE_PATH: &str = "/__vizorplay__/install-update";
const CANCEL_UPDATE_PATH: &str = "/__vizorplay__/cancel-update";
static UPDATING: AtomicBool = AtomicBool::new(false);
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

struct EngineSpec {
    program: std::path::PathBuf,
    args: Vec<String>,
    cwd: Option<std::path::PathBuf>,
    /// Shared only between this side and the engine, never a page: the engine uses it to
    /// tell the app's own player which file a media link stands for. A restarted engine
    /// keeps the same secret, so the player keeps working after an automatic restart.
    secret: String,
}

impl EngineSpec {
    fn spawn(&self) -> std::io::Result<Child> {
        let mut command = Command::new(&self.program);
        command.args(&self.args);
        if let Some(cwd) = &self.cwd {
            command.current_dir(cwd);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        command
            .env("VIZORPLAY_APP_SECRET", &self.secret)
            .env("VIZORPLAY_OWNER_PID", std::process::id().to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
    }
}

#[cfg(windows)]
#[link(name = "user32")]
extern "system" {
    fn AllowSetForegroundWindow(process_id: u32) -> i32;
}

/// Called by the page just before the engine opens a folder or a web page.
/// Windows only lets the app the user is using bring a new window to the front;
/// those windows open on the engine's behalf, so without this they only flash
/// on the taskbar. The permission lasts until the next foreground change.
/// The pages may call it because build.rs lists it and
/// capabilities/engine-pages.json grants it.
#[tauri::command]
fn allow_foreground() {
    #[cfg(windows)]
    unsafe {
        const ASFW_ANY: u32 = u32::MAX;
        AllowSetForegroundWindow(ASFW_ANY);
    }
}

/// Called by the page after the engine has opened `folder` in Explorer. Explorer
/// may still open it behind VizorPlay, so VizorPlay (the app in front, which
/// Windows lets do this) raises the Explorer window showing that folder. It only
/// looks for and raises an existing Explorer window; it opens nothing.
#[tauri::command]
fn raise_folder_window(folder: String) {
    #[cfg(windows)]
    thread::spawn(move || folder_window::raise(&folder));
    #[cfg(not(windows))]
    let _ = folder;
}

/// Full screen for the app window (F11 or the footer button on every page).
/// `full` sets it; without it the window's current state is only read. The window
/// keeps its state while the pages change, so each page asks when it loads.
#[tauri::command]
fn window_fullscreen(window: tauri::Window, full: Option<bool>) -> Result<bool, String> {
    if let Some(full) = full {
        window.set_fullscreen(full).map_err(|error| error.to_string())?;
    }
    window.is_fullscreen().map_err(|error| error.to_string())
}

#[cfg(windows)]
mod folder_window {
    use std::ffi::c_void;
    use std::time::Duration;

    type Hwnd = *mut c_void;
    const SW_RESTORE: i32 = 9;

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(callback: extern "system" fn(Hwnd, isize) -> i32, data: isize) -> i32;
        fn GetClassNameW(window: Hwnd, name: *mut u16, capacity: i32) -> i32;
        fn GetWindowTextW(window: Hwnd, text: *mut u16, capacity: i32) -> i32;
        fn IsWindowVisible(window: Hwnd) -> i32;
        fn IsIconic(window: Hwnd) -> i32;
        fn ShowWindow(window: Hwnd, command: i32) -> i32;
        fn SetForegroundWindow(window: Hwnd) -> i32;
    }

    struct Search {
        titles: Vec<String>,
        found: Hwnd,
    }

    fn text(buffer: &[u16], length: i32) -> String {
        String::from_utf16_lossy(&buffer[..length.clamp(0, buffer.len() as i32) as usize])
    }

    /// Explorer titles its window with the folder name (Windows 11 adds
    /// " - File Explorer", localised) or, if the user chose so, the full path.
    pub(crate) fn title_matches(title: &str, wanted: &[String]) -> bool {
        let title = title.to_lowercase();
        wanted.iter().any(|name| title == *name || title.starts_with(&format!("{name} - ")))
    }

    extern "system" fn visit(window: Hwnd, data: isize) -> i32 {
        let search = unsafe { &mut *(data as *mut Search) };
        let mut class = [0u16; 64];
        let length = unsafe { GetClassNameW(window, class.as_mut_ptr(), class.len() as i32) };
        if text(&class, length) != "CabinetWClass" || unsafe { IsWindowVisible(window) } == 0 {
            return 1;
        }
        let mut title = [0u16; 1024];
        let length = unsafe { GetWindowTextW(window, title.as_mut_ptr(), title.len() as i32) };
        if title_matches(&text(&title, length), &search.titles) {
            search.found = window;
            return 0;
        }
        1
    }

    pub(crate) fn raise(folder: &str) {
        let trimmed = folder.trim_end_matches(['\\', '/']);
        let mut titles = vec![trimmed.to_lowercase()];
        if let Some(name) = std::path::Path::new(trimmed).file_name() {
            titles.push(name.to_string_lossy().to_lowercase());
        }
        // Explorer can take a moment to open the window and set its title.
        for _ in 0..40 {
            let mut search = Search { titles: titles.clone(), found: std::ptr::null_mut() };
            unsafe { EnumWindows(visit, &mut search as *mut Search as isize) };
            if !search.found.is_null() {
                unsafe {
                    if IsIconic(search.found) != 0 {
                        ShowWindow(search.found, SW_RESTORE);
                    }
                    SetForegroundWindow(search.found);
                }
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

fn available_port() -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| error.to_string())?;
    listener.local_addr().map(|address| address.port()).map_err(|error| error.to_string())
}

/// True once our own backend answers /api/health. Matching the process id
/// rules out another program that took the port after it was released.
fn backend_ready(port: u16, pid: u32) -> bool {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_secs(1)) else {
        return false;
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    if write!(stream, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").is_err() {
        return false;
    }
    let mut response = String::new();
    let _ = stream.take(16384).read_to_string(&mut response);
    // The engine is either the spawned process or, for a launcher, its child.
    let (headers, body) = match response.split_once("\r\n\r\n") {
        Some(parts) => parts,
        None => return false,
    };
    let status_ok = headers
        .lines()
        .next()
        .map(|line| line.starts_with("HTTP/1.") && line.contains(" 200 "))
        .unwrap_or(false);
    if !status_ok {
        return false;
    }
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(body.trim()) else {
        return false;
    };
    let expected = u64::from(pid);
    parsed.get("status").and_then(|v| v.as_str()) == Some("ok")
        && (parsed.get("pid").and_then(|v| v.as_u64()) == Some(expected)
            || parsed.get("parent_pid").and_then(|v| v.as_u64()) == Some(expected))
}

/// Ask the engine to finish its work and exit, killing it after 20 seconds.
fn stop_backend(app_handle: &AppHandle) {
    SHUTTING_DOWN.store(true, Ordering::SeqCst);
    let state = app_handle.state::<BackendProcess>();
    let taken = match state.0.lock() {
        Ok(mut guard) => guard.take(),
        Err(_) => None,
    };
    let Some((mut child, port)) = taken else { return };
    if let Ok(mut stream) = TcpStream::connect_timeout(
        &format!("127.0.0.1:{port}").parse().expect("local address"),
        Duration::from_secs(1),
    ) {
        let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = write!(stream, "POST /api/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}");
        let _ = stream.take(4096).read_to_end(&mut Vec::new());
    }
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) { break; }
        thread::sleep(Duration::from_millis(50));
    }
    if matches!(child.try_wait(), Ok(None)) { let _ = child.kill(); }
    let _ = child.wait();
}

/// Tell the page how the update is going (window.vizorplayUpdateStatus).
fn report_update(window: &WebviewWindow, state: &str, detail: &str) {
    let script = format!(
        "window.vizorplayUpdateStatus && window.vizorplayUpdateStatus({}, {});",
        serde_json::Value::from(state),
        serde_json::Value::from(detail),
    );
    let _ = window.eval(&script);
}

/// Only the engine's own page, on its own port, can start or cancel an update.
fn is_install_request(url: &Url, port: u16) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(port)
        && url.path() == INSTALL_UPDATE_PATH
}

fn is_cancel_request(url: &Url, port: u16) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(port)
        && url.path() == CANCEL_UPDATE_PATH
}

/// Human-readable download progress for the footer notice (e.g. "42% (38 / 90 MB)").
fn format_download_progress(downloaded: u64, total: Option<u64>) -> String {
    const MIB: f64 = 1_048_576.0;
    if let Some(total) = total.filter(|&bytes| bytes > 0) {
        let clamped = downloaded.min(total);
        let pct = ((clamped as f64 / total as f64) * 100.0).round() as u64;
        let done_mb = clamped as f64 / MIB;
        let total_mb = total as f64 / MIB;
        if total_mb < 10.0 {
            format!("{pct}% ({done_mb:.1} / {total_mb:.1} MB)")
        } else {
            format!("{pct}% ({done_mb:.0} / {total_mb:.0} MB)")
        }
    } else if downloaded > 0 {
        let done_mb = downloaded as f64 / MIB;
        format!("{done_mb:.1} MB downloaded")
    } else {
        String::new()
    }
}

fn set_update_status(app: &AppHandle, state: &str, detail: &str, cancellable: bool) {
    if let Ok(mut guard) = app.state::<UpdateState>().0.lock() {
        guard.state = state.to_string();
        guard.detail = detail.to_string();
        guard.cancellable = cancellable;
        if !cancellable {
            guard.download_task = None;
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        report_update(&window, state, detail);
    }
}

fn report_download_progress(app: &AppHandle, detail: &str) {
    let active = if let Ok(mut guard) = app.state::<UpdateState>().0.lock() {
        if guard.cancellable && guard.state == "downloading" {
            guard.detail = detail.to_string();
            true
        } else {
            false
        }
    } else {
        false
    };
    if active {
        if let Some(window) = app.get_webview_window("main") {
            report_update(&window, "downloading", detail);
        }
    }
}

fn cancel_update(app: &AppHandle) {
    let task = app
        .state::<UpdateState>()
        .0
        .lock()
        .ok()
        .and_then(|mut guard| {
            if guard.cancellable {
                guard.cancellable = false;
                guard.state = "cancelled".to_string();
                guard.detail = String::new();
                guard.download_task.take()
            } else {
                None
            }
        });
    if let Some(handle) = task {
        handle.abort();
        UPDATING.store(false, Ordering::SeqCst);
        if let Some(window) = app.get_webview_window("main") {
            report_update(&window, "cancelled", "");
        }
    }
}

/// Restrict desktop webview navigation to VizorPlay's own local engine port
/// and built-in Tauri startup/blob schemes (never external websites or other
/// local services).
fn is_allowed_navigation(url: &Url, port: u16) -> bool {
    match url.scheme() {
        "http" => {
            matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
                && url.port() == Some(port)
        }
        "tauri" | "about" | "blob" | "data" => true,
        _ => false,
    }
}

/// Download the update named by the release feed, check its signature against
/// the public key built into this app, and install it (Windows installer, Mac
/// app archive or Linux .deb; see install_downloaded).
async fn install_update(app: AppHandle) -> Result<(), String> {
    let mut builder = app.updater_builder();
    // Acceptance tests point at a local https feed. The public key cannot be
    // replaced, so only updates signed with VizorPlay's key ever install.
    if let Some(feed) = std::env::var("VIZORPLAY_UPDATE_URL").ok().filter(|value| !value.is_empty()) {
        let url = Url::parse(&feed).map_err(|error| error.to_string())?;
        builder = builder.endpoints(vec![url]).map_err(|error| error.to_string())?;
    }
    let update = builder
        .build()
        .map_err(|error| error.to_string())?
        .check()
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "this is already the newest version".to_string())?;
    // download() verifies the signature before returning the installer.
    let mut downloaded: u64 = 0;
    let mut last_report: Option<Instant> = None;
    let mut last_percent: Option<u64> = None;
    let app_progress = app.clone();
    let installer = update
        .download(
            move |chunk_length, content_length| {
                downloaded = downloaded.saturating_add(chunk_length as u64);
                let percent = content_length
                    .filter(|&total| total > 0)
                    .map(|total| ((downloaded.min(total) as f64 / total as f64) * 100.0).round() as u64);
                let elapsed_due = match last_report {
                    None => true,
                    Some(previous) => previous.elapsed() >= Duration::from_millis(250),
                };
                let finished = match content_length {
                    Some(total) => downloaded >= total,
                    None => false,
                };
                if elapsed_due || percent != last_percent || finished {
                    last_report = Some(Instant::now());
                    last_percent = percent;
                    let detail = format_download_progress(downloaded, content_length);
                    report_download_progress(&app_progress, &detail);
                }
            },
            || {},
        )
        .await
        .map_err(|error| error.to_string())?;
    set_update_status(&app, "installing", "", false);
    install_downloaded(&app, &update, installer).await
}

/// Windows: the installer replaces the engine's files, so the engine must exit
/// first; the installer then closes VizorPlay, updates it and reopens it.
/// Mac (disk-image app): the updater swaps VizorPlay.app for the signed archive's
/// copy in place, so the engine inside it must exit first; the app then reopens.
/// A Homebrew-built app never reaches this (the engine reports "homebrew").
#[cfg(any(windows, target_os = "macos"))]
async fn install_downloaded(app: &AppHandle, update: &tauri_plugin_updater::Update, installer: Vec<u8>) -> Result<(), String> {
    stop_backend(app);
    update
        .install(installer)
        .map_err(|error| format!("{error}. Close VizorPlay and open it again"))?;
    app.restart();
}

/// Linux (.deb): the signed package is installed with the system's own package
/// manager, which asks for the user's password in a normal system dialog. The
/// app keeps running until the install has succeeded, so cancelling the
/// password prompt leaves everything as it was.
///
/// To prevent a same-UID process from swapping the `.deb` while the user enters
/// their password in `pkexec`, we compute the SHA-256 of the signature-verified
/// bytes in memory, write to a fresh mode-0600 file, and have the privileged
/// step copy it into a root-owned `mktemp -d` and verify the digest before
/// calling `apt-get install`.
#[cfg(target_os = "linux")]
async fn install_downloaded(app: &AppHandle, _update: &tauri_plugin_updater::Update, package: Vec<u8>) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let expected_sha256 = sha256_hex(&package);
    let directory = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let file = directory.join(format!("vizorplay-update-{}-{stamp}.deb", std::process::id()));
    let mut handle = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&file)
        .map_err(|error| error.to_string())?;
    handle.write_all(&package).map_err(|error| error.to_string())?;
    handle.sync_all().map_err(|error| error.to_string())?;
    drop(handle);

    let result = tauri::async_runtime::spawn_blocking({
        let file = file.clone();
        move || run_deb_install(&file, &expected_sha256)
    })
    .await
    .map_err(|error| error.to_string());
    let _ = std::fs::remove_file(&file);
    result??;
    stop_backend(app);
    app.restart();
}

#[cfg(target_os = "linux")]
fn run_deb_install(file: &std::path::Path, expected_sha256: &str) -> Result<(), String> {
    // Copy into a root-only directory and verify SHA-256 before apt-get touches
    // the package, eliminating the TOCTOU window during the pkexec prompt.
    const SCRIPT: &str = concat!(
        "set -eu; ",
        "tmp=$(mktemp -d /tmp/vizorplay-update.XXXXXX); ",
        "trap 'rm -rf \"$tmp\"' EXIT; ",
        "chmod 700 \"$tmp\"; ",
        "cp -- \"$1\" \"$tmp/update.deb\"; ",
        "printf '%s  %s\\n' \"$2\" \"$tmp/update.deb\" | sha256sum -c --status -; ",
        "DEBIAN_FRONTEND=noninteractive apt-get install -y \"$tmp/update.deb\""
    );
    let root = unsafe { libc_geteuid() } == 0;
    let mut command = if root { Command::new("sh") } else { Command::new("pkexec") };
    if !root {
        command.arg("sh");
    }
    command.args(["-c", SCRIPT, "--"]).arg(file).arg(expected_sha256);
    let output = command.output().map_err(|error| {
        format!("could not start the package installer ({error}). Install the downloaded file yourself with: sudo apt install ./VizorPlay_<version>_amd64.deb")
    })?;
    if output.status.success() {
        return Ok(());
    }
    // pkexec exits 126 when the password dialog is cancelled and 127 when it cannot ask.
    Err(match output.status.code() {
        Some(126) => "the password prompt was cancelled, so nothing was installed".to_string(),
        Some(127) => "no password prompt is available. Install the new .deb yourself with: sudo apt install ./VizorPlay_<version>_amd64.deb".to_string(),
        _ => format!("the package installer failed: {}", String::from_utf8_lossy(&output.stderr).trim()),
    })
}

/// Minimal FIPS 180-4 SHA-256 hex digest (no external crate dependency).
#[cfg(any(target_os = "linux", test))]
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[4 * i], chunk[4 * i + 1], chunk[4 * i + 2], chunk[4 * i + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g; g = f; f = e; e = d.wrapping_add(t1);
            d = c; c = b; b = a; a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a); h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c); h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e); h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g); h[7] = h[7].wrapping_add(hh);
    }
    let mut out = String::with_capacity(64);
    for word in h {
        out.push_str(&format!("{word:08x}"));
    }
    out
}

#[cfg(target_os = "linux")]
extern "C" {
    #[link_name = "geteuid"]
    fn libc_geteuid() -> u32;
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
async fn install_downloaded(_app: &AppHandle, _update: &tauri_plugin_updater::Update, _installer: Vec<u8>) -> Result<(), String> {
    Err("this computer updates outside the app".to_string())
}

const START_FAILED: &str = "document.body.innerHTML = '<main style=\"font:16px system-ui;padding:32px;max-width:640px\"><h1>VizorPlay could not start</h1><p>The local engine stopped or did not answer. Close this window and open VizorPlay again. If it keeps happening, reinstall VizorPlay; security software may have blocked or quarantined part of it.</p></main>';";
const ENGINE_STOPPED: &str = "document.body.innerHTML = '<main style=\"font:16px system-ui;padding:32px;max-width:640px\"><h1>VizorPlay&#39;s local engine stopped</h1><p>The local engine closed unexpectedly and could not restart. Your saved projects are untouched. Close this window and reopen VizorPlay to continue.</p></main>';";
const MAX_AUTO_RESTARTS: u8 = 2;

/// The window opens hidden: until the engine answers it would only show the
/// webview's empty white page (a white flash, even in the dark theme). It is
/// shown once the app's own page has loaded, which paints the user's theme
/// itself. If the engine is slow, the window is shown sooner on this blank
/// page in the computer's light or dark colour, so the app never looks unopened.
const STARTING: &str = "document.documentElement.style.colorScheme = 'light dark'; document.documentElement.style.background = matchMedia('(prefers-color-scheme: dark)').matches ? '#242424' : '#f7f7f7';";
const SHOW_WITHOUT_ENGINE_AFTER: Duration = Duration::from_millis(2500);

fn reveal(window: &WebviewWindow) {
    if window.is_visible().unwrap_or(false) {
        return;
    }
    let _ = window.show();
    // Windows apps open filling the screen; a hidden window may forget it.
    if cfg!(windows) {
        let _ = window.maximize();
    }
    let _ = window.set_focus();
}

/// The page size the screens are drawn for, in CSS pixels.
const DESIGN_SIZE: (f64, f64) = (1600.0, 800.0);

/// How much larger to show the page in a window of this size (logical pixels). On a large display, such as
/// 2560 by 1440, everything would otherwise be a small column with small text in the middle of the window.
/// In steps of a tenth, never smaller than drawn, and at most two and a half times as large.
fn page_zoom(width: f64, height: f64) -> f64 {
    let fits = (width / DESIGN_SIZE.0).min(height / DESIGN_SIZE.1);
    if !fits.is_finite() {
        return 1.0;
    }
    ((fits * 10.0 + 0.001).floor() / 10.0).clamp(1.0, 2.5)
}

/// Show the page at the size for its window. `anew`: also when that has not changed, for a page just opened.
fn fit_page(window: &WebviewWindow, anew: bool) {
    let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) else { return };
    if size.width == 0 || size.height == 0 {
        return; // minimised
    }
    let zoom = page_zoom(f64::from(size.width) / scale, f64::from(size.height) / scale);
    if player::set_page_zoom(zoom) != zoom || anew {
        let _ = window.set_zoom(zoom);
    }
}

const PREPARING: &str = "document.body.innerHTML ='<main style=\"font:16px system-ui;padding:32px;max-width:640px\"><h1>Preparing VizorPlay</h1><p>The first launch after installing or upgrading sets up VizorPlay&#39;s engine. This can take a few minutes and needs internet access. VizorPlay opens here when it is ready.</p></main>';";

/// Set when Homebrew builds the macOS app on the Mac: the formula's engine
/// launcher, used instead of a frozen engine bundled in the app.
const ENGINE_LAUNCHER: Option<&str> = option_env!("VIZORPLAY_ENGINE_LAUNCHER");

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            allow_foreground,
            raise_folder_window,
            window_fullscreen,
            player::player_open,
            player::player_load,
            player::player_set,
            player::player_seek,
            player::player_step,
            player::player_bounds,
            player::player_stop,
            player::player_frame,
            player::player_shown,
            player::player_drawn
        ])
        .manage(BackendProcess(Mutex::new(None)))
        .manage(player::Players::new())
        .manage(UpdateState(Mutex::new(UpdateStatus {
            state: String::new(),
            detail: String::new(),
            download_task: None,
            cancellable: false,
        })))
        .setup(|app| {
            let port = available_port().map_err(std::io::Error::other)?;
            let data_override = std::env::var_os("VIZORPLAY_DATA_DIR").map(std::path::PathBuf::from);
            let (mut spec, startup_limit) = match ENGINE_LAUNCHER {
                // Homebrew's launcher prepares the Python engine (minutes on a
                // first launch) and keeps projects where `vizorplay` keeps them.
                Some(launcher) => {
                    let mut args = vec!["--no-browser".to_string(), "--port".to_string(), port.to_string()];
                    if let Some(data_dir) = &data_override {
                        args.push("--data-dir".to_string());
                        args.push(data_dir.to_string_lossy().to_string());
                    }
                    (
                        EngineSpec {
                            program: std::path::PathBuf::from(launcher),
                            args,
                            cwd: None,
                            secret: String::new(),
                        },
                        Duration::from_secs(20 * 60),
                    )
                }
                None => {
                    let data_dir = match data_override {
                        Some(data_dir) => data_dir,
                        None => app.path().app_local_data_dir().map_err(|error| {
                            std::io::Error::other(format!("could not find the app data folder: {error}"))
                        })?,
                    };
                    std::fs::create_dir_all(&data_dir)?;
                    let executable = if cfg!(windows) {
                        "backend/vizorplay-engine.exe"
                    } else {
                        "backend/vizorplay-engine"
                    };
                    let server = match app.path().resolve(executable, BaseDirectory::Resource) {
                        Ok(server) => server,
                        Err(error) => {
                            // Tauri reports every failure here as "unknown path". Look beside the
                            // running executable ourselves (Contents/MacOS/../Resources on a Mac)
                            // and keep the underlying error if that fails too.
                            let beside = std::env::current_exe().and_then(|exe| {
                                exe.parent()
                                    .ok_or_else(|| std::io::Error::other("the executable has no folder"))?
                                    .join("../Resources")
                                    .join(executable)
                                    .canonicalize()
                                    .map_err(|e| std::io::Error::new(e.kind(), format!("{e} (looked in {:?})", exe)))
                            });
                            beside.map_err(|fallback| {
                                std::io::Error::other(format!(
                                    "could not locate the bundled engine '{executable}': {error}; looking beside the app: {fallback}"
                                ))
                            })?
                        }
                    };
                    (
                        EngineSpec {
                            program: server,
                            args: vec!["--port".to_string(), port.to_string()],
                            cwd: Some(data_dir),
                            secret: String::new(),
                        },
                        Duration::from_secs(90),
                    )
                }
            };
            spec.secret = player::EngineLink::new_secret();
            app.manage(player::EngineLink { port, secret: spec.secret.clone() });
            let child = spec.spawn()?;
            let pid = child.id();
            *app.state::<BackendProcess>().0.lock().expect("backend lock") = Some((child, port));

            // The window is created here, not from config alone, so update
            // requests from the page can be intercepted.
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .cloned()
                .ok_or_else(|| std::io::Error::other("main window configuration is missing"))?;
            let updater_handle = app.handle().clone();
            let page_load_handle = app.handle().clone();
            let window = WebviewWindowBuilder::from_config(app.handle(), &config)?
                // Windows apps open filling the screen; Mac and Linux keep the configured size.
                .maximized(cfg!(windows) || config.maximized)
                .visible(false)
                .on_page_load(move |window, payload| {
                    if matches!(payload.event(), PageLoadEvent::Started) {
                        // The page that showed a video is going: hide and stop it.
                        player::page_changed(&window);
                        fit_page(&window, true);
                    }
                    if matches!(payload.event(), PageLoadEvent::Finished) && payload.url().port() == Some(port) {
                        reveal(&window);
                        let active = page_load_handle
                            .state::<UpdateState>()
                            .0
                            .lock()
                            .ok()
                            .and_then(|guard| {
                                if matches!(guard.state.as_str(), "downloading" | "installing") {
                                    Some((guard.state.clone(), guard.detail.clone()))
                                } else {
                                    None
                                }
                            });
                        if let Some((state, detail)) = active {
                            report_update(&window, &state, &detail);
                        }
                    }
                })
                .on_navigation(move |url| {
                    if is_cancel_request(url, port) {
                        cancel_update(&updater_handle);
                        return false;
                    }
                    if !is_install_request(url, port) {
                        return is_allowed_navigation(url, port);
                    }
                    // Homebrew updates outside the app.
                    if cfg!(any(windows, target_os = "macos", target_os = "linux")) && !UPDATING.swap(true, Ordering::SeqCst) {
                        let app = updater_handle.clone();
                        if let Ok(mut guard) = updater_handle.state::<UpdateState>().0.lock() {
                            guard.state = "downloading".to_string();
                            guard.detail = String::new();
                            guard.cancellable = true;
                            guard.download_task = Some(tauri::async_runtime::spawn(async move {
                                if let Err(error) = install_update(app.clone()).await {
                                    UPDATING.store(false, Ordering::SeqCst);
                                    set_update_status(&app, "error", &error, false);
                                }
                            }));
                        }
                        if let Some(window) = updater_handle.get_webview_window("main") {
                            report_update(&window, "downloading", "");
                        }
                    }
                    false
                })
                .build()?;
            let resized = window.clone();
            window.on_window_event(move |event| {
                if matches!(event, WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }) {
                    fit_page(&resized, false);
                }
            });
            let handle = app.handle().clone();
            thread::spawn(move || {
                let started = Instant::now();
                let deadline = started + startup_limit;
                let mut told_preparing = false;
                let mut shown = false;
                loop {
                    if !shown && started.elapsed() > SHOW_WITHOUT_ENGINE_AFTER {
                        shown = true;
                        let _ = window.eval(STARTING);
                        reveal(&window);
                    }
                    if ENGINE_LAUNCHER.is_some() && !told_preparing && started.elapsed() > Duration::from_secs(3) {
                        told_preparing = true;
                        let _ = window.eval(PREPARING);
                    }
                    if backend_ready(port, pid) {
                        let url = Url::parse(&format!("http://127.0.0.1:{port}"))
                            .expect("valid VizorPlay URL");
                        let _ = window.navigate(url);
                        break;
                    }
                    // Stop waiting as soon as the engine exits, and say so.
                    let exited = handle
                        .state::<BackendProcess>()
                        .0
                        .lock()
                        .ok()
                        .map(|mut guard| match guard.as_mut() {
                            Some((child, _)) => !matches!(child.try_wait(), Ok(None)),
                            None => true,
                        })
                        .unwrap_or(true);
                    if exited || Instant::now() >= deadline {
                        let _ = window.eval(STARTING);
                        let _ = window.eval(START_FAILED);
                        reveal(&window);
                        return;
                    }
                    thread::sleep(Duration::from_millis(250));
                }

                // Keep watching the engine after startup: if it crashes mid-session, restart it
                // automatically on the same port (up to MAX_AUTO_RESTARTS times) or show a clear error.
                let mut restarts: u8 = 0;
                loop {
                    thread::sleep(Duration::from_secs(2));
                    if SHUTTING_DOWN.load(Ordering::SeqCst) || UPDATING.load(Ordering::SeqCst) {
                        return;
                    }
                    let exited = handle
                        .state::<BackendProcess>()
                        .0
                        .lock()
                        .ok()
                        .map(|mut guard| match guard.as_mut() {
                            Some((child, _)) => !matches!(child.try_wait(), Ok(None)),
                            None => true,
                        })
                        .unwrap_or(true);
                    if !exited {
                        continue;
                    }
                    if SHUTTING_DOWN.load(Ordering::SeqCst) || UPDATING.load(Ordering::SeqCst) {
                        return;
                    }
                    if restarts < MAX_AUTO_RESTARTS {
                        restarts += 1;
                        if let Ok(new_child) = spec.spawn() {
                            let new_pid = new_child.id();
                            if let Ok(mut guard) = handle.state::<BackendProcess>().0.lock() {
                                *guard = Some((new_child, port));
                            }
                            let ready_by = Instant::now() + Duration::from_secs(30);
                            let mut recovered = false;
                            while Instant::now() < ready_by {
                                if SHUTTING_DOWN.load(Ordering::SeqCst) || UPDATING.load(Ordering::SeqCst) {
                                    return;
                                }
                                if backend_ready(port, new_pid) {
                                    recovered = true;
                                    break;
                                }
                                thread::sleep(Duration::from_millis(250));
                            }
                            if recovered {
                                let _ = window.eval("window.location.reload()");
                                continue;
                            }
                        }
                    }
                    let _ = window.eval(STARTING);
                    let _ = window.eval(ENGINE_STOPPED);
                    reveal(&window);
                    return;
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build VizorPlay");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            app_handle.state::<player::Players>().shutdown();
            stop_backend(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{format_download_progress, is_allowed_navigation, is_cancel_request, page_zoom, sha256_hex};
    use tauri::Url;

    #[test]
    fn sha256_matches_standard_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn large_windows_show_the_page_larger() {
        assert_eq!(page_zoom(980.0, 680.0), 1.0); // never smaller than drawn
        assert_eq!(page_zoom(1536.0, 790.0), 1.0); // a 1080p laptop at 125%
        assert_eq!(page_zoom(1920.0, 1001.0), 1.2);
        assert_eq!(page_zoom(2560.0, 1369.0), 1.6); // 2K, maximised
        assert_eq!(page_zoom(2560.0, 1440.0), 1.6); // and full screen: nothing changes size
        assert_eq!(page_zoom(3440.0, 1369.0), 1.7); // ultrawide: its height decides
        assert_eq!(page_zoom(2560.0, 700.0), 1.0);
        assert_eq!(page_zoom(7680.0, 4320.0), 2.5);
        assert_eq!(page_zoom(f64::NAN, 800.0), 1.0);
    }

    #[test]
    fn navigation_allows_only_engine_port_and_local_schemes() {
        assert!(is_allowed_navigation(&Url::parse("http://127.0.0.1:8502/index.html").unwrap(), 8502));
        assert!(is_allowed_navigation(&Url::parse("http://localhost:8502/filters.html").unwrap(), 8502));
        assert!(is_allowed_navigation(&Url::parse("tauri://localhost").unwrap(), 8502));
        assert!(is_allowed_navigation(&Url::parse("about:blank").unwrap(), 8502));
        assert!(!is_allowed_navigation(&Url::parse("http://127.0.0.1:9999/").unwrap(), 8502));
        assert!(!is_allowed_navigation(&Url::parse("https://example.com/").unwrap(), 8502));
        assert!(!is_allowed_navigation(&Url::parse("file:///etc/passwd").unwrap(), 8502));
        assert!(is_cancel_request(&Url::parse("http://127.0.0.1:8502/__vizorplay__/cancel-update").unwrap(), 8502));
        assert!(!is_cancel_request(&Url::parse("http://127.0.0.1:9999/__vizorplay__/cancel-update").unwrap(), 8502));
    }

    #[test]
    fn download_progress_formats_sizes_clearly() {
        assert_eq!(format_download_progress(0, None), "");
        assert_eq!(format_download_progress(5 * 1_048_576, None), "5.0 MB downloaded");
        assert_eq!(format_download_progress(45 * 1_048_576, Some(90 * 1_048_576)), "50% (45 / 90 MB)");
        assert_eq!(format_download_progress(2 * 1_048_576, Some(4 * 1_048_576)), "50% (2.0 / 4.0 MB)");
        assert_eq!(format_download_progress(120 * 1_048_576, Some(90 * 1_048_576)), "100% (90 / 90 MB)");
    }
}
