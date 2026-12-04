// Fit a loose box to the player inside it. The tracker follows what is in the box, so a box with
// a lot of grass round the player makes it lose them (docs/TELESTRATION_PLAN.md, "Fitting a box").
//
// The pitch is one colour, lit or in shadow, and a player is not: everything in the region that is
// not that colour is a candidate, gaps (socks, shorts) are closed, and the blob that sits on the
// middle of the analyst's box is the player. The pitch colour is read from the picture itself,
// because broadcasts grade it differently (one real match has yellow-green grass, hue 63).
// Pitch lines touching the player are found and taken out first (lines.js), so a player standing on a line
// is still told apart. Pure and framework-free; the editor feeds it pixels cut from the video.

import { crossings, findLines, lineMask } from "./lines.js";

const HUE_TOLERANCE = 18; // degrees either side of the pitch's hue
const SHADOW_TOLERANCE = 34; // wider in shadow, where a dark pixel's hue wanders
const GRASS_SATURATION = 0.3; // pale things (white kit, lines) are not grass
const DEFAULT_HUE = 95; // a mid green, for callers that do not read the picture

const hsv = (r, g, b) => {
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let hue = 0;
  if (delta > 0) {
    if (max === g) hue = 60 * ((b - r) / delta + 2);
    else if (max === r) hue = (60 * ((g - b) / delta) + 360) % 360;
    else hue = 60 * ((r - g) / delta + 4);
  }
  return [hue, max > 0 ? delta / max : 0, max];
};
const hueGap = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

/** True for a pixel of the pitch: saturated, of hue `hue`, lit or in shadow. Shirts, skin, boots and lines are not. */
export const isGrass = (r, g, b, hue = DEFAULT_HUE) => {
  const [h, saturation, value] = hsv(r, g, b);
  return saturation >= GRASS_SATURATION && value >= 20 && hueGap(h, hue) <= (value < 90 ? SHADOW_TOLERANCE : HUE_TOLERANCE);
};

/** Clear `mask` along each divider [x0, y0, x1, y1] (pixels), three pixels thick: no 8-connected path crosses it. */
const divide = (mask, width, height, cuts) => {
  for (const [ax, ay, bx, by] of cuts) {
    const [dx, dy] = [bx - ax, by - ay];
    const length = dx * dx + dy * dy;
    const [x0, x1] = [Math.max(0, Math.floor(Math.min(ax, bx) - 2)), Math.min(width - 1, Math.ceil(Math.max(ax, bx) + 2))];
    const [y0, y1] = [Math.max(0, Math.floor(Math.min(ay, by) - 2)), Math.min(height - 1, Math.ceil(Math.max(ay, by) + 2))];
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const t = length ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / length)) : 0;
        if (Math.hypot(x - (ax + dx * t), y - (ay + dy * t)) <= 1.6) mask[y * width + x] = 0;
      }
    }
  }
};

/** The hue most of the picture's saturated pixels have (the pitch), or null when too little is coloured. */
export const pitchHue = (data) => pitchHues(data)[0];

/**
 * The pitch's hues: [main] or, with half the pitch in sun and half in shade (yellow-green and blue-green), [main,
 * second]. [null] when too little is coloured.
 */
