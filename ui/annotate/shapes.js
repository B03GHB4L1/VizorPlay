// Drawing and hit-testing for the analyst editor (docs/TELESTRATION_PLAN.md).
// Pure functions of an item and a canvas size, shared by the live view and
// screenshots so both draw exactly the same thing. Points are fractions of the
// frame; widths and text sizes are pixels on a 1080-pixel-high frame.

import { animation } from "./timeline.js";
import { LENGTH, LINES, WIDTH } from "./pitch.js";

export const TEXT_FONT = '"Segoe UI", "Helvetica Neue", Arial, system-ui, sans-serif';

/**
 * The type a text drawing can use. Each is a stack of fonts that ship with Windows, macOS or common Linux, so
 * nothing is bundled and the export (which draws with this same code) matches the screen; a computer with none of
 * them falls back to the generic family at the end of its stack.
 */
export const TEXT_FONTS = {
  sans: { label: "Clean", stack: TEXT_FONT },
  humanist: { label: "Humanist", stack: '"Gill Sans", "Gill Sans MT", Calibri, Optima, "Segoe UI", sans-serif' },
  geometric: { label: "Geometric", stack: '"Century Gothic", Futura, "Avenir Next", Avenir, "Trebuchet MS", sans-serif' },
  condensed: { label: "Condensed", stack: '"Bahnschrift Condensed", "Avenir Next Condensed", "Arial Narrow", "Helvetica Neue", sans-serif' },
  serif: { label: "Serif", stack: 'Georgia, "Iowan Old Style", "Times New Roman", serif' },
  editorial: { label: "Editorial", stack: '"Palatino Linotype", Palatino, "Book Antiqua", Baskerville, Georgia, serif' },
  mono: { label: "Technical", stack: '"Cascadia Mono", Consolas, Menlo, "SF Mono", "Courier New", monospace' },
};

export const DEFAULT_STYLE = {
  ring: { stroke: "#ffd400", width: 4, flat: false },
  spotlight: { fill: "#ffffff", fillOpacity: 0.3, stroke: "#ffffff", width: 3 },
  // A vignette darkens everything outside a soft oval round a player; a magnifier shows what is under it larger.
  vignette: { fill: "#000000", fillOpacity: 0.6, softness: 0.5, outline: "oval" },
  magnifier: { stroke: "#ffffff", width: 4, zoom: 2 },
  arrow: { stroke: "#ffd400", width: 5, dashed: false, flat: false },
  line: { stroke: "#ffffff", width: 4, dashed: true, flat: false },
  freehand: { stroke: "#ff4d4d", width: 5, flat: false },
  // text: angle is degrees clockwise about its top-left corner; curve is -100 (a smile) to 100 (an arch), 0 straight.
  text: { color: "#ffffff", background: "#171817", size: 40, font: "sans", angle: 0, curve: 0, bold: false, flat: false },
  // `magnify`: the area shows what is under it larger (`zoom` times) in place of its fill.
  zone: { stroke: "#2f80ed", width: 3, magnify: false, zoom: 2, fill: "#2f80ed", pattern: "solid", fillOpacity: 0.25, flat: false },
  shape: { stroke: "#ffffff", width: 3, magnify: false, zoom: 2, fill: "#ffffff", pattern: "solid", fillOpacity: 0.15, dashed: false, flat: false },
  token: { fill: "#d6262e", color: "#ffffff", stroke: "#ffffff", size: 34, width: 2 },
  // P3: always on the pitch (flat), so they are read through the clip's calibration.
  offside: { stroke: "#ffd400", width: 4, dashed: false, flat: true },
  measure: { stroke: "#ffffff", width: 4, dashed: false, flat: true },
  // P3b: a small pitch in a corner of the picture with the followed players on it; `size` is its width in tens of pixels.
  minimap: { stroke: "#ffffff", width: 2, fill: "#1f6f3a", fillOpacity: 0.85, color: "#ffd400", home: "#d6262e", away: "#1f5fd1", size: 60 },
  // O3: a player lifted off a freeze. `stroke` is the glow under their feet, `fillOpacity` how strong it is (0: none),
  // `size` the name label's height.
  player: { stroke: "#2fe0c4", fillOpacity: 0.7, size: 26 },
  // A followed player: their tracking box, shown in the editor only; what viewers see is drawings linked to them,
  // and their name tag when `tag` is on (a small label over their head; `fill` its colour, `size` its text height).
  follow: { tag: false, fill: "#c8f135", size: 24 },
};

/**
 * Cut-outs of moved players (O3), by cut-out id: an image two halves wide, the grass patch for the old spot on the
 * left and the player on a see-through background on the right (ui/annotate/cutout.js). The editor loads them;
 * a moved player whose picture has not arrived yet is drawn as a dashed outline.
 */
export const CUTOUTS = new Map();

/** Where a moved player's picture goes now: [x0, y0, x1, y1] in fractions, the cut box shifted with their feet. */
export const playerBox = (item, point = item.points[0]) => {
  const [x0, y0, x1, y1] = item.cut.box;
  const [dx, dy] = [point[0] - item.cut.at[0], point[1] - item.cut.at[1]];
  return [x0 + dx, y0 + dy, x1 + dx, y1 + dy];
};

/** Kinds drawn as an oval on the picture, sized by geometry rx and ry (fractions of the frame's width and height). */
export const OVAL_KINDS = new Set(["ring", "spotlight", "vignette", "magnifier"]);

const MINIMAP_MARGIN = 4; // metres of grass drawn round the pitch's lines
/** A minimap's box in pixels on a w×h canvas: {x, y, width, height}; the point is its top-left corner. */
export const minimapBox = (item, w, h) => {
  const width = styleOf(item).size * 4 * scaleFor(h);
  const [x, y] = px(item.points[0], w, h);
  return { x, y, width, height: (width * (WIDTH + 2 * MINIMAP_MARGIN)) / (LENGTH + 2 * MINIMAP_MARGIN) };
};

/** Geometric shapes (the Shape tool): drawn in the box between two dragged corners. */
export const SHAPES = { rect: "Rectangle", ellipse: "Ellipse", triangle: "Triangle", diamond: "Diamond", pentagon: "Pentagon", hexagon: "Hexagon", star: "Star" };

// Each shape's outline in a unit box (0..1 both ways), filling it.
const fitBox = (points) => {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const [x0, y0] = [Math.min(...xs), Math.min(...ys)];
  const [w, h] = [Math.max(...xs) - x0 || 1, Math.max(...ys) - y0 || 1];
  return points.map(([x, y]) => [(x - x0) / w, (y - y0) / h]);
};
const around = (count, radius = () => 1) => fitBox(Array.from({ length: count }, (_, i) => {
  const angle = -Math.PI / 2 + (Math.PI * 2 * i) / count; // from the top, clockwise
  return [Math.cos(angle) * radius(i), Math.sin(angle) * radius(i)];
}));
export const UNIT_OUTLINES = {
  rect: [[0, 0], [1, 0], [1, 1], [0, 1]],
  ellipse: around(72),
  triangle: [[0.5, 0], [1, 1], [0, 1]],
  diamond: [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]],
  pentagon: around(5),
  hexagon: around(6),
  star: around(10, (i) => (i % 2 ? 0.382 : 1)),
};

