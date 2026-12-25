// Splitting, adding and duplicating clips on the Filter timeline (ui/timeline.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_CLIP, appendClips, duplicateClip, exportWindows, nextClipId, normaliseClips, sameMoment, splitClip, trimClip } from "../ui/timeline.js";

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

test("found clips go after the timeline's own, keeping its edits, with new ids", () => {
  const timeline = [trimClip(normaliseClips([{ id: 5, start: 30, end: 40 }])[0], "end", 45), ...normaliseClips([{ id: 2, start: 0, end: 8 }])];
  const { clips, added, repeats } = appendClips(timeline, [{ id: 1, start: 30, end: 40 }, { id: 2, start: 60, end: 70 }]);
  assert.deepEqual(clips.slice(0, 2), timeline); // order and the trim kept
  assert.deepEqual(added.map((clip) => clip.id), [6, 7]); // never an id already in use
  assert.deepEqual(clips.map((clip) => [clip.start, clip.end]), [[30, 45], [0, 8], [30, 40], [60, 70]]);
  assert.equal(repeats, 1); // the 30-40 moment was already there (trimmed), and is added again
  assert.deepEqual(exportWindows(clips).map((window) => window.number), [1, 2, 3, 4]);
});

test("a moment is the same only in the same match and period", () => {
  const [a] = normaliseClips([{ start: 10, end: 20, period: 1, match_id: "m1" }]);
  assert.ok(sameMoment(a, { ...a, id: 9, end: 25 })); // a trim does not make it another moment
  assert.ok(!sameMoment(a, { ...a, period: 2 }));
  assert.ok(!sameMoment(a, { ...a, match_id: "m2" }));
  assert.ok(!sameMoment(a, { ...a, source_start: 11 }));
});

test("adding nothing changes nothing", () => {
  const timeline = normaliseClips([{ start: 0, end: 5 }]);
  const { clips, added, repeats } = appendClips(timeline, []);
  assert.deepEqual([clips, added.length, repeats], [timeline, 0, 0]);
});

test("a duplicate is a copy with a new id, right after the clip, and exports twice", () => {
  const timeline = normaliseClips([{ id: 1, start: 0, end: 5, label: "A" }, { id: 4, start: 9, end: 12, label: "B" }]);
  const { clips, copy } = duplicateClip(timeline, 0);
  assert.equal(copy.id, 5);
  assert.deepEqual(clips.map((clip) => clip.label), ["A", "A", "B"]);
  assert.deepEqual({ ...clips[1], id: 1 }, timeline[0]);
  assert.deepEqual(exportWindows(clips).map((window) => [window.number, window.start]), [[1, 0], [2, 0], [3, 9]]);
  assert.equal(duplicateClip(timeline, 7), null);
});
