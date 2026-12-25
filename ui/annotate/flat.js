// Drawings flat on the pitch (P1 and P2, docs/CODING_AND_PITCH_PLAN.md section P). A ring or
// arrow set "flat" is drawn through the clip's calibration, so a ring is a true circle on the
// grass, so many metres across, and an arrow's head lies on the grass in perspective.
//
// A flat drawing's points are kept for the frame it was placed on (`at`, a recorded frame; older
// drawings without one use the first marked frame). Once the camera is followed (ui/annotate/camera.js)
// each frame has its own calibration, and placeFlat moves the drawing so it keeps its place on the pitch
// as the camera pans and zooms. Pure functions: no DOM.
//
// P3 adds two drawings that are always on the pitch: the offside line (a line across the pitch at
// the depth of a clicked spot) and the measure (the distance in metres between two spots).

import { LENGTH, WIDTH } from "./pitch.js";
import { UNIT_OUTLINES, curvePoints } from "./shapes.js";

// Lines, freehand strokes and zones are straight or curved on the grass as they are on the picture (a
// perspective view keeps straight lines straight), so lying flat only means they keep their place on the
// pitch as the camera moves. A shape is laid on the grass (a true box in metres, seen in perspective) and
// text is laid down like paint on it.
export const FLAT_KINDS = new Set(["ring", "arrow", "line", "freehand", "zone", "shape", "text", "offside", "measure"]);
/** Drawings that only make sense on the pitch: they are flat whether or not `style.flat` says so. */
export const PITCH_KINDS = new Set(["offside", "measure"]);
const RING_STEPS = 72;
const OFFSIDE_STEP = 2; // metres between the points of an offside line
const OFFSIDE_MARGIN = 2; // metres the line runs past each touchline
const FAR = 4; // a point further than this many frames from the picture is behind the horizon

/**
 * Whether `item` lies flat on the pitch: a flat ring or arrow, or an offside line or measure, on the video
 * (not a board). Some of its points may follow players (a measure between two players); those are placed
 * by the player's own box on each frame, so only the fixed points are carried with the camera.
 */
export const isFlat = (item) => (PITCH_KINDS.has(item.kind) || Boolean(item.style?.flat)) && FLAT_KINDS.has(item.kind)
  && item.on === undefined;

const finite = (point) => point && Number.isFinite(point[0]) && Number.isFinite(point[1]);

/** A ring's circle on the pitch: centre `centre` (frame fractions), radius from `rx` (fraction of the width). */
export const ringOnPitch = (centre, rx, calibration) => {
  const middle = calibration.toPitch(centre);
  const edge = calibration.toPitch([centre[0] + rx, centre[1]]);
  if (!finite(middle) || !finite(edge)) return null;
  const metres = Math.hypot(edge[0] - middle[0], edge[1] - middle[1]);
  if (!(metres > 0.05 && metres < 60)) return null;
  // Start at the far side (the top of the ring on screen), as a flat ring's drawing animation does.
  const outline = [];
  for (let step = 0; step <= RING_STEPS; step += 1) {
    const angle = -Math.PI / 2 + (Math.PI * 2 * step) / RING_STEPS;
    const point = calibration.toFrame([middle[0] + metres * Math.cos(angle), middle[1] + metres * Math.sin(angle)]);
    if (!finite(point)) return null;
    outline.push(point);
  }
  return { outline, metres };
};