/** A shape's outline (closed polygon) in the box between corners `a` and `b`, in the same units as they are. */
export const shapeOutline = (name, a, b) => {
  const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
  const [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
  return (UNIT_OUTLINES[name] || UNIT_OUTLINES.rect).map(([u, v]) => [x0 + u * (x1 - x0), y0 + v * (y1 - y0)]);
};

/** Points turned `degrees` clockwise about `centre` (all in the same units; use pixels so a turn does not skew). */
const turned = (points, centre, degrees) => {
  const [sin, cos] = [Math.sin((degrees * Math.PI) / 180), Math.cos((degrees * Math.PI) / 180)];
  return points.map(([x, y]) => [centre[0] + (x - centre[0]) * cos - (y - centre[1]) * sin, centre[1] + (x - centre[0]) * sin + (y - centre[1]) * cos]);
};

/** A shape item's outline between its two corner `points` (pixels), turned by its `geometry.angle` about the box's middle. */
export const shapePolygon = (item, points) => {
  const outline = shapeOutline(item.geometry?.shape, points[0], points[1]);
  const angle = item.geometry?.angle || 0;
  return angle ? turned(outline, [(points[0][0] + points[1][0]) / 2, (points[0][1] + points[1][1]) / 2], angle) : outline;
};

const ROTATE_REACH = 0.05; // the turn handle floats this far (fractions of the frame height) above the shape's box

/**
 * Where the turn handle of a shape sits (frame fractions): above the top edge of its box, turned with it.
 * `aspect` is the frame's width over its height, so the turn is a true one on screen.
 */
export const rotationHandle = (item, aspect = 16 / 9) => {
  if (item.projected?.handle) return item.projected.handle; // flat on the pitch: above the top edge of the box on the grass
  const [a, b] = item.points;
  const mid = [((a[0] + b[0]) / 2) * aspect, (a[1] + b[1]) / 2];
  const reach = Math.abs(a[1] - b[1]) / 2 + ROTATE_REACH;
  const [turnedPoint] = turned([[mid[0], mid[1] - reach]], mid, item.geometry?.angle || 0);
  return [turnedPoint[0] / aspect, turnedPoint[1]];
};

/** The angle in degrees a shape turns to when its turn handle is dragged to `point` (frame fractions). */
export const angleFor = (item, point, aspect = 16 / 9, flatAngle = null) => {
  if (item.projected?.turn && flatAngle) {
    const angle = flatAngle(item.projected.turn, point);
    if (angle !== null) return angle;
  }
  const [a, b] = item.points;
  const mid = [((a[0] + b[0]) / 2) * aspect, (a[1] + b[1]) / 2];
  let degrees = (Math.atan2(point[1] - mid[1], point[0] * aspect - mid[0]) * 180) / Math.PI + 90;
  degrees = ((degrees + 540) % 360) - 180; // -180..180
  return Math.round(degrees * 10) / 10;
};

/** Zone fills: a wash of colour, or lines across the zone (hatching). */
export const PATTERNS = { solid: "Solid", lines: "Lines", cross: "Crossed lines" };

/** Diagonal lines across the zone's box, clipped to the zone by the caller. Spacing follows the frame height. */
const hatch = (ctx, points, h, angles) => {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const gap = Math.max(5, h * 0.018);
  const reach = right - left + bottom - top;
  ctx.beginPath();
  angles.forEach((slope) => {
    // Lines x - slope*y = c, for every c that crosses the box.
    const low = slope > 0 ? left - slope * bottom : left - slope * top;
    for (let c = low - gap; c <= low + reach + gap; c += gap) {
      ctx.moveTo(c + slope * top, top);
      ctx.lineTo(c + slope * bottom, bottom);
    }
  });
  ctx.stroke();
};

export const styleOf = (item) => ({ ...DEFAULT_STYLE[item.kind], ...(item.style || {}) });
export const scaleFor = (height) => height / 1080;
export const visibleAt = (item, time) => animation(item, time) !== null;

const rgba = (hex, alpha) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
};

const px = (point, w, h) => [point[0] * w, point[1] * h];

// Bent lines and arrows: a curve (a quadratic Bézier) through a handle the analyst drags off the straight line.
// The handle is kept as geometry.bend [along, across], relative to the two ends (`along` the share of the way from
// the first end, `across` how far off the line, both in lengths of the line), so the curve keeps its shape when an
// end is moved, follows a player or is carried with the camera. No bend: a straight line.
export const BENT_KINDS = new Set(["arrow", "line"]);
const CURVE_STEPS = 48;
const bendOf = (item) => (BENT_KINDS.has(item.kind) && Array.isArray(item.geometry?.bend) ? item.geometry.bend : null);

/** Where the bend handle sits for ends `a` and `b` (in one square space: pixels, or fractions scaled to the aspect). */
export const bendPoint = (a, b, bend = [0.5, 0]) => {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  return [a[0] + bend[0] * dx - bend[1] * dy, a[1] + bend[0] * dy + bend[1] * dx];
};

/** The bend [along, across] that puts the handle at `point`. */
export const bendFor = (a, b, point) => {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const length = dx * dx + dy * dy || 1;
  const [rx, ry] = [point[0] - a[0], point[1] - a[1]];
  return [(rx * dx + ry * dy) / length, (ry * dx - rx * dy) / length];
};

/** The curve from `a` to `b` through the bend handle, as points (just [a, b] when straight). */
export const curvePoints = (a, b, bend) => {
  if (!bend || !bend[1]) return [a, b];
  const through = bendPoint(a, b, bend);
  // A quadratic Bézier passes through `through` halfway when its control point is this.
  const control = [2 * through[0] - (a[0] + b[0]) / 2, 2 * through[1] - (a[1] + b[1]) / 2];
  const curve = [];
  for (let step = 0; step <= CURVE_STEPS; step += 1) {
    const t = step / CURVE_STEPS;
    const [u, v, k] = [(1 - t) * (1 - t), 2 * (1 - t) * t, t * t];
    curve.push([u * a[0] + v * control[0] + k * b[0], u * a[1] + v * control[1] + k * b[1]]);
  }
  return curve;
};

/** A line's or arrow's path in pixels: the curve when it is bent, its two ends when straight. */
const linePath = (item, points) => (bendOf(item) && points.length === 2 ? curvePoints(points[0], points[1], bendOf(item)) : points);

const pathLength = (path) => path.slice(1).reduce((sum, point, index) => sum + Math.hypot(point[0] - path[index][0], point[1] - path[index][1]), 0);

export const textLines = (item) => String(item.text || "").split("\n");

export const textFont = (item, scale) => {
  const style = styleOf(item);
  const family = (TEXT_FONTS[style.font] || TEXT_FONTS.sans).stack;
  return `${style.bold ? 700 : 500} ${Math.max(1, style.size * scale)}px ${family}`;
};

/** The text's box in pixels: {x, y, width, height}. `measure(line, font)` gives a line's width. */
export const textBox = (item, w, h, measure) => {
  const scale = scaleFor(h);
  const style = styleOf(item);
  const font = textFont(item, scale);
  const size = style.size * scale;
  const pad = size * 0.35;
  const lines = textLines(item);
  const widest = Math.max(...lines.map((line) => (measure ? measure(line, font) : line.length * size * 0.56)));
  const [x, y] = px(item.points[0], w, h);
  return { x, y, width: widest + pad * 2, height: lines.length * size * 1.25 + pad * 2, pad, size, font };
};

const textTurn = (item) => ((styleOf(item).angle || 0) * Math.PI) / 180;

/**
 * Curved text: each letter's place and turn, in the box's own pixels (origin at the box's top-left, before the text's
 * turn), and the rectangle that holds them. Null when the text is straight. A positive curve arches the words over
 * the top, a negative one lets them sag; the widest line spans |curve|% of a half circle and lines below keep
 * the same centre, so they stay parallel.
 */
