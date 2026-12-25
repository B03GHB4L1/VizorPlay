// The Shape tool's geometric shapes (ui/annotate/shapes.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { SHAPES, hitTest, shapeOutline } from "../ui/annotate/shapes.js";
import { newItem } from "../ui/annotate/document.js";

test("every shape fills the box between its two corners, whichever way it was dragged", () => {
  for (const name of Object.keys(SHAPES)) {
    for (const [a, b] of [[[0.2, 0.3], [0.6, 0.7]], [[0.6, 0.7], [0.2, 0.3]], [[0.6, 0.3], [0.2, 0.7]]]) {
      const outline = shapeOutline(name, a, b);
      const xs = outline.map((p) => p[0]);
      const ys = outline.map((p) => p[1]);
      for (const [value, expected] of [[Math.min(...xs), 0.2], [Math.max(...xs), 0.6], [Math.min(...ys), 0.3], [Math.max(...ys), 0.7]]) {
        assert.ok(Math.abs(value - expected) < 1e-9, `${name}: ${value} vs ${expected}`);
      }
    }
  }
  assert.equal(shapeOutline("rect", [0, 0], [1, 1]).length, 4);
  assert.equal(shapeOutline("star", [0, 0], [1, 1]).length, 10);
  assert.equal(shapeOutline("unknown", [0, 0], [1, 1]).length, 4, "an unknown name draws a rectangle");
});

test("a shape is hit inside its outline, not in the empty corners of its box", () => {
  const shape = (name) => newItem("shape", [[0.2, 0.2], [0.6, 0.6]], { from: 0, to: 1, geometry: { shape: name } });
  const [w, h] = [1000, 1000];
  assert.ok(hitTest(shape("ellipse"), 400, 400, w, h));
  assert.ok(!hitTest(shape("ellipse"), 215, 215, w, h, 2), "the ellipse leaves the box's corners empty");
  assert.ok(hitTest(shape("rect"), 215, 215, w, h, 2));
  assert.ok(hitTest(shape("triangle"), 400, 590, w, h));
  assert.ok(!hitTest(shape("triangle"), 230, 230, w, h, 2));
  assert.ok(hitTest(shape("star"), 400, 420, w, h, 2), "the star's middle");
  assert.ok(!hitTest(shape("star"), 250, 250, w, h, 2), "between its points");
  assert.ok(!hitTest(shape("diamond"), 215, 585, w, h, 2));
});

test("a new shape keeps which shape it is, and draws in by default like a zone", () => {
  const item = newItem("shape", [[0.1, 0.1], [0.3, 0.4]], { from: 0, to: 2, geometry: { shape: "hexagon" } });
  assert.deepEqual(item.geometry, { shape: "hexagon" });
  assert.equal(item.style.fill, "#ffffff");
  assert.equal(newItem("shape", [[0.1, 0.1], [0.3, 0.4]], { from: 0, to: 2 }).geometry.shape, "rect");
});

// Turning a drawn shape: a handle above it, an angle kept in its geometry, drawn and hit as turned.
import { angleFor, handlesFor as shapeHandles, hitTest as shapeHit, rotationHandle, shapePolygon } from "../ui/annotate/shapes.js";
import { dragHandle as dragShapeHandle, newItem as newShape } from "../ui/annotate/document.js";

test("a shape's turn handle sits above its box and turning moves its corners", () => {
  const rect = newShape("shape", [[0.2, 0.3], [0.6, 0.5]], { from: 0, to: 2, geometry: { shape: "rect" } });
  const [w, h] = [1600, 900];
  const handle = shapeHandles(rect, w / h).find(({ index }) => index === "rot");
  assert.ok(handle, "a shape has a turn handle");
  assert.ok(handle.point[1] < 0.3, "above the top edge");
  assert.ok(Math.abs(handle.point[0] - 0.4) < 1e-9, "over the middle");
  // Drag the handle out to the right of the middle: a quarter turn clockwise.
  const turned = dragShapeHandle(rect, "rot", [0.4 + 0.2, 0.4], w / h);
  assert.equal(turned.geometry.angle, 90);
  assert.equal(rect.geometry.angle, undefined, "the original is not changed");
  const flat = shapePolygon(rect, [[0.2 * w, 0.3 * h], [0.6 * w, 0.5 * h]]);
  const quarter = shapePolygon(turned, [[0.2 * w, 0.3 * h], [0.6 * w, 0.5 * h]]);
  const extent = (points, axis) => Math.max(...points.map((p) => p[axis])) - Math.min(...points.map((p) => p[axis]));
  assert.ok(Math.abs(extent(flat, 0) - extent(quarter, 1)) < 1e-6, "its width becomes its height");
  assert.ok(Math.abs(extent(flat, 1) - extent(quarter, 0)) < 1e-6, "and its height its width");
  // A point that is inside the box only after the turn is hit.
  const [cx, cy] = [0.4 * w, 0.4 * h];
  const inside = [cx, cy - extent(flat, 0) / 2 + 10];
  assert.ok(!shapeHit(rect, inside[0], inside[1], w, h, 0));
  assert.ok(shapeHit(turned, inside[0], inside[1], w, h, 0));
  // The handle follows the turn; dragging it back to straight removes the angle.
  const after = rotationHandle(turned, w / h);
  assert.ok(after[0] > 0.45 && Math.abs(after[1] - 0.4) < 1e-9, "now out to the right of the middle");
  assert.equal(angleFor(turned, [0.4, 0.1], w / h), 0);
  assert.equal(dragShapeHandle(turned, "rot", [0.4, 0.1], w / h).geometry.angle, undefined);
});

