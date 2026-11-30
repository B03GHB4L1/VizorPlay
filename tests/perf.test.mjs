import assert from "node:assert/strict";
import { test } from "node:test";

const { decide } = await import("../ui/perf.js");
const record = (windows, extra = {}) => ({ choice: "auto", slow: false, ball: false, windows, log: [], ...extra });

test("effects are reduced only after many recent checks stutter", () => {
  assert.equal(decide(record([1, 1, 1, 1, 1])).slow, false, "too few checks to judge");
  assert.equal(decide(record([...Array(8).fill(0), 1, 1, 1, 1])).slow, false, "4 of 12 stutter");
  assert.equal(decide(record([...Array(7).fill(0), 1, 1, 1, 1, 1])).slow, true, "5 of 12 stutter");
  assert.equal(decide(record([...Array(30).fill(1), ...Array(12).fill(0)])).slow, false, "old stutters are forgotten");
});

test("once reduced, smooth checks do not bring effects back on their own", () => {
  const value = decide(record(Array(40).fill(0), { slow: true, ball: true }));
  assert.equal(value.slow, true);
  assert.equal(value.ball, false);
});

test("the live football on Apple GPUs needs a long smooth run and then stays", () => {
  assert.equal(decide(record(Array(19).fill(0))).ball, false);
  assert.equal(decide(record([...Array(18).fill(0), 1, 1])).ball, false, "two stutters in the run");
  assert.equal(decide(record([...Array(19).fill(0), 1])).ball, true);
  assert.equal(decide(record([1, 1, 0, 0], { ball: true })).ball, true, "kept unless measured slow");
});

test("a fixed choice is kept", () => {
  assert.equal(decide(record(Array(12).fill(1), { choice: "full" })).choice, "full");
});

const { sampleVideo } = await import("../ui/perf.js");
const player = (src, total, dropped, time = 5) => ({
  currentSrc: src, currentTime: time, getVideoPlaybackQuality: () => ({ totalVideoFrames: total, droppedVideoFrames: dropped }),
});
const page = (...videos) => ({ querySelectorAll: () => videos });
const entry = () => ({ video_frames: 0, video_dropped: 0, video_mode: "" });

test("video playback is recorded with dropped frames and how it was served", () => {
  const direct = entry();
  sampleVideo(direct, page(player("http://x/api/media/abc", 900, 7)));
  assert.deepEqual(direct, { video_frames: 900, video_dropped: 7, video_mode: "direct" });
  const hls = entry();
  sampleVideo(hls, page(player("http://x/api/hls/0123/index.m3u8", 1200, 30)));
  assert.equal(hls.video_mode, "hls");
});

test("a video that has not played, or has no quality report, is ignored", () => {
  const none = entry();
  sampleVideo(none, page(player("a", 0, 0), player("b", 100, 1, 0), { currentTime: 3 }));
  assert.deepEqual(none, entry());
});