const curvedLetters = (item, box, measure) => {
  const curve = styleOf(item).curve || 0;
  if (!curve) return null;
  const lines = textLines(item);
  const lineHeight = box.size * 1.25;
  const widthOf = (text) => (measure ? measure(text, box.font) : text.length * box.size * 0.56);
  const widths = lines.map(widthOf);
  const arch = curve > 0;
  const centreRadius = Math.max(...widths, 1) / Math.max((Math.abs(curve) / 100) * Math.PI, 0.01);
  const list = [];
  lines.forEach((line, row) => {
    const radius = Math.max(box.size, arch ? centreRadius - row * lineHeight : centreRadius + row * lineHeight);
    const letters = [...line];
    letters.forEach((letter, index) => {
      const along = widthOf(letters.slice(0, index).join("")) + widthOf(letter) / 2 - widths[row] / 2;
      const angle = along / radius;
      list.push({ letter, x: radius * Math.sin(angle), y: arch ? -radius * Math.cos(angle) : radius * Math.cos(angle), turn: arch ? angle : -angle });
    });
  });
  if (!list.length) return null;
  const xs = list.map((l) => l.x);
  const ys = list.map((l) => l.y);
  const [reachX, reachY] = [box.size * 0.6, box.size * 0.7];
  const shiftX = box.width / 2;
  const shiftY = -(Math.min(...ys) - reachY);
  list.forEach((l) => { l.x += shiftX; l.y += shiftY; });
  return { list, rect: { x0: Math.min(...xs) + shiftX - reachX, y0: 0, x1: Math.max(...xs) + shiftX + reachX, y1: Math.max(...ys) + shiftY + reachY } };
};

/** What a text drawing covers: its box, its letters when curved, the rectangle to hit or select, and its turn. */
const textShape = (item, w, h, measure) => {
  const box = textBox(item, w, h, measure);
  const curved = curvedLetters(item, box, measure);
  return { box, letters: curved?.list || null, rect: curved?.rect || { x0: 0, y0: 0, x1: box.width, y1: box.height }, turn: textTurn(item) };
};

const TURN_REACH = 0.07; // the turn handle floats this far (fractions of the frame height) above a text's top-left corner

/** Where a text's turn handle sits (frame fractions): above its top-left corner, turned with it. */
export const textTurnHandle = (item, aspect = 16 / 9) => {
  const angle = textTurn(item);
  const [x, y] = item.points[0];
  return [x + (Math.sin(angle) * TURN_REACH) / aspect, y - Math.cos(angle) * TURN_REACH];
};

/** The angle in degrees a text turns to when its turn handle is dragged to `point` (frame fractions); near upright it snaps upright. */
export const textAngleFor = (item, point, aspect = 16 / 9) => {
  const [x, y] = item.points[0];
  const degrees = (Math.atan2((point[0] - x) * aspect, -(point[1] - y)) * 180) / Math.PI;
  return Math.abs(degrees) < 2.5 ? 0 : Math.round(degrees * 10) / 10;
};

/**
 * The matrix that lays text on the grass, [a, b, c, d, e, f] for ctx.transform with the box's top-left as the
 * origin: its lines run along the pitch axis that heads right on screen, one metre-per-pixel scale both ways.
 * Null when the text is not flat or its corners are off the picture.
 */
export const flatTextMatrix = (item, w, h, box) => {
  const flat = item.projected?.text;
  if (!flat) return null;
  const perPixel = flat.metresPerWidth / w;
  const corner = (dx, dy) => {
    const there = flat.toFrame([flat.origin[0] + (flat.along[0] * dx + flat.across[0] * dy) * perPixel, flat.origin[1] + (flat.along[1] * dx + flat.across[1] * dy) * perPixel]);
    return there && Number.isFinite(there[0]) && Number.isFinite(there[1]) ? [there[0] * w, there[1] * h] : null;
  };
  const [tl, tr, bl] = [corner(0, 0), corner(box.width, 0), corner(0, box.height)];
  if (!tl || !tr || !bl) return null;
  return [(tr[0] - tl[0]) / box.width, (tr[1] - tl[1]) / box.width, (bl[0] - tl[0]) / box.height, (bl[1] - tl[1]) / box.height, tl[0], tl[1]];
};

/** A text drawing's pixel bounds [left, top, right, bottom], turned and curved as drawn, and laid on the grass when it is flat. */
export const textBounds = (item, w, h, measure) => {
  const { box, rect, turn } = textShape(item, w, h, measure);
  const matrix = flatTextMatrix(item, w, h, box);
  const [sin, cos] = [Math.sin(turn), Math.cos(turn)];
  const corners = [[rect.x0, rect.y0], [rect.x1, rect.y0], [rect.x0, rect.y1], [rect.x1, rect.y1]].map(([x, y]) => {
    const [tx, ty] = [x * cos - y * sin, x * sin + y * cos];
    if (!matrix) return [box.x + tx, box.y + ty];
    const [a, b, c, d, e, f] = matrix;
    return [a * tx + c * ty + e, b * tx + d * ty + f];
  });
  return [Math.min(...corners.map((p) => p[0])), Math.min(...corners.map((p) => p[1])), Math.max(...corners.map((p) => p[0])), Math.max(...corners.map((p) => p[1]))];
};

const arrowHead = (ctx, from, to, size) => {
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
  ctx.beginPath();
  ctx.moveTo(to[0], to[1]);
  ctx.lineTo(to[0] - size * Math.cos(angle - 0.45), to[1] - size * Math.sin(angle - 0.45));
  ctx.lineTo(to[0] - size * Math.cos(angle + 0.45), to[1] - size * Math.sin(angle + 0.45));
  ctx.closePath();
  ctx.fill();
};

const FULL = { alpha: 1, draw: 1, scale: 1, offsetY: 0, pulse: null };

/** The first `share` (0-1) of a pixel path, by length. */
export const partialPath = (points, share, closed = false) => {
  const path = closed ? [...points, points[0]] : points;
  if (share >= 1 || path.length < 2) return path;
  const lengths = path.slice(1).map((point, index) => Math.hypot(point[0] - path[index][0], point[1] - path[index][1]));
  let remaining = lengths.reduce((sum, length) => sum + length, 0) * Math.max(0, share);
  const result = [path[0]];
  for (let index = 0; index < lengths.length; index += 1) {
    if (remaining >= lengths[index]) {
      result.push(path[index + 1]);
      remaining -= lengths[index];
    } else {
      const t = lengths[index] ? remaining / lengths[index] : 0;
      result.push([path[index][0] + (path[index + 1][0] - path[index][0]) * t, path[index][1] + (path[index + 1][1] - path[index][1]) * t]);
      break;
    }
  }
  return result;
};

