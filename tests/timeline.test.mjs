// Splitting a clip on the Filter timeline (ui/timeline.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_CLIP, exportWindows, nextClipId, normaliseClips, splitClip, trimClip } from "../ui/timeline.js";

const [clip] = normaliseClips([{ id: 3, start: 10, end: 20, period: 2, label: "Saka - Pass", match_id: "m1", match_title: "A v B" }]);

test("a split makes two clips that meet at the playhead and keep the clip's details", () => {
  const [first, second] = splitClip(clip, 14.26, 9);
  assert.deepEqual([first.start, first.end, second.start, second.end], [10, 14.3, 14.3, 20]);
  assert.deepEqual([first.id, second.id], [3, 9]);
  for (const half of [first, second]) {
    assert.equal(half.label, "Saka - Pass");
    assert.equal(half.period, 2);
    assert.equal(half.match_id, "m1");
  }
});

test("each half resets to its own span, so a reset never overlaps the other half", () => {
  const extended = trimClip(clip, "end", 30); // the clip was lengthened past the engine's window first
  const [first, second] = splitClip(extended, 25, 4);
  assert.deepEqual([first.source_start, first.source_end], [10, 25]);
  assert.deepEqual([second.source_start, second.source_end], [25, 30]);
});

test("both halves must be at least the shortest clip long", () => {
  assert.equal(splitClip(clip, 10 + MIN_CLIP - 0.1, 4), null);
  assert.equal(splitClip(clip, 20 - MIN_CLIP + 0.1, 4), null);
  assert.equal(splitClip(clip, 9, 4), null); // before the clip
  assert.equal(splitClip(clip, Number.NaN, 4), null);
  assert.ok(splitClip(clip, 10 + MIN_CLIP, 4));
  assert.ok(splitClip(clip, 20 - MIN_CLIP, 4));
});

test("the new half gets an unused id, and the export numbers the halves in timeline order", () => {
  const clips = normaliseClips([{ id: 2, start: 0, end: 5 }, { id: 7, start: 10, end: 20 }]);
  const halves = splitClip(clips[1], 15, nextClipId(clips));
  assert.equal(halves[1].id, 8);
  const timeline = [clips[0], ...halves];
  assert.deepEqual(exportWindows(timeline).map((window) => [window.number, window.start, window.end]),
    [[1, 0, 5], [2, 10, 15], [3, 15, 20]]);
  assert.deepEqual(normaliseClips(timeline).map((item) => item.id), [2, 7, 8]); // saved and reopened unchanged
});
