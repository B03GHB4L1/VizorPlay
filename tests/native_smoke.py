"""CI-only installed Tauri window test; Windows/Linux, never a browser substitute."""
import re
import argparse
import faulthandler
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import traceback
from urllib.parse import urlparse
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
INSTALLED_LICENCES = ("LICENSE.txt", "LICENSE-MIT-EARLIER.txt", "licences/three.js.txt",
                      "licences/Geist-Mono.txt", "licences/ViT-tracker.txt",
                      "licences/FFmpeg.txt", "licences/FFmpeg-GPL-3.0.txt")
# The video player (libmpv, LGPL) and what must ship with it, beside the Windows app.
WINDOWS_PLAYER_FILES = ("libmpv/libmpv-2.dll", "libmpv/NOTICE.txt", "libmpv/LICENSE-LGPL-2.1.txt",
                        "libmpv/libmpv-build.txt", "libmpv/licences/mpv", "libmpv/licences/ffmpeg")
sys.path.insert(0, str(ROOT / "packaging"))
from smoke_test import fixture_csv, request
from process_owner import wait_for_process_exit


def installed_licence_folder(listing):
    """Where the package puts VizorPlay's own LICENSE.txt, from `dpkg-deb --contents` lines.

    The bundled engine carries other projects' LICENSE.txt files (plotly's, under backend/_internal), so take
    the one nearest the top of the tree, not the first listed. Entries read "usr/lib/..." or "./usr/lib/..."."""
    paths = [line.split()[-1] for line in listing if line.endswith("/LICENSE.txt")]
    paths = [path[2:] if path.startswith("./") else path.lstrip("/") for path in paths]
    if not paths:
        return Path("/usr/lib/VizorPlay")
    return (Path("/") / min(paths, key=lambda path: (path.count("/"), path))).parent


def export_finished(driver):
    # WebDriver .text applies CSS text-transform; textContent is the actual label.
    label = driver.find_element("css selector", "[data-job-state]").get_attribute("textContent").strip()
    if label in {"Export failed", "Export cancelled", "Job cancelled", "Could not build plan", "Setup needs attention"}:
        logs = driver.find_element("css selector", "[data-job-logs]").get_attribute("textContent")
        raise AssertionError(f"{label}: {logs}")
    return label == "Export complete"


def stage(evidence, message):
    print(f"Native E2E: {message}", flush=True)
    with (evidence / "stages.log").open("a", encoding="utf-8") as output:
        output.write(f"{time.time():.3f} {message}\n")


def verify_shutdown(health, evidence, launch):
    result = {}
    for key in ("desktop_owner_pid", "pid", "parent_pid"):
        pid = health.get(key)
        if not isinstance(pid, int) or pid <= 0:
            raise AssertionError(f"Missing native process identity: {key}")
        result[key] = {"pid": pid, "exited": wait_for_process_exit(pid, timeout=30)}
        (evidence / f"shutdown-{launch}.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
        assert result[key]["exited"], f"Native process still running after window close: {result}"


def package_lifecycle(app, package, uninstall=False):
    if sys.platform == "win32":
        if uninstall:
            candidates = list(app.parent.glob("*ninstall*.exe"))
            if len(candidates) != 1:
                raise RuntimeError("Expected exactly one installed NSIS uninstaller")
            command = [str(candidates[0]), "/S"]
        else:
            command = [str(package), "/S", f"/D={app.parent}"]
    else:
        if uninstall:
            name = subprocess.run(["dpkg-deb", "--field", str(package), "Package"],
                                  check=True, capture_output=True, text=True, timeout=15).stdout.strip()
            if not name or name[0] not in "abcdefghijklmnopqrstuvwxyz0123456789" or any(char not in "abcdefghijklmnopqrstuvwxyz0123456789+-." for char in name):
                raise RuntimeError("Invalid Debian package name")
            command = ["sudo", "apt-get", "remove", "-y", name]
        else:
            command = ["sudo", "apt-get", "install", "--reinstall", "-y", str(package)]
    subprocess.run(command, check=True, timeout=120,
                   creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0)


def installed_version(app, package):
    """Read installed metadata, rather than trusting an installer's filename."""
    if sys.platform != "win32":
        name = subprocess.run(["dpkg-deb", "--field", str(package), "Package"],
                              check=True, capture_output=True, text=True, timeout=15).stdout.strip()
        return subprocess.run(["dpkg-query", "--show", "--showformat=${Version}", name],
                              check=True, capture_output=True, text=True, timeout=15).stdout.strip()
    import winreg
    prefix = r"Software\Microsoft\Windows\CurrentVersion\Uninstall"
    for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, prefix, 0, winreg.KEY_READ | view) as root:
            for index in range(winreg.QueryInfoKey(root)[0]):
                with winreg.OpenKey(root, winreg.EnumKey(root, index)) as item:
                    try:
                        name = winreg.QueryValueEx(item, "DisplayName")[0]
                        location = winreg.QueryValueEx(item, "InstallLocation")[0]
                        if name == "VizorPlay" and Path(location.strip('"')).resolve() == app.parent.resolve():
                            return winreg.QueryValueEx(item, "DisplayVersion")[0]
                    except FileNotFoundError:
                        continue
    raise AssertionError("Installed VizorPlay version was not registered")


