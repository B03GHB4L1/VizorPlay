import assert from "node:assert/strict";
import { test } from "node:test";

const { seekTargets, percentile, summarize, verdict, keyframeGap, formatReport, reportName, openLine, landing } = await import(
  "../ui/mpv-poc-report.js"
);

test("seek positions are the same on every run and stay inside the file", () => {
  const a = seekTargets(20, 7200);
  assert.deepEqual(a, seekTargets(20, 7200));
  assert.equal(a.length, 20);
  for (const t of a) assert.ok(t >= 0.03 * 7200 && t <= 0.97 * 7200, String(t));
  assert.ok(new Set(a.map(Math.round)).size > 15, "positions are spread out");
});

test("timeouts count against the result, not as fast seeks", () => {
  const s = summarize([240, null, 120, 500, 80]);
  assert.equal(s.count, 5);
  assert.equal(s.done, 4);
  assert.equal(s.first, 240);
  assert.equal(s.min, 80);
  assert.equal(s.max, 500);
  assert.equal(s.median, 120);
  assert.equal(s.underTarget, 3);
  assert.equal(percentile([], 50), null);
  assert.match(verdict(s), /FAIL: 1 exact seeks did not finish/);
});

test("the verdict separates a fast typical seek from a slow worst case", () => {
  assert.match(verdict(summarize([200, 220, 250, 260])), /^PASS/);
  assert.match(verdict(summarize([200, 220, 250, 900])), /^PARTLY/);
  assert.match(verdict(summarize([400, 420, 450, 460])), /^FAIL/);
  assert.match(verdict(summarize([])), /^NO RESULT/);
});

test("keyframe spacing is estimated from where keyframe seeks land", () => {
  const g = keyframeGap([
    { target: 105, landed: 100 },
    { target: 212, landed: 210 },
    { target: 318, landed: 310 },
    { target: 400, landed: null },
  ]);
  assert.equal(g.max, 8);
  assert.ok(Math.abs(g.avg - 10) < 1e-9);
  assert.equal(keyframeGap([]), null);
});

test("opening and seeking appear separately in the report", () => {
  const open = {
    lean: true,
    file_loaded_ms: 120,
    video_ready_ms: 300,
    audio_ready_ms: 310,
    first_frame_ms: 3488,
    slow_steps: ['2900 ms at 310 ms, after "[cplayer] x" until "(first picture shown)"'],
    option_errors: [],
  };
  const text = formatReport({
    when: "today",
    fileName: "match.mkv",
    status: { file_format: "mkv", duration: 7327, file_size: 6 * 1024 ** 3, video_codec: "h264", width: 1280, height: 536, hwdec: "videotoolbox", fps: 24 },
    openFirst: open,
    reopens: [{ ...open, lean: false, first_frame_ms: 400 }],
    keyframe: summarize([50, 60, 70]),
    exact: summarize([243, 250, 445]),
    keyframeGap: { avg: 4, max: 3.9 },
    stepForward: summarize([20, 30], 100),
    stepBack: summarize([150, 200]),
    playback: { wall: 30, advanced: 29.9, worstAvsync: 0.012, drops: 0, decoderDrops: 0 },
    errors: [],
  });
  assert.match(text, /First open this session\s+3488 ms/);
  assert.match(text, /Reopen, lean off\s+400 ms/);
  assert.match(text, /First open this session\s+3488 ms.*\n    Longest waits:\n      2900 ms/);
  assert.match(text, /Exact\s+median 250 ms/);
  assert.match(text, /First exact seek after opening: 243 ms/);
  assert.match(text, /hardware \(videotoolbox\)/);
  assert.match(text, /6\.00 GB/);
  assert.match(text, /worst A\/V offset 12 ms/);
  assert.match(text, /Result:\s+PASS/);
  assert.match(openLine("x", null), /not measured/);
});

test("report names are safe file names", () => {
  const name = reportName(new Date(2026, 11, 20, 14, 5, 9));
  assert.equal(name, "VizorPlay-mpv-test-20261220-140509.txt");
  assert.match(name, /^[A-Za-z0-9._-]+\.txt$/);
});

test("back-step options report speed and whether each step moved exactly one frame", async () => {
  const { backStepLine } = await import("../ui/mpv-poc-report.js");
  assert.match(backStepLine("software", { ms: [40, 50, 60], frames: [1, 1, 1] }), /median 50 ms · max 60 ms · all 3 steps one frame/);
  assert.match(backStepLine("reverse", { ms: [5, 6], frames: [1, 2], switch_ms: 900 }), /1\/2 steps NOT one frame \(moved 1, 2\) · switching to reverse 900 ms/);
  assert.match(backStepLine("x", { ms: [], frames: [], error: "boom" }), /no steps landed · ERROR boom/);
  const text = formatReport({ when: "t", fileName: "f", backStepVariants: { standard: { ms: [500], frames: [1] } } });
  assert.match(text, /Back-step options[^\n]*\n  standard\s+median 500 ms/);
});

