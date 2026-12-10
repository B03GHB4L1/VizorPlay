const invoke = window.__TAURI__.core.invoke;

const $ = (id) => document.getElementById(id);
const hole = $("video-hole");
const emptyHint = $("empty-hint");
const overlaySvg = $("overlay-svg");
const middle = $("middle");
const fileLabel = $("file-label");
const codecPill = $("codec-pill");
const scrubber = $("scrubber");
const curTimeEl = $("cur-time");
const durTimeEl = $("dur-time");
const lastSeekEl = $("last-seek-ms");
const seekCountEl = $("seek-count");
const stressResult = $("stress-result");
const grabMsEl = $("grab-ms");
const framePreview = $("frame-preview");
const logEl = $("log");

const btnOpen = $("btn-open");
const btnPlay = $("btn-play");
const btnBack30 = $("btn-back30");
const btnBack5 = $("btn-back5");
const btnStepBack = $("btn-step-back");
const btnStepFwd = $("btn-step-fwd");
const btnFwd5 = $("btn-fwd5");
const btnFwd30 = $("btn-fwd30");
const btnStress = $("btn-stress");
const btnGrab = $("btn-grab");
const btnOverlay = $("btn-overlay");
const btnSidebar = $("btn-sidebar");
const btnFullscreen = $("btn-fullscreen");
const speedSelect = $("speed-select");
const exactSeek = $("exact-seek");

let ready = false;
let loaded = false;
let paused = true;
let duration = 0;
let currentTime = 0;
let dragging = false;
let stressRunning = false;

const log = (msg) => {
  const ts = new Date().toLocaleTimeString([], { hour12: false });
  logEl.textContent = `[${ts}] ${msg}\n` + logEl.textContent;
};

