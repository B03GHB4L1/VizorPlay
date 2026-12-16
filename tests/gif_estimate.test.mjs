// GIF export in Filter: presets, the size and time estimate, and when it warns, asks or refuses.
import test from "node:test";
import assert from "node:assert/strict";
import {
  GIF_MAX_SECONDS, GIF_PRESETS, formatBytes, formatSeconds, gifEstimate, gifPlan, gifSettings,
} from "../ui/gif-estimate.js";

test("a preset gives its settings; custom is kept within range and even", () => {
  assert.deepEqual(gifSettings({ quality: "high" }), GIF_PRESETS.high);
  assert.deepEqual(gifSettings({ quality: "custom", width: 641, fps: 99, colors: 4 }), { width: 640, fps: 25, colors: 16 });
  assert.deepEqual(gifSettings({ quality: "custom", width: "", fps: "x", colors: null }).width, 480);
});

test("the estimate matches the engine's numbers for match footage", () => {
  // 10 s at 480 px, 12 fps, 128 colours measured about 3 MB and 2.3 s to make.
  const standard = gifEstimate(10, GIF_PRESETS.standard);
  assert.ok(Math.abs(standard.bytes / 1e6 - 3.1) < 0.6, String(standard.bytes));
  assert.ok(standard.makeSeconds > 1.5 && standard.makeSeconds < 3.5, String(standard.makeSeconds));
  assert.ok(gifEstimate(10, GIF_PRESETS.small).bytes < standard.bytes);
  assert.ok(gifEstimate(10, GIF_PRESETS.high).bytes > standard.bytes);
});

test("a short GIF has no warnings", () => {
  const plan = gifPlan([8], GIF_PRESETS.standard);
  assert.equal(plan.level, "ok");
  assert.deepEqual(plan.warnings, []);
});

test("long, large and slow GIFs warn, then ask, then are refused", () => {
  assert.equal(gifPlan([40], GIF_PRESETS.small).level, "warn");
  assert.match(gifPlan([40], GIF_PRESETS.small).warnings[0], /long/);
  const veryLong = gifPlan([90], GIF_PRESETS.standard);
  assert.equal(veryLong.level, "heavy");
  assert.ok(veryLong.warnings.some((text) => /MB for one GIF/.test(text)));
  assert.equal(gifPlan([GIF_MAX_SECONDS + 1], GIF_PRESETS.small).level, "blocked");
  // Many short GIFs: each is fine, but together they are slow to make.
  const many = gifPlan(Array(40).fill(20), GIF_PRESETS.high);
  assert.ok(many.warnings.some((text) => /could take/.test(text)));
  assert.equal(many.count, 40);
});

test("sizes and times read plainly", () => {
  assert.equal(formatBytes(500 * 1024), "500 KB");
  assert.equal(formatBytes(3.25 * 1024 * 1024), "3.3 MB");
  assert.equal(formatBytes(42 * 1024 * 1024), "42 MB");
  assert.equal(formatSeconds(0.2), "1 s");
  assert.equal(formatSeconds(125), "2 min 5 s");
  assert.equal(formatSeconds(120), "2 min");
});

test("the most serious warning comes first", () => {
  // 39 s is only "long", but 1280 px at 25 fps makes it far too large: that leads.
  const plan = gifPlan([39], { width: 1280, fps: 25, colors: 256 });
  assert.equal(plan.level, "heavy");
  assert.match(plan.warnings[0], /MB for one GIF/);
  assert.match(plan.warnings.at(-1), /long|could take/);
});