export const pitchHues = (data) => {
  const bins = new Float64Array(36);
  let coloured = 0;
  const pixels = data.length / 4;
  for (let i = 0; i < pixels; i += 1) {
    const [h, saturation, value] = hsv(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
    if (saturation < 0.35 || value < 30) continue;
    bins[Math.floor(h / 10) % 36] += 1;
    coloured += 1;
  }
  if (coloured < pixels * 0.25) return [null];
  const pair = (k) => bins[k] + bins[(k + 1) % 36];
  const centre = (k) => (k * 10 + 10) % 360; // the middle of the two neighbouring bins
  let top = 0;
  for (let k = 1; k < 36; k += 1) if (pair(k) > pair(top)) top = k;
  // A second pitch colour: a big share of the picture, near enough to green to be grass, apart from the first.
  let next = -1;
  for (let k = 0; k < 36; k += 1) {
    const gap = hueGap(centre(k), centre(top));
    if (gap < 30 || gap > 60) continue;
    if (next < 0 || pair(k) > pair(next)) next = k;
  }
  return next >= 0 && pair(next) >= coloured * SECOND_SHARE ? [centre(top), centre(next)] : [centre(top)];
};

const SECOND_SHARE = 0.15; // share of the coloured pixels a second pitch colour (sun or shade) must hold
const MIN_BOX = [3, 6]; // smallest box worth fitting, in pixels
const MIN_FILL = 0.3; // share of its box a player's blob fills: thinner means a pitch line or a stand is attached
const MAX_GROWTH = 1.6; // the fitted box may be this much bigger than the analyst's, not more
const MAX_PAST = 0.5; // share of the box's height the player may reach beyond its top or bottom
const ASPECT = [0.12, 0.6]; // width over height of one player: wider is two players joined, or a pitch line stuck to them

/** Binary dilation (grow) or erosion (shrink) by `radius` with a square window, in two passes. */
const morph = (mask, width, height, radius, grow) => {
  if (radius < 1) return mask;
  const pass = (source, horizontal) => {
    const out = new Uint8Array(source.length);
    const [outer, inner] = horizontal ? [height, width] : [width, height];
    for (let a = 0; a < outer; a += 1) {
      let count = 0;
      const at = (i) => (horizontal ? a * width + i : i * width + a);
      for (let i = 0; i < Math.min(radius, inner); i += 1) count += source[at(i)];
      for (let i = 0; i < inner; i += 1) {
        if (i + radius < inner) count += source[at(i + radius)];
        if (i - radius - 1 >= 0) count -= source[at(i - radius - 1)];
        const size = Math.min(inner - 1, i + radius) - Math.max(0, i - radius) + 1;
        out[at(i)] = grow ? (count > 0 ? 1 : 0) : (count === size ? 1 : 0);
      }
    }
    return out;
  };
  return pass(pass(mask, true), false);
};

/** Connected pieces of `mask` (8-neighbour): [{area, x0, y0, x1, y1, core, seed}] with `core` the pixels inside
 *  `keep` and `seed` one pixel of the piece. */
const pieces = (mask, width, height, keep) => {
  const seen = new Uint8Array(mask.length);
  const found = [];
  const stack = [];
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || seen[start]) continue;
    const piece = { area: 0, x0: width, y0: height, x1: -1, y1: -1, core: 0, seed: start };
    seen[start] = 1;
    stack.push(start);
    while (stack.length) {
      const index = stack.pop();
      const x = index % width;
      const y = (index - x) / width;
      piece.area += 1;
      if (x < piece.x0) piece.x0 = x;
      if (x > piece.x1) piece.x1 = x;
      if (y < piece.y0) piece.y0 = y;
      if (y > piece.y1) piece.y1 = y;
      if (x >= keep[0] && x <= keep[2] && y >= keep[1] && y <= keep[3]) piece.core += 1;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const next = ny * width + nx;
          if (mask[next] && !seen[next]) { seen[next] = 1; stack.push(next); }
        }
      }
    }
    found.push(piece);
  }
  return found;
};

/**
 * `image` is {data (RGBA), width, height}: pixels cut from the video round the analyst's box, which is
 * `rect` = [x0, y0, x1, y1] in those pixels. `edges` names the sides of the image that are the video's
 * own edge (the box may legitimately run to them). `hues` are the whole frame's pitch colours (pitchHues), when
 * the caller read them. `cuts` are dividers the analyst drew where players overlap, [[x0, y0, x1, y1], ...] in
 * these pixels: nothing crosses them. Returns the tight [x0, y0, x1, y1], or null when the
 * player's outline cannot be told from what is round them (a crowd, a second player touching them, no
 * grass at all), in which case the analyst's box should be kept.
 */
export const fitBox = (image, rect, edges = {}, why = {}, hues = null, cuts = []) => study(image, rect, edges, why, hues, cuts)?.box || null;

/**
 * The player inside `rect` as pixels, for "Move player" (O3): {box, member, hue}, where `member` is 1 for each
 * pixel of `image` that is the player (shirt, shorts, limbs) and 0 elsewhere, and `box` is the padded box as
 * fitBox gives it. Null, with the reason in `why`, whenever fitBox would refuse: two players joined, a line or
 * the stands attached, no grass to tell them from. It never hands back half a player or a piece of a neighbour.
 */