const fmtTime = (sec) => {
  if (!Number.isFinite(sec) || sec < 0) return "00:00.0";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = (sec % 60).toFixed(1).padStart(4, "0");
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${s}`
    : `${String(m).padStart(2, "0")}:${s}`;
};

const setTransportEnabled = (on) => {
  for (const el of [btnPlay, btnBack30, btnBack5, btnStepBack, btnStepFwd, btnFwd5, btnFwd30, btnStress, btnGrab, scrubber, speedSelect]) {
    el.disabled = !on;
  }
};

const syncBounds = () => {
  if (!ready) return;
  const r = hole.getBoundingClientRect();
  invoke("mpv_set_bounds", {
    x: r.left,
    y: r.top,
    width: r.width,
    height: r.height,
    dpr: window.devicePixelRatio || 1,
  }).catch(() => {});
};

const ro = new ResizeObserver(syncBounds);
ro.observe(hole);
window.addEventListener("resize", syncBounds);
window.addEventListener("scroll", syncBounds, true);

const showSeekMs = (ms) => {
  if (ms == null) {
    lastSeekEl.textContent = "—";
    lastSeekEl.className = "big-ms";
    return;
  }
  lastSeekEl.textContent = `${Math.round(ms)} ms`;
  lastSeekEl.className = "big-ms " + (ms <= 300 ? "fast" : ms <= 600 ? "mid" : "slow");
};

const pollStatus = async () => {
  if (!ready) return;
  try {
    const s = await invoke("mpv_status");
    duration = s.duration || 0;
    currentTime = s.time_pos || 0;
    paused = s.paused;
    if (!dragging && duration > 0) {
      scrubber.max = String(duration);
      scrubber.value = String(currentTime);
    }
    curTimeEl.textContent = fmtTime(currentTime);
    durTimeEl.textContent = fmtTime(duration);
    btnPlay.textContent = paused ? "Play" : "Pause";
    seekCountEl.textContent = String(s.seek_count || 0);
    if (s.last_seek_ms != null) showSeekMs(s.last_seek_ms);
    if (s.video_codec) {
      const dims = s.width && s.height ? `${s.width}×${s.height}` : "";
      const hw = s.hwdec ? `hw:${s.hwdec}` : "sw";
      codecPill.textContent = `${s.video_codec.toUpperCase()} / ${(s.audio_codec || "no audio").toUpperCase()} · ${dims} · ${hw}`;
      codecPill.className = "pill ok";
    }
  } catch (e) {
    log(`Status error: ${e}`);
  }
};

const init = async () => {
  try {
    const dll = await invoke("mpv_init");
    ready = true;
    codecPill.textContent = "libmpv ready";
    codecPill.className = "pill ok";
    log(`Loaded libmpv: ${dll}`);
    syncBounds();
    setInterval(pollStatus, 100);
  } catch (e) {
    codecPill.textContent = "libmpv failed";
    codecPill.className = "pill err";
    log(`Init error: ${e}`);
  }
};

btnOpen.addEventListener("click", async () => {
  try {
    const path = await invoke("mpv_pick_file");
    if (!path) return;
    const name = path.split(/[\\/]/).pop() || path;
    fileLabel.textContent = name;
    log(`Opening: ${path}`);
    await invoke("mpv_load", { path });
    loaded = true;
    emptyHint.hidden = true;
    setTransportEnabled(true);
    syncBounds();
  } catch (e) {
    log(`Open error: ${e}`);
  }
});

const seekTo = async (sec) => {
  if (!loaded) return;
  const clamped = Math.max(0, Math.min(duration || sec, sec));
  try {
    await invoke("mpv_seek", { seconds: clamped, exact: exactSeek.checked });
  } catch (e) {
    log(`Seek error: ${e}`);
  }
};

btnPlay.addEventListener("click", () => invoke("mpv_set_pause", { paused: !paused }).catch((e) => log(String(e))));
btnBack30.addEventListener("click", () => seekTo(currentTime - 30));
btnBack5.addEventListener("click", () => seekTo(currentTime - 5));
btnFwd5.addEventListener("click", () => seekTo(currentTime + 5));
btnFwd30.addEventListener("click", () => seekTo(currentTime + 30));
btnStepBack.addEventListener("click", () => invoke("mpv_step", { forward: false }).catch((e) => log(String(e))));
btnStepFwd.addEventListener("click", () => invoke("mpv_step", { forward: true }).catch((e) => log(String(e))));
speedSelect.addEventListener("change", () => invoke("mpv_set_speed", { speed: Number(speedSelect.value) }).catch((e) => log(String(e))));

scrubber.addEventListener("pointerdown", () => { dragging = true; });
scrubber.addEventListener("input", () => {
  curTimeEl.textContent = fmtTime(Number(scrubber.value));
});
scrubber.addEventListener("change", async () => {
  dragging = false;
  await seekTo(Number(scrubber.value));
});

let overlayOn = false;
btnOverlay.addEventListener("click", async () => {
  overlayOn = !overlayOn;
  btnOverlay.classList.toggle("active", overlayOn);
  try {
    const info = await invoke("mpv_set_overlay_visible", { visible: overlayOn });
    syncBounds();
    log(`Annotate overlay ${overlayOn ? "ON" : "OFF"}: ${info}`);
  } catch (e) {
    log(`Overlay error: ${e}`);
  }
});

btnSidebar.addEventListener("click", () => {
  const hidden = middle.classList.toggle("sidebar-hidden");
  btnSidebar.textContent = hidden ? "Show Panel" : "Hide Panel";
  requestAnimationFrame(syncBounds);
});

btnFullscreen.addEventListener("click", async () => {
  try {
    const isFull = await invoke("window_fullscreen", { full: null });
    await invoke("window_fullscreen", { full: !isFull });
    setTimeout(syncBounds, 60);
  } catch (e) {
    log(`Fullscreen error: ${e}`);
  }
});

btnGrab.addEventListener("click", async () => {
  try {
    const res = await invoke("mpv_grab_frame");
    framePreview.src = res.data_url;
    framePreview.hidden = false;
    grabMsEl.textContent = `${Math.round(res.elapsed_ms)} ms (${Math.round(res.bytes / 1024)} KB)`;
    log(`Grabbed frame in ${res.elapsed_ms.toFixed(1)} ms (${Math.round(res.bytes / 1024)} KB)`);
  } catch (e) {
    log(`Grab error: ${e}`);
  }
});

btnStress.addEventListener("click", async () => {
  if (!loaded || duration < 5 || stressRunning) return;
  stressRunning = true;
  btnStress.disabled = true;
  const times = [];
  const jumps = 20;
  log(`Starting ${jumps}-jump random seek benchmark (${exactSeek.checked ? "exact" : "keyframe"})…`);
  stressResult.textContent = `Running 0 / ${jumps}…`;
  try {
    for (let i = 0; i < jumps; i++) {
      const target = (0.03 + Math.random() * 0.94) * duration;
      const before = (await invoke("mpv_status")).seek_count;
      const t0 = performance.now();
      await invoke("mpv_seek", { seconds: target, exact: exactSeek.checked });
      let elapsed = null;
      while (performance.now() - t0 < 5000) {
        const st = await invoke("mpv_status");
        if (st.seek_count > before && st.last_seek_ms != null) {
          elapsed = st.last_seek_ms;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      if (elapsed != null) times.push(elapsed);
      stressResult.textContent = `Running ${i + 1} / ${jumps}…`;
      await new Promise((r) => setTimeout(r, 80));
    }
    times.sort((a, b) => a - b);
    const min = Math.round(times[0] || 0);
    const med = Math.round(times[Math.floor(times.length / 2)] || 0);
    const max = Math.round(times[times.length - 1] || 0);
    const summary = `${times.length}/${jumps} seeks · min ${min} ms · median ${med} ms · max ${max} ms`;
    stressResult.textContent = summary;
    log(`Benchmark done: ${summary}`);
  } catch (e) {
    log(`Stress test error: ${e}`);
  } finally {
    stressRunning = false;
    btnStress.disabled = false;
  }
});

const handleShortcut = (code, key) => {
  if (!loaded) return false;
  if (code === "Space") { btnPlay.click(); return true; }
  if (code === "ArrowLeft") { seekTo(currentTime - 5); return true; }
  if (code === "ArrowRight") { seekTo(currentTime + 5); return true; }
  if (key === ",") { btnStepBack.click(); return true; }
  if (key === ".") { btnStepFwd.click(); return true; }
  return false;
};

// Keep Space / arrows from re-triggering focused buttons or scrolling the page.
window.addEventListener("keydown", (e) => {
  const tag = (e.target?.tagName || "").toUpperCase();
  if (tag === "INPUT" && e.target.type !== "range" && e.target.type !== "checkbox") return;
  if (tag === "TEXTAREA") return;
  if (handleShortcut(e.code, e.key)) {
    e.preventDefault();
    if (document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
  }
}, true);

window.__TAURI__?.event?.listen("poc-key", (event) => {
  const { code, key } = event.payload || {};
  handleShortcut(code, key);
});

init();