def wait_for_driver(process, port, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("tauri-driver exited; see driver.log")
        try:
            with urlopen(f"http://127.0.0.1:{port}/status", timeout=1) as response:
                status = json.load(response)
            if status.get("value", {}).get("ready"):
                return
        except (OSError, ValueError):
            pass
        time.sleep(.2)
    raise TimeoutError("The native WebDriver did not report ready")


# The upgrade test first runs the old predecessor app, which plays from a button over the
# picture; the current app has only the green button in the control bar.
PLAY_BUTTON = ".play-button, [data-player-toggle]"


def ready_element(driver, wait, selector):
    target = wait.until(lambda current: current.find_element("css selector", selector))
    driver.execute_script("arguments[0].scrollIntoView({block: 'center', behavior: 'instant'})", target)
    def clickable(current):
        target = current.find_element("css selector", selector)
        return target if target.is_displayed() and target.is_enabled() else False
    return wait.until(clickable)


def check_linux_player(base, evidence):
    """Linux keeps WebKitGTK's player. WebKitGTK 2.40 and later play no HLS, so the engine converts nothing there
    (no "Save MP4 copy" offer) and every file plays directly with GStreamer's decoders (app/playback.py)."""
    support = request(base, "/api/playback/support")["support"]
    stage(evidence, f"WebKitGTK reports {json.dumps(support, sort_keys=True)}")
    assert support.get("native") is False, support
    assert support.get("hls") is False, f"WebKitGTK reports HLS, so Linux would convert videos as they play: {support}"
    # The package depends on gstreamer1.0-libav, whose decoders cover the usual match sound.
    assert support.get("h264") and support.get("aac") and support.get("ac3"), support


def check_app_player(driver, wait, base, element, evidence, project_id):
    """Windows: the installed app plays the match video with its own player (libmpv), not the web view's."""
    from selenium.common.exceptions import TimeoutException
    stage(evidence, "play the match video with the app's own player (libmpv)")
    driver.get(f"{base}/?project={project_id}")
    wait.until(lambda current: current.execute_script(
        "const v=document.querySelector('[data-match-video]'); return Boolean(v.player)"))
    native = driver.execute_script("return document.querySelector('[data-match-video]').player.native")
    support = request(base, "/api/playback/support")["support"]
    assert native is True and support.get("native") is True, \
        f"The installed app did not start its own video player: page {native}, engine told {support}"
    state = lambda: driver.execute_script(
        "const v=document.querySelector('[data-match-video]'); return {readyState: v.readyState, paused: v.paused,"
        " currentTime: v.currentTime, width: v.videoWidth, height: v.videoHeight, src: Boolean(v.src || v.currentSrc),"
        " error: v.error && v.error.message, failure: document.querySelector('[data-player-failure]')?.textContent}")
    try:
        # The footage is open in the player before Play is pressed.
        wait.until(lambda current: current.execute_script(
            "return document.querySelector('[data-match-video]').readyState >= 2"))
        element(PLAY_BUTTON).click()
        wait.until(lambda current: current.execute_script(
            "const v=document.querySelector('[data-match-video]');"
            " return v.videoWidth === 320 && v.videoHeight === 180 && v.currentTime > 0.5 && !v.paused"))
    except TimeoutException as error:
        raise AssertionError(f"The app's own player did not play the match video: {state()}") from error
    element(PLAY_BUTTON).click()
    wait.until(lambda current: current.execute_script("return document.querySelector('[data-match-video]').paused"))
    before = driver.execute_script("return document.querySelector('[data-match-video]').currentTime")
    element('[data-step="frame-forward"]').click()
    wait.until(lambda current: abs(current.execute_script(
        "return document.querySelector('[data-match-video]').currentTime") - (before + 1 / 24)) < 0.02)
    stage(evidence, f"libmpv played and stepped one frame from {before:.3f} s")
    check_player_drawing(driver, wait, evidence)
    check_menu_over_video(driver, wait, base, evidence)
    check_scrolling(driver, wait, base, evidence)
    check_video_under_footer(driver, wait, base, evidence)
    check_large_window(driver, wait, base, evidence)


# Cover boxes and a text drawn by the app's player itself (src-tauri/src/overlay.rs), on this system's GPU.
DRAW = """
const done = arguments[arguments.length - 1];
const player = document.querySelector('[data-match-video]').player;
const boxes = [{x: 0.1, y: 0.2, w: 0.3, h: 0.25, style: 'blur'}, {x: 0.6, y: 0.1, w: 0.3, h: 0.2, style: 'black'}];
// A paused player only redraws its last picture; a step renders a fresh frame through the new shader, and
// mpv lists that frame's render passes ("vo-passes").
(arguments[0] ? player.setCover(boxes).then(() => player.setText('caption', 'VizorPlay launch test'))
                .then(() => player.step(true))
              : player.setCover([]).then(() => player.setText('caption', null)))
  .then(() => done('ok'), (error) => done(String(error)));
"""
DRAWN = """
const done = arguments[arguments.length - 1];
window.__TAURI__.core.invoke('player_drawn').then(done, (error) => done({error: String(error)}));
"""
# The copy of the picture that stands in for it while the page scrolls: how bright it is in the black cover box.
COPY_COVERED = """
const done = arguments[arguments.length - 1];
const ratio = devicePixelRatio;
const box = document.querySelector('[data-match-video]').getBoundingClientRect();
window.__TAURI__.core.invoke('player_shown', {width: box.width * ratio, height: box.height * ratio}).then((reply) => {
  const bytes = reply instanceof ArrayBuffer ? new Uint8Array(reply) : Uint8Array.from(reply);
  const [w, h] = new Uint32Array(bytes.slice(0, 8).buffer);
  const at = 8 + 4 * (Math.floor(h * 0.2) * w + Math.floor(w * 0.75));
  done(Math.max(...bytes.slice(at, at + 3)));
}).catch((error) => done(String(error)));
"""
GRAB = """
const done = arguments[arguments.length - 1];
document.querySelector('[data-match-video]').player.grabFrame()
  .then((frame) => done([frame.width, frame.height]), (error) => done(String(error)));
"""


# A menu over the video, or scrolling: is the app's picture hidden for it, with a copy in the page in its place?
OPEN_MENU = """
const video = document.querySelector('[data-match-video]');
const box = video.getBoundingClientRect();
const menu = Object.assign(document.createElement('div'), {className: 'annotate-target'});
menu.dataset.launchTest = '';
menu.style.left = `${box.left + 10}px`;
menu.style.top = `${box.top + 10}px`;
menu.textContent = 'VizorPlay launch test';
document.body.append(menu);
"""
STILL = """
const still = document.querySelector('.player-still');
if (!still) return null;
const [a, b] = [still, document.querySelector('[data-match-video]')].map((e) => e.getBoundingClientRect());
const pixels = still.getContext('2d').getImageData(0, 0, still.width, still.height).data;
return {size: [still.width, still.height], shown: [a.width, a.height].map((v) => v * devicePixelRatio), painted: pixels.some((v, i) => i % 4 < 3 && v > 0),
  placed: Math.abs(a.left - b.left) < 2 && Math.abs(a.top - b.top) < 2 && Math.abs(a.width - b.width) < 2};
"""


def video_windows(pid):
    """The app's native video windows (src-tauri/src/player.rs, class VizorPlayVideo) as (visible, height):
    the picture's own, and the one around it that the page's bars cut short."""
    import ctypes
    from ctypes import wintypes
    user = ctypes.windll.user32
    found = []
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def child(hwnd, _):
        name = ctypes.create_unicode_buffer(64)
        user.GetClassNameW(hwnd, name, 64)
        if name.value == "VizorPlayVideo":
            rect = wintypes.RECT()
            user.GetWindowRect(hwnd, ctypes.byref(rect))
            found.append((bool(user.IsWindowVisible(hwnd)), rect.bottom - rect.top))
        return True

    def top(hwnd, _):
        owner = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            user.EnumChildWindows(hwnd, callback(child), 0)
        return True

    user.EnumWindows(callback(top), 0)
    assert len(found) == 2, f"Expected the picture's window and the one around it: {found}"
    return found


def video_window_shown(pid):
    return any(visible for visible, _ in video_windows(pid))


def check_video_under_footer(driver, wait, base, evidence):
    """The page's footer stays on top: the picture is cut off where it passes under it."""
    stage(evidence, "scroll the video under the footer")
    app_pid = request(base, "/api/health")["desktop_owner_pid"]
    scroll = ("const v = document.querySelector('[data-match-video]').getBoundingClientRect();"
              "const f = document.querySelector('.app-footer').getBoundingClientRect();"
              "window.scrollBy({top: v.bottom - f.top - v.height * arguments[0], behavior: 'instant'});")

    def shown_part(_=None):
        windows = video_windows(app_pid)
        heights = [height for _, height in windows]
        return min(heights) / max(heights) if all(visible for visible, _ in windows) else 0

    driver.execute_script(scroll, 0.5)  # half of it under the footer
    try:
        wait.until(lambda _: 0.45 < shown_part() < 0.55)
    except Exception as error:
        raise AssertionError(f"The video was not cut off at the footer: {video_windows(app_pid)}") from error
    driver.execute_script(scroll, 0)
    wait.until(lambda _: shown_part() > 0.98)
    stage(evidence, "the video was cut off at the footer, and whole again above it")


def check_menu_over_video(driver, wait, base, evidence):
    """A menu that opens over the video must be readable: Windows draws the app's picture above the page."""
    stage(evidence, "open a menu over the app's own player")
    app_pid = request(base, "/api/health")["desktop_owner_pid"]
    wait.until(lambda _: video_window_shown(app_pid))
    driver.execute_script(OPEN_MENU)
    try:
        wait.until(lambda _: not video_window_shown(app_pid))
        still = driver.execute_script(STILL)
        assert still and still["painted"] and still["placed"], f"No still of the frame under the menu: {still}"
        # As large as it is shown, so nothing changes when it takes the picture's place.
        assert all(abs(a - b) <= 2 for a, b in zip(still["size"], still["shown"])), still
    finally:
        driver.execute_script("document.querySelector('[data-launch-test]').remove()")
    wait.until(lambda _: video_window_shown(app_pid))
    stage(evidence, "the video gave way to the menu, over a copy of its picture, and came back")


def check_large_window(driver, wait, base, evidence):
    """In a window the size of a 2K display the page is shown larger, and the video still fits its place."""
    import ctypes
    from ctypes import wintypes
    stage(evidence, "make the window as large as a 2K display")
    user = ctypes.windll.user32
    app_pid = request(base, "/api/health")["desktop_owner_pid"]
    tops = []

    def top(hwnd, _):
        owner = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == app_pid and user.IsWindowVisible(hwnd) and user.GetWindowTextLengthW(hwnd):
            tops.append(hwnd)
        return True

    user.EnumWindows(ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)(top), 0)
    assert len(tops) == 1, f"Expected one app window: {tops}"
    window = wintypes.HWND(tops[0])
    page = "return [innerWidth, devicePixelRatio]"
    width, ratio = driver.execute_script(page)
    SWP_NOMOVE, SWP_NOZORDER, SWP_NOACTIVATE, SWP_NOSENDCHANGING = 0x2, 0x4, 0x10, 0x400
    user.ShowWindow(window, 9)  # SW_RESTORE: a maximised window keeps its size
    # Without asking the window first, which would hold it to the runner's small display.
    user.SetWindowPos(window, None, 0, 0, int(2560 * ratio) + 16, int(1400 * ratio),
                      SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSENDCHANGING)
    try:
        wait.until(lambda current: abs(current.execute_script(page)[1] / ratio - 1.6) < 0.01)
        assert abs(driver.execute_script(page)[0] - 1600) <= 12, driver.execute_script(page)
        driver.execute_script("document.querySelector('[data-match-video]').scrollIntoView({block: 'center', behavior: 'instant'})")
        size = "const b = document.querySelector('[data-match-video]').getBoundingClientRect(); return b.height * devicePixelRatio"

        def fits(current):
            windows = video_windows(app_pid)
            return all(visible for visible, _ in windows) and abs(max(h for _, h in windows) - current.execute_script(size)) <= 2

        try:
            wait.until(fits)
        except Exception as error:
            raise AssertionError(f"The video is not the size of its place: {video_windows(app_pid)}, "
                                 f"{driver.execute_script(size)}") from error
    finally:
        user.ShowWindow(window, 3)  # SW_MAXIMIZE, as it opened
    wait.until(lambda current: abs(current.execute_script(page)[1] - ratio) < 0.01 and current.execute_script(page)[0] == width)
    stage(evidence, "the page was shown 1.6 times as large, with the video in its place")