// ---- Vignette and magnifier ----
import { OVAL_KINDS, drawItem, handlesFor, lensSpecs } from "../ui/annotate/shapes.js";
import { animation } from "../ui/annotate/timeline.js";
import { roundGeometry, tallGeometry } from "../ui/annotate/document.js";

const lens = (kind, extra = {}) => newItem(kind, [[0.5, 0.5]], { from: 0, to: 2, geometry: kind === "magnifier" ? roundGeometry(0.06, 16 / 9) : tallGeometry(0.1, 16 / 9), ...extra });

test("a lens is a circle on screen and a vignette is a taller oval", () => {
  const round = roundGeometry(0.06, 16 / 9);
  assert.ok(Math.abs(round.rx * 1600 - round.ry * 900) < 2, "equal pixels across both ways");
  const tall = tallGeometry(0.1, 16 / 9);
  assert.ok(tall.ry * 900 > tall.rx * 1600);
});

test("both are ovals: hit inside, sized by the handle on the right", () => {
  for (const kind of ["vignette", "magnifier"]) {
    const item = lens(kind);
    assert.ok(OVAL_KINDS.has(kind));
    assert.ok(hitTest(item, 800, 450, 1600, 900));
    assert.ok(!hitTest(item, 100, 100, 1600, 900));
    const handle = handlesFor(item).find((entry) => entry.index === "r");
    assert.ok(handle && Math.abs(handle.point[0] - (0.5 + item.geometry.rx)) < 1e-9);
  }
});

test("a magnifier shows the video under it enlarged, a vignette needs no video", () => {
  const calls = [];
  const gradient = { addColorStop() {} };
  const ctx = new Proxy({}, { get: (_, name) => (name === "createRadialGradient" ? () => gradient : name === "canvas" ? "drawings" : (...args) => calls.push([name, args])), set: () => true });
  globalThis.document ||= { createElement: () => ({ getContext: () => ctx }) }; // the lens's own sheet records its calls too
  const source = { videoWidth: 1600, videoHeight: 900 };
  drawItem(ctx, lens("magnifier", { style: { zoom: 2 } }), 1600, 900, undefined, source);
  const image = calls.find(([name]) => name === "drawImage");
  assert.ok(image, "the picture under the lens is drawn");
  const [, sx, sy, sw, sh, dx, dy, dw, dh] = image[1];
  assert.ok(Math.abs(sw * 2 - dw) < 1e-6 && Math.abs(sh * 2 - dh) < 1e-6, "twice as large as the part it reads");
  assert.ok(Math.abs(sx + sw / 2 - 800) < 1 && Math.abs(sy + sh / 2 - 450) < 1, "about the same centre");
  assert.deepEqual([dx, dy], [0, 0], "put together on the lens's own sheet");
  const second = calls.filter(([name]) => name === "drawImage")[1][1];
  assert.deepEqual(second, ["drawings", ...image[1].slice(1)], "then the drawings under it, enlarged the same");
  calls.length = 0;
  drawItem(ctx, lens("magnifier"), 1600, 900);
  assert.equal(calls.find(([name]) => name === "drawImage")[1][0], "drawings", "without video the drawings are still enlarged");
  calls.length = 0;
  const box = (style) => newItem("shape", [[0.2, 0.2], [0.6, 0.7]], { from: 0, to: 2, geometry: { shape: "rect" }, style });
  drawItem(ctx, box({}), 1600, 900, undefined, source);
  assert.ok(!calls.some(([name]) => name === "drawImage"), "a plain shape enlarges nothing");
  drawItem(ctx, box({ magnify: true, zoom: 3 }), 1600, 900, undefined, source);
  assert.ok(calls.some(([name]) => name === "drawImage"));
  calls.length = 0;
  drawItem(ctx, lens("vignette"), 1600, 900);
  assert.ok(calls.some(([name]) => name === "fillRect") && !calls.some(([name]) => name === "drawImage"));
});

