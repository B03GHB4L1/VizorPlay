"""Time libmpv on video files without the app: opening, seeks, frame steps and playback.

    python tests/mpv_bench.py LIBMPV OUT_DIR VIDEO [VIDEO ...]

Writes OUT_DIR/<video>.json in the shape the PoC's full test builds, so
tests/mpv_bench_report.mjs prints the same report the app saves. The PoC app draws through
the native view; this harness uses mpv's null video output, so the numbers cover reading and
decoding but not drawing.
"""

from __future__ import annotations

import ctypes
import json
import os
import sys
import time
from pathlib import Path

MPV_FORMAT_STRING = 1
MPV_FORMAT_FLAG = 3
MPV_FORMAT_INT64 = 4
MPV_FORMAT_DOUBLE = 5

EV_SHUTDOWN = 1
EV_LOG_MESSAGE = 2
EV_END_FILE = 7
EV_FILE_LOADED = 8
EV_VIDEO_RECONFIG = 17
EV_AUDIO_RECONFIG = 18
EV_SEEK = 20
EV_PLAYBACK_RESTART = 21


def back_step_targets(pos: float, fps: float) -> tuple[float, float, float]:
    """Same as the app (mpv_poc.rs back_step_targets): just past the previous frame, then 1.5
    and 2.5 frames back."""
    fps = fps if fps and fps > 1.0 else 25.0
    return (
        max(0.0, pos - 1.0 / fps + BACK_STEP_SLACK_S),
        max(0.0, pos - 1.5 / fps),
        max(0.0, pos - 2.5 / fps),
    )


BACK_STEP_SLACK_S = 0.003


def back_step_retry_offset(fps: float) -> float:
    """Same as the app: how far back the demuxer starts when a back step did not move."""
    fps = fps if fps and fps > 1.0 else 25.0
    return max(0.25, 6.0 / fps)


def demuxer_offset_for(file_format: str) -> str:
    """Same rule as the app (mpv_poc.rs): MPEG-TS has no index, so demuxer seeks start 3 s early."""
    return "3" if file_format == "mpegts" else "0"

SEEK_TIMEOUT_S = 15.0
OPEN_TIMEOUT_S = 60.0
SLOW_STEP_MS = 100.0

LEAN_OPEN = (("sid", "no", "auto"), ("sub-auto", "no", "exact"), ("audio-file-auto", "no", "no"), ("cover-art-auto", "no", "exact"))
UNUSED_SCRIPTS = ("ytdl", "load-stats-overlay", "load-console", "load-auto-profiles", "load-select", "load-commands", "load-positioning")


class Event(ctypes.Structure):
    _fields_ = [("event_id", ctypes.c_int), ("error", ctypes.c_int), ("reply_userdata", ctypes.c_uint64), ("data", ctypes.c_void_p)]


class LogMessage(ctypes.Structure):
    _fields_ = [("prefix", ctypes.c_char_p), ("level", ctypes.c_char_p), ("text", ctypes.c_char_p), ("log_level", ctypes.c_int)]


def slow_steps(log: list[tuple[float, str]], min_gap_ms: float = SLOW_STEP_MS, limit: int = 8) -> list[str]:
    """The longest pauses between consecutive log lines, longest first (same as mpv_poc.rs)."""
    gaps = []
    for (t0, a), (t1, b) in zip(log, log[1:]):
        gap = t1 - t0
        if gap >= min_gap_ms:
            gaps.append((gap, f'{gap:.0f} ms at {t0:.0f} ms, after "{a}" until "{b}"'))
    gaps.sort(key=lambda g: g[0], reverse=True)
    return [text for _, text in gaps[:limit]]


def seek_targets(count: int, duration: float, seed: int = 20261220) -> list[float]:
    """The same positions as seekTargets() in ui/mpv-poc-report.js."""
    x = seed & 0xFFFFFFFF
    out = []
    for _ in range(count):
        x = (x * 1664525 + 1013904223) & 0xFFFFFFFF
        out.append((0.03 + (x / 2**32) * 0.94) * duration)
    return out


