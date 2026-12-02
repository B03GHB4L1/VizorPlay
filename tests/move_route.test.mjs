// Markers that glide along a route drawn by hand, and the trail that can be hidden.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dragMove, handRoute, placedAt, positionAt, routeTo, setMove } from "../ui/annotate/board.js";
import { shiftMoves } from "../ui/annotate/timeline.js";

const near = (a, b, tolerance = 1e-3) => assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) < tolerance, `${a} is not near ${b}`);
const ring = (extra = {}) => ({ id: "r", kind: "ring", points: [[0.2, 0.5]], show: { from: 1, to: 5 }, ...extra });
const clip = { frames: 100, fps: 25 };
const value = { items: [], freezes: [] };

test("a move with a route passes its corners and ends at its key", () => {
  // From (0.2, 0.5) up to (0.4, 0.3) and down to (0.6, 0.5), taking 2 s.
  const item = setMove(ring(), 2, [0.6, 0.5], [[0.4, 0.3]]);
  assert.deepEqual(item.moves, [[2, 0.6, 0.5, [[0.4, 0.3]]]]);
  near(positionAt(item, 1), [0.4, 0.3]); // half way in time is the corner: both legs are as long
  near(positionAt(item, 2), [0.6, 0.5]);
  assert.ok(positionAt(item, 0.5)[1] < 0.5, "it goes up first, not straight across");
  assert.deepEqual(routeTo(item, 1.5).passed.slice(0, 2), [[0.2, 0.5], [0.4, 0.3]]);
});

test("a move without a route stays a straight glide", () => {
  const item = setMove(ring(), 2, [0.6, 0.5]);
  assert.deepEqual(item.moves, [[2, 0.6, 0.5]]);
  near(positionAt(item, 1), [0.4, 0.5]);
});

test("a hand route keeps the corners that shape the drag and drops the ends", () => {
  const drag = [];
  for (let i = 0; i <= 20; i += 1) drag.push([0.2 + i * 0.01, 0.5 - Math.min(i, 20 - i) * 0.01]); // up, then down
  const corners = handRoute(drag);
  assert.equal(corners.length, 1);
  near(corners[0], [0.3, 0.4]);
  assert.deepEqual(handRoute([[0.2, 0.5], [0.3, 0.5001], [0.4, 0.5]]), []); // straight: no route at all
  const wiggle = Array.from({ length: 400 }, (_, i) => [0.1 + i * 0.002, 0.5 + (i % 2 ? 0.02 : -0.02)]);
  assert.ok(handRoute(wiggle).length <= 60);
});

test("the trail follows the route, and is gone when turned off", () => {
  const item = setMove(ring(), 2, [0.6, 0.5], [[0.4, 0.3]]);
  const halfway = placedAt(value, clip, item, 1 + 1.5); // 1.5 s into the drawing
  near(halfway.path[0], [0.2, 0.5]);
  near(halfway.path[1], [0.4, 0.3]);
  assert.equal(halfway.path.length, 3);
  const hidden = placedAt(value, clip, { ...item, trail: false }, 2.5);
  assert.equal(hidden.path, undefined);
  near(hidden.points[0], halfway.points[0]);
});

test("a drag on a freeze keeps its route after the hold key", () => {
  // Shown from 0; the freeze starts at 1 s; dragged at 2.5 s along a bend.
  const item = dragMove({ ...ring(), show: { from: 0, to: 5 } }, 2.5, [0.6, 0.5], 1, [[0.4, 0.3]]);
  assert.deepEqual(item.moves, [[1, 0.2, 0.5], [2.5, 0.6, 0.5, [[0.4, 0.3]]]]);
});

test("retiming the clip keeps each key's route", () => {
  const item = { ...ring(), moves: [[2, 0.6, 0.5, [[0.4, 0.3]]]] };
  const shifted = shiftMoves({ ...item, show: { from: 1.5, to: 5 } }, 1);
  assert.deepEqual(shifted.moves, [[1.5, 0.6, 0.5, [[0.4, 0.3]]]]);
});

// A route drawn by hand leaves from the stop before it: when that stop changes, the route is made straight, so the
// marker never jumps to where it used to be (2026-12-02 review).
test("moving the start, or adding a stop before a hand-drawn route, makes that route straight", () => {
  const curved = { id: "m", kind: "ring", points: [[0.1, 0.5]], moves: [[2, 0.9, 0.5, [[0.5, 0.2]]], [4, 0.9, 0.9]], show: { from: 0, to: 6 } };
  assert.equal(setMove(curved, 0, [0.2, 0.5]).moves[0].length, 3); // the start moved
  const added = setMove(curved, 1, [0.4, 0.6]);
  assert.deepEqual(added.moves.map((key) => key.length), [3, 3, 3]); // the new stop, then the route after it, straight
  const later = setMove(curved, 4, [0.8, 0.8]);
  assert.equal(later.moves[0].length, 4, "a change after the route leaves it alone");
});

test("a retime that drops the stop a route left from makes it straight", () => {
  const curved = { id: "m", kind: "ring", points: [[0.1, 0.5]], moves: [[1, 0.3, 0.5], [3, 0.9, 0.5, [[0.6, 0.2]]]], show: { from: 1.5, to: 6 } };
  const shifted = shiftMoves(curved, 0);
  assert.deepEqual(shifted.moves, [[1.5, 0.9, 0.5]]);
  const kept = shiftMoves({ ...curved, show: { from: 0, to: 6 } }, 0);
  assert.equal(kept.moves[1].length, 4);
});
