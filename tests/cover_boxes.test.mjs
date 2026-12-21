// Cover boxes over a player: cleaning, new boxes, dragging and resizing inside the picture, and where the picture is.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_BOXES, cleanBoxes, dragBox, newBox, pictureRect } from "../ui/cover-boxes.js";

test("boxes are kept inside the picture, as the engine keeps them", () => {
  assert.deepEqual(cleanBoxes([{ x: 0.9, y: -1, w: 0.5, h: 0.3, style: "blur" }]), [{ x: 0.9, y: 0, w: 0.1, h: 0.3, style: "blur" }]);
  assert.deepEqual(cleanBoxes([{ x: 0, y: 0, w: 0.005, h: 0.5 }, { x: "a" }, null]), []);
  assert.equal(cleanBoxes([{ x: 0, y: 0, w: 0.2, h: 0.2, style: "odd" }])[0].style, "black");
  assert.equal(cleanBoxes(Array(20).fill({ x: 0, y: 0, w: 0.2, h: 0.2 })).length, MAX_BOXES);
  assert.deepEqual(cleanBoxes("nope"), []);
});

test("a new box starts in the middle, the next one steps away from the last", () => {
  const first = newBox([]);
  assert.deepEqual(first, { x: 0.4, y: 0.44, w: 0.2, h: 0.12, style: "blur" });
  const second = newBox([first], "black");
  assert.ok(second.x > first.x && second.y > first.y);
  assert.equal(second.style, "black");
  assert.ok(newBox([{ x: 0.95, y: 0.95, w: 0.05, h: 0.05 }]).x <= 0.8);
});

test("dragging moves a box but never out of the picture", () => {
  const box = { x: 0.4, y: 0.4, w: 0.2, h: 0.1, style: "blur" };
  assert.deepEqual(dragBox(box, "move", 0.1, -0.1), { ...box, x: 0.5, y: 0.30000000000000004 });
  const far = dragBox(box, "move", 5, 5);
  assert.equal(far.x + far.w, 1);
  assert.equal(far.y + far.h, 1);
  assert.equal(dragBox(box, "move", -5, -5).x, 0);
});

test("a corner resizes from that corner, never below 1%", () => {
  const box = { x: 0.4, y: 0.4, w: 0.2, h: 0.2, style: "black" };
  const grown = dragBox(box, "se", 0.1, 0.1);
  assert.equal(grown.x, 0.4);
  assert.ok(Math.abs(grown.w - 0.3) < 1e-9 && Math.abs(grown.h - 0.3) < 1e-9);
  const fromTopLeft = dragBox(box, "nw", -0.1, -0.1);
  assert.ok(Math.abs(fromTopLeft.x - 0.3) < 1e-9 && Math.abs(fromTopLeft.w - 0.3) < 1e-9);
  const crushed = dragBox(box, "ne", -1, 1);
  assert.ok(crushed.w >= 0.01 - 1e-9 && crushed.h >= 0.01 - 1e-9);
  const outside = dragBox(box, "se", 5, 5);
  assert.equal(outside.x + outside.w, 1);
});

test("the picture sits inside a letterboxed player", () => {
  assert.deepEqual(pictureRect(1600, 900, 1920, 1080), { left: 0, top: 0, width: 1600, height: 900 });
  // A 4:3 picture in a 16:9 player: bars at the sides.
  assert.deepEqual(pictureRect(1600, 900, 1440, 1080), { left: 200, top: 0, width: 1200, height: 900 });
  assert.equal(pictureRect(1600, 900, 0, 0), null);
});
