// Customising the Filter timeline (ui/timeline.js): order, where added clips go, sorting, repeats,
// changing many clips at once, a clip's own name and effects, and clip lists saved as CSV.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  adjustClips, appendClips, clipName, clipsToCsv, exportWindows, labelParts, moveClip, normaliseClips,
  parseClipCsv, playedDuration, repeatIds, sortClips, totalDuration, trimClip, withEffects,
} from "../ui/timeline.js";

const clips = normaliseClips([
  { id: 1, start: 300, end: 310, period: 2, label: "Rice - Goal @ 52:10 (P2)" },
  { id: 2, start: 100, end: 110, period: 1, label: "Saka - Pass @ 12:00 (P1)" },
  { id: 3, start: 50, end: 60, period: 1, label: "Odegaard - Shot @ 3:20 (P1) + Saka - Pass @ 3:24 (P1)" },
  { id: 4, start: 200, end: 210, period: 2, label: "Corner taken" },
]);
const ids = (list) => list.map((clip) => clip.id);

test("a clip moves to any place, and the rest keep their order", () => {
  assert.deepEqual(ids(moveClip(clips, 0, 3)), [2, 3, 4, 1]);
  assert.deepEqual(ids(moveClip(clips, 3, 0)), [4, 1, 2, 3]);
  assert.deepEqual(ids(moveClip(clips, 1, 2)), [1, 3, 2, 4]);
  assert.equal(moveClip(clips, 1, 1), clips);
  assert.equal(moveClip(clips, 9, 0), clips);
  assert.deepEqual(ids(moveClip(clips, 0, 99)), [2, 3, 4, 1]); // past the end: last
});

test("added clips go at the end or after the clip in the player", () => {
  const found = [{ start: 400, end: 410, period: 2, label: "New" }];
  assert.deepEqual(ids(appendClips(clips, found).clips), [1, 2, 3, 4, 5]);
  const afterSecond = appendClips(clips, found, 2);
  assert.deepEqual(ids(afterSecond.clips), [1, 2, 5, 3, 4]);
  assert.equal(afterSecond.at, 2);
  assert.deepEqual(ids(appendClips(clips, found, 99).clips), [1, 2, 3, 4, 5]);
});

test("labels give the first event's player and action", () => {
  assert.deepEqual(labelParts("Rice - Goal @ 52:10 (P2)"), { player: "Rice", action: "Goal" });
  assert.deepEqual(labelParts("Odegaard - Shot @ 3:20 (P1) + Saka - Pass @ 3:24 (P1)"), { player: "Odegaard", action: "Shot" });
  assert.deepEqual(labelParts("Goal @ 1:00 (P1)"), { player: "", action: "Goal" });
  assert.deepEqual(labelParts("Corner taken"), { player: "", action: "Corner taken" });
});

test("sorting by match time, player or action", () => {
  assert.deepEqual(ids(sortClips(clips, "match")), [3, 2, 4, 1]);
  assert.deepEqual(ids(sortClips(clips, "player")), [3, 1, 2, 4]); // no player last
  assert.deepEqual(ids(sortClips(clips, "action")), [4, 1, 2, 3]);
  const twoMatches = normaliseClips([
    { id: 1, start: 50, end: 60, period: 1, match_id: "b" },
    { id: 2, start: 10, end: 20, period: 1, match_id: "a" },
    { id: 3, start: 5, end: 15, period: 1, match_id: "b" },
  ]);
  assert.deepEqual(ids(sortClips(twoMatches, "match")), [3, 1, 2]); // each match where it first appears
});

test("repeats are later copies of the same cut, or the same moment added again untrimmed", () => {
  const again = appendClips(clips, [{ start: 100, end: 110, period: 1, label: "Saka - Pass @ 12:00 (P1)" }]).clips;
  assert.deepEqual([...repeatIds(again)], [5]);
  const trimmedCopy = [...clips, { ...trimClip(clips[1], "end", 115), id: 9 }];
  assert.deepEqual([...repeatIds(trimmedCopy)], []); // a deliberate second look is kept
  const otherPeriod = [...clips, { ...clips[1], id: 9, period: 2 }];
  assert.deepEqual([...repeatIds(otherPeriod)], []);
  const triple = [clips[0], { ...clips[0], id: 7 }, { ...clips[0], id: 8 }];
  assert.deepEqual([...repeatIds(triple)], [7, 8]);
});