export const playerBlob = (image, rect, edges = {}, why = {}, hues = null, cuts = []) => {
  const found = study(image, rect, edges, why, hues, cuts);
  if (!found) return null;
  const { width, height } = image;
  // The piece of the opened mask, grown back by what the opening took, inside the closed mask: thin limbs the
  // opening shaved off return, but a pitch line it cut away stays cut (it is not connected to the piece).
  const piece = new Uint8Array(width * height);
  const stack = [found.seed];
  piece[found.seed] = 1;
  while (stack.length) {
    const index = stack.pop();
    const x = index % width;
    const y = (index - x) / width;
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const next = ny * width + nx;
        if (found.mask[next] && !piece[next]) { piece[next] = 1; stack.push(next); }
      }
    }
  }
  const grown = morph(piece, width, height, found.radius + 1, true);
  const member = new Uint8Array(width * height);
  let [mx0, my0, mx1, my1] = [width, height, -1, -1];
  for (let i = 0; i < member.length; i += 1) {
    if (grown[i] && found.closed[i]) {
      member[i] = 1;
      const x = i % width;
      const y = (i - x) / width;
      if (x < mx0) mx0 = x;
      if (x > mx1) mx1 = x;
      if (y < my0) my0 = y;
      if (y > my1) my1 = y;
    }
  }
  if (mx1 >= 0) {
    // Morphological opening can sever a thin neck (2-4 px), or a dark collar/shadow can leave the head
    // slightly detached above the shoulders. Re-attach head pixels in `found.closed` strictly within the
    // player's shoulder column above the torso (never crossing analyst dividers or leaking into the stands).
    const mw = mx1 - mx0 + 1;
    const mh = my1 - my0 + 1;
    const boxH = rect[3] - rect[1];
    const colX0 = Math.max(0, mx0 - 2);
    const colX1 = Math.min(width - 1, mx1 + 2);
    const headTopLimit = Math.max(0, Math.floor(rect[1] - boxH * 0.25));
    const neckFloor = Math.min(height - 1, my0 + Math.max(4, Math.round(mh * 0.2)));

    // Pass 1: flood-fill upward through `found.closed` from any member pixels at the top of the torso.
    const seen = new Uint8Array(width * height);
    const headStack = [];
    const candidate = [];
    let hitsTop = false;
    for (let y = my0; y <= neckFloor; y += 1) {
      for (let x = colX0; x <= colX1; x += 1) {
        const idx = y * width + x;
        if (member[idx]) { seen[idx] = 1; headStack.push(idx); }
      }
    }
    while (headStack.length) {
      const idx = headStack.pop();
      const x = idx % width;
      const y = (idx - x) / width;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < colX0 || nx > colX1 || ny < headTopLimit || ny > neckFloor) continue;
          const next = ny * width + nx;
          if (!found.closed[next] || seen[next]) continue;
          seen[next] = 1;
          if (ny === 0 && !edges.top) hitsTop = true;
          if (!member[next]) candidate.push(next);
          headStack.push(next);
        }
      }
    }
    if (!hitsTop) {
      for (const idx of candidate) {
        member[idx] = 1;
        const y = Math.floor(idx / width);
        if (y < my0) my0 = y;
      }
    }

    // Pass 2: if a small head blob is still detached by a few pixels directly above the shoulders, re-attach it.
    const maxGap = Math.max(6, Math.round(mh * 0.14));
    const maxHeadW = Math.max(mw * 0.9, 12);
    const maxHeadH = Math.max(mh * 0.45, 16);
    const remaining = new Uint8Array(width * height);
    for (let y = headTopLimit; y <= neckFloor; y += 1) {
      for (let x = colX0; x <= colX1; x += 1) {
        const idx = y * width + x;
        if (found.closed[idx] && !member[idx]) remaining[idx] = 1;
      }
    }
    for (const part of pieces(remaining, width, height, [colX0, headTopLimit, colX1, neckFloor])) {
      const pw = part.x1 - part.x0 + 1;
      const ph = part.y1 - part.y0 + 1;
      const pcx = (part.x0 + part.x1) / 2;
      if (part.area < 4 || pw > maxHeadW || ph > maxHeadH) continue;
      if (part.y0 <= 0 && !edges.top) continue;
      if (pcx < mx0 || pcx > mx1) continue;
      if (part.y1 < my0 - maxGap || part.y1 > neckFloor) continue;
      const q = [part.seed];
      const visited = new Uint8Array(width * height);
      visited[part.seed] = 1;
      while (q.length) {
        const idx = q.pop();
        member[idx] = 1;
        const x = idx % width;
        const y = (idx - x) / width;
        if (y < my0) my0 = y;
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < colX0 || nx > colX1 || ny < headTopLimit || ny > neckFloor) continue;
            const next = ny * width + nx;
            if (remaining[next] && !visited[next]) { visited[next] = 1; q.push(next); }
          }
        }
      }
    }
  }
  const box = [...found.box];
  if (mx1 >= 0 && my0 < box[1]) {
    const pad = Math.max(1, Math.round((my1 - my0 + 1) * 0.03));
    box[1] = Math.max(0, my0 - pad);
  }
  return { box, member, hue: found.hue };
};

