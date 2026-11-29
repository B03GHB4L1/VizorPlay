// Drawings flat on the pitch through the clip's calibration (P1, ui/annotate/flat.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, fitHomography, landmark } from "../ui/annotate/pitch.js";
import { arrowOnPitch, flatAngle, isFlat, placeFlat, projectItems, ringOnPitch, rebasedTextSize, shapeOnPitch, textOnPitch } from "../ui/annotate/flat.js";
import { angleFor, flatTextMatrix, hitTest, rotationHandle, textBounds } from "../ui/annotate/shapes.js";
import { resolveItem } from "../ui/annotate/tracks.js";
import { clipPitchTrack, pitchKeys } from "../ui/annotate/camera.js";
import { newItem } from "../ui/annotate/document.js";

const ASPECT = 16 / 9;
const near = (actual, expected, tolerance, message) => assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} vs ${expected}`);

// A broadcast view of the right half: pitch metres -> frame fractions.
const camera = fitHomography([[0, -34], [52.5, -34], [52.5, 34], [0, 34]], [[0.3, 0.22], [1.25, 0.24], [1.05, 1.35], [-0.55, 1.15]]);
const frameOf = (metres) => apply(camera, metres);
const pairs = ["half-far", "circle-right", "box-r-far", "box-r-near", "spot-r", "centre"].map((id) => ({ id, at: frameOf(landmark(id).at) }));
const value = { version: 1, items: [], freezes: [], pitch: { keys: [{ frame: 12, pairs }] } };

// The calibration on the marked frame (P1); camera.test.mjs covers the other frames (P2).
const pitchCalibration = (doc, aspect) => clipPitchTrack(doc, aspect)?.at(12)?.calibration || null;

test("the clip's calibration comes from its saved key, and none without one", () => {
  assert.equal(pitchKeys(value)[0].frame, 12);
  assert.deepEqual(pitchKeys({ version: 1, items: [] }), []);
  assert.equal(pitchCalibration({ version: 1, items: [] }, ASPECT), null);
  const fit = pitchCalibration(value, ASPECT);
  assert.ok(fit.worst < 0.01);
  assert.equal(pitchCalibration(value, ASPECT), fit, "the same key and shape are not fitted twice");
});

test("a flat ring is a circle on the grass, so many metres across", () => {
  const fit = pitchCalibration(value, ASPECT);
  const centre = frameOf([30, 5]);
  const edge = frameOf([33, 5]); // 3 m to the right on the pitch
  // The radius is the ring's drag sideways on screen, measured on the grass (not quite 3 m: the
  // screen's sideways is not the pitch's under perspective).
  const ring = ringOnPitch(centre, edge[0] - centre[0], fit);
  const side = fit.toPitch([edge[0], centre[1]]);
  near(ring.metres, Math.hypot(side[0] - 30, side[1] - 5), 1e-6, "radius");
  near(ring.metres, 3, 0.2, "about 3 m");
  // Every point of the outline is that far from the centre on the pitch.
  for (const point of ring.outline) {
    const [x, y] = fit.toPitch(point);
    near(Math.hypot(x - 30, y - 5), ring.metres, 0.01, "outline");
  }
  // Further from the camera the same circle looks smaller.
  const far = ringOnPitch(frameOf([30, -25]), frameOf([33, -25])[0] - frameOf([30, -25])[0], fit);
  const height = (outline) => Math.max(...outline.map((p) => p[1])) - Math.min(...outline.map((p) => p[1]));
  assert.ok(height(far.outline) < height(ring.outline));
});

test("a flat arrow's head lies on the pitch at its tip", () => {
  const fit = pitchCalibration(value, ASPECT);
  const arrow = arrowOnPitch(frameOf([10, 20]), frameOf([40, -10]), fit);
  near(arrow.metres, Math.hypot(30, 30), 0.05, "length");
  const [tip] = arrow.head;
  const [x, y] = fit.toPitch(tip);
  near(x, 40, 0.01, "tip x");
  near(y, -10, 0.01, "tip y");
  const neck = fit.toPitch(arrow.neck);
  near(Math.hypot(neck[0] - 40, neck[1] + 10), 4, 0.01, "a long arrow's head is 4 m of grass");
  assert.equal(arrowOnPitch(frameOf([10, 20]), frameOf([10, 20.05]), fit), null, "too short to point anywhere");
});

test("only flat rings and arrows with fixed points are projected, and the document is not changed", () => {
  const fit = pitchCalibration(value, ASPECT);
  const ring = newItem("ring", [frameOf([30, 5])], { from: 0, to: 2, geometry: { rx: 0.02, ry: 0.01 }, style: { flat: true } });
  const plain = newItem("ring", [frameOf([30, 5])], { from: 0, to: 2, geometry: { rx: 0.02, ry: 0.01 } });
  const arrow = newItem("arrow", [frameOf([10, 20]), frameOf([40, -10])], { from: 0, to: 2, style: { flat: true } });
  const linked = { ...ring, id: "linked", points: [{ track: "t1", dx: 0, dy: 0 }] };
  const zone = { ...newItem("zone", [[0.1, 0.5], [0.4, 0.5], [0.4, 0.8]], { from: 0, to: 2 }), style: { flat: true } };
  const out = projectItems([ring, plain, arrow, linked, zone], fit);
  assert.ok(out[0].projected.outline.length > 60);
  assert.equal(out[1], plain);
  assert.ok(out[2].projected.head);
  assert.equal(out[3], linked, "a ring on a followed player stays as it is");
  assert.equal(out[4], zone);
  assert.equal(ring.projected, undefined);
  assert.equal(projectItems([ring], null)[0], ring, "without a calibration a flat ring is an ordinary ring");
  assert.equal(newItem("ring", [[0.5, 0.5]], { from: 0, to: 1, geometry: { rx: 0.02, ry: 0.01 } }).style.flat, false);
});

test("a measure between two followed players is read on each frame without being moved twice", () => {
  // Two cameras: on frame 12 the first, on frame 30 the same pitch seen shifted left on screen.
  const shifted = fitHomography([[0, -34], [52.5, -34], [52.5, 34], [0, 34]], [[0.2, 0.22], [1.15, 0.24], [0.95, 1.35], [-0.65, 1.15]]);
  const first = clipPitchTrack(value, ASPECT).at(12).calibration;
  const second = { toPitch: (p) => first.toPitch([p[0] + 0.1, p[1]]), toFrame: (m) => { const q = first.toFrame(m); return [q[0] - 0.1, q[1]]; } };
  void shifted;
  const track = { followed: true, keys: [12], at: (frame) => ({ calibration: frame === 12 ? first : second }) };
  const player = { id: "t1", keyframes: { 12: [0.5, 0.8, 0.05, 0.2], 30: [0.55, 0.8, 0.05, 0.2] }, from: 12, boxes: [] };
  const measure = { ...newItem("measure", [{ track: "t1", dx: 0, dy: 0 }, [0.6, 0.7]], { from: 0, to: 2 }), at: 12 };
  assert.ok(isFlat(measure), "a measure with a linked end still lies on the pitch");
  const placed = placeFlat(measure, track, 30);
  assert.deepEqual(placed.points[0], measure.points[0], "the link to the player is left for the player's own box");
  const grass = first.toPitch([0.6, 0.7]);
  const there = second.toFrame(grass);
  near(placed.points[1][0], there[0], 1e-9, "the fixed end keeps its grass as the camera moves");
  const resolved = resolveItem(placed, [player], 30);
  assert.deepEqual(resolved.points[0], [0.55, 0.8], "the linked end is the player's feet on that frame, not moved again");
  const out = projectItems([resolved], second)[0];
  assert.ok(out.projected.metres > 0, "the distance is read on that frame's own pitch");
});

// Lines, strokes, zones, shapes and text can lie flat too.
const calibration = () => pitchCalibration(value, ASPECT);
const flatItem = (kind, points, extra = {}) => ({ ...newItem(kind, points, { style: { flat: true }, ...extra.args }), at: 12, ...extra.item });

test("more drawings can be flat, and the ones that stay on the picture still cannot", () => {
  for (const kind of ["line", "freehand", "zone", "shape", "text"]) assert.ok(isFlat({ kind, style: { flat: true } }), kind);
  for (const kind of ["spotlight", "token", "vignette", "magnifier", "minimap"]) assert.ok(!isFlat({ kind, style: { flat: true } }), kind);
  assert.ok(!isFlat({ kind: "line", style: {} }));
});

test("a flat shape is a box of metres on the grass, in perspective, turned on the grass", () => {
  const cal = calibration();
  const corner = [frameOf([20, -10]), frameOf([30, 6])];
  const shape = { id: "s1", kind: "shape", points: corner, geometry: { shape: "rect" }, style: { flat: true }, show: { from: 0, to: 1 } };
  const flat = shapeOnPitch(shape, cal);
  assert.equal(flat.polygon.length, 4);
  // Seen back on the pitch the corners are 10 m by 16 m and square to its lines.
  const onGrass = flat.polygon.map((point) => cal.toPitch(point));
  const sides = onGrass.map((point, i) => Math.hypot(point[0] - onGrass[(i + 1) % 4][0], point[1] - onGrass[(i + 1) % 4][1])).map((v) => Math.round(v * 10) / 10).sort((a, b) => a - b);
  assert.deepEqual(sides, [10, 10, 16, 16]);
  assert.match(flat.note, /10\.0 × 16\.0 m/);
  // Turned a quarter, it is the same box on its side: the top edge that ran along the pitch now runs across it.
  const turned = shapeOnPitch({ ...shape, geometry: { shape: "rect", angle: 90 } }, cal);
  const [first, second] = turned.polygon.map((p) => cal.toPitch(p));
  const before = flat.polygon.map((p) => cal.toPitch(p));
  near(Math.abs(before[1][1] - before[0][1]), 0, 0.01, "unturned, the top edge runs along the pitch");
  near(Math.abs(second[0] - first[0]), 0, 0.01, "turned, it runs across the pitch");
  near(Math.hypot(second[0] - first[0], second[1] - first[1]), 10, 0.05, "and is still 10 m long");
  // The turn handle: dragging it where it is gives the angle it has, flat or not.
  for (const angle of [0, 40, -75, 150]) {
    const made = shapeOnPitch({ ...shape, geometry: { shape: "rect", angle } }, cal);
    near(flatAngle(made.turn, made.handle, cal), angle, 0.2, `handle at ${angle}`);
    assert.equal(rotationHandle({ ...shape, projected: made }), made.handle);
    assert.equal(angleFor({ ...shape, projected: made }, made.handle, ASPECT, (turn, point) => flatAngle(turn, point, cal)), flatAngle(made.turn, made.handle, cal));
  }
  assert.equal(shapeOnPitch({ ...shape, points: [frameOf([20, -10]), frameOf([20.01, -10.01])] }, cal), null, "too small to lay down");
});

test("projectItems lays shapes and text down, and leaves lines, strokes and zones as drawn", () => {
  const cal = calibration();
  const [shape, text, line, zone] = [
    { id: "s", kind: "shape", points: [frameOf([20, -10]), frameOf([30, 6])], geometry: { shape: "ellipse" }, style: { flat: true }, text: undefined },
    { id: "t", kind: "text", points: [frameOf([20, 0])], text: "Space here", style: { flat: true } },
    { id: "l", kind: "line", points: [frameOf([20, 0]), frameOf([30, 0])], style: { flat: true } },
    { id: "z", kind: "zone", points: [frameOf([20, 0]), frameOf([30, 0]), frameOf([30, 10])], style: { flat: true } },
  ];
  const [s, t, l, z] = projectItems([shape, text, line, zone], cal);
  assert.ok(s.projected.polygon.length > 20);
  assert.ok(t.projected.text.toFrame, "text gets its way onto the grass");
  assert.equal(l, line);
  assert.equal(z, zone);
});

test("flat text lies along the pitch and is hit where it is laid", () => {
  const cal = calibration();
  const [w, h] = [1280, 720];
  const text = { id: "t", kind: "text", points: [frameOf([20, 0])], text: "Space", style: { flat: true, size: 40, background: "#171817" }, show: { from: 0, to: 1 } };
  const lay = textOnPitch(text, cal);
  assert.deepEqual(lay.along, [1, 0], "the lines run along the pitch, to the right on screen");
  const placed = projectItems([text], cal)[0];
  const box = { width: 160, height: 60 };
  const matrix = flatTextMatrix(placed, w, h, box);
  // The top-left stays on the point, and the text runs to the right and, in perspective, does not stay level.
  near(matrix[4], text.points[0][0] * w, 0.01, "left");
  near(matrix[5], text.points[0][1] * h, 0.01, "top");
  assert.ok(matrix[0] > 0, "reads left to right");
  assert.ok(matrix[3] > 0, "the next line is further down");
  const [left, top, right, bottom] = textBounds(placed, w, h);
  assert.ok(right > left && bottom > top);
  // A click inside the laid box hits; one well outside does not.
  const middle = [(left + right) / 2, (top + bottom) / 2];
  assert.ok(hitTest(placed, middle[0], middle[1], w, h, 6, (line) => line.length * 20));
  assert.ok(!hitTest(placed, 5, 5, w, h, 6, (line) => line.length * 20));
});

test("a flat stroke, zone and text keep their place on the grass as the camera moves; text keeps its size in metres", () => {
  // The camera has zoomed in (everything twice as big about the middle) by frame 30, which is marked too.
  const zoomed = fitHomography([[0, -34], [52.5, -34], [52.5, 34], [0, 34]], [[0.3, 0.22], [1.25, 0.24], [1.05, 1.35], [-0.55, 1.15]].map(([x, y]) => [(x - 0.5) * 2 + 0.5, (y - 0.5) * 2 + 0.5]));
  const later = ["half-far", "circle-right", "box-r-far", "box-r-near", "spot-r", "centre"].map((id) => ({ id, at: apply(zoomed, landmark(id).at) }));
  const track = clipPitchTrack({ ...value, pitch: { keys: [{ frame: 12, pairs }, { frame: 30, pairs: later }] } }, ASPECT);
  const line = { id: "l", kind: "line", points: [frameOf([20, 0]), frameOf([30, 0])], style: { flat: true }, at: 12 };
  const placed = placeFlat(line, track, 30);
  const mid = [(placed.points[0][0] + placed.points[1][0]) / 2, (placed.points[0][1] + placed.points[1][1]) / 2];
  const wide = [(line.points[0][0] + line.points[1][0]) / 2, (line.points[0][1] + line.points[1][1]) / 2];
  assert.ok(Math.abs(mid[0] - wide[0]) > 0.05 || Math.abs(mid[1] - wide[1]) > 0.05, "it moved with the grass");
  const text = { id: "t", kind: "text", points: [frameOf([20, 0])], text: "Hi", style: { flat: true }, at: 12 };
  const moved = placeFlat(text, track, 30);
  assert.ok(moved.flatScale > 0);
  assert.ok(textOnPitch(moved, track.at(30).calibration), "laid down on the later frame");
  // Laid down again on the zoomed frame (edited there), it is drawn about twice the size, so it stays as big on the grass.
  const size = rebasedTextSize({ ...moved, style: { flat: true, size: 40 } }, track.at(30).calibration);
  near(size, 80, 4);
  assert.equal(rebasedTextSize(line, track.at(30).calibration), null, "only text");
});
