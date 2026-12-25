// GIF export in Filter: the quality presets and a rough size and time for each GIF, with warnings when a GIF
// will be large or slow to make. The numbers come from GIFs of broadcast match footage; app/gif_export.py
// holds the same ones and the engine's own limit (MAX_SECONDS).

export const GIF_PRESETS = {
  small: { width: 360, fps: 10, colors: 64 },
  standard: { width: 480, fps: 12, colors: 128 },
  high: { width: 720, fps: 15, colors: 256 },
};
export const GIF_MAX_SECONDS = 180;
export const GIF_LONG_SECONDS = 30;
export const GIF_LARGE_BYTES = 25 * 1024 * 1024;
export const GIF_SLOW_SECONDS = 60;

const clamp = (value, low, high, fallback) => {
  const number = value === "" || value === null || value === undefined ? NaN : Math.round(Number(value));
  return Number.isFinite(number) ? Math.min(high, Math.max(low, number)) : fallback;
};

// The width, frame rate and colours a choice of quality stands for.
export const gifSettings = ({ quality = "standard", width, fps, colors } = {}) =>
  GIF_PRESETS[quality] || {
    width: clamp(width, 160, 1280, 480) & ~1,
    fps: clamp(fps, 5, 25, 12),
    colors: clamp(colors, 16, 256, 128),
  };

// One GIF of `seconds` of match footage (16:9): about how many bytes, and about how long to make.
export const gifEstimate = (seconds, settings, aspect = 16 / 9) => {
  const height = Math.max(2, Math.round(settings.width / aspect));
  const pixelsPerSecond = settings.width * height * settings.fps;
  const bytesPerPixel = 0.175 + (Math.log2(Math.max(2, settings.colors)) - 6) * 0.025;
  return { bytes: seconds * pixelsPerSecond * bytesPerPixel, makeSeconds: seconds * (0.124 + pixelsPerSecond * 0.063e-6) };
};

// What exporting `lengths` (seconds of each GIF that will be made) costs, and what to warn about.
// level: "ok", "warn" (worth knowing) or "heavy" (asked before exporting) or "blocked" (the engine refuses it).
export const gifPlan = (lengths, settings) => {
  const each = lengths.map((seconds) => ({ seconds, ...gifEstimate(seconds, settings) }));
  const total = {
    bytes: each.reduce((sum, item) => sum + item.bytes, 0),
    makeSeconds: each.reduce((sum, item) => sum + item.makeSeconds, 0),
  };
  const longest = Math.max(0, ...lengths);
  const largest = Math.max(0, ...each.map((item) => item.bytes));
  const order = ["ok", "warn", "heavy", "blocked"];
  const found = [];
  const warn = (level, text) => found.push({ level, text });
  if (longest > GIF_MAX_SECONDS) {
    warn("blocked", `A GIF can be at most ${GIF_MAX_SECONDS / 60} minutes; this one would be ${formatSeconds(longest)}. Export it as MP4, or as separate files.`);
  } else if (longest > GIF_LONG_SECONDS * 2) {
    warn("heavy", `A ${formatSeconds(longest)} GIF is very long. GIFs suit short moments; MP4 is far smaller for this.`);
  } else if (longest > GIF_LONG_SECONDS) {
    warn("warn", `A ${formatSeconds(longest)} GIF is long; shorter GIFs load and share more easily.`);
  }
  if (largest > GIF_LARGE_BYTES) {
    warn(largest > GIF_LARGE_BYTES * 3 ? "heavy" : "warn",
      `About ${formatBytes(largest)} for one GIF, which some apps and sites will not accept. A smaller quality or shorter clips help.`);
  }
  if (total.makeSeconds > GIF_SLOW_SECONDS) {
    warn(total.makeSeconds > GIF_SLOW_SECONDS * 5 ? "heavy" : "warn",
      `Making the GIFs could take ${formatSeconds(total.makeSeconds)} or more, on top of cutting, and keeps the processor busy.`);
  }
  // Most serious first: the one-line summary shows the first.
  found.sort((a, b) => order.indexOf(b.level) - order.indexOf(a.level));
  const level = found[0]?.level || "ok";
  const warnings = found.map((item) => item.text);
  return { level, warnings, total, largest, longest, count: lengths.length };
};

export const formatBytes = (bytes) => {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
};

export const formatSeconds = (seconds) => {
  const whole = Math.max(1, Math.round(seconds));
  if (whole < 60) return `${whole} s`;
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
};