/** The hue halfway between `a` and `b`, the short way round. */
const midHue = (a, b) => { const d = ((b - a + 540) % 360) - 180; return (a + d / 2 + 360) % 360; };

/** The grass's hue round `rect` (the box and as much again either side), or null when too little there is coloured. */
const nearHue = (image, rect) => {
  const { data, width, height } = image;
  const [rx0, ry0, rx1, ry1] = rect;
  const pad = Math.max(rx1 - rx0, ry1 - ry0);
  const [x0, y0] = [Math.max(0, Math.floor(rx0 - pad)), Math.max(0, Math.floor(ry0 - pad))];
  const [x1, y1] = [Math.min(width, Math.ceil(rx1 + pad)), Math.min(height, Math.ceil(ry1 + pad))];
  if (x1 <= x0 || y1 <= y0) return null;
  const part = new Uint8ClampedArray((x1 - x0) * (y1 - y0) * 4);
  for (let y = y0; y < y1; y += 1) part.set(data.subarray((y * width + x0) * 4, (y * width + x1) * 4), (y - y0) * (x1 - x0) * 4);
  return pitchHue(part);
};

/** fitBox's work, with what playerBlob also needs: {box, seed, mask, closed, radius, hue}, or null. */
const study = (image, rect, edges, why, hues, cuts = []) => {
  const no = (reason) => { why.reason = reason; return null; };
  const { data, width, height } = image;
  const [rx0, ry0, rx1, ry1] = rect;
  const boxW = rx1 - rx0;
  const boxH = ry1 - ry0;
  if (boxW < MIN_BOX[0] || boxH < MIN_BOX[1]) return no("box too small");
  // The whole frame's pitch colours when the caller read them (`hues`): a small piece of it may hold too little
  // of the sun or of the shade to tell.
  const [whole, other = null] = hues?.length && hues[0] !== null ? hues : pitchHues(data);
  if (whole === null) return no("no pitch colour"); // hardly any colour: nothing to read the pitch from
  // In sun and shadow the grass has two colours (yellow-green and blue-green): both count, and so does the
  // pitch round the box when the whole picture says otherwise.
  const local = nearHue(image, rect);
  const near = other ?? (local !== null && local !== whole ? local : null);
  const hue = local ?? whole;
  // The edge of the shadow blends the two, so a colour between them is grass as well.
  const middle = near !== null && hueGap(near, whole) <= 60 ? midHue(near, whole) : null;
  const grassy = (r, g, b) => isGrass(r, g, b, whole)
    || (near !== null && isGrass(r, g, b, near)) || (middle !== null && isGrass(r, g, b, middle));
  let mask = new Uint8Array(width * height);
  let grass = 0;
  for (let i = 0; i < mask.length; i += 1) {
    const isGreen = grassy(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
    mask[i] = isGreen ? 0 : 1;
    grass += isGreen ? 1 : 0;
  }
  if (grass < mask.length * 0.25) return no("not on the pitch"); // nothing to tell the player from
  // Pitch lines near the box are not the player: take them out, but keep where the player crosses one.
  const lines = findLines(image, rect, grassy);
  if (lines.length) {
    const cut = lineMask(image, lines, grassy, hue);
    for (let i = 0; i < mask.length; i += 1) if (cut[i] && !mask[i]) cut[i] = 0; // only what is not grass
    const kept = crossings(cut, mask, lines, width, height);
    for (let i = 0; i < mask.length; i += 1) if (cut[i] && !kept[i]) mask[i] = 0;
  }
  // Close the gaps between a player's parts (socks, shorts, shirt).
  const closeBy = Math.max(1, Math.min(4, Math.round(boxH * 0.03)));
  const closed = morph(morph(mask, width, height, closeBy, true), width, height, closeBy, false);
  // Dividers the analyst drew where two players overlap: nothing crosses them, so the closing above (which would
  // bridge so thin a gap) is undone there. The opening and the growing back below only ever remove pixels, or
  // add them back inside `closed`, so the divider holds.
  divide(closed, width, height, cuts);
  // Pitch lines are a few pixels thick and often touch a player's boots; opening removes what is thinner than
  // the opening, and a thicker opening also takes thin limbs. So try the gentler opening first.
  const openings = boxH >= 50 ? [1, 2] : [0, 1];
  for (const radius of openings) {
    const opened = radius ? morph(morph(closed, width, height, radius, false), width, height, radius, true) : closed;
    const found = outline(opened, width, height, rect, edges, no);
    if (found) return { ...found, mask: opened, closed, radius, hue };
  }
  return null;
};

/** {box: the tight, padded box of the blob on the middle of `rect` in `mask`, seed: one of its pixels}, or null
 *  (with the reason given to `no`). */
const outline = (mask, width, height, rect, edges, no) => {
  const [rx0, ry0, rx1, ry1] = rect;
  const boxW = rx1 - rx0;
  const boxH = ry1 - ry0;
  // The player sits on the middle of the analyst's box: the blob with most pixels there is theirs.
  const cx = (rx0 + rx1) / 2;
  const cy = (ry0 + ry1) / 2;
  const keep = [cx - boxW * 0.25, cy - boxH * 0.35, cx + boxW * 0.25, cy + boxH * 0.35];
  const best = pieces(mask, width, height, keep).sort((a, b) => b.core - a.core)[0];
  if (!best || best.core < 3) return no("nothing in the middle of the box");
  const grown = [best.x0, best.y0, best.x1 + 1, best.y1 + 1];
  const [gw, gh] = [grown[2] - grown[0], grown[3] - grown[1]];
  if (gw < MIN_BOX[0] || gh < MIN_BOX[1]) return no("blob too small");
  const aspect = gw / gh;
  if (aspect < ASPECT[0] || aspect > ASPECT[1]) return no(`shape ${aspect.toFixed(2)}`); // two players joined, or a line
  if (gw * gh > MAX_GROWTH * boxW * boxH) return no("bigger than the box"); // it has run into the background
  // Far out past one side of the box is someone else: a player the analyst's box was not drawn round.
  const past = Math.max(ry0 - grown[1], grown[3] - ry1) / boxH;
  const wide = Math.max(rx0 - grown[0], grown[2] - rx1) / Math.max(boxW, boxH * 0.4);
  if (past > MAX_PAST || wide > MAX_PAST * 2) return no("runs past the box");
  if (best.area < MIN_FILL * gw * gh) return no(`thin ${(best.area / (gw * gh)).toFixed(2)}`); // a thin tail: a pitch line stuck to the player
  // Touching the edge of the cut-out means the blob goes on outside it, unless that edge is the video's.
  const touches = (grown[0] <= 0 && !edges.left) || (grown[2] >= width && !edges.right)
    || (grown[1] <= 0 && !edges.top) || (grown[3] >= height && !edges.bottom);
  if (touches) return no("runs on past the cut-out");
  // A little room for the blurred edge of the player: the tracker likes the whole of them inside the box.
  const pad = Math.max(1, Math.round(gh * 0.03));
  const box = [Math.max(0, grown[0] - pad), Math.max(0, grown[1] - pad), Math.min(width, grown[2] + pad), Math.min(height, grown[3] + pad)];
  return { box, seed: best.seed };
};