const tracePath = (ctx, points) => {
  ctx.beginPath();
  points.forEach(([x, y], index) => (index ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
};

/** The pixel point a drawing grows from and pulses around. */
const anchorOf = (item, points, w, h, measure) => {
  if (OVAL_KINDS.has(item.kind)) return points[0];
  if (item.kind === "follow" && item.box) return [item.box[0] * w, (item.box[1] - item.box[3]) * h]; // over the head
  if (item.kind === "text") {
    const box = textBox(item, w, h, measure);
    return [box.x + box.width / 2, box.y + box.height / 2];
  }
  return [points.reduce((sum, p) => sum + p[0], 0) / points.length, points.reduce((sum, p) => sum + p[1], 0) / points.length];
};

/**
 * A followed player's name tag: a small dark label with their name over their head, a coloured edge and a point
 * down to them, going where they go. `item.box` is their box on this frame, `item.label` their name.
 */
const drawTag = (ctx, item, style, w, h, scale) => {
  const [fx, fy, , bh] = item.box;
  if (fx < 0 || fx > 1 || fy < 0 || fy - bh > 1) return; // the player has left the picture: no label pointing at nothing
  const size = (style.size || 24) * scale;
  ctx.font = `700 ${size}px ${TEXT_FONT}`;
  const text = ctx.measureText(item.label).width;
  const [padX, tall, notch, gap, edge] = [size * 0.6, size * 1.6, size * 0.42, size * 0.3, Math.max(2, size * 0.2)];
  const width = text + padX * 2 + edge;
  const x = fx * w;
  const bottom = Math.max(tall + 2, (fy - bh) * h - gap - notch); // the label's lower edge, kept in the picture
  const x0 = Math.min(Math.max(2, x - width / 2), w - width - 2);
  const y0 = bottom - tall;
  const radius = tall * 0.28;
  ctx.setLineDash([]);
  ctx.fillStyle = "rgba(14, 15, 14, 0.82)";
  ctx.beginPath();
  ctx.roundRect(x0, y0, width, tall, radius);
  ctx.fill();
  // The point under it, on the player, unless the label had to move aside at the edge of the picture.
  const tip = Math.min(Math.max(x, x0 + radius + notch), x0 + width - radius - notch);
  ctx.beginPath();
  ctx.moveTo(tip - notch, bottom - 0.5);
  ctx.lineTo(tip + notch, bottom - 0.5);
  ctx.lineTo(tip, bottom + notch);
  ctx.closePath();
  ctx.fill();
  // The coloured edge: the team's or the analyst's colour.
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x0, y0, width, tall, radius);
  ctx.clip();
  ctx.fillStyle = style.fill || "#c8f135";
  ctx.fillRect(x0, y0, edge, tall);
  ctx.restore();
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(item.label, x0 + edge + padX, y0 + tall / 2 + size * 0.04);
};

/** Where a marker that glides goes: a faint dashed line through its places with an arrowhead at the last. */
const drawTrail = (ctx, path, colour, scale) => {
  const last = path[path.length - 1];
  const before = [...path].reverse().find((point) => Math.hypot(last[0] - point[0], last[1] - point[1]) >= 4);
  if (!before) return;
  ctx.save();
  ctx.globalAlpha *= 0.65;
  ctx.strokeStyle = colour;
  ctx.fillStyle = colour;
  ctx.lineWidth = 3 * scale;
  ctx.setLineDash([8 * scale, 6 * scale]);
  tracePath(ctx, path);
  ctx.stroke();
  ctx.setLineDash([]);
  const angle = Math.atan2(last[1] - before[1], last[0] - before[0]);
  const head = 12 * scale;
  ctx.beginPath();
  ctx.moveTo(last[0], last[1]);
  ctx.lineTo(last[0] - head * Math.cos(angle - 0.45), last[1] - head * Math.sin(angle - 0.45));
  ctx.lineTo(last[0] - head * Math.cos(angle + 0.45), last[1] - head * Math.sin(angle + 0.45));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
};

/** Draw one item on a w×h canvas context, in animation `state` (see timeline.js animation()). */
// A rounded box of half-size (x, y) about (cx, cy), drawn with arcTo (roundRect is missing on older Macs).
const traceRoundedBox = (ctx, cx, cy, x, y) => {
  const r = Math.min(x, y) * 0.35;
  ctx.moveTo(cx - x + r, cy - y);
  ctx.arcTo(cx + x, cy - y, cx + x, cy + y, r);
  ctx.arcTo(cx + x, cy + y, cx - x, cy + y, r);
  ctx.arcTo(cx - x, cy + y, cx - x, cy - y, r);
  ctx.arcTo(cx - x, cy - y, cx + x, cy - y, r);
  ctx.closePath();
};

// A box-shaped vignette: the soft edge is built from thin bands, each a little larger, that together reach the
// full darkness outside the outermost one (the same edge, from 1 - soft to 1.02 + 0.3 soft of its size, as the oval).
const drawBoxVignette = (ctx, cx, cy, x, y, soft, style, w, h) => {
  const opacity = Math.min(1, Math.max(0, style.fillOpacity ?? 0.6));
  const inner = 1 - soft;
  const outer = 1.02 + soft * 0.3;
  const steps = soft > 0.01 ? 24 : 1;
  const each = 1 - (1 - opacity) ** (1 / steps); // `steps` layers of this make `opacity`
  ctx.save();
  ctx.fillStyle = rgba(style.fill, each);
  for (let step = 1; step <= steps; step += 1) {
    const size = steps === 1 ? 1 : inner + ((outer - inner) * step) / steps;
    ctx.beginPath();
    ctx.rect(-w, -h, w * 3, h * 3);
    traceRoundedBox(ctx, cx, cy, Math.max(x * size, 0.5), Math.max(y * size, 0.5));
    ctx.fill("evenodd");
  }
  ctx.restore();
};

/** A magnifier's outline in pixels when it is not the plain oval: its shape in the box its radii make. */
const lensOutline = (item, points, w, h) => {
  const { rx, ry, shape } = item.geometry;
  if (!shape || shape === "ellipse") return null;
  const [cx, cy] = points[0];
  return shapeOutline(shape, [cx - rx * w, cy - ry * h], [cx + rx * w, cy + ry * h]);
};

/** The closed outline of a zone or shape, in pixels. */
const areaOutline = (item, points, w, h) => (item.kind !== "shape" ? points
  : item.projected?.polygon ? item.projected.polygon.map((point) => px(point, w, h)) : shapePolygon(item, points));

/** Drawings that enlarge what is under them: a magnifier, or a zone or shape with Magnify on. */
export const magnifies = (item) => item.kind === "magnifier" || ((item.kind === "zone" || item.kind === "shape") && Boolean(styleOf(item).magnify));

/**
 * What `item` enlarges in animation state `state`, in the canvas's pixels, or null: {cx, cy, rx, ry, zoom, alpha,
 * outline}. The picture is enlarged about the middle (cx, cy) of the box rx and ry reach; `outline` is the polygon it
 * shows in, null for the oval that fills the box. The editor and the engine both work from this.
 */
export const lensOf = (item, state, w, h) => {
  if (!state || state.alpha <= 0.001 || state.scale <= 0.001 || !magnifies(item) || !item.points.every(Array.isArray)) return null;
  const style = styleOf(item);
  const points = item.points.map((point) => px(point, w, h));
  const anchor = anchorOf(item, points, w, h);
  const place = ([x, y]) => [anchor[0] + (x - anchor[0]) * state.scale, anchor[1] + (y - anchor[1]) * state.scale + (state.offsetY || 0) * h];
  const zoom = Math.max(1, style.zoom || 2);
  if (item.kind === "magnifier") {
    const [cx, cy] = place(points[0]);
    return { cx, cy, rx: Math.max(1, item.geometry.rx * w * state.scale), ry: Math.max(1, item.geometry.ry * h * state.scale), zoom,
      alpha: Math.min(1, state.alpha), outline: lensOutline(item, points, w, h)?.map(place) || null };
  }
  const outline = areaOutline(item, points, w, h).map(place);
  const [xs, ys] = [outline.map((p) => p[0]), outline.map((p) => p[1])];
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, rx: Math.max(1, (x1 - x0) / 2), ry: Math.max(1, (y1 - y0) / 2), zoom,
    alpha: Math.min(1, state.alpha * state.draw), outline }; // an area being drawn comes in as its fill does
};

// Where a lens's picture is put together: one sheet for canvases read back (the export's), one for the rest.
const sheets = new Map();
const lensSheet = (ctx, wide, tall) => {
  const read = Boolean(ctx.getContextAttributes?.()?.willReadFrequently);
  if (!sheets.has(read)) sheets.set(read, document.createElement("canvas").getContext("2d", { willReadFrequently: read }));
  const sheet = sheets.get(read);
  if (sheet.canvas.width < wide) sheet.canvas.width = wide;
  if (sheet.canvas.height < tall) sheet.canvas.height = tall;
  sheet.clearRect(0, 0, sheet.canvas.width, sheet.canvas.height);
  return sheet;
};

/**
 * Show `lens`: the video under it (`source`, when the caller has it) and every drawing already on the canvas,
 * enlarged. It replaces what was there, so nothing shows twice. In an export there is no `source`: the engine
 * enlarges the video in the same outline, and this enlarges the drawings that go over it.
 */