test("ticked clips widen together, inside the footage and the length rules", () => {
  const { clips: wider, changed } = adjustClips(clips, new Set([1, 3]), 2, 1);
  assert.equal(changed, 2);
  assert.deepEqual([wider[0].start, wider[0].end, wider[2].start, wider[2].end], [298, 311, 48, 61]);
  assert.deepEqual(wider[1], clips[1]); // not ticked
  const nearStart = normaliseClips([{ id: 1, start: 1, end: 5, period: 1 }]);
  assert.equal(adjustClips(nearStart, new Set([1]), 5, 0).clips[0].start, 0);
  const capped = adjustClips(nearStart, new Set([1]), 0, 10, () => 8).clips[0];
  assert.equal(capped.end, 8);
  const shorter = adjustClips(nearStart, new Set([1]), -10, 0).clips[0];
  assert.equal(shorter.end - shorter.start, 1); // never shorter than a second
  assert.equal(adjustClips(clips, new Set(), 2, 2).changed, 0);
});

test("a clip's name, caption, speed and freeze are kept only when valid", () => {
  const named = withEffects(clips[0], { title: "  Rice's\nwinner  ", show_title: true, speed: 0.5, freeze_at: 305, freeze_hold: 2 });
  assert.equal(clipName(named), "Rice's winner");
  assert.deepEqual([named.show_title, named.speed, named.freeze_at, named.freeze_hold], [true, 0.5, 305, 2]);
  const cleared = withEffects(named, { title: "", show_title: false, speed: 1, freeze_at: null });
  assert.equal(clipName(cleared), clips[0].label);
  for (const key of ["title", "show_title", "speed", "freeze_at", "freeze_hold"]) assert.ok(!(key in cleared), key);
  assert.ok(!("speed" in withEffects(clips[0], { speed: 0.3 })));
  assert.ok(!("freeze_at" in withEffects(clips[0], { freeze_at: 305, freeze_hold: 20 })));
  assert.deepEqual(normaliseClips([named])[0], named); // survives saving and reopening
});

test("slow motion and a freeze lengthen the clip in the export, and are sent with it", () => {
  const slow = withEffects(clips[0], { speed: 0.5, freeze_at: 305, freeze_hold: 1.5, show_title: true, title: "Winner" });
  assert.equal(playedDuration(slow), 21.5);
  assert.equal(totalDuration([slow, clips[1]]), 31.5);
  const [window] = exportWindows([slow]);
  assert.deepEqual([window.caption, window.speed, window.freeze_at, window.freeze_hold], ["Winner", 0.5, 305, 1.5]);
  const trimmedPast = trimClip(slow, "end", 303); // the freeze is now after the clip's end
  assert.equal(playedDuration(trimmedPast), 6);
  assert.ok(!("freeze_at" in exportWindows([trimmedPast])[0]));
  const plain = exportWindows([clips[0]])[0];
  for (const key of ["caption", "speed", "freeze_at"]) assert.ok(!(key in plain), key);
  assert.equal(exportWindows([withEffects(clips[0], { title: "Only a name" })])[0].caption, undefined);
});

test("a clip list saved as CSV loads back with its order, names, effects and ticks", () => {
  const edited = [
    withEffects({ ...clips[0], match_id: "m1", match_title: "Chelsea v Liverpool" },
      { title: 'He said "wow", then scored', show_title: true, speed: 0.25, freeze_at: 302, freeze_hold: 3 }),
    trimClip(clips[2], "start", 45),
    withEffects(clips[3], { title: "=HYPERLINK(\"http://x\")" }),
  ];
  const text = clipsToCsv(edited, new Set([edited[1].id]));
  assert.ok(text.includes("'=HYPERLINK")); // a spreadsheet does not run it
  const back = parseClipCsv(text, new Set(["m1"]));
  assert.equal(back.skipped, 0);
  assert.deepEqual(back.selected, [1]);
  const strip = ({ id, ...rest }) => rest;
  assert.deepEqual(back.clips.map(strip), edited.map(strip));
  assert.equal(back.clips[2].title, "=HYPERLINK(\"http://x\")");
});

test("a clip list from elsewhere is checked row by row", () => {
  const text = "﻿period,start,end,label,match_id\r\n1,10,20,Fine,unknown\r\n6,10,20,Bad period\r\n1,20,10,Backwards\r\n1,0,700,Too long\r\n2,30,31.5,\"Short, but fine\"\r\n";
  const { clips: loaded, skipped } = parseClipCsv(text, new Set(["m1"]));
  assert.equal(skipped, 3);
  assert.deepEqual(loaded.map((clip) => [clip.period, clip.start, clip.end, clip.label]),
    [[1, 10, 20, "Fine"], [2, 30, 31.5, "Short, but fine"]]);
  assert.ok(!("match_id" in loaded[0])); // a match that is not in this project
  assert.throws(() => parseClipCsv("name,minute\nx,1\n"), /not a VizorPlay clip list/);
  assert.throws(() => parseClipCsv(""), /not a VizorPlay clip list/);
});

test("loaded clips join the timeline with new ids", () => {
  const { clips: loaded } = parseClipCsv(clipsToCsv(clips));
  const joined = appendClips(clips, loaded).clips;
  assert.deepEqual(ids(joined), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(repeatIds(joined).size, 4); // the same clips again
});
