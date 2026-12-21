// Bent lines and arrows (ui/annotate/shapes.js, document.js, flat.js): the curve passes through the handle the
// analyst drags off the line, keeps its shape as the ends move, and straightens when dragged back onto the line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dragHandle, moveItem, newItem } from "../ui/annotate/document.js";
import { bendFor, bendPoint, curvePoints, drawItem, handlesFor, hitTest } from "../ui/annotate/shapes.js";
import { arrowOnPitch, projectItems } from "../ui/annotate/flat.js";

const W = 1920;
const H = 1080;
const ASPECT = W / H;
const near = (actual, expected, tolerance, message) => assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} vs ${expected}`);
const line = (kind = "line") => newItem(kind, [[0.2, 0.5], [0.8, 0.5]], { from: 0, to: 2 });
const bendHandle = (item) => handlesFor(item, ASPECT).find((handle) => handle.index === "bend");

// Records the path a drawing strokes and the arrow head it fills.
const recorder = () => {
  const paths = [];
  let path = [];
  return {
    paths,
    ctx: new Proxy({}, {
      get(target, key) {
        if (key === "beginPath") return () => { path = []; };
        if (key === "moveTo" || key === "lineTo") return (x, y) => path.push([x, y]);
        if (key === "stroke") return () => paths.push({ kind: "stroke", path });
        if (key === "fill") return () => paths.push({ kind: "fill", path });
        if (key in target) return target[key];
        return () => {};
      },
      set(target, key, value) { target[key] = value; return true; },
    }),
  };
};

test("a straight line or arrow has a bend handle in its middle", () => {
  for (const kind of ["line", "arrow"]) {
    const handle = bendHandle(line(kind));
    assert.deepEqual(handle.point.map((v) => Math.round(v * 1e6) / 1e6), [0.5, 0.5], kind);
  }
  assert.equal(handlesFor(newItem("freehand", [[0.1, 0.1], [0.2, 0.2]], { from: 0, to: 1 }), ASPECT).length, 0);
});

test("dragging the handle bends the line through it; dragged back onto the line it is straight again", () => {
  const bent = dragHandle(line(), "bend", [0.5, 0.3], ASPECT);
  assert.deepEqual(bent.points, line().points, "the ends stay where they are");
  const [along, across] = bent.geometry.bend;
  near(along, 0.5, 1e-6, "halfway along");
  assert.ok(across < 0, "up the picture is to the line's left");
  const handle = bendHandle(bent).point;
  near(handle[0], 0.5, 1e-4, "handle x");
  near(handle[1], 0.3, 1e-4, "handle y");
  // The curve passes through the handle.
  const curve = curvePoints([0.2 * W, 0.5 * H], [0.8 * W, 0.5 * H], bent.geometry.bend);
  assert.ok(curve.length > 10);
  const closest = Math.min(...curve.map(([x, y]) => Math.hypot(x - 0.5 * W, y - 0.3 * H)));
  assert.ok(closest < 2, `the curve misses the handle by ${closest} px`);
  const straight = dragHandle(bent, "bend", [0.5, 0.505], ASPECT);
  assert.equal("geometry" in straight, false, "a bend this small snaps straight");
});

test("the bend keeps its shape when an end moves or the line is moved whole", () => {
  const bent = dragHandle(line(), "bend", [0.35, 0.3], ASPECT);
  const moved = moveItem(bent, 0.1, 0.1);
  assert.deepEqual(moved.geometry, bent.geometry);
  const stretched = dragHandle(bent, 1, [0.9, 0.7], ASPECT);
  assert.deepEqual(stretched.geometry, bent.geometry, "an end moves; the bend is relative to the ends");
  const [a, b] = [[0, 0], [3, 1]];
  const back = bendFor(a, b, bendPoint(a, b, [0.3, -0.4]));
  near(back[0], 0.3, 1e-9, "along");
  near(back[1], -0.4, 1e-9, "across");
});

test("a bent line is drawn and picked along its curve, not along the straight line", () => {
  const bent = dragHandle(line(), "bend", [0.5, 0.2], ASPECT);
  const { ctx, paths } = recorder();
  drawItem(ctx, bent, W, H);
  const stroke = paths.find((each) => each.kind === "stroke").path;
  assert.ok(stroke.length > 10, "drawn as a curve");
  near(Math.min(...stroke.map(([, y]) => y)), 0.2 * H, 2, "it reaches the handle");
  assert.ok(hitTest(bent, 0.5 * W, 0.2 * H, W, H), "picked at the top of the curve");
  assert.equal(hitTest(bent, 0.5 * W, 0.5 * H, W, H), false, "not where the straight line was");
  assert.ok(hitTest(line(), 0.5 * W, 0.5 * H, W, H), "a straight line is picked where it is");
});

test("a bent arrow's head points along the curve at its tip", () => {
  const bent = dragHandle(line("arrow"), "bend", [0.5, 0.2], ASPECT);
  const { ctx, paths } = recorder();
  drawItem(ctx, bent, W, H);
  const head = paths.find((each) => each.kind === "fill").path;
  const [tip, left, right] = head;
  near(tip[0], 0.8 * W, 1, "tip x");
  near(tip[1], 0.5 * H, 1, "tip y");
  // The curve comes down into the tip, so the head's back is up and to the left of it, not straight left.
  const back = [(left[0] + right[0]) / 2, (left[1] + right[1]) / 2];
  const angle = (Math.atan2(tip[1] - back[1], tip[0] - back[0]) * 180) / Math.PI;
  assert.ok(angle > 20 && angle < 70, `the head points down the curve, at ${angle}°`);
  // Half drawn (the draw-in animation): the tip is on the curve, part way.
  const half = recorder();
  drawItem(half.ctx, bent, W, H, { alpha: 1, draw: 0.5, scale: 1, offsetY: 0, pulse: null });
  const [halfTip] = half.paths.find((each) => each.kind === "fill").path;
  near(halfTip[0], 0.5 * W, 6, "half way along is the middle");
  near(halfTip[1], 0.2 * H, 6, "at the top of the curve");
});

test("a flat bent arrow's head lies along the curve on the grass", () => {
  const calibration = { toPitch: (p) => [p[0] * 100, p[1] * 60], toFrame: (p) => [p[0] / 100, p[1] / 60] };
  const bent = { ...dragHandle(line("arrow"), "bend", [0.5, 0.2], ASPECT), style: { flat: true } };
  const [projected] = projectItems([bent], calibration);
  const straight = projectItems([{ ...line("arrow"), style: { flat: true } }], calibration)[0];
  const [tip, left, right] = projected.projected.head;
  assert.deepEqual(tip.map((v) => Math.round(v * 1e6) / 1e6), [0.8, 0.5]);
  assert.notDeepEqual(projected.projected.neck, straight.projected.neck, "the bend turns the head");
  assert.ok(projected.projected.neck[1] < 0.5, "it comes down into the tip");
  assert.ok(left && right);
  assert.equal(arrowOnPitch([0.2, 0.5], [0.8, 0.5], calibration, [0.8, 0.5]), null, "no direction at all");
});