def check_scrolling(driver, wait, base, evidence):
    """The app's picture cannot move in step with the page, so a copy in the page shows while that scrolls."""
    stage(evidence, "scroll the page with the app's own player on it")
    app_pid = request(base, "/api/health")["desktop_owner_pid"]
    wait.until(lambda _: video_window_shown(app_pid))
    driver.execute_script("""
const until = performance.now() + 4000;
let way = 2;
window.launchScrolling = true;
const step = () => {
  way = -way;
  window.scrollBy({top: way, behavior: 'instant'});
  if (performance.now() < until && window.launchScrolling) requestAnimationFrame(step);
};
step();
""")
    try:
        wait.until(lambda _: not video_window_shown(app_pid))
        still = driver.execute_script(STILL)
        assert still and still["painted"] and still["placed"], f"No copy of the picture while scrolling: {still}"
    finally:
        driver.execute_script("window.launchScrolling = false")
    wait.until(lambda _: video_window_shown(app_pid))
    stage(evidence, "a copy of the picture moved with the page, and the picture came back after it")


def check_player_drawing(driver, wait, evidence):
    stage(evidence, "draw cover boxes and a caption with the app's own player")
    driver.set_script_timeout(20)
    assert driver.execute_async_script(DRAW, True) == "ok"
    drawn = {}

    def passes_ran(current):
        nonlocal drawn
        drawn = current.execute_async_script(DRAWN)
        return any("VizorPlay cover boxes" in str(name) for name in drawn.get("passes", []))

    try:
        wait.until(passes_ran)
    except Exception as error:
        raise AssertionError(f"The player did not run the cover shader: {drawn}") from error
    assert drawn["boxes"] == 2 and drawn["texts"] == ["caption"], drawn
    # mpv names a shader pass "user shader: <DESC> (<plane>)", as in "user shader: VizorPlay cover boxes (rgb)".
    names = {re.sub(r"^user shader: | \([^)]*\)$", "", str(name)) for name in drawn["passes"]}
    assert {"VizorPlay cover boxes, small copy", "VizorPlay cover boxes, across",
            "VizorPlay cover boxes, down", "VizorPlay cover boxes"} <= names, drawn["passes"]
    # The copy shown while scrolling or under a menu is what is on screen, so the black box is black in it too.
    # (mpv's software screenshot left the boxes out, and changed the colours in a small window.)
    covered = driver.execute_async_script(COPY_COVERED)
    assert isinstance(covered, int) and covered <= 8, f"The copy of the picture does not have the cover box: {covered}"
    # A captured frame is the decoded picture (without the drawing), still at the video's size.
    assert driver.execute_async_script(GRAB) == [320, 180]
    assert driver.execute_async_script(DRAW, False) == "ok"
    cleared = driver.execute_async_script(DRAWN)
    assert cleared["boxes"] == 0 and cleared["texts"] == [], cleared
    stage(evidence, f"the player drew the cover boxes ({len(names)} render passes) and a caption")