class Mpv:
    def __init__(self, lib_path: str, extra: dict[str, str] | None = None):
        self.lib = ctypes.CDLL(lib_path)
        lib = self.lib
        lib.mpv_create.restype = ctypes.c_void_p
        lib.mpv_initialize.argtypes = [ctypes.c_void_p]
        lib.mpv_set_option_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p]
        lib.mpv_set_property_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p]
        lib.mpv_command.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_char_p)]
        lib.mpv_get_property.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p]
        lib.mpv_get_property_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lib.mpv_get_property_string.restype = ctypes.c_void_p
        lib.mpv_free.argtypes = [ctypes.c_void_p]
        lib.mpv_wait_event.argtypes = [ctypes.c_void_p, ctypes.c_double]
        lib.mpv_wait_event.restype = ctypes.POINTER(Event)
        lib.mpv_request_log_messages.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lib.mpv_terminate_destroy.argtypes = [ctypes.c_void_p]
        self.ctx = lib.mpv_create()
        if not self.ctx:
            raise RuntimeError("mpv_create failed")
        for key, value in (
            ("vo", "null"),
            ("ao", "null"),
            ("hwdec", "auto-copy"),
            ("keep-open", "yes"),
            ("pause", "yes"),
            ("hr-seek", "yes"),
            ("hr-seek-framedrop", "yes"),
            ("video-sync", "audio"),
        ):
            self.option(key, value, required=True)
        self.extra = dict(extra or {})
        for key, value in self.extra.items():
            self.option(key, value, required=True)
        for key in UNUSED_SCRIPTS:
            self.option(key, "no")
        if lib.mpv_initialize(self.ctx) < 0:
            raise RuntimeError("mpv_initialize failed")

    def option(self, key: str, value: str, required: bool = False) -> bool:
        ok = self.lib.mpv_set_option_string(self.ctx, key.encode(), value.encode()) >= 0
        if required and not ok:
            raise RuntimeError(f"mpv option {key}={value} failed")
        return ok

    def set(self, key: str, value: str) -> bool:
        return self.lib.mpv_set_property_string(self.ctx, key.encode(), value.encode()) >= 0

    def command(self, *args: str) -> int:
        arr = (ctypes.c_char_p * (len(args) + 1))(*[a.encode() for a in args], None)
        return self.lib.mpv_command(self.ctx, arr)

    def double(self, key: str) -> float | None:
        v = ctypes.c_double()
        rc = self.lib.mpv_get_property(self.ctx, key.encode(), MPV_FORMAT_DOUBLE, ctypes.byref(v))
        return v.value if rc >= 0 else None

    def int64(self, key: str) -> int:
        v = ctypes.c_int64()
        rc = self.lib.mpv_get_property(self.ctx, key.encode(), MPV_FORMAT_INT64, ctypes.byref(v))
        return v.value if rc >= 0 else 0

    def flag(self, key: str) -> bool:
        v = ctypes.c_int()
        rc = self.lib.mpv_get_property(self.ctx, key.encode(), MPV_FORMAT_FLAG, ctypes.byref(v))
        return rc >= 0 and v.value != 0

    def string(self, key: str) -> str:
        ptr = self.lib.mpv_get_property_string(self.ctx, key.encode())
        if not ptr:
            return ""
        text = ctypes.string_at(ptr).decode("utf-8", "replace")
        self.lib.mpv_free(ptr)
        return text

    def events(self, timeout: float):
        """Yield events until none arrive within timeout."""
        while True:
            ev = self.lib.mpv_wait_event(self.ctx, timeout).contents
            if ev.event_id == 0:
                return
            yield ev

    def drain(self) -> None:
        for _ in self.events(0.0):
            pass

    def wait_restart(self, timeout: float, after_seek: bool = False) -> bool:
        """Wait for a playback restart. With after_seek, only one after mpv reports the seek as
        begun counts, so a late restart left over from an earlier step cannot end it."""
        end = time.perf_counter() + timeout
        began = not after_seek
        while time.perf_counter() < end:
            for ev in self.events(0.05):
                if ev.event_id == EV_SEEK:
                    began = True
                elif ev.event_id == EV_PLAYBACK_RESTART and began:
                    return True
                if ev.event_id == EV_END_FILE and ev.error < 0:
                    return False
        return False

    def open(self, path: str, lean: bool) -> dict:
        errors = [f"{k}={lean_v if lean else dflt}" for k, lean_v, dflt in LEAN_OPEN if not self.set(k, lean_v if lean else dflt)]
        self.drain()
        self.lib.mpv_request_log_messages(self.ctx, b"v")
        log: list[tuple[float, str]] = []
        stages: dict[str, float] = {}
        t0 = time.perf_counter()
        elapsed = lambda: (time.perf_counter() - t0) * 1000.0  # noqa: E731
        self.command("loadfile", path, "replace")
        first = None
        while first is None and time.perf_counter() - t0 < OPEN_TIMEOUT_S:
            for ev in self.events(0.05):
                ms = elapsed()
                if ev.event_id == EV_LOG_MESSAGE and ev.data:
                    m = ctypes.cast(ev.data, ctypes.POINTER(LogMessage)).contents
                    log.append((ms, f"[{(m.prefix or b'').decode()}] {(m.text or b'').decode('utf-8', 'replace').rstrip()}"))
                elif ev.event_id == EV_FILE_LOADED:
                    if "hr-seek-demuxer-offset" not in self.extra:
                        self.set("hr-seek-demuxer-offset", demuxer_offset_for(self.string("file-format")))
                    stages["file_loaded_ms"] = ms
                    log.append((ms, "(file loaded)"))
                elif ev.event_id == EV_VIDEO_RECONFIG and "video_ready_ms" not in stages:
                    stages["video_ready_ms"] = ms
                    log.append((ms, "(video ready)"))
                elif ev.event_id == EV_AUDIO_RECONFIG and "audio_ready_ms" not in stages:
                    stages["audio_ready_ms"] = ms
                    log.append((ms, "(audio ready)"))
                elif ev.event_id == EV_PLAYBACK_RESTART:
                    first = ms
                    log.append((ms, "(first picture shown)"))
                    break
                elif ev.event_id == EV_END_FILE and ev.error < 0:
                    raise RuntimeError(f"mpv could not open {path} (error {ev.error})")
        self.lib.mpv_request_log_messages(self.ctx, b"no")
        if first is None:
            raise RuntimeError(f"{path} did not open within {OPEN_TIMEOUT_S:.0f} s")
        return {
            "path": path,
            "lean": lean,
            "opening": False,
            "file_loaded_ms": stages.get("file_loaded_ms"),
            "video_ready_ms": stages.get("video_ready_ms"),
            "audio_ready_ms": stages.get("audio_ready_ms"),
            "first_frame_ms": first,
            "slow_steps": slow_steps(log),
            "log_lines": len(log),
            "option_errors": errors,
        }

    def seek(self, target: float, exact: bool) -> dict:
        self.drain()
        t0 = time.perf_counter()
        self.command("seek", f"{target:.3f}", "absolute+exact" if exact else "absolute+keyframes")
        ok = self.wait_restart(SEEK_TIMEOUT_S, after_seek=True)
        ms = (time.perf_counter() - t0) * 1000.0 if ok else None
        return {"target": target, "ms": ms, "landed": self.double("time-pos")}

    def step(self, forward: bool, mpv_back_step: bool = False) -> float | None:
        """Step one frame and return the time it took. Back steps do what the app does
        (mpv_poc.rs back_step): exact seeks to back_step_targets, from further back when
        stepping from a keyframe. mpv_back_step uses mpv's own frame-back-step instead."""
        before = self.double("time-pos") or 0.0
        t0 = time.perf_counter()
        if forward or mpv_back_step:
            self.command("frame-step" if forward else "frame-back-step")
            return (time.perf_counter() - t0) * 1000.0 if self.wait_moved(t0, before) else None
        fps = self.double("container-fps") or self.double("estimated-vf-fps") or 25.0
        near, mid, far = (f"{t:.6f}" for t in back_step_targets(before, fps))
        at_keyframe = self.string("video-frame-info/picture-type") == "I"

        def moved() -> bool:
            return abs((self.double("time-pos") or before) - before) > 1e-6

        def exact(target: str, early: bool) -> bool:
            old = self.double("hr-seek-demuxer-offset") or 0.0
            if early:
                self.set("hr-seek-demuxer-offset", f"{max(old, back_step_retry_offset(fps)):.3f}")
            self.command("seek", target, "absolute+exact")
            ok = self.wait_restart(SEEK_TIMEOUT_S, after_seek=True)
            if early:
                self.set("hr-seek-demuxer-offset", f"{old:.3f}")
            return ok

        # The same order as the app (mpv_poc.rs back_step).
        if not at_keyframe:
            if not exact(near, False):
                return None
        if at_keyframe or not moved():
            for target in (mid, far):
                if not exact(target, True):
                    return None
                if moved():
                    break
        if not moved():
            self.command("frame-back-step")
            if not self.wait_restart(SEEK_TIMEOUT_S, after_seek=True) or not moved():
                return None
        return (time.perf_counter() - t0) * 1000.0

    def wait_moved(self, t0: float, before: float) -> bool:
        while time.perf_counter() - t0 < 5.0:
            self.drain()
            now = self.double("time-pos")
            if now is not None and abs(now - before) > 1e-6 and not self.flag("seeking"):
                return True
            time.sleep(0.002)
        return False

    def status(self, lib_path: str) -> dict:
        return {
            "dll": lib_path,
            "duration": self.double("duration") or 0.0,
            "time_pos": self.double("time-pos") or 0.0,
            "width": self.int64("width"),
            "height": self.int64("height"),
            "video_codec": self.string("video-codec"),
            "audio_codec": self.string("audio-codec"),
            "hwdec": self.string("hwdec-current"),
            "file_format": self.string("file-format"),
            "pixel_format": self.string("video-params/pixelformat"),
            "fps": self.double("container-fps") or 0.0,
            "file_size": self.int64("file-size"),
            "frame_drops": self.int64("frame-drop-count"),
            "decoder_drops": self.int64("decoder-frame-drop-count"),
            "interlaced": self.flag("video-frame-info/interlaced"),
            "deinterlace_active": self.flag("deinterlace-active"),
            "demuxer_offset": self.double("hr-seek-demuxer-offset") or 0.0,
        }

    def close(self) -> None:
        self.lib.mpv_terminate_destroy(self.ctx)


