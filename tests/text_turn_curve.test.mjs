// Text can be turned, curved and set in other fonts (ui/annotate/shapes.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { TEXT_FONTS, drawItem, handlesFor, hitTest, textAngleFor, textBounds, textFont, textTurnHandle } from "../ui/annotate/shapes.js";
import { dragHandle, newItem } from "../ui/annotate/document.js";

const [w, h] = [1600, 900];
const measure = (line) => line.length * 20; // every letter 20 px wide at any size
const text = (style = {}, words = "HELLO WORLD") => newItem("text", [[0.5, 0.5]], { from: 0, to: 1, text: words, style });

test("every font names a stack that ends in a generic family, and the item's font is the one used", () => {
  assert.ok(Object.keys(TEXT_FONTS).length >= 8);
  for (const { label, stack } of Object.values(TEXT_FONTS)) {
    assert.ok(label && /(serif|monospace|cursive)\s*$/.test(stack), stack);
  }
  assert.match(textFont(text({ font: "mono" }), 1), /Consolas/);
  assert.match(textFont(text({ font: "script" }), 1), /Segoe Script/);
  assert.match(textFont(text({ font: "nonsense" }), 1), /Segoe UI/, "an unknown font falls back to the default");
  assert.match(textFont(text(), 1), /Segoe UI/);
});

test("a turned text is hit where it is drawn, not where it was", () => {
  const upright = text();
  const [left, top, right, bottom] = textBounds(upright, w, h, measure);
  const turned = text({ angle: 90 });
  const [tl, tt, tr, tb] = textBounds(turned, w, h, measure);
  // Turned a quarter clockwise about its top-left corner, it hangs down and to the left of the corner.
  assert.ok(Math.abs(tr - left) < 1 && Math.abs(tl - (left - (bottom - top))) < 1, "it now sits left of the corner");
  assert.ok(Math.abs(tt - top) < 1 && Math.abs(tb - (top + (right - left))) < 1, "its length now runs down");
  const x = left - (bottom - top) / 2;
  const y = top + (right - left) / 2;
  assert.equal(hitTest(turned, x, y, w, h, 0, measure), true);
  assert.equal(hitTest(upright, x, y, w, h, 0, measure), false);
  assert.equal(hitTest(turned, left + (right - left) / 2, top + 5, w, h, 0, measure), false, "its old place is empty");
});

test("curving text bends it up for an arch and down for a sag, and leaves straight text alone", () => {
  const straight = textBounds(text(), w, h, measure);
  const arch = textBounds(text({ curve: 80 }), w, h, measure);
  const sag = textBounds(text({ curve: -80 }), w, h, measure);
  assert.ok(arch[3] - arch[1] > straight[3] - straight[1], "an arch is taller than a line");
  assert.ok(arch[2] - arch[0] < straight[2] - straight[0] + 40, "its width does not grow beyond the words'");
  assert.ok(sag[3] - sag[1] > straight[3] - straight[1], "a sag is taller than a line");
  assert.equal(textBounds(text({ curve: 0 }), w, h, measure).join(), straight.join());
});

test("curved text draws each letter on its own and bends the middle away from the ends", () => {
  const calls = [];
  const ctx = new Proxy({ measureText: (line) => ({ width: line.length * 20 }), save() {}, restore() {}, translate: (x, y) => calls.push(["translate", x, y]),
    rotate: (a) => calls.push(["rotate", a]), fillText: (letter) => calls.push(["fill", letter]), strokeText: (letter) => calls.push(["stroke", letter]) },
  { get: (target, key) => (key in target ? target[key] : () => {}), set: (target, key, value) => { target[key] = value; return true; } });
  drawItem(ctx, text({ curve: 60, background: null }, "ABCDE"), w, h);
  assert.deepEqual(calls.filter((call) => call[0] === "fill").map((call) => call[1]), ["A", "B", "C", "D", "E"]);
  const turns = calls.filter((call) => call[0] === "rotate").map((call) => call[1]);
  assert.ok(turns[0] < 0 && turns[turns.length - 1] > 0 && Math.abs(turns[2]) < 1e-9, "the ends lean away from the middle letter");
  const withBox = [];
  const boxed = new Proxy({ ...ctx, strokeText: (letter) => withBox.push(letter) }, { get: (target, key) => (key in target ? target[key] : () => {}), set: () => true });
  drawItem(boxed, text({ curve: 60, background: "#171817" }, "ABCDE"), w, h);
  assert.equal(withBox.length, 5, "a background becomes an edge round each letter");
});

test("the turn handle floats above the corner, follows the turn, and dragging it sets the angle", () => {
  const item = text();
  assert.deepEqual(handlesFor(item).map((handle) => handle.index), [0, "rot"]);
  const [x, y] = textTurnHandle(item);
  assert.ok(Math.abs(x - 0.5) < 1e-9 && y < 0.5);
  const turned = text({ angle: 90 });
  const [tx, ty] = textTurnHandle(turned);
  assert.ok(tx > 0.5 && Math.abs(ty - 0.5) < 1e-9, "turned a quarter, it sits to the right");
  assert.equal(textAngleFor(item, [0.5 + 0.1 / (16 / 9), 0.5]), 90);
  assert.equal(textAngleFor(item, [0.5, 0.3]), 0, "straight up is upright");
  assert.equal(textAngleFor(item, [0.5 + 0.001, 0.3]), 0, "near upright snaps upright");
  const dragged = dragHandle(item, "rot", [0.5, 0.7]);
  assert.equal(dragged.style.angle, 180);
  assert.equal(item.style.angle ?? 0, 0, "the original is untouched");
  assert.equal(dragged.points[0].join(), item.points[0].join());
});