# A page that never got going: which of its scripts import, whether the engine answers, and what it is showing.
PAGE_REPORT = """
const done = arguments[arguments.length - 1];
const scripts = [...document.querySelectorAll('script[type="module"]')].map((s) => s.getAttribute("src"));
const attempt = (url) => import(new URL(url, location.href).href).then(() => "ok", (e) => String(e && e.stack || e));
const timed = (promise) => Promise.race([promise, new Promise((r) => setTimeout(() => r("no answer in 5 s"), 5000))]);
Promise.all([
  ...scripts.map((url) => timed(attempt(url)).then((result) => [url, result])),
  timed(fetch("/api/health").then((r) => r.status, (e) => String(e))).then((r) => ["/api/health", r]),
  timed(window.vizorCodecsReady || Promise.resolve("none")).then((r) => ["vizorCodecsReady", JSON.stringify(r)]),
]).then((results) => done({
  url: location.href, readyState: document.readyState, visibility: document.visibilityState,
  userAgent: navigator.userAgent, tauri: Boolean(window.__TAURI__?.core?.invoke),
  engineState: document.querySelector("[data-engine-state]")?.outerHTML.slice(0, 300),
  video: (() => { const v = document.querySelector("video"); return v && { readyState: v.readyState, paused: v.paused,
    currentTime: v.currentTime, width: v.videoWidth, height: v.videoHeight, native: Boolean(v.player?.native) }; })(),
  projectStatus: document.querySelector("[data-project-status]")?.textContent,
  apiRequests: performance.getEntriesByType("resource")
    .filter((entry) => new URL(entry.name).pathname.startsWith("/api/"))
    .map((entry) => ({path: new URL(entry.name).pathname, duration: Math.round(entry.duration)})),
  results: Object.fromEntries(results),
}), (error) => done({ error: String(error) }));
"""


