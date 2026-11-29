// Moving boards (ui/annotate/board.js, shapes.js): token moves, matching a later
// frame's players, and export patches. docs/TELESTRATION_PLAN.md, M8.
import assert from "node:assert/strict";
import { test } from "node:test";
import { addBoard, canMove, clearMoves, dragMove, keepGlide, matchPlayers, moveBoard, newToken, placedAt, positionAt, setMove, MOVE_SECONDS, GLIDE_SECONDS } from "../ui/annotate/board.js";
import { boardLayout } from "../ui/annotate/pitch.js";
import { freezeStart, setFreeze, shiftMoves } from "../ui/annotate/timeline.js";
import { changedTiles, TILE } from "../ui/annotate/shapes.js";

const ASPECT = 16 / 9;
const clip = { fps: 25, duration: 4, frames: 100 };
const near = (actual, expected, tolerance = 1e-6) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} vs ${expected}`);
const board = { kind: "board", view: "full", theme: "grass" };

test("a token glides from key to key, easing in and out, then holds", () => {
  const token = setMove(setMove(newToken([0.2, 0.5], { from: 0, to: 4 }), 1, [0.2, 0.5]), 3, [0.6, 0.5]);
  assert.deepEqual(token.moves, [[1, 0.2, 0.5], [3, 0.6, 0.5]]);
  near(positionAt(token, 0)[0], 0.2);
  near(positionAt(token, 1)[0], 0.2); // holds until the glide
  near(positionAt(token, 2)[0], 0.4); // half way, half the distance
  assert.ok(positionAt(token, 1.5)[0] < 0.29); // slow start: linear would be at 0.3
  near(positionAt(token, 3.5)[0], 0.6); // holds at the end
  assert.deepEqual(positionAt(clearMoves(token), 2), [0.2, 0.5]);
});

test("dragging sets the start near the beginning, else a key; a key close to another replaces it", () => {
  const token = newToken([0.2, 0.5], { from: 0, to: 4 });
  assert.deepEqual(setMove(token, 0.01, [0.3, 0.3]).points, [[0.3, 0.3]]);
  const once = setMove(token, 2, [0.5, 0.5]);
  const again = setMove(once, 2.02, [0.7, 0.5]);
  assert.deepEqual(again.moves, [[2.02, 0.7, 0.5]]);
  assert.deepEqual(setMove(again, 1, [0.4, 0.5]).moves.map(([s]) => s), [1, 2.02]);
});

test("moving tokens are placed for the moment on screen, in output time", () => {
  const value = addBoard({ version: 1, freezes: [], tracks: [], items: [] }, clip, 25, 4, board,
    (from, to) => [setMove(newToken([0.2, 0.5], { from, to }), 2, [0.6, 0.5])]);
  const start = freezeStart(25, clip, value.freezes);
  const token = value.items[0];
  near(placedAt(value, clip, token, start + 1).points[0][0], 0.4);
  near(placedAt(value, clip, token, start + 3).points[0][0], 0.6);
  const still = { ...token, moves: undefined };
  assert.equal(placedAt(value, clip, still, start + 1), still);
});

test("players are matched within their team, nearest first, within 20 m", () => {
  const tokens = [{ team: "home", metres: [0, 0] }, { team: "home", metres: [10, 0] }, { team: "away", metres: [5, 5] }];
  const players = [{ team: "home", metres: [11, 0] }, { team: "away", metres: [0, 1] }, { team: "home", metres: [1, 0] }, { team: "home", metres: [50, 30] }];
  assert.deepEqual(matchPlayers(tokens, players).sort(), [[0, 2], [1, 0], [2, 1]].sort());
  assert.deepEqual(matchPlayers([{ team: "home", metres: [0, 0] }], [{ team: "home", metres: [25, 0] }]), []);
});

test("moving a board's players to a later frame grows the board and adds keys", () => {
  const layout = boardLayout("full", ASPECT);
  const value = addBoard({ version: 1, freezes: [], tracks: [], items: [] }, clip, 25, 4, board, (from, to) => [
    newToken(layout.toBoard([0, 0]), { team: "home", from, to }),
    newToken(layout.toBoard([30, 10]), { team: "away", from, to }),
  ]);
  const players = [{ team: "home", metres: [8, 2] }, { team: "home", metres: [-40, -20] }];
  const { value: moved, matched, added, kept } = moveBoard(value, clip, 25, players, ASPECT);
  assert.deepEqual([matched, added, kept], [1, 1, 1]);
  assert.equal(moved.freezes[0].seconds, 4 + MOVE_SECONDS);
  const [home, away, fresh] = moved.items;
  assert.equal(home.moves.length, 2);
  assert.equal(home.moves[1][0] - home.moves[0][0], GLIDE_SECONDS);
  const [x, y] = layout.toPitch(positionAt(home, 7));
  near(x, 8, 1e-3);
  near(y, 2, 1e-3);
  assert.equal(away.moves, undefined); // not found there: stays put
  assert.equal(away.show.to, home.show.to); // but shows for the whole longer board
  const start = freezeStart(25, clip, moved.freezes);
  near(fresh.show.from, start + home.moves[1][0], 1e-3); // appears when the glide ends
  assert.equal(fresh.on, 25);
});

test("export patches carry only the tiles that changed", () => {
  const width = 200;
  const height = 130;
  const before = new Uint8ClampedArray(width * height * 4);
  const after = new Uint8ClampedArray(before);
  after[(70 * width + 150) * 4 + 3] = 255; // one pixel in tile (2, 1)
  const tiles = changedTiles(before, after, width, height);
  assert.deepEqual(tiles.map(({ x, y, w, h }) => [x, y, w, h]), [[2 * TILE, TILE, TILE, TILE]]);
  assert.equal(tiles[0].pixels.length, TILE * TILE * 4);
  assert.equal(tiles[0].pixels[((70 - TILE) * TILE + (150 - 2 * TILE)) * 4 + 3], 255);
  assert.deepEqual(changedTiles(before, before, width, height), []);
  const edge = new Uint8ClampedArray(before);
  edge[(129 * width + 199) * 4] = 1; // the last, partial tile
  assert.deepEqual(changedTiles(before, edge, width, height).map(({ x, y, w, h }) => [x, y, w, h]), [[192, 128, 8, 2]]);
  assert.equal(changedTiles(before, new Uint8ClampedArray(before.length).fill(9), width, height), null); // all changed
});

// A marker dragged on a freeze frame of the video glides there (the freeze starts at output time 1).
const ring = (extra = {}) => ({ id: "r1", kind: "ring", points: [[0.3, 0.6]], geometry: { rx: 0.04, ry: 0.02 }, style: {}, show: { from: 0, to: 4 }, ...extra });

test("only markers held in one place can glide", () => {
  assert.equal(canMove(ring()), true);
  assert.equal(canMove(ring({ points: [{ track: "t1", dx: 0, dy: 0 }] })), false);
  assert.equal(canMove(ring({ style: { flat: true } })), false);
  assert.equal(canMove({ ...ring(), kind: "arrow", points: [[0, 0], [1, 1]] }), false);
});

test("a ring dragged late in a freeze holds still until the freeze starts, then glides to the new place", () => {
  const moved = dragMove(ring(), 2, [0.7, 0.4], 1); // freeze began at 1 s, drag at 2 s
  assert.deepEqual(moved.moves, [[1, 0.3, 0.6], [2, 0.7, 0.4]]);
  const value = { freezes: [] };
  near(placedAt(value, clip, moved, 0.5).points[0][0], 0.3); // before the freeze: where it was
  near(placedAt(value, clip, moved, 1).points[0][0], 0.3);
  near(placedAt(value, clip, moved, 1.5).points[0][0], 0.5); // half way through the glide
  near(placedAt(value, clip, moved, 3).points[0][0], 0.7); // holds at the end
  // The trail grows behind it: none before the glide, so the place it heads for is not given away early.
  assert.equal(placedAt(value, clip, moved, 0.5).path, undefined);
  assert.equal(placedAt(value, clip, moved, 1).path, undefined);
  assert.deepEqual(placedAt(value, clip, moved, 1.5).path, [[0.3, 0.6], [0.5, 0.5]]);
  assert.deepEqual(placedAt(value, clip, moved, 3).path, [[0.3, 0.6], [0.7, 0.4]]);
});

test("a drag on a second, later freeze holds the marker still until that freeze too", () => {
  const first = dragMove(ring(), 2, [0.7, 0.4], 1); // freeze one: 1 s on
  const second = dragMove(first, 5, [0.2, 0.2], 4); // freeze two: 4 s on
  assert.deepEqual(second.moves, [[1, 0.3, 0.6], [2, 0.7, 0.4], [4, 0.7, 0.4], [5, 0.2, 0.2]]);
  near(placedAt({ freezes: [] }, clip, second, 3.5).points[0][0], 0.7); // the clip plays between them: still
});

test("the glide stays on its freeze when the drawing's start is trimmed or a freeze before it changes", () => {
  const moved = dragMove(ring(), 2, [0.7, 0.4], 1); // [[1, start], [2, there]] from 0 s
  // Trimmed to start at 0.5 s: the moves are 0.5 s sooner after the new start, and it starts where it was.
  const trimmed = keepGlide({ ...moved, show: { ...moved.show, from: 0.5 } }, 0);
  assert.deepEqual(trimmed.moves, [[0.5, 0.3, 0.6], [1.5, 0.7, 0.4]]);
  assert.deepEqual(trimmed.points, [[0.3, 0.6]]);
  // Trimmed into the glide: it starts part way, at the place it had reached.
  const late = keepGlide({ ...moved, show: { ...moved.show, from: 1.5 } }, 0);
  assert.deepEqual(late.moves, [[0.5, 0.7, 0.4]]);
  near(late.points[0][0], 0.5);
  // A one-second freeze put on frame 0 (before everything): all of it, moves too, comes one second later.
  const doc = { items: [{ ...moved, show: { ...moved.show, to: 4 } }], freezes: [] };
  const later = setFreeze(doc, { fps: 25, duration: 4, frames: 100 }, 0, 1).items[0];
  assert.equal(later.show.from, 0);
  assert.deepEqual(later.moves, [[2, 0.3, 0.6], [3, 0.7, 0.4]]);
  // Moves squeezed together keep the later place.
  assert.deepEqual(shiftMoves(moved, 0, (t) => Math.min(t, 1)).moves, [[1, 0.7, 0.4]]);
});

test("a drag at the very start of what is shown moves its start; a second drag adds a stop and keeps the hold", () => {
  assert.deepEqual(dragMove(ring({ show: { from: 1, to: 4 } }), 1.01, [0.5, 0.5], 1).points, [[0.5, 0.5]]);
  const first = dragMove(ring(), 2, [0.7, 0.4], 1);
  const second = dragMove(first, 3, [0.8, 0.8], 1);
  assert.deepEqual(second.moves.map(([s]) => s), [1, 2, 3]);
});

test("a ring with no moves is placed as it is, and board drawings are left to setMove", () => {
  const plain = ring();
  assert.equal(placedAt({ freezes: [] }, clip, plain, 2), plain);
  const onBoard = ring({ on: 25 });
  assert.equal(dragMove(onBoard, 2, [0.5, 0.5], 1), onBoard);
});