test("an exact seek that lands more than one frame off fails, however fast it was", () => {
  // At 25 fps a frame lasts 40 ms. Seeks on a TS without the demuxer offset landed up to 1.85 s late.
  const seeks = [
    { target: 100, ms: 20, landed: 100.03 },
    { target: 200, ms: 22, landed: 201.849 },
    { target: 300, ms: null, landed: 290 },
  ];
  const l = landing(seeks, 25);
  assert.deepEqual([l.count, l.within, Math.round(l.furthestMs)], [2, 1, 1849]);
  const fast = summarize([20, 22]);
  assert.match(verdict(fast, l), /^FAIL: 1 of 2 exact seeks landed more than one frame off/);
  assert.match(verdict(fast, landing(seeks.slice(0, 1), 25)), /^PASS/);
  assert.match(verdict(fast, null), /^PASS/);
});

test("playback that starts in the wrong place or jumps says where, so the cause can be found", async () => {
  const { clock } = await import("../ui/mpv-poc-report.js");
  assert.equal(clock(1440.04), "24:00.0");
  assert.equal(clock(5760), "1:36:00.0");
  assert.equal(clock(-3.25), "-0:03.3");
  const base = { wall: 30.2, worstAvsync: 0, drops: 0, decoderDrops: 0 };
  const ok = formatReport({ when: "t", fileName: "f", playback: { ...base, target: 1440, landed: 1440, from: 1440, to: 1470.2, advanced: 30.2, jumps: [] } });
  assert.doesNotMatch(ok, /Started at|Jumped/);
  const bad = formatReport({
    when: "t",
    fileName: "f",
    playback: {
      ...base,
      target: 1440,
      landed: 2879.8,
      from: 2879.8,
      to: 1453.4,
      advanced: -1426.4,
      jumps: [{ at: 16.5, from: 2879.8, to: 1440.1, seeking: false, paused: false, seeks: 1 }],
    },
  });
  assert.match(bad, /Position moved -1426\.4 s/);
  assert.match(bad, /Started at 47:59\.8, not 24:00\.0 \(the seek reported 47:59\.8\)/);
  assert.match(bad, /Jumped 47:59\.8 → 24:00\.1 at 16\.5 s \(1 seek\(s\) since the start\)/);
});

test("the software-decoding pass is reported next to the hardware result", async () => {
  const { softwareLines } = await import("../ui/mpv-poc-report.js");
  const sw = {
    hardware: "videotoolbox",
    switchMs: 42,
    exact: summarize([210, 230, 250]),
    exactLanding: { count: 3, within: 3, furthestMs: 14 },
    back: { ms: [400, 410], frames: [1, 1] },
    restoreMs: 38,
    restored: "videotoolbox",
  };
  const text = formatReport({ when: "t", fileName: "f", exact: summarize([555, 600, 500]), software: sw });
  assert.match(text, /Software decoding \(same seeks and steps, videotoolbox off\)/);
  assert.match(text, /  Exact\s+median 230 ms[^\n]*\(hardware: median 555 ms\)/);
  assert.match(text, /  Back\s+median 400 ms · max 410 ms · all 2 steps one frame/);
  assert.match(text, /Switching: to software 42 ms, back to videotoolbox 38 ms/);
  const stuck = softwareLines({ hardware: "videotoolbox", switchMs: 3000, error: "mpv kept decoding with videotoolbox", restored: "no", restoreMs: 5 });
  assert.ok(stuck.some((l) => /back to software \(hardware did not resume\)/.test(l)), stuck.join("\n"));
  assert.ok(stuck.some((l) => /ERROR mpv kept decoding/.test(l)));
  assert.equal(formatReport({ when: "t", fileName: "f" }).includes("Software decoding"), false);
});

test("the software playback check is reported after the hardware one", () => {
  const p = (drops) => ({ wall: 30.1, advanced: 30.1, worstAvsync: 0.02, drops, decoderDrops: 0, jumps: [] });
  const text = formatReport({ when: "t", fileName: "f", playback: p(0), software: { hardware: "videotoolbox", playback: p(37) } });
  assert.match(text, /\nPlayback \(30\.1 s at 1×\)\n  Position moved 30\.1 s[^\n]*\n  Dropped frames: 0 shown/);
  assert.match(text, /\n\nPlayback with software decoding \(30\.1 s at 1×\)\n  Position moved 30\.1 s[^\n]*\n  Dropped frames: 37 shown/);
  assert.match(
    formatReport({ when: "t", fileName: "f", software: { hardware: "videotoolbox", playbackError: "mpv kept decoding with videotoolbox" } }),
    /Playback with software decoding: ERROR mpv kept decoding/,
  );
});
