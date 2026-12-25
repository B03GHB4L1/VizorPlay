import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const { detect, missingAdvice } = await import("../ui/codecs.js");

test("the player's answers become a yes/no report for every codec the engine knows", () => {
  const player = { canPlayType: (type) => (/avc1|mp4a|mpegurl/.test(type) ? "probably" : "") };
  const support = detect(player);
  assert.equal(support.h264, true);
  assert.equal(support.aac, true);
  assert.equal(support.hls, true);
  assert.equal(support.hevc, false);
  assert.equal(support.ac3, false);
  // ui/codecs.js and app/playback.py name the same codecs, and "native" (the app's own player, ui/player.js)
  const engine = readFileSync(new URL("../app/playback.py", import.meta.url), "utf8");
  const keys = engine.match(/SUPPORT_KEYS = \(([^)]*)\)/)[1].match(/"([a-z0-9]+)"/g).map((key) => key.slice(1, -1));
  assert.deepEqual([...Object.keys(support), "native"].sort(), keys.sort());
});

test("without H.264 or AAC every page says what to install for that system", () => {
  assert.equal(missingAdvice({ h264: true, aac: true }, "windows"), "");
  assert.match(missingAdvice({ h264: false, aac: true }, "windows"), /Media Feature Pack/);
  assert.match(missingAdvice({ h264: true, aac: false }, "linux"), /gstreamer1\.0-libav/);
  assert.match(missingAdvice({ h264: false, aac: false }, "linux"), /H\.264 video or AAC sound/);
  assert.match(missingAdvice({ h264: false, aac: true }, "mac"), /Update macOS/);
});
