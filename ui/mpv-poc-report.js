// Pure helpers for the libmpv PoC full test: seek targets, statistics and the text report.
// Kept free of Tauri calls so they can be unit-tested in Node.

export const SEEK_TARGET_MS = 300;

/** Fixed pseudo-random positions (3% to 97% of the file), the same on every run and machine. */
export const seekTargets = (count, duration, seed = 20261220) => {
  let x = seed >>> 0;
  const out = [];
  for (let i = 0; i < count; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out.push((0.03 + (x / 2 ** 32) * 0.94) * duration);
  }
  return out;
};

/** Nearest-rank percentile of numbers (p from 0 to 100). */
export const percentile = (values, p) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank];
};

/** Summary of timings in ms; null entries are timeouts. */
export const summarize = (timings, targetMs = SEEK_TARGET_MS) => {
  const done = timings.filter(Number.isFinite);
  return {
    count: timings.length,
    done: done.length,
    first: Number.isFinite(timings[0]) ? timings[0] : null,
    min: done.length ? Math.min(...done) : null,
    median: percentile(done, 50),
    p90: percentile(done, 90),
    max: done.length ? Math.max(...done) : null,
    underTarget: done.filter((t) => t <= targetMs).length,
  };
};

const ms = (v) => (Number.isFinite(v) ? `${Math.round(v)} ms` : "—");
const sec = (v) => (Number.isFinite(v) ? `${v.toFixed(1)} s` : "—");
// A position in the file as h:mm:ss.s (or m:ss.s), to compare with the player's clock.
export const clock = (v) => {
  if (!Number.isFinite(v)) return "—";
  const sign = v < 0 ? "-" : "";
  const t = Math.abs(v);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = (t % 60).toFixed(1).padStart(4, "0");
  return h ? `${sign}${h}:${String(m).padStart(2, "0")}:${s}` : `${sign}${m}:${s}`;
};

const fmtDuration = (s) => {
  if (!Number.isFinite(s) || s <= 0) return "—";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = Math.round(s % 60);
  return h ? `${h} h ${m} min` : `${m} min ${r} s`;
};

const summaryLine = (label, s, targetMs = SEEK_TARGET_MS) =>
  `  ${label.padEnd(9)} median ${ms(s.median)} · p90 ${ms(s.p90)} · max ${ms(s.max)} · min ${ms(s.min)}` +
  ` · ${s.underTarget}/${s.count} within ${targetMs} ms` +
  (s.done < s.count ? ` · ${s.count - s.done} TIMED OUT` : "");

export const openLine = (label, r) => {
  if (!r) return `  ${label}: not measured`;
  const stages = [
    `file read ${ms(r.file_loaded_ms)}`,
    `video ready ${ms(r.video_ready_ms)}`,
    `audio ready ${ms(r.audio_ready_ms)}`,
  ].join(" · ");
  return `  ${label.padEnd(24)} ${ms(r.first_frame_ms).padStart(8)}  (lean ${r.lean ? "on" : "off"}; ${stages})`;
};

/** Seek results against the 0.3 s goal: the typical seek and the slowest one. */
/**
 * Where exact seeks landed against their targets. An exact seek should show the frame at the
 * target, so it lands at most one frame duration away (plus a little rounding).
 */
export const landing = (seeks, fps) => {
  const frame = 1 / (fps > 0 ? fps : 25);
  const offs = seeks.filter((r) => r.ms != null && r.landed != null).map((r) => r.landed - r.target);
  if (!offs.length) return null;
  return {
    count: offs.length,
    within: offs.filter((o) => Math.abs(o) <= frame + 0.002).length,
    furthestMs: Math.max(...offs.map((o) => Math.abs(o))) * 1000,
  };
};

export const verdict = (exact, land) => {
  if (!exact || !exact.done) return "NO RESULT: no exact seek finished.";
  if (exact.done < exact.count) return `FAIL: ${exact.count - exact.done} exact seeks did not finish.`;
  if (land && land.within < land.count) {
    return `FAIL: ${land.count - land.within} of ${land.count} exact seeks landed more than one frame off (furthest ${ms(land.furthestMs)}).`;
  }
  if (exact.median > SEEK_TARGET_MS) return `FAIL: the typical exact seek takes ${ms(exact.median)} (goal ${SEEK_TARGET_MS} ms).`;
  if (exact.max > 2 * SEEK_TARGET_MS) {
    return `PARTLY: typical exact seek ${ms(exact.median)}, but the slowest takes ${ms(exact.max)}.`;
  }
  return `PASS: typical exact seek ${ms(exact.median)}, slowest ${ms(exact.max)}.`;
};

