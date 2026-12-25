// How smoothly this computer draws VizorPlay, measured in the app itself.
//
// For a couple of seconds after a page opens, and after a click, key or scroll, it times the
// gaps between drawn frames. A check "stutters" when several frames come late. Effects are reduced (theme.js: data-effects="reduced") only once many recent checks
// stutter, so a fast computer keeps everything; a Mac with an Apple GPU, or a Windows or Linux computer
// without a dedicated graphics card, gets the live football back only after a long run of smooth checks. Nothing leaves the computer: the record is kept
// by the local engine (performance.json) and shown in the report (Ctrl+Shift+P) for copying.

const LOG_SIZE = 40; // page visits and checks kept
const CHECK_MS = 2500; // length of one check
const CHECKS_PER_VISIT = 6;
const LATE_MS = 50; // at 60 Hz, two or more frames missed
// Late frames in one check that make it a stutter. One long pause (a big table being built) is
// not counted: what effects cost shows up as many late frames, so only that can reduce them.
const STUTTER_LATE = 5;
const RECENT = 12; // reduced once STUTTER_LIMIT of the last RECENT checks stutter
const STUTTER_LIMIT = 5;
const SMOOTH_FOR_BALL = 20; // live football on weak graphics after this many checks...
const BALL_STUTTERS = 1; // ...with at most this many stutters among them

const effects = () => window.vizorEffects;
const blank = () => ({ choice: "auto", slow: false, ball: false, windows: [], log: [] });
const record = () => ({ ...blank(), ...(effects()?.record() || {}) });
const page = () => (location.pathname.split("/").pop() || "index.html").replace(/\.html$/, "") || "index";

let saving = null;
const save = (value) => {
  effects()?.store(value);
  clearTimeout(saving);
  saving = setTimeout(() => {
    fetch("/api/performance", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) })
      .catch(() => {});
  }, 400);
};

let visit = null;
const visitEntry = () => {
  if (visit) return visit;
  const timing = performance.getEntriesByType?.("navigation")?.[0];
  visit = {
    page: page(),
    at: Date.now(),
    ready: Math.round(timing?.domContentLoadedEventEnd || 0),
    loaded: Math.round(timing?.loadEventEnd || 0),
    checks: 0,
    stutters: 0,
    slow_frames: 0,
    worst: 0,
    frame: 0,
    video_frames: 0,
    video_dropped: 0,
    video_mode: "",
  };
  return visit;
};

// A match or clip video that has played during this visit: frames the player showed and dropped
// (cumulative for the element), and whether the engine served the file as it is or as HLS.
export const sampleVideo = (entry, root = document) => {
  for (const video of root.querySelectorAll("video")) {
    const quality = video.getVideoPlaybackQuality?.();
    if (!quality || !quality.totalVideoFrames || video.currentTime <= 0) continue;
    if (quality.totalVideoFrames < entry.video_frames) continue; // another, shorter-played video
    entry.video_frames = quality.totalVideoFrames;
    entry.video_dropped = quality.droppedVideoFrames || 0;
    entry.video_mode = /\/api\/hls\//.test(video.currentSrc || video.src || "") ? "hls" : "direct";
  }
};

export const decide = (value) => {
  const recent = value.windows.slice(-RECENT);
  if (!value.slow && recent.length >= RECENT && recent.filter(Boolean).length >= STUTTER_LIMIT) value.slow = true;
  const run = value.windows.slice(-SMOOTH_FOR_BALL);
  if (!value.slow && run.length >= SMOOTH_FOR_BALL && run.filter(Boolean).length <= BALL_STUTTERS) value.ball = true;
  if (value.slow) value.ball = false;
  return value;
};

const finish = (gaps) => {
  const sorted = [...gaps].sort((a, b) => a - b);
  // Too few frames to judge, or frames held back on purpose (a covered window, Low Power Mode
  // at a steady 30 a second is fine): not a measure of drawing.
  if (gaps.length < 10 || sorted[Math.floor(sorted.length / 2)] > 40) return;
  const late = gaps.filter((gap) => gap > LATE_MS).length;
  const worst = sorted[sorted.length - 1];
  const stutter = late >= STUTTER_LATE;
  const entry = visitEntry();
  entry.checks += 1;
  entry.stutters += stutter ? 1 : 0;
  entry.slow_frames += late;
  entry.worst = Math.max(entry.worst, Math.round(worst));
  entry.frame = Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10;
  sampleVideo(entry);
  const value = record();
  const log = value.log.filter((item) => !(item.page === entry.page && item.at === entry.at));
  value.log = [...log, { ...entry }].slice(-LOG_SIZE);
  value.windows = [...value.windows, stutter ? 1 : 0].slice(-LOG_SIZE);
  save(decide(value));
};

let checking = false;
let checksThisVisit = 0;
const check = () => {
  if (checking || checksThisVisit >= CHECKS_PER_VISIT || document.visibilityState !== "visible") return;
  checking = true;
  checksThisVisit += 1;
  const gaps = [];
  let last = null;
  const end = performance.now() + CHECK_MS;
  const step = (now) => {
    if (document.visibilityState !== "visible") { checking = false; return; } // hidden: not a fair check
    if (last !== null) gaps.push(now - last);
    last = now;
    if (now < end) requestAnimationFrame(step);
    else { checking = false; finish(gaps); }
  };
  requestAnimationFrame(step);
};