test("a vignette's width and height change apart, and it can be a box", async () => {
  const { dragHandle } = await import("../ui/annotate/document.js");
  const item = lens("vignette");
  const top = handlesFor(item).find((entry) => entry.index === "ry");
  assert.ok(top && Math.abs(top.point[1] - (0.5 - item.geometry.ry)) < 1e-9, "a handle on its top edge");
  const wider = dragHandle(item, "r", [0.5 + item.geometry.rx * 2, 0.5]);
  assert.equal(wider.geometry.ry, item.geometry.ry, "the side handle leaves the height");
  assert.ok(Math.abs(wider.geometry.rx - item.geometry.rx * 2) < 1e-6);
  const taller = dragHandle(item, "ry", [0.5, 0.1]);
  assert.equal(taller.geometry.rx, item.geometry.rx, "the top handle leaves the width");
  assert.ok(Math.abs(taller.geometry.ry - 0.4) < 1e-6);
  // A magnifier stays round: its one handle sizes both.
  const glass = lens("magnifier");
  assert.ok(!handlesFor(glass).some((entry) => entry.index === "ry"));
  const bigger = dragHandle(glass, "r", [0.5 + glass.geometry.rx * 2, 0.5]);
  assert.ok(Math.abs(bigger.geometry.ry - glass.geometry.ry * 2) < 1e-6);
  // The box: dark bands round a rounded box, cut out with even-odd fills; no oval gradient.
  const calls = [];
  const ctx = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, args]), set: () => true });
  drawItem(ctx, lens("vignette", { style: { fill: "#000000", fillOpacity: 0.6, softness: 0.5, outline: "box" } }), 1600, 900);
  const fills = calls.filter(([name]) => name === "fill");
  assert.ok(fills.length > 4 && fills.every(([, args]) => args[0] === "evenodd"));
  assert.ok(calls.some(([name]) => name === "arcTo") && !calls.some(([name]) => name === "createRadialGradient"));
  calls.length = 0;
  drawItem(ctx, lens("vignette", { style: { fill: "#000000", fillOpacity: 0.6, softness: 0, outline: "box" } }), 1600, 900);
  assert.equal(calls.filter(([name]) => name === "fill").length, 1, "a hard edge is one cut-out");
});

test("the engine is told where each visible magnifier is, in output pixels", () => {
  const item = lens("magnifier", { style: { zoom: 3 } });
  const state = animation(item, 1);
  const [spec] = lensSpecs([item, state, lens("vignette"), animation(lens("vignette"), 1)], 1600, 900);
  assert.equal(spec.length, 6);
  assert.deepEqual([spec[0], spec[1]], [800, 450]);
  assert.equal(spec[4], 3);
  assert.equal(spec[5], 1);
  assert.deepEqual(lensSpecs([item, null], 1600, 900), [], "not shown: no lens");
});

test("any shape can be a magnifier: its outline goes to the engine", async () => {
  const { dragHandle, createDocument } = await import("../ui/annotate/document.js");
  const shown = (item) => lensSpecs([item, animation(item, 1)], 1000, 500)[0];
  const area = (kind, points, style, geometry) => newItem(kind, points, { from: 0, to: 2, style, geometry });
  const corners = [[0.2, 0.2], [0.6, 0.8]];
  assert.equal(shown(area("shape", corners, {}, { shape: "rect" })), undefined, "only with Magnify on");
  assert.deepEqual(shown(area("shape", corners, { magnify: true, zoom: 3 }, { shape: "rect" })),
    [400, 250, 200, 150, 3, 1, [[200, 100], [600, 100], [600, 400], [200, 400]]]);
  assert.deepEqual(shown(area("zone", [[0.1, 0.2], [0.3, 0.2], [0.3, 0.6]], { magnify: true, zoom: 2 })),
    [200, 200, 100, 100, 2, 1, [[100, 100], [300, 100], [300, 300]]]);
  // The magnifier itself in another shape, about its middle, with its width and height set apart.
  const glass = lens("magnifier", { geometry: { rx: 0.1, ry: 0.1, shape: "rect" } });
  assert.deepEqual(shown(glass), [500, 250, 100, 50, 2, 1, [[400, 200], [600, 200], [600, 300], [400, 300]]]);
  assert.ok(handlesFor(glass).some((entry) => entry.index === "ry"));
  assert.deepEqual(dragHandle(glass, "r", [0.8, 0.5]).geometry, { rx: 0.3, ry: 0.1, shape: "rect" });
  assert.ok(hitTest(glass, 405, 205, 1000, 500), "the corners of a rectangle are part of it");
  assert.ok(!hitTest(lens("magnifier", { geometry: { rx: 0.1, ry: 0.1 } }), 405, 205, 1000, 500));
  // What it is over is chosen by its place in the list.
  const doc = createDocument({ version: 1, items: [{ id: "a" }, { id: "b" }, { id: "c" }], freezes: [] });
  doc.restack("a", true);
  assert.deepEqual(doc.items.map((item) => item.id), ["b", "c", "a"]);
  doc.restack("c", false);
  assert.deepEqual(doc.items.map((item) => item.id), ["c", "b", "a"]);
  doc.undo();
  assert.deepEqual(doc.items.map((item) => item.id), ["b", "c", "a"]);
});