/**
 * One back-step option: its speed, and whether each step really moved one frame back.
 * `frames` holds how many frames each step moved back (1 is right).
 */
export const backStepLine = (name, v) => {
  if (!v) return `  ${name}: not measured`;
  const s = summarize(v.ms || [], SEEK_TARGET_MS);
  const moved = (v.frames || []).filter(Number.isFinite);
  const wrong = moved.filter((f) => Math.abs(f - 1) > 0.5).length;
  const accuracy = moved.length
    ? wrong
      ? `${wrong}/${moved.length} steps NOT one frame (moved ${moved.join(", ")})`
      : `all ${moved.length} steps one frame`
    : "no steps landed";
  const sw = Number.isFinite(v.switch_ms) ? ` · switching to reverse ${ms(v.switch_ms)}` : "";
  const err = v.error ? ` · ERROR ${v.error}` : "";
  return `  ${name.padEnd(13)} median ${ms(s.median)} · max ${ms(s.max)} · ${accuracy}${sw}${err}`;
};

/**
 * The software-decoding pass: the same exact seeks and back steps as above with hardware
 * decoding off, and how long switching took each way.
 */
export const softwareLines = (sw, hardwareExact) => {
  if (!sw) return [];
  const lines = [`Software decoding (same seeks and steps, ${sw.hardware} off)`];
  if (sw.exact) {
    const hw = hardwareExact ? ` (hardware: median ${ms(hardwareExact.median)})` : "";
    lines.push(summaryLine("Exact", sw.exact) + hw);
  }
  if (sw.exactLanding) {
    const l = sw.exactLanding;
    lines.push(`  Exact landing: ${l.within}/${l.count} within one frame of the target · furthest ${ms(l.furthestMs)} off`);
  }
  if (sw.back) lines.push(backStepLine("Back", sw.back));
  const back = sw.restored == null ? "" : `, back to ${sw.restored === "no" ? "software (hardware did not resume)" : sw.restored} ${ms(sw.restoreMs)}`;
  if (Number.isFinite(sw.switchMs)) lines.push(`  Switching: to software ${ms(sw.switchMs)}${back}`);
  if (sw.error) lines.push(`  ERROR ${sw.error}`);
  return lines;
};

/** One 30 s playback check: how far it got, A/V offset, dropped frames and any jump. */
export const playbackLines = (title, p) => {
  const lines = [`${title} (${sec(p.wall)} at 1×)`];
  lines.push(`  Position moved ${sec(p.advanced)} · worst A/V offset ${ms(p.worstAvsync * 1000)}`);
  if (Number.isFinite(p.from) && Number.isFinite(p.target) && Math.abs(p.from - p.target) > 1) {
    const seek = Number.isFinite(p.landed) ? `the seek reported ${clock(p.landed)}` : "the seek did not report back";
    lines.push(`  Started at ${clock(p.from)}, not ${clock(p.target)} (${seek})`);
  }
  for (const j of p.jumps ?? []) {
    const how = [j.seeking ? "seeking" : "", j.paused ? "paused" : "", j.seeks ? `${j.seeks} seek(s) since the start` : ""].filter(Boolean).join(", ");
    lines.push(`  Jumped ${clock(j.from)} → ${clock(j.to)} at ${sec(j.at)}${how ? ` (${how})` : ""}`);
  }
  lines.push(`  Dropped frames: ${p.drops} shown, ${p.decoderDrops} by the decoder`);
  return lines;
};

