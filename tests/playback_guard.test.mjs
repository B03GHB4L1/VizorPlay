import test from "node:test";
import assert from "node:assert/strict";
import { judge } from "../ui/playback-guard.js";

const start = { frozen: 0, stuck: 0, seeking: 0 };
const run = (samples) => {
  let state = start;
  for (const sample of samples) {
    const result = judge(state, sample);
    state = result.state;
    if (result.stalled) return true;
  }
  return false;
};
const playing = { skip: false, seeking: false, ready: true, pictureDelta: 24, clockDelta: 1 };

test("normal playback never stalls", () => {
  assert.equal(run(Array(60).fill(playing)), false);
});

test("a frozen picture with a moving clock stalls after four seconds", () => {
  const frozen = { ...playing, pictureDelta: 0 };
  assert.equal(run(Array(3).fill(frozen)), false);
  assert.equal(run(Array(4).fill(frozen)), true);
});

test("a clock that does not move stalls after six seconds", () => {
  const stuck = { ...playing, clockDelta: 0 };
  assert.equal(run(Array(5).fill(stuck)), false);
  assert.equal(run(Array(6).fill(stuck)), true);
});

test("a seek that never ends stalls after eight seconds", () => {
  const seeking = { ...playing, seeking: true };
  assert.equal(run(Array(7).fill(seeking)), false);
  assert.equal(run(Array(8).fill(seeking)), true);
});

test("a short pause in pictures resets the count", () => {
  const frozen = { ...playing, pictureDelta: 0 };
  assert.equal(run([frozen, frozen, frozen, playing, frozen, frozen, frozen]), false);
});

test("paused, converted or hidden videos are never judged", () => {
  const skipped = { ...playing, skip: true, pictureDelta: 0, clockDelta: 0, seeking: true };
  assert.equal(run(Array(30).fill(skipped)), false);
});

import { progressText } from "../ui/playback-guard.js";

test("the waiting note says what is happening and reassures when it is slow", () => {
  assert.match(progressText(false, 3000).title, /Loading/);
  assert.match(progressText(true, 2000).title, /ready/);
  assert.match(progressText(true, 20000).title, /Still working/);
  assert.match(progressText(true, 20000).detail, /Nothing is wrong/);
});

test("a converted video is given three times the patience before escalating", () => {
  const waiting = { ...playing, hls: true, pictureDelta: 0 };
  assert.equal(run(Array(11).fill(waiting)), false);
  assert.equal(run(Array(12).fill(waiting)), true);
  const slowSeek = { ...playing, hls: true, seeking: true };
  assert.equal(run(Array(23).fill(slowSeek)), false);
  assert.equal(run(Array(24).fill(slowSeek)), true);
});
