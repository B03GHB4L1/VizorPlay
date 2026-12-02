// A followed player is their own tracking box; rings, text and other drawings are attached to them (2026-12-02).
import assert from "node:assert/strict";
import { test } from "node:test";
import { attachTo, newTrack, pruneTracks, resolveItem, withAttached, withFollowItems } from "../ui/annotate/tracks.js";
import { drawItem, hitTest, itemAt } from "../ui/annotate/shapes.js";

let count = 0;
const newId = () => `f${(count += 1)}`;
const track = newTrack(0, [0.5, 0.6, 0.04, 0.12]); // feet at (0.5, 0.6)
const follow = { id: "p", kind: "follow", points: [{ track: track.id, dx: 0, dy: 0 }], style: {}, show: { from: 0, to: 4, animate: "none" } };
const ring = { id: "r", kind: "ring", points: [{ track: track.id, dx: 0, dy: 0 }], geometry: { rx: 0.03, ry: 0.01 }, style: {}, show: { from: 1, to: 3 } };
const arrow = { id: "a", kind: "arrow", points: [[0.1, 0.1], [0.2, 0.2]], style: {}, show: { from: 0, to: 4 } };

test("a clip saved with a ring on a followed player gets the player's own box, shown while the ring is", () => {
  const value = withFollowItems({ items: [ring, arrow], tracks: [track] }, newId);
  const added = value.items[0];
  assert.equal(added.kind, "follow");
  assert.deepEqual(added.points, [{ track: track.id, dx: 0, dy: 0 }]);
  assert.deepEqual([added.show.from, added.show.to], [1, 3]);
  assert.equal(withFollowItems(value, newId), value); // nothing more to add
});

test("deleting the ring keeps the player followed; deleting the player takes what follows them", () => {
  const value = { items: [follow, ring, arrow], tracks: [track] };
  const ringGone = pruneTracks({ ...value, items: value.items.filter((item) => !withAttached(value, ["r"]).has(item.id)) });
  assert.equal(ringGone.tracks.length, 1);
  assert.deepEqual([...withAttached(value, ["p"])].sort(), ["p", "r"]);
});

test("any drawing can follow a player, keeping its place beside them", () => {
  const frame = 0;
  const attached = attachTo(arrow, arrow, track, frame);
  assert.ok(attached.points.every((point) => point.track === track.id));
  const placed = resolveItem(attached, [track], frame);
  [[0.1, 0.1], [0.2, 0.2]].forEach(([x, y], i) => { // where it was drawn
    assert.ok(Math.abs(placed.points[i][0] - x) < 1e-9 && Math.abs(placed.points[i][1] - y) < 1e-9);
  });
  const later = { ...track, keyframes: { ...track.keyframes, 5: [0.6, 0.7, 0.04, 0.12] } };
  const moved = resolveItem(attached, [later], 5).points;
  assert.ok(Math.abs(moved[0][0] - 0.2) < 1e-9 && Math.abs(moved[1][1] - 0.3) < 1e-9); // it went with the player
});

test("the tracking box is never drawn, and is picked only where no drawing is", () => {
  const calls = [];
  const ctx = new Proxy({}, { get: () => (...args) => calls.push(args) });
  drawItem(ctx, { ...follow, points: [[0.5, 0.6]], box: [0.5, 0.6, 0.04, 0.12] }, 1000, 500);
  assert.equal(calls.length, 0);
  const box = { ...follow, points: [[0.5, 0.6]], box: [0.5, 0.6, 0.04, 0.12] };
  assert.ok(hitTest(box, 500, 270, 1000, 500)); // inside the box
  assert.ok(!hitTest(box, 600, 270, 1000, 500));
  const feetRing = { ...ring, points: [[0.5, 0.6]], style: { width: 4 } };
  assert.equal(itemAt([feetRing, box], 500, 300, 1000, 500, 2).id, "r"); // the ring wins at their feet
  assert.equal(itemAt([feetRing, box], 500, 260, 1000, 500, 2).id, "p");
});