/** An arrow's head on the pitch: [tip, left, right] in frame fractions, its length in metres, or null. */
export const arrowOnPitch = (from, to, calibration, towards = from) => {
  const a = calibration.toPitch(from);
  const b = calibration.toPitch(to);
  const c = towards === from ? a : calibration.toPitch(towards);
  if (!finite(a) || !finite(b) || !finite(c)) return null;
  const metres = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (!(metres > 0.2)) return null;
  // The head points along the arrow at its tip: from `towards`, a point just short of it on a bent arrow.
  const run = Math.hypot(b[0] - c[0], b[1] - c[1]);
  if (!(run > 0)) return null;
  const [ux, uy] = [(b[0] - c[0]) / run, (b[1] - c[1]) / run];
  const length = Math.min(4, Math.max(1.2, metres * 0.12)); // metres of grass under the head
  const half = length * 0.45;
  const base = [b[0] - ux * length, b[1] - uy * length];
  const head = [b, [base[0] - uy * half, base[1] + ux * half], [base[0] + uy * half, base[1] - ux * half]]
    .map((point) => calibration.toFrame(point));
  const neck = calibration.toFrame(base);
  return head.every(finite) && finite(neck) ? { head, neck, metres } : null;
};

const sane = (point) => finite(point) && Math.abs(point[0]) < FAR && Math.abs(point[1]) < FAR;

/**
 * An offside line through `point` (frame fractions): the line across the pitch at that spot's depth,
 * at the same distance from the goal lines all the way from touchline to touchline. `segments` are
 * its pieces in frame fractions (pieces behind the camera are left out); `x` is its place along
 * the pitch (metres from the centre line, positive towards the right goal), `fromLeft` and
 * `fromRight` its distances from the goal lines. Null where the point is off the pitch.
 */
export const offsideOnPitch = (point, calibration) => {
  const spot = calibration.toPitch(point);
  if (!finite(spot) || Math.abs(spot[0]) > LENGTH / 2 + 5) return null;
  const x = spot[0];
  const half = WIDTH / 2 + OFFSIDE_MARGIN;
  const steps = Math.ceil((half * 2) / OFFSIDE_STEP);
  const segments = [];
  let run = [];
  for (let step = 0; step <= steps; step += 1) {
    const at = calibration.toFrame([x, -half + (half * 2 * step) / steps]);
    if (sane(at)) run.push(at);
    else if (run.length) { segments.push(run); run = []; }
  }
  if (run.length) segments.push(run);
  const pieces = segments.filter((segment) => segment.length > 1);
  return pieces.length ? { segments: pieces, x, fromLeft: x + LENGTH / 2, fromRight: LENGTH / 2 - x } : null;
};

