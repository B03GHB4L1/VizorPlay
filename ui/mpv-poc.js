import {
  formatReport,
  landing,
  keyframeGap,
  reportName,
  seekTargets,
  summarize,
} from "./mpv-poc-report.js";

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
const openMsEl = $("open-ms");
const openStagesEl = $("open-stages");
const leanOpen = $("lean-open");
const btnFullTest = $("btn-full-test");
const fullTestStatus = $("full-test-status");
const btnSaveReport = $("btn-save-report");
const btnCopyReport = $("btn-copy-report");
const avsyncNowEl = $("avsync-now");
const avsyncWorstEl = $("avsync-worst");
const dropsEl = $("drops");
const healthTimeEl = $("health-time");
const btnHealthReset = $("btn-health-reset");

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
let fullTestRunning = false;
let currentPath = "";
let lastStatus = null;
let wasOpening = false;
let reportText = "";
// Playback health since the last reset: worst A/V offset and dropped frames while playing.
const health = { started: 0, playedMs: 0, lastTick: 0, worst: 0, dropBase: null, decBase: null };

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
  for (const el of [btnPlay, btnBack30, btnBack5, btnStepBack, btnStepFwd, btnFwd5, btnFwd30, btnStress, btnGrab, scrubber, speedSelect, btnFullTest, btnHealthReset]) {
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

const showMs = (el, ms, fast, mid) => {
  if (ms == null) {
    el.textContent = "—";
    el.className = "big-ms";
    return;
  }
  el.textContent = `${Math.round(ms)} ms`;
  el.className = "big-ms " + (ms <= fast ? "fast" : ms <= mid ? "mid" : "slow");
};
const showSeekMs = (ms) => showMs(lastSeekEl, ms, 300, 600);

const showOpenReport = (r) => {
  if (!r || !Number.isFinite(r.first_frame_ms)) return;
  showMs(openMsEl, r.first_frame_ms, 1000, 2000);
  const part = (label, v) => `${label} ${Number.isFinite(v) ? Math.round(v) + " ms" : "—"}`;
  openStagesEl.textContent = [
    part("file read", r.file_loaded_ms),
    part("video ready", r.video_ready_ms),
    part("audio ready", r.audio_ready_ms),
  ].join(" · ") + (r.lean ? " · lean" : "");
  log(`Opened in ${Math.round(r.first_frame_ms)} ms (${openStagesEl.textContent})`);
  for (const step of r.slow_steps || []) log(`  wait: ${step}`);
};

const resetHealth = () => {
  Object.assign(health, { started: performance.now(), playedMs: 0, lastTick: 0, worst: 0, dropBase: null, decBase: null });
  avsyncWorstEl.textContent = "—";
};

const updateHealth = (s) => {
  const now = performance.now();
  if (health.dropBase == null) {
    health.dropBase = s.frame_drops;
    health.decBase = s.decoder_drops;
  }
  const playing = !s.paused && !s.seeking && !s.opening;
  if (playing && health.lastTick) health.playedMs += now - health.lastTick;
  health.lastTick = playing ? now : 0;
  if (playing && Number.isFinite(s.avsync)) health.worst = Math.max(health.worst, Math.abs(s.avsync));
  avsyncNowEl.textContent = Number.isFinite(s.avsync) ? `${Math.round(s.avsync * 1000)} ms` : "—";
  avsyncWorstEl.textContent = health.playedMs > 0 ? `${Math.round(health.worst * 1000)} ms` : "—";
  dropsEl.textContent = `${s.frame_drops - health.dropBase} (decoder ${s.decoder_drops - health.decBase})`;
  healthTimeEl.textContent = fmtTime(health.playedMs / 1000);
};

const pollStatus = async () => {
  if (!ready) return;
  try {
    const s = await invoke("mpv_status");
    lastStatus = s;
    if (s.opening) {
      openMsEl.textContent = "Opening…";
      openMsEl.className = "big-ms";
    } else if (wasOpening) {
      // Clear the flag first so a failed report shows once instead of leaving "Opening…".
      wasOpening = false;
      try {
        showOpenReport(await invoke("mpv_open_report"));
      } catch (e) {
        openMsEl.textContent = "—";
        openMsEl.className = "big-ms";
        openStagesEl.textContent = `Open timing unavailable: ${e}`;
        log(`Open report error: ${e}`);
      }
    }
    wasOpening = s.opening;
    if (loaded) updateHealth(s);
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
    log(`Opening: ${path}${leanOpen.checked ? " (lean)" : ""}`);
    currentPath = path;
    wasOpening = true;
    await invoke("mpv_load", { path, lean: leanOpen.checked });
    loaded = true;
    emptyHint.hidden = true;
    setTransportEnabled(true);
    resetHealth();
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
  if (!loaded || duration < 5 || stressRunning || fullTestRunning) return;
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for the next timed seek to finish; null after the timeout. */
const waitForSeek = async (before, timeoutMs = 8000) => {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    const st = await invoke("mpv_status");
    if (st.seek_count > before && st.last_seek_ms != null) return st;
    await sleep(10);
  }
  return null;
};

const timedSeek = async (target, exact) => {
  const before = (await invoke("mpv_status")).seek_count;
  await invoke("mpv_seek", { seconds: target, exact });
  const st = await waitForSeek(before);
  return { target, ms: st ? st.last_seek_ms : null, landed: st ? st.time_pos : null };
};

/** Reopen the current file (paused) and wait for its first picture. */
const reopen = async (lean) => {
  wasOpening = true;
  await invoke("mpv_load", { path: currentPath, lean, paused: true });
  const t0 = performance.now();
  while (performance.now() - t0 < 60000) {
    await sleep(50);
    const r = await invoke("mpv_open_report");
    if (!r.opening) return r;
  }
  throw new Error("The file did not open within 60 s");
};

// Play 30 s at 1× from a quarter of the way in and measure what happened.
const playFor30s = async (dur) => {
  const playFrom = await timedSeek(dur * 0.25, true);
  const start = await invoke("mpv_status");
  await invoke("mpv_set_pause", { paused: false });
  const t0 = performance.now();
  let worst = 0;
  let st = start;
  // Every reading where the position went backwards or ran ahead of the clock, to find what
  // moves it (two reports showed it about 1426 s behind where playback started).
  const jumps = [];
  let prev = { at: 0, pos: start.time_pos };
  try {
    while (performance.now() - t0 < 30000) {
      await sleep(250);
      st = await invoke("mpv_status");
      const at = (performance.now() - t0) / 1000;
      if (Number.isFinite(st.avsync)) worst = Math.max(worst, Math.abs(st.avsync));
      const step = st.time_pos - prev.pos;
      if (jumps.length < 8 && (step < -0.05 || step > at - prev.at + 1)) {
        jumps.push({ at, from: prev.pos, to: st.time_pos, seeking: st.seeking, paused: st.paused, seeks: st.seek_count - start.seek_count });
      }
      prev = { at, pos: st.time_pos };
    }
  } finally {
    await invoke("mpv_set_pause", { paused: true });
  }
  return {
    wall: (performance.now() - t0) / 1000,
    target: dur * 0.25,
    landed: playFrom.landed,
    from: start.time_pos,
    to: st.time_pos,
    advanced: st.time_pos - start.time_pos,
    jumps,
    worstAvsync: worst,
    drops: st.frame_drops - start.frame_drops,
    decoderDrops: st.decoder_drops - start.decoder_drops,
  };
};

const runFullTest = async () => {
  if (!loaded || fullTestRunning || stressRunning || !currentPath) return;
  fullTestRunning = true;
  btnFullTest.disabled = true;
  btnStress.disabled = true;
  const say = (msg) => {
    fullTestStatus.textContent = msg;
    log(`Full test: ${msg}`);
  };
  const data = {
    when: new Date().toLocaleString(),
    fileName: currentPath.split(/[\\/]/).pop() || currentPath,
    system: navigator.userAgent,
    errors: [],
  };
  try {
    data.openFirst = await invoke("mpv_open_report");
    // Reopen with the other setting first, so the file ends up open the way the user chose.
    data.reopens = [];
    for (const lean of [!leanOpen.checked, leanOpen.checked]) {
      say(`reopening (lean ${lean ? "on" : "off"})…`);
      data.reopens.push(await reopen(lean));
    }
    resetHealth();
    await invoke("mpv_set_pause", { paused: true });
    data.status = await invoke("mpv_status");
    const dur = data.status.duration;
    if (!(dur > 10)) throw new Error("The file is too short to test");
    const targets = seekTargets(20, dur);

    const kf = [];
    for (const [i, t] of targets.entries()) {
      say(`keyframe seek ${i + 1} / ${targets.length}`);
      kf.push(await timedSeek(t, false));
    }
    data.keyframe = summarize(kf.map((r) => r.ms));
    data.keyframeGap = keyframeGap(kf);

    const ex = [];
    for (const [i, t] of targets.entries()) {
      say(`exact seek ${i + 1} / ${targets.length}`);
      ex.push(await timedSeek(t, true));
    }
    data.exact = summarize(ex.map((r) => r.ms));
    data.exactLanding = landing(ex, data.status.fps);

    say("frame steps…");
    await timedSeek(dur / 2, true);
    const fwd = [];
    for (let i = 0; i < 10; i++) fwd.push((await invoke("mpv_step_timed", { forward: true })).ms);
    // Back steps, each checked to land exactly one frame earlier.
    const fps = data.status.fps || 25;
    data.backStepVariants = {};
    for (const [name, framedrop] of [["standard", true]]) {
      say(`back steps (${name})…`);
      await timedSeek(dur / 2, true);
      const v = { ms: [], frames: [] };
      for (let i = 0; i < 10; i++) {
        const r = await invoke("mpv_step_timed", { forward: false, framedrop });
        v.ms.push(r.ms);
        v.frames.push(r.ms == null ? null : Math.round((r.from - r.to) * fps * 100) / 100);
      }
      data.backStepVariants[name] = v;
    }
    data.stepForward = summarize(fwd, 100);
    data.stepBack = summarize(data.backStepVariants.standard.ms);

    // The same exact seeks and back steps with software decoding, to compare with the hardware
    // decoder (VideoToolbox on the M4 took 555 ms a typical exact seek in a long-GOP MKV).
    if (data.status.hwdec && data.status.hwdec !== "no") {
      say("software decoding…");
      const sw = { hardware: data.status.hwdec };
      try {
        const on = await invoke("mpv_set_software_decoding", { on: true });
        sw.switchMs = on.ms;
        if (on.hwdec !== "no") throw new Error(`mpv kept decoding with ${on.hwdec}`);
        const swExact = [];
        for (const [i, t] of targets.entries()) {
          say(`software exact seek ${i + 1} / ${targets.length}`);
          swExact.push(await timedSeek(t, true));
        }
        sw.exact = summarize(swExact.map((r) => r.ms));
        sw.exactLanding = landing(swExact, data.status.fps);
        say("software back steps…");
        await timedSeek(dur / 2, true);
        const v = { ms: [], frames: [] };
        for (let i = 0; i < 10; i++) {
          const r = await invoke("mpv_step_timed", { forward: false, framedrop: true });
          v.ms.push(r.ms);
          v.frames.push(r.ms == null ? null : Math.round((r.from - r.to) * fps * 100) / 100);
        }
        sw.back = v;
      } catch (e) {
        sw.error = String(e);
      } finally {
        try {
          const off = await invoke("mpv_set_software_decoding", { on: false });
          sw.restoreMs = off.ms;
          sw.restored = off.hwdec;
        } catch (e) {
          sw.error = [sw.error, `switching back: ${e}`].filter(Boolean).join("; ");
        }
      }
      data.software = sw;
    }

    say("playing 30 s…");
    data.playback = await playFor30s(dur);
    // The same 30 s with software decoding: seeking in software was ten times faster on the M4
    // (55 ms against 559 ms with VideoToolbox), so this shows whether playback keeps up too.
    if (data.software && !data.software.error) {
      say("playing 30 s with software decoding…");
      try {
        const on = await invoke("mpv_set_software_decoding", { on: true });
        if (on.hwdec !== "no") throw new Error(`mpv kept decoding with ${on.hwdec}`);
        data.software.playback = await playFor30s(dur);
      } catch (e) {
        data.software.playbackError = String(e);
      } finally {
        try {
          await invoke("mpv_set_software_decoding", { on: false });
        } catch (e) {
          data.software.playbackError = [data.software.playbackError, `switching back: ${e}`].filter(Boolean).join("; ");
        }
      }
    }
    say("done. Save or copy the report.");
  } catch (e) {
    data.errors.push(String(e));
    say(`stopped: ${e}`);
  } finally {
    reportText = formatReport(data);
    log(reportText);
    btnSaveReport.disabled = false;
    btnCopyReport.disabled = false;
    fullTestRunning = false;
    btnFullTest.disabled = false;
    btnStress.disabled = false;
  }
};

btnFullTest.addEventListener("click", runFullTest);
btnHealthReset.addEventListener("click", resetHealth);

btnSaveReport.addEventListener("click", async () => {
  if (!reportText) return;
  try {
    const path = await invoke("mpv_save_report", { name: reportName(new Date()), text: reportText });
    fullTestStatus.textContent = `Saved to ${path}`;
    log(`Report saved: ${path}`);
  } catch (e) {
    log(`Save error: ${e}`);
  }
});

btnCopyReport.addEventListener("click", async () => {
  if (!reportText) return;
  try {
    await navigator.clipboard.writeText(reportText);
    fullTestStatus.textContent = "Report copied.";
  } catch (e) {
    log(`Copy error: ${e}. Use Save Report instead.`);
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