# Ways to step back one frame: "standard" is the app's (exact seeks just before the current frame, with the
# app's MPEG-TS demuxer offset); "frame-back-step" is mpv's own command, kept for comparison.
BACK_STEP_VARIANTS = {
    "standard": {},
    "frame-back-step": {},
}


def back_step_variant(lib_path: str, video: str, name: str, steps: int = 12) -> dict:
    """Time `steps` one-frame back steps from the middle of the file and check each lands one
    frame earlier."""
    mpv = Mpv(lib_path, BACK_STEP_VARIANTS[name])
    out: dict = {"ms": [], "frames": [], "error": None}
    try:
        mpv.open(video, lean=True)
        fps = mpv.double("container-fps") or 25.0
        mid = (mpv.double("duration") or 0.0) / 2
        mpv.seek(mid, exact=True)
        for _ in range(steps):
            before = mpv.double("time-pos")
            ms = mpv.step(forward=False, mpv_back_step=(name == "frame-back-step"))
            after = mpv.double("time-pos")
            out["ms"].append(ms)
            out["frames"].append(round((before - after) * fps, 2) if before is not None and after is not None else None)
    except Exception as exc:
        out["error"] = str(exc)
    finally:
        mpv.close()
    return out


def bench(lib_path: str, video: str, play_seconds: float = 15.0) -> dict:
    mpv = Mpv(lib_path)
    data: dict = {"when": time.strftime("%Y-%m-%d %H:%M:%S"), "fileName": os.path.basename(video), "system": sys.platform, "errors": []}
    try:
        data["openFirst"] = mpv.open(video, lean=True)
        data["reopens"] = [mpv.open(video, lean=False), mpv.open(video, lean=True)]
        data["status"] = mpv.status(lib_path)
        duration = data["status"]["duration"]
        if duration <= 10:
            raise RuntimeError("file too short")
        targets = seek_targets(20, duration)
        data["kf"] = [mpv.seek(t, exact=False) for t in targets]
        data["ex"] = [mpv.seek(t, exact=True) for t in targets]
        mpv.seek(duration / 2, exact=True)
        data["fwd"] = [mpv.step(True) for _ in range(10)]
        data["back"] = [mpv.step(False) for _ in range(10)]
        mpv.seek(duration * 0.25, exact=True)
        start = mpv.status(lib_path)
        mpv.set("pause", "no")
        t0 = time.perf_counter()
        worst = 0.0
        while time.perf_counter() - t0 < play_seconds:
            mpv.drain()
            time.sleep(0.25)
            av = mpv.double("avsync")
            if av is not None:
                worst = max(worst, abs(av))
        mpv.set("pause", "yes")
        end = mpv.status(lib_path)
        data["playback"] = {
            "wall": time.perf_counter() - t0,
            "advanced": end["time_pos"] - start["time_pos"],
            "worstAvsync": worst,
            "drops": end["frame_drops"] - start["frame_drops"],
            "decoderDrops": end["decoder_drops"] - start["decoder_drops"],
        }
    except Exception as exc:  # report what was measured so far
        data["errors"].append(str(exc))
    finally:
        mpv.close()
    data["backStepVariants"] = {name: back_step_variant(lib_path, video, name) for name in BACK_STEP_VARIANTS}
    return data


def main(argv: list[str]) -> int:
    if len(argv) < 4:
        print(__doc__)
        return 2
    lib_path, out_dir, videos = argv[1], Path(argv[2]), argv[3:]
    out_dir.mkdir(parents=True, exist_ok=True)
    failed = 0
    for video in videos:
        print(f"Benchmarking {video}", flush=True)
        data = bench(lib_path, video)
        (out_dir / f"{Path(video).name}.json").write_text(json.dumps(data, indent=1), encoding="utf-8")
        if data["errors"]:
            failed += 1
            print(f"  errors: {data['errors']}", flush=True)
    return 1 if failed == len(videos) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