let started = false;
export const start = async () => {
  if (started) return;
  started = true;
  await effects()?.ready;
  check();
  let lastInput = 0;
  const onInput = () => {
    const now = performance.now();
    if (now - lastInput < 4000) return;
    lastInput = now;
    check();
  };
  ["pointerdown", "keydown", "wheel"].forEach((type) => addEventListener(type, onInput, { passive: true, capture: true }));
};

// The report

const gpu = () => {
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    const name = gl ? String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : "no WebGL";
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return name;
  } catch {
    return "unknown";
  }
};

// The app version and the system, as the engine reports them (the report still opens without them).
const engineFacts = async () => {
  const [health, system] = await Promise.all(["/api/health", "/api/system"].map((url) =>
    fetch(url, { cache: "no-store" }).then((response) => (response.ok ? response.json() : {})).catch(() => ({}))));
  const codecs = await import("./codecs.js?v=10").then((module) => module.detect()).catch(() => ({}));
  return { version: health.version || "", ...system, codecs };
};

const videoLine = (log) => {
  const played = log.filter((item) => item.video_frames > 0);
  if (!played.length) return "Video: none played in the recorded visits";
  const frames = played.reduce((sum, item) => sum + item.video_frames, 0);
  const dropped = played.reduce((sum, item) => sum + item.video_dropped, 0);
  const modes = [...new Set(played.map((item) => (item.video_mode === "hls" ? "converted as it plays (HLS)" : "played as it is")))];
  return `Video: ${dropped} of ${frames} frames dropped (${(100 * dropped / frames).toFixed(1)}%); ${modes.join(", ")}`;
};

const summary = (facts = {}) => {
  const value = record();
  const stutters = value.windows.filter(Boolean).length;
  const system = facts.system ? `${facts.system} ${facts.release || ""} ${facts.machine || ""}`.trim() : navigator.platform;
  const lines = [
    `VizorPlay ${facts.version || ""} performance report`.replace("  ", " "),
    `Effects: ${effects()?.mode() || "full"} (choice: ${value.choice}; measured slow: ${value.slow ? "yes" : "no"}; live football earned: ${value.ball ? "yes" : "no"})`,
    `Checks: ${value.windows.length}, stuttered: ${stutters}`,
    `System: ${system}`,
    `Player decodes: ${Object.entries(facts.codecs || {}).filter(([, yes]) => yes).map(([name]) => name).join(", ") || "not checked"}`,
    `Browser: ${navigator.userAgent}`,
    videoLine(value.log),
    `Export encoder: ${facts.encoder || "not reported"}`,
    `Cores: ${navigator.hardwareConcurrency || "?"}; memory: ${navigator.deviceMemory ? `${navigator.deviceMemory} GB` : "not reported"}; pixel ratio: ${devicePixelRatio}; screen: ${screen.width}x${screen.height}`,
    `Graphics: ${gpu()}`,
    "",
    "When                 page        ready ms  loaded ms  checks  stutters  late frames  worst ms  frame ms  video dropped/frames",
    ...value.log.slice().reverse().map((item) => [
      new Date(item.at).toISOString().slice(0, 19).replace("T", " ").padEnd(20),
      String(item.page).padEnd(11),
      String(item.ready).padStart(8),
      String(item.loaded).padStart(10),
      String(item.checks).padStart(7),
      String(item.stutters).padStart(9),
      String(item.slow_frames).padStart(12),
      String(item.worst).padStart(9),
      String(item.frame).padStart(9),
      (item.video_frames ? `${item.video_dropped}/${item.video_frames} ${item.video_mode}` : "-").padStart(22),
    ].join(" ")),
  ];
  return lines.join("\n");
};

let dialog = null;
const build = () => {
  dialog = document.createElement("dialog");
  dialog.className = "perf-report";
  dialog.setAttribute("aria-labelledby", "perf-report-title");
  dialog.innerHTML = `
    <form method="dialog">
      <header><h2 id="perf-report-title">Performance</h2><button value="close" aria-label="Close">✕</button></header>
      <p>How smoothly this computer draws VizorPlay. It stays on this computer; copy it into a bug report if the app feels slow.</p>
      <label>Effects
        <select data-perf-choice>
          <option value="auto">Automatic: reduced only if this computer stutters</option>
          <option value="full">Full: frosted glass and the live football</option>
          <option value="reduced">Reduced: plain panels and a still football</option>
        </select>
      </label>
      <textarea readonly rows="14" spellcheck="false" data-perf-summary aria-label="Performance report"></textarea>
      <footer>
        <button type="button" data-perf-clear>Clear record</button>
        <button type="button" data-perf-copy>Copy report</button>
      </footer>
    </form>`;
  const choice = dialog.querySelector("[data-perf-choice]");
  const text = dialog.querySelector("[data-perf-summary]");
  let facts = {};
  const show = () => { choice.value = record().choice; text.value = summary(facts); };
  choice.addEventListener("change", () => { save(decide({ ...record(), choice: choice.value })); show(); });
  dialog.querySelector("[data-perf-clear]").addEventListener("click", () => {
    save({ ...blank(), choice: record().choice });
    visit = null;
    show();
  });
  dialog.querySelector("[data-perf-copy]").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(text.value);
      button.textContent = "Copied";
    } catch {
      text.select();
      button.textContent = "Select all and copy";
    }
    setTimeout(() => { button.textContent = "Copy report"; }, 2000);
  });
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  dialog.show_ = () => { show(); engineFacts().then((found) => { facts = found; show(); }); };
  document.body.appendChild(dialog);
};

export const openReport = async () => {
  await effects()?.ready;
  if (!dialog) build();
  dialog.show_();
  if (!dialog.open) dialog.showModal();
};