const drawLens = (ctx, lens, w, h, source) => {
  const [x0, y0] = [Math.max(0, Math.floor(lens.cx - lens.rx)), Math.max(0, Math.floor(lens.cy - lens.ry))];
  const [wide, tall] = [Math.min(w, Math.ceil(lens.cx + lens.rx)) - x0, Math.min(h, Math.ceil(lens.cy + lens.ry)) - y0];
  if (wide <= 0 || tall <= 0 || lens.alpha <= 0.001) return;
  const [fromX, fromY] = [lens.cx + (x0 - lens.cx) / lens.zoom, lens.cy + (y0 - lens.cy) / lens.zoom];
  const [partX, partY] = [wide / lens.zoom, tall / lens.zoom];
  const sheet = lensSheet(ctx, wide, tall);
  if (source) {
    const across = (Number(source.videoWidth) || Number(source.naturalWidth) || source.width || w) / w;
    const down = (Number(source.videoHeight) || Number(source.naturalHeight) || source.height || h) / h;
    sheet.drawImage(source, fromX * across, fromY * down, partX * across, partY * down, 0, 0, wide, tall);
  }
  sheet.drawImage(ctx.canvas, fromX, fromY, partX, partY, 0, 0, wide, tall);
  ctx.save();
  ctx.globalAlpha *= lens.alpha;
  if (lens.outline) {
    tracePath(ctx, lens.outline);
    ctx.closePath();
  } else {
    ctx.beginPath();
    ctx.ellipse(lens.cx, lens.cy, lens.rx, lens.ry, 0, 0, Math.PI * 2);
  }
  // Take out what was there, then add the enlarged picture: together they keep the soft edge exact.
  ctx.globalCompositeOperation = "destination-out";
  ctx.fillStyle = "#000000";
  ctx.fill("evenodd");
  ctx.clip("evenodd");
  ctx.globalCompositeOperation = "lighter";
  ctx.drawImage(sheet.canvas, 0, 0, wide, tall, x0, y0, wide, tall);
  ctx.restore();
};

/**
 * `source` (a video or canvas the size of the frame) lets a magnifier show the picture under it; without it, only
 * the drawings under it are enlarged.
 */