/** The distance on the pitch between two spots (frame fractions): {metres, mid} with mid the middle of it as drawn, or null. */
export const measureOnPitch = (from, to, calibration) => {
  const a = calibration.toPitch(from);
  const b = calibration.toPitch(to);
  if (!finite(a) || !finite(b)) return null;
  const metres = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (!(metres > 0.05 && metres < 250)) return null;
  const mid = calibration.toFrame([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  return sane(mid) ? { metres, mid } : null;
};

const DEGREES = Math.PI / 180;

/** How the pitch's axes run on screen at `centre` (metres): `sign` +1 when turning from +x to +y is clockwise on screen, `up` +1 when +y goes up the screen. */
const screenSense = (centre, calibration) => {
  const here = calibration.toFrame(centre);
  const alongX = calibration.toFrame([centre[0] + 1, centre[1]]);
  const alongY = calibration.toFrame([centre[0], centre[1] + 1]);
  if (!finite(here) || !finite(alongX) || !finite(alongY)) return null;
  const [ex, ey] = [[alongX[0] - here[0], alongX[1] - here[1]], [alongY[0] - here[0], alongY[1] - here[1]]];
  return { sign: ex[0] * ey[1] - ex[1] * ey[0] > 0 ? 1 : -1, up: ey[1] < 0 ? 1 : -1 };
};

/**
 * A shape laid on the grass: its box between the two corner points becomes a box of metres on the pitch,
 * turned by its angle (clockwise as seen on screen), and the outline is seen back through the calibration.
 * Returns {polygon, handle, turn, note}: the outline and the turn handle in frame fractions, `turn` what
 * flatAngle needs to turn it by dragging that handle.
 */
export const shapeOnPitch = (item, calibration) => {
  if (item.points.length < 2) return null;
  const [a, b] = [calibration.toPitch(item.points[0]), calibration.toPitch(item.points[1])];
  if (!finite(a) || !finite(b)) return null;
  const centre = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const half = [Math.abs(a[0] - b[0]) / 2, Math.abs(a[1] - b[1]) / 2];
  if (!(half[0] > 0.1 && half[1] > 0.1 && half[0] < 120 && half[1] < 120)) return null;
  const sense = screenSense(centre, calibration);
  if (!sense) return null;
  const turn = (item.geometry?.angle || 0) * sense.sign * DEGREES;
  const [sin, cos] = [Math.sin(turn), Math.cos(turn)];
  const place = ([dx, dy]) => calibration.toFrame([centre[0] + dx * cos - dy * sin, centre[1] + dx * sin + dy * cos]);
  const polygon = (UNIT_OUTLINES[item.geometry?.shape] || UNIT_OUTLINES.rect)
    .map(([u, v]) => place([(u - 0.5) * 2 * half[0], sense.up * (0.5 - v) * 2 * half[1]]));
  const handle = place([0, sense.up * (half[1] + 2)]);
  if (!polygon.every(sane) || !sane(handle)) return null;
  return { polygon, handle, turn: { centre, ...sense }, note: `${(half[0] * 2).toFixed(1)} × ${(half[1] * 2).toFixed(1)} m on the pitch.` };
};

/** The angle in degrees a flat shape turns to when its turn handle is dragged to `point` (frame fractions), or null. */
export const flatAngle = (turn, point, calibration) => {
  const spot = calibration.toPitch(point);
  if (!finite(spot)) return null;
  const heading = Math.atan2(spot[1] - turn.centre[1], spot[0] - turn.centre[0]) - (turn.up * Math.PI) / 2;
  const degrees = (((heading / DEGREES) * turn.sign + 540) % 360) - 180;
  return Math.round(degrees * 10) / 10;
};

/**
 * Text laid on the grass: where it starts (metres), the pitch directions its lines and its line-feeds run,
 * and how many metres a frame width is across at that spot, so the drawing can lay its pixels on the pitch.
 * `along` is the pitch axis that runs most to the right on screen and `across` the other one that runs most down.
 */
export const textOnPitch = (item, calibration) => {
  const point = item.points[0];
  const origin = calibration.toPitch(point);
  const metresPerWidth = item.flatScale || metresAcross(point, calibration);
  if (!finite(origin) || !(metresPerWidth > 0.5 && metresPerWidth < 400)) return null;
  const screen = (direction) => {
    const there = calibration.toFrame([origin[0] + direction[0], origin[1] + direction[1]]);
    return finite(there) ? [there[0] - point[0], there[1] - point[1]] : null;
  };
  const axes = [[1, 0], [-1, 0], [0, 1], [0, -1]].map((direction) => ({ direction, on: screen(direction) })).filter((axis) => axis.on);
  if (axes.length < 4) return null;
  const along = axes.reduce((best, axis) => (axis.on[0] > best.on[0] ? axis : best));
  const sideways = axes.filter((axis) => Math.abs(axis.direction[0]) !== Math.abs(along.direction[0]));
  const across = sideways.reduce((best, axis) => (axis.on[1] > best.on[1] ? axis : best));
  return { origin, along: along.direction, across: across.direction, metresPerWidth, toFrame: (metres) => calibration.toFrame(metres),
    note: `${metresPerWidth.toFixed(0)} m across the picture here; the text is laid on the grass.` };
};

/**
 * Items as drawItem draws them: a flat ring, arrow, shape or text, an offside line or a measure gets `projected`
 * (frame fractions) when the clip has a calibration; without one a flat drawing is drawn as an
 * ordinary one. The document's own items are never changed.
 */
export const projectItems = (items, calibration) => (calibration ? items.map((item) => {
  if (!isFlat(item) || !item.points.every(Array.isArray)) return item; // a point still linked is not placed yet
  let projected;
  if (item.kind === "ring") projected = ringOnPitch(item.points[0], item.geometry?.rx || 0, calibration);
  else if (item.kind === "offside") projected = offsideOnPitch(item.points[0], calibration);
  else if (item.kind === "measure") projected = measureOnPitch(item.points[0], item.points[item.points.length - 1], calibration);
  else if (item.kind === "shape") projected = shapeOnPitch(item, calibration);
  else if (item.kind === "text") { const text = textOnPitch(item, calibration); projected = text && { text, note: text.note }; }
  else if (item.kind !== "arrow") return item; // a line, stroke or zone is as drawn: it only keeps its place as the camera moves
  else projected = arrowOnPitch(item.points[0], item.points[item.points.length - 1], calibration, nearTip(item));
  return projected ? { ...item, projected } : item;
}) : items);

/** A point just short of a bent arrow's tip, on its curve (frame fractions; the curve is worked out at 16:9). */
const nearTip = (item) => {
  const bend = item.geometry?.bend;
  if (!Array.isArray(bend) || item.points.length !== 2) return item.points[0];
  const [a, b] = item.points.map(([x, y]) => [x * 16 / 9, y]);
  const curve = curvePoints(a, b, bend);
  const [x, y] = curve[Math.max(0, curve.length - 4)];
  return [x * 9 / 16, y];
};

/** Metres on the pitch per fraction of the frame width, sideways at `point` (null off the pitch). */
/**
 * Flat text taken from `placed` (as placeFlat carried it to another frame) and laid down again on that frame's
 * `calibration`: the text size that keeps it as big on the grass, or null when nothing needs to change.
 */
export const rebasedTextSize = (placed, calibration) => {
  if (placed.kind !== "text" || !placed.flatScale || !Array.isArray(placed.points[0])) return null;
  const after = metresAcross(placed.points[0], calibration);
  if (!after) return null;
  return Math.max(8, Math.min(160, Math.round(((placed.style?.size ?? 40) * placed.flatScale) / after)));
};

const metresAcross = (point, calibration) => {
  const middle = calibration.toPitch(point);
  const side = calibration.toPitch([point[0] + 0.01, point[1]]);
  return finite(middle) && finite(side) ? Math.hypot(side[0] - middle[0], side[1] - middle[1]) / 0.01 : null;
};

/**
 * A flat drawing placed for `frame` through the clip's pitch track (camera.js): its points moved from
 * the frame it was drawn on to where the same spots of grass are now, and a ring's size kept in metres.
 * Once the camera is followed, a frame without a pitch (after a cut) gives the item marked `offPitch`:
 * its grass is not in the picture, so it is not drawn. Other drawings are given as they are.
 */
export const placeFlat = (item, track, frame) => {
  if (!track || !isFlat(item)) return item;
  const now = track.at(frame)?.calibration;
  if (!now && track.followed) return { ...item, offPitch: true };
  const anchor = item.at ?? track.keys[0];
  const then = anchor === undefined ? null : track.at(anchor)?.calibration;
  if (!now || !then || now === then) return item;
  // Fixed points keep their grass; a point linked to a player is left alone (the player is found on each frame).
  const points = item.points.map((point) => {
    if (!Array.isArray(point)) return point;
    const metres = then.toPitch(point);
    return metres && now.toFrame(metres);
  });
  if (!points.every((point) => !Array.isArray(point) || finite(point))) return item;
  const placed = { ...item, points };
  if (item.kind === "text" && Array.isArray(item.points[0])) { // its size on the grass stays as it was drawn
    const before = metresAcross(item.points[0], then);
    if (!before) return item;
    placed.flatScale = before;
  }
  if (item.kind === "ring" && item.geometry && Array.isArray(item.points[0])) {
    const before = metresAcross(item.points[0], then);
    const after = metresAcross(points[0], now);
    if (!before || !after) return item;
    const rx = (item.geometry.rx * before) / after;
    placed.geometry = { ...item.geometry, rx, ry: (item.geometry.ry * rx) / item.geometry.rx };
  }
  return placed;
};