def page_report(driver) -> dict:
    try:
        driver.set_script_timeout(20)
        return driver.execute_async_script(PAGE_REPORT)
    except Exception as error:  # the page did not answer at all
        return {"error": f"{type(error).__name__}: {error}"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", required=True, type=Path)
    parser.add_argument("--package", type=Path, help="CI-only NSIS/DEB reinstall and uninstall acceptance")
    parser.add_argument("--upgrade-from", help="Expected installed predecessor version; upgrade to --package between launches")
    parser.add_argument("--candidate-app", type=Path,
                        help="Installed executable after the upgrade, when the predecessor used another name")
    parser.add_argument("--upgrade-fixture", default="same-source predecessor package",
                        help="What the predecessor package is, for the evidence record")
    parser.add_argument("--evidence", type=Path, default=ROOT / "build/native-evidence")
    args = parser.parse_args()
    if sys.platform not in {"win32", "linux"}:
        parser.error("This native Tauri driver test supports only Windows/Linux; macOS uses the Homebrew browser workflow")
    if not args.app.is_file():
        parser.error("Installed application executable not found")
    if args.package:
        if os.environ.get("GITHUB_ACTIONS") != "true":
            parser.error("Package lifecycle testing is restricted to disposable GitHub runners")
        args.package = args.package.resolve()
        if not args.package.is_file() or args.package.suffix != (".exe" if sys.platform == "win32" else ".deb"):
            parser.error("Expected an existing package for this platform")
    args.app = args.app.resolve()
    if args.upgrade_from and not args.package:
        parser.error("--upgrade-from requires --package")
    if args.candidate_app and not args.upgrade_from:
        parser.error("--candidate-app requires --upgrade-from")
    candidate_app = (args.candidate_app or args.app).resolve()
    app = args.app
    from selenium import webdriver
    from selenium.webdriver.common.by import By
    from selenium.webdriver.common.keys import Keys
    from selenium.webdriver.common.options import ArgOptions
    from selenium.webdriver.remote.client_config import ClientConfig
    from selenium.webdriver.remote.remote_connection import RemoteConnection
    from selenium.webdriver.support.ui import WebDriverWait
    import imageio_ffmpeg

    evidence = args.evidence.resolve()
    evidence.mkdir(parents=True, exist_ok=True)
    (evidence / "result.json").write_text(json.dumps({"status": "running"}), encoding="utf-8")
    faulthandler.dump_traceback_later(600, exit=True)
    options = ArgOptions()
    options.set_capability("browserName", "wry")
    driver = None
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        env = {**os.environ, "VIZORPLAY_DATA_DIR": str(root / "projects")}
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        video = root / "fixture.mp4"
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        subprocess.run([ffmpeg, "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
                        "-t", "8", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(video)],
                       check=True, capture_output=True, timeout=60)
        with (evidence / "driver.log").open("w", encoding="utf-8") as log:
            process = subprocess.Popen(["tauri-driver", "--port", str(port)], env=env,
                                       stdout=log, stderr=subprocess.STDOUT)
            try:
                wait_for_driver(process, port)
                project_id = None
                project_path = None
                launches = 3 if args.upgrade_from else 2
                versions = []
                for launch in range(launches):
                    if args.package:
                        version = installed_version(app, args.package)
                        expected_version = args.upgrade_from if launch == 0 and args.upgrade_from else "1.1.1"
                        assert version == expected_version, (version, expected_version)
                        versions.append(version)
                    stage(evidence, f"launch {launch + 1}: create native session")
                    options.set_capability("tauri:options", {"application": str(app)})
                    address = f"http://127.0.0.1:{port}"
                    connection = RemoteConnection(client_config=ClientConfig(remote_server_addr=address, timeout=45))
                    driver = webdriver.Remote(command_executor=connection, options=options)
                    driver.set_page_load_timeout(45)
                    driver.set_script_timeout(30)
                    wait = WebDriverWait(driver, 120)
                    def element(selector):
                        return ready_element(driver, wait, selector)
                    wait.until(lambda current: current.current_url.startswith("http://127.0.0.1:"))
                    parsed = urlparse(driver.current_url)
                    base = f"{parsed.scheme}://{parsed.netloc}"
                    wait.until(lambda current: current.find_element(By.CSS_SELECTOR, '[data-engine-state]').text == "Engine ready")
                    if not (launch == 0 and args.upgrade_from):
                        # The predecessor build may predate the wordmark; check it only on this build.
                        assert driver.execute_script("const img = document.querySelector('.cm-logo img'); return !!img && img.complete && img.naturalWidth > 0 && img.src.endsWith('/assets/brand/vizorplay-wordmark.svg')")
                    footer = driver.find_element(By.CSS_SELECTOR, 'footer').text
                    # The predecessor's footer predates the full version number.
                    assert ("Version " in footer) if launch == 0 and args.upgrade_from else ("Version 1.1.1" in footer), footer
                    if launch == 0:
                        stage(evidence, "create and seed isolated project")
                        previous_url = driver.current_url
                        element('[data-new-project]').click()
                        wait.until(lambda current: current.current_url != previous_url and "project=" in current.current_url)
                        from urllib.parse import parse_qs
                        project_id = parse_qs(urlparse(driver.current_url).query)["project"][0]
                        request(base, f"/api/files/upload?project={project_id}", raw=fixture_csv(),
                                headers={"Content-Type": "application/octet-stream", "X-File-Name": "fixture.csv"})
                        request(base, f"/api/projects/{project_id}", {"video_path": str(video), "video_name": video.name,
                                "markers": {"1H": "00:00:00", "2H": "00:00:00"}})
                        driver.refresh()
                        stage(evidence, "verify installed webview decodes and plays footage")
                        element(PLAY_BUTTON).click()
                        wait.until(lambda current: current.execute_script(
                            "const v=document.querySelector('[data-match-video]'); return v.videoWidth > 0 && v.currentTime > 0"))
                        element(PLAY_BUTTON).click()
                        if sys.platform.startswith("linux") and not (launch == 0 and args.upgrade_from):
                            check_linux_player(base, evidence)  # the released predecessor has no support report
                        if sys.platform == "win32" and not args.upgrade_from:
                            check_app_player(driver, wait, base, element, evidence, project_id)
                            driver.get(f"{base}/?project={project_id}")
                        stage(evidence, "open filters and build clip plan")
                        element('[data-continue]').click()
                        element('#actions summary').click()
                        checkbox = driver.find_element(By.CSS_SELECTOR, 'input[name="action"][value="Goal"]')
                        checkbox.find_element(By.XPATH, "..").click()
                        element('button.filter-preview-button').click()
                        wait.until(lambda current: current.find_element(By.CSS_SELECTOR, '[data-preview-count]').text == "1")
                        if args.upgrade_from:
                            # Launch 1 runs the installed predecessor, which still has the
                            # pre-timeline clip list; its saved edit must carry into the editor.
                            element('.clip-preview summary').click()
                            endpoint = element('.clip-editor label:nth-child(2) input')
                            endpoint.send_keys(Keys.CONTROL, "a")
                            endpoint.send_keys("3.5", Keys.TAB)
                            stage(evidence, "render edited preview in the installed predecessor")
                            element('.clip-editor > button:first-of-type').click()
                            wait.until(lambda current: current.execute_script(
                                "const v=document.querySelector('.clip-preview video'); return v && !v.hidden && v.videoWidth > 0"))
                            duration = driver.execute_script("return document.querySelector('.clip-preview video').duration")
                            assert 3.3 <= duration <= 3.7, duration
                        else:
                            endpoint = element('[data-edge-input="end"]')
                            endpoint.send_keys(Keys.CONTROL, "a")
                            endpoint.send_keys("3.5", Keys.TAB)
                            stage(evidence, "play the trimmed clip from the footage in the installed webview")
                            element('[data-play-clip]').click()
                            # The editor plays the match footage itself and stops at the trimmed end.
                            wait.until(lambda current: current.execute_script(
                                "const v=document.querySelector('[data-editor-video]');"
                                " return v.videoWidth > 0 && v.paused && Math.abs(v.currentTime - 3.5) < 0.25"))
                        stage(evidence, "export edited clip")
                        element('[data-export-button]').click()
                        wait.until(export_finished)
                        stage(evidence, "export complete: download and decode")
                        link = element('[data-export-files] a')
                        output = evidence / "native-export.mp4"
                        with urlopen(link.get_attribute("href"), timeout=30) as response:
                            output.write_bytes(response.read())
                        assert output.stat().st_size > 0
                        subprocess.run([ffmpeg, "-v", "error", "-i", str(output), "-f", "null", "-"],
                                       check=True, capture_output=True, timeout=60)
                    else:
                        if sys.platform == "win32":
                            check_app_player(driver, wait, base, element, evidence, project_id)
                        stage(evidence, "verify project survived native shutdown and relaunch")
                        saved = request(base, f"/api/projects/{project_id}")["project"]
                        assert saved["preview_windows"] and saved["filter_settings"]["filter_types"] == ["Goal"]
                        assert saved["preview_windows"][0]["end"] == 3.5
                        driver.get(f"{base}/filters.html?match={project_id}")
                        wait.until(lambda current: current.find_element(By.CSS_SELECTOR, '[data-preview-count]').text == "1")
                        stage(evidence, "verify upgraded/reinstalled candidate renders and exports saved plan")
                        wait.until(lambda current: current.execute_script(
                            "const v=document.querySelector('[data-editor-video]'); return v.readyState >= 1 && v.videoWidth > 0"))
                        assert driver.execute_script("return document.querySelector('[data-edge-input=\"end\"]').value") == "0:03.5"
                        element('[data-export-button]').click()
                        wait.until(export_finished)
                        link = element('[data-export-files] a')
                        output = evidence / f"candidate-export-{launch}.mp4"
                        with urlopen(link.get_attribute("href"), timeout=30) as response:
                            output.write_bytes(response.read())
                        subprocess.run([ffmpeg, "-v", "error", "-i", str(output), "-f", "null", "-"],
                                       check=True, capture_output=True, timeout=60)
                    wait.until(lambda current: current.find_element(By.CSS_SELECTOR, '[data-project-status]').get_attribute("textContent") == "Saved locally")
                    project_path = Path(request(base, "/api/projects")["directory"]) / project_id / "project.json"
                    assert project_path.resolve().is_relative_to(root.resolve()), project_path
                    stage(evidence, f"launch {launch + 1}: capture evidence and close")
                    driver.save_screenshot(str(evidence / f"native-launch-{launch + 1}.png"))
                    health = request(base, "/api/health")
                    driver.quit()
                    driver = None
                    stage(evidence, f"launch {launch + 1}: wait for shell and backend exit")
                    verify_shutdown(health, evidence, launch + 1)
                    if launch < launches - 1 and args.package:
                        stage(evidence, "upgrade predecessor to candidate" if launch == 0 and args.upgrade_from
                              else "reinstall same-version package before relaunch")
                        preserved = project_path.read_bytes()
                        package_lifecycle(app, args.package)
                        assert project_path.read_bytes() == preserved, "Reinstall changed saved project data"
                        if launch == 0 and args.upgrade_from and candidate_app != app:
                            stage(evidence, "verify the renamed program replaced the old one")
                            assert candidate_app.is_file(), f"Upgrade did not install {candidate_app}"
                            assert not app.exists(), f"Upgrade left the old program behind: {app}"
                            if sys.platform == "win32":
                                old_engines = [app.parent / "backend" / "clipmaker-server.exe"]
                            else:  # the package installs resources under /usr/lib/<product>/
                                old_engines = list(Path("/usr/lib").glob("*/backend/clipmaker-server"))
                            left = [str(path) for path in old_engines if path.exists()]
                            assert not left, f"Upgrade left the old engine behind: {left}"
                            app = candidate_app
                        stage(evidence, "verify the licence files were installed")
                        if sys.platform == "win32":
                            resources = app.parent
                            listing = []
                        else:  # read the package's own file list rather than guess its folder
                            listing = subprocess.run(["dpkg-deb", "--contents", str(args.package)], check=True,
                                                     capture_output=True, text=True, timeout=30).stdout.splitlines()
                            resources = installed_licence_folder(listing)
                        missing = [name for name in INSTALLED_LICENCES if not (resources / name).is_file()]
                        if sys.platform == "win32":
                            missing += [name for name in WINDOWS_PLAYER_FILES if not (resources / name).exists()]
                        shown = [line for line in listing if "_internal" not in line]
                        assert not missing, f"Installed app is missing licence files: {missing} in {resources}; package has {shown}"
                        assert "PolyForm Strict License 1.0.0" in (resources / "LICENSE.txt").read_text(encoding="utf-8")
                if args.package:
                    stage(evidence, "uninstall package and verify saved project data remains")
                    preserved = project_path.read_bytes()
                    package_lifecycle(app, args.package, uninstall=True)
                    deadline = time.monotonic() + 30
                    while app.exists() and time.monotonic() < deadline:
                        time.sleep(.2)
                    assert not app.exists(), "Uninstall did not remove the application"
                    assert project_path.read_bytes() == preserved, "Uninstall removed or changed saved project data"
                result = {"status": "passed", "native_launches": launches,
                    "reinstall_and_uninstall": bool(args.package), "shutdown_verified": True,
                    "installed_versions": versions, "upgrade_from": args.upgrade_from,
                    "upgrade_fixture": args.upgrade_fixture if args.upgrade_from else None}
            except BaseException:
                print(traceback.format_exc(), flush=True)
                (evidence / "result.json").write_text(json.dumps({"status": "failed"}), encoding="utf-8")
                (evidence / "failure.txt").write_text(traceback.format_exc(), encoding="utf-8")
                if driver:
                    try:
                        stage(evidence, "capture failure HTML before screenshot")
                        (evidence / "failure.html").write_text(driver.page_source, encoding="utf-8")
                        stage(evidence, "ask the page what it loaded")
                        (evidence / "failure-page.json").write_text(json.dumps(page_report(driver), indent=2), encoding="utf-8")
                        driver.save_screenshot(str(evidence / "failure.png"))
                    except Exception:
                        (evidence / "diagnostics-failure.txt").write_text(traceback.format_exc(), encoding="utf-8")
                raise
            finally:
                try:
                    if driver:
                        try:
                            driver.quit()
                        except Exception:
                            (evidence / "cleanup-failure.txt").write_text(traceback.format_exc(), encoding="utf-8")
                finally:
                    process.terminate()
                    try:
                        process.wait(timeout=15)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
    faulthandler.cancel_dump_traceback_later()
    (evidence / "result.json").write_text(json.dumps(result), encoding="utf-8")


if __name__ == "__main__":
    main()