export const drawItem = (ctx, item, w, h, state = FULL, source = null) => {
  // A tracking box: the editor draws it, the export never does. Only its name tag, when asked for, is drawn.
  if (item.kind === "follow" && !(styleOf(item).tag && item.box && item.label)) return;
  if (state.alpha <= 0.001 || state.scale <= 0.001 || state.draw <= 0) return;
  const scale = scaleFor(h);
  const style = styleOf(item);
  const width = (style.width || 4) * scale;
  const measure = (line, font) => { ctx.font = font; return ctx.measureText(line).width; };
  const points = item.points.map((point) => px(point, w, h));
  const anchor = anchorOf(item, points, w, h, measure);
  const lens = lensOf(item, state, w, h);
  if (lens) drawLens(ctx, lens, w, h, source);
  ctx.save();
  ctx.globalAlpha *= state.alpha;
  if (state.offsetY) ctx.translate(0, state.offsetY * h);
  if (state.scale !== 1) {
    ctx.translate(anchor[0], anchor[1]);
    ctx.scale(state.scale, state.scale);
    ctx.translate(-anchor[0], -anchor[1]);
  }
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.lineWidth = width;
  if (style.stroke) ctx.strokeStyle = style.stroke;
  ctx.setLineDash(style.dashed ? [width * 3, width * 2.2] : []);
  if (item.path?.length > 1) drawTrail(ctx, item.path.map((point) => px(point, w, h)), style.stroke || style.fill || "#ffd400", scale);
  switch (item.kind) {
    case "follow":
      drawTag(ctx, item, style, w, h, scale);
      break;
    case "ring": {
      if (item.projected?.outline) {
        // Flat on the pitch (P1): a true circle on the grass, seen through the calibration.
        const outline = item.projected.outline.map((point) => px(point, w, h));
        tracePath(ctx, outline);
        ctx.closePath();
        ctx.fillStyle = rgba(style.stroke, 0.18 * state.draw);
        ctx.fill();
        tracePath(ctx, partialPath(outline, state.draw));
        ctx.stroke();
        break;
      }
      const [cx, cy] = points[0];
      const { rx, ry } = item.geometry;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * w, ry * h, 0, 0, Math.PI * 2);
      ctx.fillStyle = rgba(style.stroke, 0.18 * state.draw);
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * w, ry * h, 0, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * state.draw);
      ctx.stroke();
      break;
    }
    case "vignette": {
      // Dark outside an oval (or a rounded box), clear inside, with the edge softened over `softness` of its radius.
      const [cx, cy] = points[0];
      const { rx, ry } = item.geometry;
      const soft = Math.min(0.95, Math.max(0, style.softness ?? 0.5));
      if (style.outline === "box") {
        drawBoxVignette(ctx, cx, cy, Math.max(rx * w, 1), Math.max(ry * h, 1), soft, style, w, h);
        break;
      }
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(Math.max(rx * w, 1), Math.max(ry * h, 1));
      const gradient = ctx.createRadialGradient(0, 0, Math.max(0, 1 - soft), 0, 0, 1.02 + soft * 0.3);
      gradient.addColorStop(0, rgba(style.fill, 0));
      gradient.addColorStop(1, rgba(style.fill, style.fillOpacity));
      ctx.fillStyle = gradient;
      const reach = Math.max(w, h) * 2; // far past the picture in the oval's own units, so the dark fills the rest
      ctx.fillRect(-reach, -reach, reach * 2, reach * 2);
      ctx.restore();
      break;
    }
    case "magnifier": {
      const [cx, cy] = points[0];
      const { rx, ry } = item.geometry;
      const outline = lensOutline(item, points, w, h); // what it enlarges is already drawn: this is its rim
      if (outline) {
        tracePath(ctx, outline);
        ctx.closePath();
      } else {
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx * w, ry * h, 0, 0, Math.PI * 2);
      }
      ctx.setLineDash([]);
      if (item.geometry.shape) ctx.lineJoin = "miter";
      ctx.stroke();
      break;
    }
    case "spotlight": {
      const [cx, cy] = points[0];
      const { rx, ry, h: beam } = item.geometry;
      const top = cy - beam * h;
      const gradient = ctx.createLinearGradient(0, cy, 0, top);
      gradient.addColorStop(0, rgba(style.fill, style.fillOpacity));
      gradient.addColorStop(1, rgba(style.fill, 0));
      ctx.beginPath();
      ctx.moveTo(cx - rx * w, cy);
      ctx.lineTo(cx - rx * w * 0.55, top);
      ctx.lineTo(cx + rx * w * 0.55, top);
      ctx.lineTo(cx + rx * w, cy);
      ctx.closePath();
      ctx.fillStyle = gradient;
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx * w, ry * h, 0, 0, Math.PI * 2);
      ctx.fillStyle = rgba(style.fill, Math.min(1, style.fillOpacity + 0.15));
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "line":
    case "freehand":
      tracePath(ctx, partialPath(item.kind === "line" ? linePath(item, points) : points, state.draw));
      ctx.stroke();
      break;
    case "minimap": {
      // The pitch as seen from above, far side up as in the picture, with a dot for each followed player.
      const box = minimapBox(item, w, h);
      const k = box.width / (LENGTH + 2 * MINIMAP_MARGIN);
      const onMap = ([x, y]) => [box.x + (x + LENGTH / 2 + MINIMAP_MARGIN) * k, box.y + (y + WIDTH / 2 + MINIMAP_MARGIN) * k];
      ctx.setLineDash([]);
      ctx.fillStyle = rgba(style.fill, style.fillOpacity);
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(box.x, box.y, box.width, box.height, box.width * 0.03);
      else ctx.rect(box.x, box.y, box.width, box.height);
      ctx.fill();
      ctx.strokeStyle = rgba(style.stroke, 0.85);
      ctx.lineWidth = Math.max(1, width * 0.5);
      LINES.forEach((line) => { tracePath(ctx, line.map(onMap)); ctx.stroke(); });
      (item.projected?.players || []).forEach((player) => {
        const [x, y] = onMap(player.at);
        ctx.beginPath();
        ctx.arc(x, y, Math.max(2.5, box.width * 0.022), 0, Math.PI * 2);
        ctx.fillStyle = player.team === "home" ? style.home : player.team === "away" ? style.away : style.color; // players on neither side keep the plain dot colour
        ctx.fill();
        ctx.lineWidth = Math.max(1, box.width * 0.006);
        ctx.strokeStyle = "rgba(23, 24, 23, 0.85)";
        ctx.stroke();
      });
      break;
    }
    case "offside": {
      // A line across the pitch at the clicked spot's depth, and a dot where the spot is.
      const segments = item.projected?.segments;
      (segments || []).forEach((segment) => {
        const line = segment.map((point) => px(point, w, h));
        tracePath(ctx, segments.length === 1 ? partialPath(line, state.draw) : line);
        ctx.stroke();
      });
      ctx.setLineDash([]);
      ctx.fillStyle = style.stroke;
      ctx.beginPath();
      ctx.arc(points[0][0], points[0][1], Math.max(3, width * 0.9), 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case "measure": {
      tracePath(ctx, partialPath(points, state.draw));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = style.stroke;
      points.forEach(([x, y]) => { ctx.beginPath(); ctx.arc(x, y, Math.max(3, width * 0.9), 0, Math.PI * 2); ctx.fill(); });
      if (item.projected && state.draw >= 1) {
        // The distance on the grass, on a dark pill at the middle of the line.
        const [mx, my] = px(item.projected.mid, w, h);
        const size = Math.max(1, 30 * scale);
        const label = `${item.projected.metres.toFixed(1)} m`;
        ctx.font = `700 ${size}px ${TEXT_FONT}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const pill = ctx.measureText(label).width + size * 0.9;
        ctx.fillStyle = "rgba(23, 24, 23, 0.82)";
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(mx - pill / 2, my - size * 0.8, pill, size * 1.6, size * 0.4);
        else ctx.rect(mx - pill / 2, my - size * 0.8, pill, size * 1.6);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.fillText(label, mx, my + size * 0.04);
      }
      break;
    }
    case "arrow": {
      if (item.projected?.head && state.draw >= 1) {
        // Flat on the pitch (P1): the head lies on the grass, smaller the further away it is.
        const [tip, left, right] = item.projected.head.map((point) => px(point, w, h));
        const neck = px(item.projected.neck, w, h);
        const path = linePath(item, points);
        if (path.length > 2) {
          // Bent: the shaft follows the curve and stops where the head begins.
          const total = pathLength(path) || 1;
          tracePath(ctx, partialPath(path, Math.max(0, (total - Math.hypot(tip[0] - neck[0], tip[1] - neck[1])) / total)));
        } else tracePath(ctx, [points[0], neck]);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = style.stroke;
        tracePath(ctx, [tip, left, right]);
        ctx.closePath();
        ctx.fill();
        break;
      }
      const head = Math.max(10 * scale, width * 3.2);
      const path = linePath(item, points);
      if (path.length > 2) {
        // Bent: the shaft follows the curve and the head points along it at the tip.
        const total = pathLength(path) || 1;
        const drawn = partialPath(path, state.draw);
        const shown = pathLength(drawn);
        const back = Math.min(head * 0.8, shown);
        const tip = drawn[drawn.length - 1];
        const shaft = partialPath(path, Math.max(0, (shown - back) / total));
        tracePath(ctx, shaft);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = style.stroke;
        const neck = shaft[shaft.length - 1];
        const along = Math.hypot(tip[0] - neck[0], tip[1] - neck[1]) > 0.5 ? neck : drawn[Math.max(0, drawn.length - 2)];
        arrowHead(ctx, along, tip, Math.min(head, Math.max(shown, 1)));
        break;
      }
      // The head rides the tip of the drawn part; the shaft stops short of it so
      // a thick line does not poke through.
      const drawn = partialPath(points, state.draw);
      const from = points[0];
      const to = drawn[drawn.length - 1];
      const length = Math.hypot(points[1][0] - from[0], points[1][1] - from[1]) || 1;
      const ux = (points[1][0] - from[0]) / length;
      const uy = (points[1][1] - from[1]) / length;
      const shaft = Math.hypot(to[0] - from[0], to[1] - from[1]);
      const back = Math.min(head * 0.8, shaft);
      tracePath(ctx, [from, [to[0] - ux * back, to[1] - uy * back]]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = style.stroke;
      arrowHead(ctx, [to[0] - ux, to[1] - uy], to, Math.min(head, Math.max(shaft, 1)));
      break;
    }
    case "zone":
    case "shape": {
      const outline = areaOutline(item, points, w, h);
      tracePath(ctx, outline);
      ctx.closePath();
      if (style.magnify) {
        // The enlarged picture takes the place of the fill.
      } else if (style.pattern === "lines" || style.pattern === "cross") {
        // Hatching: a faint wash under lines strong enough to read on grass.
        ctx.fillStyle = rgba(style.fill, style.fillOpacity * 0.3 * state.draw);
        ctx.fill();
        ctx.save();
        ctx.clip();
        ctx.strokeStyle = rgba(style.fill, Math.min(1, style.fillOpacity * 2.6) * state.draw);
        ctx.lineWidth = Math.max(1.5, width * 0.6);
        ctx.setLineDash([]);
        hatch(ctx, outline, h, style.pattern === "cross" ? [1, -1] : [1]);
        ctx.restore(); // back to the outline's colour, width and dashes
      } else {
        ctx.fillStyle = rgba(style.fill, style.fillOpacity * state.draw);
        ctx.fill();
      }
      tracePath(ctx, partialPath(outline, state.draw, true));
      ctx.stroke();
      break;
    }
    case "text": {
      const shape = textShape(item, w, h, measure);
      let box = shape.box;
      const flat = flatTextMatrix(item, w, h, box);
      if (flat) { // laid on the grass: draw in the text's own pixels under the matrix
        ctx.transform(...flat);
        box = { ...box, x: 0, y: 0 };
      }
      if (shape.turn) { // turned about the box's top-left corner
        ctx.translate(box.x, box.y);
        ctx.rotate(shape.turn);
        ctx.translate(-box.x, -box.y);
      }
      ctx.font = box.font;
      ctx.fillStyle = style.color;
      if (shape.letters) {
        // Curved: a box would not fit, so a background becomes a thick edge round the letters.
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const place = (letter, paint) => {
          ctx.save();
          ctx.translate(box.x + letter.x, box.y + letter.y);
          ctx.rotate(letter.turn);
          paint(letter.letter);
          ctx.restore();
        };
        if (style.background) {
          ctx.strokeStyle = style.background;
          ctx.lineJoin = "round";
          ctx.lineWidth = box.size * 0.32;
          shape.letters.forEach((letter) => place(letter, (text) => ctx.strokeText(text, 0, 0)));
        } else {
          ctx.shadowColor = "rgba(0, 0, 0, 0.75)";
          ctx.shadowBlur = box.size * 0.18;
        }
        shape.letters.forEach((letter) => place(letter, (text) => ctx.fillText(text, 0, 0)));
        break;
      }
      if (style.background) {
        ctx.fillStyle = style.background;
        const radius = box.size * 0.18;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(box.x, box.y, box.width, box.height, radius);
        else ctx.rect(box.x, box.y, box.width, box.height);
        ctx.fill();
        ctx.fillStyle = style.color;
      }
      ctx.textBaseline = "top";
      if (!style.background) {
        // Legible on any pitch without a box: a soft dark edge.
        ctx.shadowColor = "rgba(0, 0, 0, 0.75)";
        ctx.shadowBlur = box.size * 0.18;
      }
      textLines(item).forEach((line, index) => ctx.fillText(line, box.x + box.pad, box.y + box.pad + index * box.size * 1.25 + box.size * 0.1));
      break;
    }
    case "player": {
      const picture = CUTOUTS.get(item.cut.id);
      const ready = picture && picture.width > 1 && (picture.complete !== false);
      const [x0, y0, x1, y1] = item.cut.box;
      const [mx0, my0, mx1, my1] = playerBox(item);
      ctx.setLineDash([]);
      // The grass over the place they stood stays put while they glide away from it.
      if (ready) ctx.drawImage(picture, 0, 0, picture.width / 2, picture.height, x0 * w, y0 * h, (x1 - x0) * w, (y1 - y0) * h);
      const [fx, fy] = points[0];
      const tall = (my1 - my0) * h;
      const strength = Math.min(1, Math.max(0, style.fillOpacity ?? 0.7));
      if (strength > 0) {
        // A soft pool of light under their feet, with a thin bright rim, like a stage marker.
        const rx = Math.max((mx1 - mx0) * w * 0.8, tall * 0.28);
        const ry = rx * 0.34;
        ctx.save();
        ctx.translate(fx, fy);
        ctx.scale(1, ry / rx);
        const pool = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
        pool.addColorStop(0, rgba(style.stroke, 0.85 * strength));
        pool.addColorStop(0.6, rgba(style.stroke, 0.45 * strength));
        pool.addColorStop(1, rgba(style.stroke, 0));
        ctx.fillStyle = pool;
        ctx.beginPath();
        ctx.arc(0, 0, rx, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
        ctx.beginPath();
        ctx.ellipse(fx, fy, rx * 0.72, ry * 0.72, 0, 0, Math.PI * 2);
        ctx.lineWidth = Math.max(1, 2 * scale);
        ctx.strokeStyle = rgba(style.stroke, Math.min(1, strength + 0.2));
        ctx.stroke();
      }
      if (ready) {
        ctx.drawImage(picture, picture.width / 2, 0, picture.width / 2, picture.height, mx0 * w, my0 * h, (mx1 - mx0) * w, (my1 - my0) * h);
      } else {
        ctx.setLineDash([4 * scale, 4 * scale]);
        ctx.lineWidth = Math.max(1, 2 * scale);
        ctx.strokeStyle = rgba(style.stroke, 0.9);
        ctx.strokeRect(mx0 * w, my0 * h, (mx1 - mx0) * w, (my1 - my0) * h);
        ctx.setLineDash([]);
      }
      if (item.name) {
        // The name sits on a dark pill above their head.
        const size = Math.max(1, (style.size || 26) * scale);
        ctx.font = `700 ${size}px ${TEXT_FONT}`;
        const label = ctx.measureText(item.name).width + size * 0.9;
        const cx = (mx0 + mx1) / 2 * w;
        const top = my0 * h - size * 1.9;
        ctx.fillStyle = "rgba(23, 24, 23, 0.82)";
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(cx - label / 2, top, label, size * 1.45, size * 0.35);
        else ctx.rect(cx - label / 2, top, label, size * 1.45);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(item.name, cx, top + size * 0.75);
      }
      break;
    }
    case "token": {
      const [cx, cy] = points[0];
      const radius = (style.size / 2) * scale;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = style.fill;
      ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
      ctx.shadowBlur = radius * 0.35;
      ctx.fill();
      ctx.shadowColor = "transparent";
      if (style.width) {
        ctx.lineWidth = style.width * scale;
        ctx.strokeStyle = style.stroke;
        ctx.stroke();
      }
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      if (item.label) {
        ctx.font = `700 ${Math.max(1, radius * (item.label.length > 2 ? 0.8 : 1.0))}px ${TEXT_FONT}`;
        ctx.fillStyle = style.color;
        ctx.fillText(item.label, cx, cy + radius * 0.05);
      }
      if (item.name) {
        // The name sits on a dark pill under the disc, readable on grass and on a light board.
        const size = Math.max(1, radius * 0.72);
        ctx.font = `600 ${size}px ${TEXT_FONT}`;
        const width = ctx.measureText(item.name).width + size * 0.8;
        const top = cy + radius + size * 0.3;
        ctx.fillStyle = "rgba(23, 24, 23, 0.78)";
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(cx - width / 2, top, width, size * 1.45, size * 0.35);
        else ctx.rect(cx - width / 2, top, width, size * 1.45);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.fillText(item.name, cx, top + size * 0.75);
      }
      break;
    }
    default:
      break;
  }
  ctx.restore();
  if (state.pulse !== null && state.pulse !== undefined) drawPulse(ctx, item, points, anchor, w, h, state, width);
};

// An outline in the drawing's colour that swells and fades, once per pulse.
const drawPulse = (ctx, item, points, anchor, w, h, state, width) => {
  const style = styleOf(item);
  const grow = 1 + 0.6 * state.pulse;
  ctx.save();
  ctx.globalAlpha *= state.alpha * (1 - state.pulse) * 0.8;
  if (state.offsetY) ctx.translate(0, state.offsetY * h);
  ctx.translate(anchor[0], anchor[1]);
  ctx.scale(grow * state.scale, grow * state.scale);
  ctx.translate(-anchor[0], -anchor[1]);
  ctx.lineWidth = width / grow;
  ctx.strokeStyle = style.stroke || style.fill;
  ctx.beginPath();
  if (item.kind === "zone") {
    points.forEach(([x, y], index) => (index ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
  } else {
    ctx.ellipse(points[0][0], points[0][1], item.geometry.rx * w, item.geometry.ry * h, 0, 0, Math.PI * 2);
  }
  ctx.stroke();
  ctx.restore();
};

/** Draw every item visible at output time `time`, each in its animation state. */
export const drawItems = (ctx, items, w, h, time, source = null) => {
  items.forEach((item) => {
    const state = animation(item, time);
    if (state) drawItem(ctx, item, w, h, state, source);
  });
};

const reachable = (v) => Math.min(50000, Math.max(-50000, v)); // a shape laid on the grass can run far past the picture

/**
 * The magnifiers among `entries` ([item, animation state, ...]) as the engine needs them for an export:
 * [centre x, centre y, radius x, radius y, zoom, strength] in the output frame's pixels, and for one that is not an
 * oval the corners of its outline, [[x, y], ...]. The rim and the enlarged drawings are in the overlay; the engine
 * enlarges the video under it.
 */
export const lensSpecs = (entries, w, h) => {
  const specs = [];
  for (let index = 0; index < entries.length; index += 2) {
    const lens = lensOf(entries[index], entries[index + 1], w, h);
    if (!lens || lens.alpha <= 0.001) continue;
    const { zoom, alpha, outline } = lens;
    const [cx, cy, rx, ry] = [reachable(lens.cx), reachable(lens.cy), Math.min(10000, lens.rx), Math.min(10000, lens.ry)];
    specs.push([cx, cy, rx, ry, zoom, alpha, ...(outline ? [outline.map((point) => point.map((v) => Math.round(reachable(v) * 100) / 100))] : [])]);
  }
  return specs;
};

// ---------------------------------------------------------------------------
// Hit-testing (pixels)
// ---------------------------------------------------------------------------

const segmentDistance = ([x, y], [x1, y1], [x2, y2]) => {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / length)) : 0;
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
};

const insidePolygon = ([x, y], points) => {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

/** True when pixel (x, y) touches the item; `tolerance` is in pixels. */
export const hitTest = (item, x, y, w, h, tolerance = 6, measure) => {
  const scale = scaleFor(h);
  const style = styleOf(item);
  const reach = tolerance + ((style.width || 4) * scale) / 2;
  const points = item.points.map((point) => px(point, w, h));
  const at = [x, y];
  switch (item.kind) {
    case "ring":
    case "vignette":
    case "magnifier":
    case "spotlight": {
      const [cx, cy] = points[0];
      const corners = item.kind === "magnifier" && lensOutline(item, points, w, h);
      if (corners) return insidePolygon(at, corners) || corners.some((point, index) => segmentDistance(at, corners[(index || corners.length) - 1], point) <= reach);
      const rx = item.geometry.rx * w + reach;
      const ry = item.geometry.ry * h + reach;
      if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) return true;
      if (item.kind === "spotlight") {
        const top = cy - item.geometry.h * h;
        return y >= top && y <= cy && Math.abs(x - cx) <= item.geometry.rx * w;
      }
      return false;
    }
    case "minimap": {
      const box = minimapBox(item, w, h);
      return x >= box.x - tolerance && x <= box.x + box.width + tolerance && y >= box.y - tolerance && y <= box.y + box.height + tolerance;
    }
    case "offside": {
      const lines = (item.projected?.segments || []).map((segment) => segment.map((point) => px(point, w, h)));
      return Math.hypot(x - points[0][0], y - points[0][1]) <= reach + 4
        || lines.some((line) => line.some((point, index) => index > 0 && segmentDistance(at, line[index - 1], point) <= reach));
    }
    case "arrow":
    case "line":
    case "measure":
    case "freehand": {
      const path = linePath(item, points);
      return path.some((point, index) => index > 0 && segmentDistance(at, path[index - 1], point) <= reach)
        || (path.length === 1 && Math.hypot(x - path[0][0], y - path[0][1]) <= reach);
    }
    case "zone":
    case "shape": {
      const outline = areaOutline(item, points, w, h);
      return insidePolygon(at, outline)
        || outline.some((point, index) => segmentDistance(at, outline[(index || outline.length) - 1], point) <= reach);
    }
    case "token":
      return Math.hypot(x - points[0][0], y - points[0][1]) <= (style.size / 2) * scale + tolerance;
    case "player": {
      const [x0, y0, x1, y1] = playerBox(item);
      return x >= x0 * w - tolerance && x <= x1 * w + tolerance && y >= y0 * h - tolerance && y <= y1 * h + tolerance;
    }
    case "follow": { // `box` [footX, footY, w, h] is added by the editor for the frame shown
      if (!item.box) return false;
      const [fx, fy, bw, bh] = item.box;
      return x >= (fx - bw / 2) * w - tolerance && x <= (fx + bw / 2) * w + tolerance && y >= (fy - bh) * h - tolerance && y <= fy * h + tolerance;
    }
    case "text": {
      const { box, rect, turn } = textShape(item, w, h, measure);
      const flat = flatTextMatrix(item, w, h, box);
      let [lx, ly] = [x - box.x, y - box.y];
      if (flat) { // into the text's own pixels, through the inverse of the matrix that lays it down
        const [a, b, c, d, e, f] = flat;
        const det = a * d - b * c;
        if (!det) return false;
        [lx, ly] = [(d * (x - e) - c * (y - f)) / det, (-b * (x - e) + a * (y - f)) / det];
      }
      // Undo the text's turn about its corner, then test the rectangle that holds it.
      const [sin, cos] = [Math.sin(turn), Math.cos(turn)];
      [lx, ly] = [lx * cos + ly * sin, -lx * sin + ly * cos];
      return lx >= rect.x0 - tolerance && lx <= rect.x1 + tolerance && ly >= rect.y0 - tolerance && ly <= rect.y1 + tolerance;
    }
    default:
      return false;
  }
};

/** The top-most item visible at `time` under (x, y), or null. Later items draw on top. */
export const itemAt = (items, x, y, w, h, time, measure) => {
  // A followed player's box is under every drawing: a ring at their feet is picked before the box round them.
  const ordered = [...items.filter((item) => item.kind === "follow"), ...items.filter((item) => item.kind !== "follow")];
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    if (visibleAt(ordered[index], time) && hitTest(ordered[index], x, y, w, h, 6, measure)) return ordered[index];
  }
  return null;
};

/** Drag handles for a selected item: [{index, point}] in fractions; index "r" resizes a ring or spotlight. */
export const handlesFor = (item, aspect = 16 / 9) => {
  if (["freehand", "token", "player", "follow"].includes(item.kind)) return []; // these move whole (a box has its own corners)
  const handles = item.points.map((point, index) => ({ index, point }));
  if (item.kind === "shape" && item.points.every(Array.isArray)) handles.push({ index: "rot", point: rotationHandle(item, aspect) });
  // A line or arrow bends from the middle: the handle sits on the curve (in the middle of a straight one).
  if (BENT_KINDS.has(item.kind) && item.points.length === 2 && item.points.every(Array.isArray) && !item.projected?.segments) {
    const [a, b] = item.points.map(([x, y]) => [x * aspect, y]);
    const [hx, hy] = bendPoint(a, b, bendOf(item) || [0.5, 0]);
    handles.push({ index: "bend", point: [hx / aspect, hy] });
  }
  if (item.kind === "text" && Array.isArray(item.points[0]) && !item.projected?.text) handles.push({ index: "rot", point: textTurnHandle(item, aspect) });
  if (OVAL_KINDS.has(item.kind)) {
    handles.push({ index: "r", point: [item.points[0][0] + item.geometry.rx, item.points[0][1]] });
  }
  // A vignette, or a magnifier that is not the round lens, has its width and height set apart.
  if (item.kind === "vignette" || (item.kind === "magnifier" && item.geometry.shape)) handles.push({ index: "ry", point: [item.points[0][0], item.points[0][1] - item.geometry.ry] });
  if (item.kind === "spotlight") {
    handles.push({ index: "h", point: [item.points[0][0], item.points[0][1] - item.geometry.h] });
  }
  return handles;
};

// ---------------------------------------------------------------------------
// Export (M4): the drawn part of an overlay, sent to the engine as raw pixels
// ---------------------------------------------------------------------------

/** The box of pixels that has any drawing in it, as {x, y, w, h, pixels}, or null when nothing is drawn. */
export const cropDrawn = (data, width, height) => {
  const words = new Uint32Array(data.buffer, data.byteOffset, width * height); // a pixel is 0 where nothing is drawn
  let top = -1;
  let bottom = -1;
  let left = width;
  let right = -1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let first = -1;
    for (let x = 0; x < width; x += 1) if (words[row + x]) { first = x; break; }
    if (first < 0) continue;
    if (top < 0) top = y;
    bottom = y;
    if (first < left) left = first;
    for (let x = width - 1; x > right; x -= 1) if (words[row + x]) { right = x; break; }
  }
  if (top < 0) return null;
  const w = right - left + 1;
  const h = bottom - top + 1;
  const pixels = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) pixels.set(data.subarray(((top + y) * width + left) * 4, ((top + y) * width + left + w) * 4), y * w * 4);
  return { x: left, y: top, w, h, pixels };
};

export const TILE = 64;
/**
 * The 64 px tiles where `current` differs from `previous` (both RGBA of the whole frame),
 * as [{x, y, w, h, pixels}]; null when more than half the tiles changed, so a whole
 * overlay is cheaper. A moving board changes only round its tokens (M8).
 */
export const changedTiles = (previous, current, width, height, share = 0.5) => {
  const before = new Uint32Array(previous.buffer, previous.byteOffset, width * height);
  const after = new Uint32Array(current.buffer, current.byteOffset, width * height);
  const columns = Math.ceil(width / TILE);
  const rows = Math.ceil(height / TILE);
  const tiles = [];
  for (let ty = 0; ty < rows; ty += 1) {
    for (let tx = 0; tx < columns; tx += 1) {
      const x = tx * TILE;
      const y = ty * TILE;
      const w = Math.min(TILE, width - x);
      const h = Math.min(TILE, height - y);
      let changed = false;
      for (let row = y; row < y + h && !changed; row += 1) {
        const start = row * width + x;
        for (let i = start; i < start + w; i += 1) if (before[i] !== after[i]) { changed = true; break; }
      }
      if (!changed) continue;
      if (tiles.length + 1 > columns * rows * share) return null;
      const pixels = new Uint8Array(w * h * 4);
      for (let row = 0; row < h; row += 1) pixels.set(current.subarray(((y + row) * width + x) * 4, ((y + row) * width + x + w) * 4), row * w * 4);
      tiles.push({ x, y, w, h, pixels });
    }
  }
  return tiles;
};
