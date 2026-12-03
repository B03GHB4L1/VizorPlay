"""Play every kind of match video in Safari on a Mac runner, through the real engine.

Safari uses the same WebKit and media stack as the Mac app's webview, so this is
the closest hosted check of app/playback.py. For each format it records how long
the player took to know the video's length, whether it played, whether a seek
worked, how many picture frames were drawn and how many sound tracks Safari
found, so "plays but silent" fails. (Whether the sound itself is right is checked
on the produced pieces in tests/test_playback.py.)

It is not the packaged app and the runner is a virtual machine: it proves the
formats decode in WebKit, not how smooth playback feels on a given Mac.

    sudo safaridriver --enable
    python tests/macos_safari_playback.py --evidence build/safari-playback
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
from video_encoder import find_ffmpeg  # noqa: E402

SECONDS = 10
PICTURE = ["-f", "lavfi", "-i", f"testsrc2=size=320x180:rate=25:duration={SECONDS}"]
SOUND = ["-f", "lavfi", "-i", f"sine=f=440:duration={SECONDS}"]
H264 = ["-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-g", "50"]

# name, ffmpeg output arguments, expected playback ("direct"/"hls"), has sound
FORMATS = [
    ("control.mp4", [*PICTURE, *SOUND, *H264, "-c:a", "aac"], "direct", True),
    ("ac3.mkv", [*PICTURE, *SOUND, *H264, "-bf", "2", "-c:a", "ac3"], "hls", True),
    ("broadcast.ts", [*PICTURE, *SOUND, *H264, "-bf", "3", "-c:a", "mp2"], "hls", True),
    # IPTV recordings: H.264 with AAC in MPEG-TS (the AAC needs its ADTS headers converted for MP4 pieces).
    ("iptv.ts", [*PICTURE, *SOUND, *H264, "-bf", "2", "-c:a", "aac"], "hls", True),
    ("hevc.ts", [*PICTURE, *SOUND, "-pix_fmt", "yuv420p", "-c:v", "libx265", "-preset", "ultrafast",
                 "-x265-params", "log-level=error", "-c:a", "aac"], "hls", True),
    ("dts.mkv", [*PICTURE, *SOUND, *H264, "-c:a", "dca", "-strict", "-2", "-ar", "48000"], "hls", True),
    ("ac3.mp4", [*PICTURE, *SOUND, *H264, "-c:a", "ac3"], "hls", True),
    ("silent.mkv", [*PICTURE, *H264, "-an"], "hls", False),
    ("xvid.avi", [*PICTURE, *SOUND, "-c:v", "mpeg4", "-vtag", "xvid", "-q:v", "5", "-c:a", "mp3"], "hls", True),
    ("vp9.webm", [*PICTURE, *SOUND, "-c:v", "libvpx-vp9", "-deadline", "realtime", "-b:v", "400k", "-c:a", "libopus"],
     "hls", True),
    ("tenbit.mp4", [*PICTURE, *SOUND, "-pix_fmt", "yuv420p10le", "-c:v", "libx264", "-preset", "ultrafast",
                    "-c:a", "aac"], "hls", True),
    # Plays directly: if this fails too, the runner cannot decode HEVC at all (some virtual Macs).
    ("hvc1.mp4", [*PICTURE, *SOUND, "-pix_fmt", "yuv420p", "-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1",
                  "-x265-params", "log-level=error", "-c:a", "aac"], "direct", True),
    # The same HEVC through the HLS path: tells "this Mac cannot stream HEVC" from a bad hev1 conversion.
    ("hvc1.mkv", [*PICTURE, *SOUND, "-pix_fmt", "yuv420p", "-c:v", "libx265", "-preset", "ultrafast",
                  "-x265-params", "log-level=error", "-c:a", "aac"], "hls", True),
    ("hev1.mp4", [*PICTURE, *SOUND, "-pix_fmt", "yuv420p", "-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hev1",
                  "-x265-params", "log-level=error", "-c:a", "aac"], "hls", True),
]

PLAY = """
const [url, done] = [arguments[0], arguments[arguments.length - 1]];
const video = document.createElement("video");
video.muted = true; video.playsInline = true; video.preload = "auto";
document.body.appendChild(video);
const started = performance.now();
const result = {};
const until = (test, ms) => new Promise((resolve, reject) => {
  const limit = performance.now() + ms;
  const check = () => test() ? resolve() : performance.now() > limit ? reject(new Error("timed out")) : setTimeout(check, 50);
  check();
});
const counts = () => ({
  frames: video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : (video.webkitDecodedFrameCount ?? null),
  sound_tracks: video.audioTracks ? video.audioTracks.length : null,
  sound_bytes: video.webkitAudioDecodedByteCount ?? null,
});
const limit = (promise, ms, what) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(what + " timed out")), ms))]);
result.can_play = video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') || "no";
result.hevc_streams = window.MediaSource ? MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"') : null;
// Pictures shown: Safari's frame counter reads 0 for plain files even while they play, and a
// canvas cannot read the picture here, so count frames as they are presented.
let presented = null;
if (video.requestVideoFrameCallback) {
  presented = 0;
  const onFrame = () => { presented += 1; video.requestVideoFrameCallback(onFrame); };
  video.requestVideoFrameCallback(onFrame);
}
(async () => {
  try {
    video.addEventListener("error", () => { result.media_error = video.error && [video.error.code, video.error.message]; });
    video.src = url;
    await until(() => video.readyState >= 1 || result.media_error, 30000);
    if (result.media_error) throw new Error("media error");
    result.metadata_ms = Math.round(performance.now() - started);
    result.duration = video.duration;
    await limit(video.play(), 30000, "play()");
    await until(() => video.currentTime > 2 || result.media_error, 30000);
    result.first_play_ms = Math.round(performance.now() - started);
    result.after_play = counts();
    const target = video.duration * 0.6;
    const seekStarted = performance.now();
    video.currentTime = target;
    await until(() => !video.seeking && video.currentTime > target + 1 || result.media_error, 30000);
    result.seek_ms = Math.round(performance.now() - seekStarted);
    result.after_seek = counts();
    result.frames_presented = presented;
    result.size = [video.videoWidth, video.videoHeight];
    result.ok = !result.media_error;
  } catch (error) {
    result.ok = false; result.failure = String(error && error.message || error); result.at_failure = counts();
    result.current_time = video.currentTime; result.ready_state = video.readyState;
  }
  video.pause(); video.removeAttribute("src"); video.load(); video.remove();
  done(result);
})();
"""


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def call(url: str, body=None, method: str | None = None, timeout: float = 120) -> dict:
    request = Request(url, data=None if body is None else json.dumps(body).encode(), method=method,
                      headers={"Content-Type": "application/json"})
    with urlopen(request, timeout=timeout) as response:
        return json.loads(response.read() or b"{}")


def wait_for(url: str, seconds: float) -> None:
    limit = time.monotonic() + seconds
    while time.monotonic() < limit:
        try:
            urlopen(url, timeout=2).read()
            return
        except (URLError, ConnectionError, OSError):
            time.sleep(0.3)
    raise RuntimeError(f"{url} did not answer")


def make_fixtures(folder: Path) -> list[tuple[str, Path, str, bool]]:
    ffmpeg = find_ffmpeg()
    made = []
    for name, arguments, expected, sound in FORMATS:
        path = folder / name
        result = subprocess.run([ffmpeg, "-v", "error", "-y", *arguments, str(path)], capture_output=True, text=True)
        if result.returncode != 0:
            print(f"skip {name}: this FFmpeg cannot write it ({result.stderr.strip()[-160:]})")
            continue
        made.append((name, path, expected, sound))
    return made


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--evidence", type=Path, default=ROOT / "build" / "safari-playback")
    args = parser.parse_args()
    args.evidence.mkdir(parents=True, exist_ok=True)
    temporary = tempfile.TemporaryDirectory(prefix="vizorplay-safari-")
    folder = Path(temporary.name)
    data_dir = folder / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    fixtures = make_fixtures(data_dir)
    engine_port, driver_port = free_port(), free_port()
    engine = subprocess.Popen([sys.executable, str(ROOT / "packaging" / "clipmaker_api_server.py"), "--port", str(engine_port),
                               "--data-dir", str(data_dir)], stdout=open(args.evidence / "engine.log", "w"),
                              stderr=subprocess.STDOUT)
    driver = subprocess.Popen(["safaridriver", "--port", str(driver_port)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    base, webdriver = f"http://127.0.0.1:{engine_port}", f"http://127.0.0.1:{driver_port}"
    results, failures = [], []
    session = None
    try:
        wait_for(base + "/api/health", 60)
        wait_for(webdriver + "/status", 30)
        session = call(webdriver + "/session", {"capabilities": {"alwaysMatch": {"browserName": "safari"}}})["value"]["sessionId"]
        call(f"{webdriver}/session/{session}/timeouts", {"script": 150000})
        call(f"{webdriver}/session/{session}/url", {"url": base + "/api/health"})
        for name, path, expected, sound in fixtures:
            project = call(base + "/api/projects", {})["project"]
            call(f"{base}/api/projects/{project['id']}", {"video_path": str(path)})
            opened = call(base + "/api/files/reopen", {"match_id": project["id"]})["file"]
            try:
                played = call(f"{webdriver}/session/{session}/execute/async", {"script": PLAY, "args": [opened["url"]]},
                              timeout=180)["value"]
            except (URLError, OSError) as error:  # one stuck video must not hide the others
                played = {"ok": False, "failure": f"WebDriver: {error}"}
            row = {"file": name, "playback": opened["playback"], "expected": expected, "sound": sound, **played}
            results.append(row)
            print(json.dumps(row))
        control = next((row for row in results if row["file"] == "control.mp4"), None)
        sound_counter_works = bool(control and control.get("ok") and (control.get("after_seek") or {}).get("sound_tracks"))
        hevc = next((row for row in results if row["file"] == "hvc1.mp4"), None)
        no_hevc = bool(hevc and not hevc.get("ok"))
        # HEVC plays from a file but this Mac cannot stream it (no hardware decoder on some virtual Macs).
        no_hevc_streams = bool(hevc and hevc.get("ok") and hevc.get("hevc_streams") is False)
        for row in results:
            problems = []
            if no_hevc and row["file"] in ("hvc1.mp4", "hvc1.mkv"):
                row["unverified"] = "this runner cannot play HEVC even directly"
                continue
            if no_hevc_streams and row["file"] == "hvc1.mkv" and not row.get("ok"):
                row["unverified"] = "this runner plays HEVC files but reports it cannot stream HEVC"
                continue
            if row["playback"] != row["expected"]:
                problems.append(f"served {row['playback']}, expected {row['expected']}")
            if not row.get("ok"):
                problems.append(f"did not play: {row.get('failure') or row.get('media_error')}")
            else:
                if abs(float(row.get("duration") or 0) - SECONDS) > 0.6:
                    problems.append(f"duration {row.get('duration')}")
                # Pictures shown by either of Safari's counters: requestVideoFrameCallback can be throttled
                # on a busy runner (1 callback while 59 frames were decoded and playback ran on past the seek),
                # and getVideoPlaybackQuality has read 0 for a playing video. Either one alone proves the picture.
                shown = row.get("frames_presented")
                decoded = max((row.get("after_play") or {}).get("frames") or 0, (row.get("after_seek") or {}).get("frames") or 0)
                if shown is not None:
                    shown = max(shown, decoded)
                if shown is not None and shown < 25:
                    problems.append(f"only {shown} pictures shown")
                tracks = (row.get("after_seek") or {}).get("sound_tracks")
                if row["sound"] and sound_counter_works and not tracks:
                    problems.append("no sound track")
                if not row["sound"] and tracks:
                    problems.append("a sound track appeared in a silent video")
            if problems:
                failures.append(f"{row['file']}: " + "; ".join(problems))
        summary = {"results": results, "failures": failures, "sound_counter_works": sound_counter_works, "no_hevc": no_hevc, "no_hevc_streams": no_hevc_streams,
                   "macos": subprocess.run(["sw_vers", "-productVersion"], capture_output=True, text=True).stdout.strip()}
        (args.evidence / "playback.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
        if not sound_counter_works:
            print("WARNING: Safari listed no sound track for the control MP4, so sound tracks could not be checked here.")
        if no_hevc_streams:
            print("WARNING: this runner reports it cannot stream HEVC, so HEVC through HLS is unverified here.")
        if no_hevc:
            print("WARNING: this runner cannot play HEVC even as a plain MP4, so the HEVC conversion is unverified here.")
    finally:
        if session:
            try:
                call(f"{webdriver}/session/{session}", method="DELETE", timeout=30)
            except (URLError, OSError):
                pass
        driver.terminate()
        engine.terminate()
        try:
            engine.wait(timeout=10)
        except subprocess.TimeoutExpired:
            engine.kill()
        temporary.cleanup()
    for failure in failures:
        print("FAIL", failure)
    print(f"{len(results) - len(failures)}/{len(results)} formats played as expected")
    return 1 if failures or not results else 0


if __name__ == "__main__":
    raise SystemExit(main())