/** The plain-text report the user saves or copies. */
export const formatReport = (d) => {
  const st = d.status || {};
  const lines = [];
  lines.push(`VizorPlay libmpv full test · ${d.when}`);
  lines.push(`File:     ${d.fileName}`);
  lines.push(
    `          ${st.file_format || "?"} · ${fmtDuration(st.duration)} · ` +
      `${st.file_size ? (st.file_size / 1024 ** 3).toFixed(2) + " GB" : "size ?"}`,
  );
  lines.push(
    `Video:    ${(st.video_codec || "?").trim()} · ${st.width}×${st.height} · ${st.pixel_format || "?"} · ` +
      `${st.fps ? st.fps.toFixed(2) + " fps" : "fps ?"} · decoding ${st.hwdec ? "hardware (" + st.hwdec + ")" : "software"}`,
  );
  if (st.interlaced || st.deinterlace_active) {
    lines.push(`Fields:   interlaced${st.deinterlace_active ? ", deinterlacing on" : ", deinterlacing off"}`);
  }
  if (st.demuxer_offset > 0) {
    lines.push(`Seeking:  demuxer seeks start ${st.demuxer_offset} s early (no index in this container)`);
  }
  lines.push(`Audio:    ${(st.audio_codec || "none").trim()}`);
  lines.push(`libmpv:   ${st.dll || "?"}`);
  lines.push(`System:   ${d.system || "?"}`);
  lines.push("");
  lines.push(`Result:   ${verdict(d.exact, d.exactLanding)}`);
  lines.push("");
  lines.push("Opening (loadfile until the first picture)");
  const opens = [["First open this session", d.openFirst]];
  for (const r of d.reopens || []) opens.push([`Reopen, lean ${r.lean ? "on" : "off"}`, r]);
  for (const [label, r] of opens) {
    lines.push(openLine(label, r));
    const slow = r?.slow_steps || [];
    if (slow.length) lines.push("    Longest waits:");
    for (const s of slow) lines.push(`      ${s}`);
  }
  for (const r of [d.openFirst, ...(d.reopens || [])]) {
    for (const e of r?.option_errors || []) lines.push(`  Option not applied: ${e}`);
  }
  lines.push("");
  lines.push(`Seeking (${d.keyframe?.count ?? 0} jumps each, paused, same positions on every run)`);
  if (d.keyframe) lines.push(summaryLine("Keyframe", d.keyframe));
  if (d.exact) lines.push(summaryLine("Exact", d.exact));
  if (d.exactLanding) {
    const l = d.exactLanding;
    lines.push(`  Exact landing: ${l.within}/${l.count} within one frame of the target · furthest ${ms(l.furthestMs)} off`);
  }
  if (d.exact) lines.push(`  First exact seek after opening: ${ms(d.exact.first)}`);
  if (d.keyframeGap) {
    lines.push(
      `  Keyframe spacing (estimated from where keyframe seeks land): about ${sec(d.keyframeGap.avg)}, ` +
        `longest jump to a keyframe ${sec(d.keyframeGap.max)}`,
    );
  }
  lines.push("");
  lines.push("Frame steps (from the middle of the file)");
  if (d.stepForward) lines.push(summaryLine("Forward", d.stepForward, 100));
  if (d.stepBack) lines.push(summaryLine("Back", d.stepBack, SEEK_TARGET_MS));
  const variants = Object.entries(d.backStepVariants || {});
  if (variants.length) {
    lines.push("");
    lines.push("Back-step options (one frame back, from the middle of the file)");
    for (const [name, v] of variants) lines.push(backStepLine(name, v));
  }
  lines.push("");
  if (d.software) {
    lines.push(...softwareLines(d.software, d.exact));
    lines.push("");
  }
  if (d.playback) lines.push(...playbackLines("Playback", d.playback));
  if (d.software?.playback) lines.push("", ...playbackLines("Playback with software decoding", d.software.playback));
  if (d.software?.playbackError) lines.push("", `Playback with software decoding: ERROR ${d.software.playbackError}`);
  if (d.errors?.length) {
    lines.push("");
    lines.push("Errors");
    for (const e of d.errors) lines.push(`  ${e}`);
  }
  return lines.join("\n") + "\n";
};

/**
 * Estimate keyframe spacing from how far keyframe seeks landed from their targets. A random
 * target sits on average halfway between keyframes, so the spacing is about twice the mean.
 */
export const keyframeGap = (pairs) => {
  const gaps = pairs.filter((p) => Number.isFinite(p.target) && Number.isFinite(p.landed)).map((p) => Math.abs(p.target - p.landed));
  if (!gaps.length) return null;
  return { avg: (gaps.reduce((a, b) => a + b, 0) / gaps.length) * 2, max: Math.max(...gaps) };
};

/** A safe report file name such as VizorPlay-mpv-test-20261220-141500.txt. */
export const reportName = (date) => {
  const p = (n) => String(n).padStart(2, "0");
  return (
    `VizorPlay-mpv-test-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-` +
    `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}.txt`
  );
};
