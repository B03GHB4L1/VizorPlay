import test from "node:test";
import assert from "node:assert/strict";
import { reelClips, reelSeconds } from "../ui/analysis/reel-spans.js";

const row = (pick, part, at) => ({ pick, part, at });

test("moments whose clips overlap play once, as one clip", () => {
  // The same 65'34" moment listed twice, plus one at 4'14".
  const clips = reelClips([row("a", "0-2", 3934), row("b", "0-1", 254), row("c", "0-2", 3934)], 8, 14);
  assert.deepEqual(clips.map((clip) => clip.picks), [["b"], ["a", "c"]]);
  assert.equal(reelSeconds(clips), 44);
});

test("a chain of near moments joins into one clip from first start to last end", () => {
  const clips = reelClips([row("a", "0-1", 100), row("b", "0-1", 115), row("c", "0-1", 130)], 8, 14);
  assert.equal(clips.length, 1);
  assert.deepEqual([clips[0].start, clips[0].end], [92, 144]);
});

test("moments far apart, or in another half or match, stay separate", () => {
  assert.equal(reelClips([row("a", "0-1", 100), row("b", "0-1", 123)], 8, 14).length, 2);
  assert.equal(reelClips([row("a", "0-1", 100), row("b", "0-2", 100)], 8, 14).length, 2);
  assert.equal(reelClips([row("a", "0-1", 100), row("b", "1-1", 100)], 8, 14).length, 2);
});

test("clips never start before the video", () => {
  const [clip] = reelClips([row("a", "0-1", 3)], 8, 14);
  assert.deepEqual([clip.start, clip.end], [0, 17]);
  assert.deepEqual(reelClips([], 8, 14), []);
});

test("moments without a clock each stay their own clip", () => {
  const clips = reelClips([{ pick: "a" }, { pick: "b", at: null }, row("c", "0-1", 100)], 8, 14);
  assert.equal(clips.length, 3);
  assert.equal(reelSeconds(clips), 66);
});
