// Pitch lines next to a player (O3, and fitting a box to a player): a white line touching a player's boots or
// running behind them is not grass, so it would join them to the rest of the pitch and the outline would be
// refused. The lines are found here and taken out of the player's mask.
//
// A line is pale, thin and straight, and it runs on beyond the analyst's box. Only the pale pixels outside the
// box vote for lines (a straight-line Hough transform), so a white shirt, socks or boots inside the box never
// make a line of their own. Inside the box, a line pixel with the player on both sides of it (across the line)
// is kept as the player: that is a white shirt or a leg crossing the line, not the line itself.
// Pure and framework-free.

const PALE = 0.3; // saturation at or under which a bright pixel is white or grey: a line, not grass or a coloured kit
const STEPS = 180; // directions tried, one per degree
const MIN_VOTES = 10; // pixels of a line seen outside the box, at the least
const COVER = 0.5; // share of the line's length outside the box that must be pale
const MAX_LINES = 3; // a corner of the box or a crossing of two lines, plus the centre circle
const TRIES = 24; // peaks looked at before giving up
const SIDE = 6; // how far off a line pixel the grass can be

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

/**
 * The pitch lines in `image` ({data, width, height}) that come near `rect` ([x0, y0, x1, y1], the analyst's box):
 * [{cos, sin, rho, half}], each the line x*cos + y*sin = rho and `half` how far either side of it the line's
 * pixels reach. `isGrass(r, g, b)` tells the pitch's own colour.
 */
export const findLines = (image, rect, isGrass) => {
  const { data, width, height } = image;
  const [rx0, ry0, rx1, ry1] = rect;
  const boxH = ry1 - ry0;
  const near = (x, y, pad) => x >= rx0 - pad && x < rx1 + pad && y >= ry0 - pad && y < ry1 + pad;
  // Only the pitch round the box counts: the stands, adverts and other lines far off would outvote it.
  const reach = Math.max(boxH, rx1 - rx0) * 1.5;
  const around = (x, y) => near(x, y, reach);
  // How bright the grass is: a line is brighter than the grass round it, lit or in shadow.
  const levels = [];
  for (let i = 0; i < width * height; i += 3) {
    const [r, g, b] = [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
    if (isGrass(r, g, b)) levels.push(Math.max(r, g, b));
  }
  if (levels.length < 20) return [];
  levels.sort((a, b) => a - b);
  // The darker grass sets it: in sun and shade, a line in the shade is darker than the grass in the sun.
  const floor = Math.max(70, levels[Math.floor(levels.length / 4)] * 0.9);
  const pale = new Uint8Array(width * height);
  const grassAt = (x, y) => x >= 0 && y >= 0 && x < width && y < height
    && isGrass(data[(y * width + x) * 4], data[(y * width + x) * 4 + 1], data[(y * width + x) * 4 + 2]);
  // A painted line lies on the pitch: grass is a few pixels off it. The crowd and the adverts have none.
  const onPitch = (x, y) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([sx, sy]) => {
    for (let k = 1; k <= SIDE; k += 1) if (grassAt(x + sx * k, y + sy * k)) return true;
    return false;
  });
  const voters = [];
  const [wx0, wy0] = [Math.max(0, Math.floor(rx0 - reach)), Math.max(0, Math.floor(ry0 - reach))];
  const [wx1, wy1] = [Math.min(width, Math.ceil(rx1 + reach)), Math.min(height, Math.ceil(ry1 + reach))];
  for (let y = wy0; y < wy1; y += 1) {
    for (let x = wx0; x < wx1; x += 1) {
      const i = y * width + x;
      const [, saturation, value] = hsv(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
      if (saturation <= PALE && value >= floor) {
        pale[i] = 1;
        if (!near(x, y, 2) && onPitch(x, y)) voters.push(x, y);
      }
    }
  }
  if (voters.length / 2 < MIN_VOTES) return [];
  const cos = Float64Array.from({ length: STEPS }, (_, t) => Math.cos((t * Math.PI) / STEPS));
  const sin = Float64Array.from({ length: STEPS }, (_, t) => Math.sin((t * Math.PI) / STEPS));
  const diag = Math.ceil(Math.hypot(width, height));
  const span = diag * 2 + 1;
  const votes = new Uint16Array(STEPS * span);
  for (let k = 0; k < voters.length; k += 2) {
    const [x, y] = [voters[k], voters[k + 1]];
    for (let t = 0; t < STEPS; t += 1) votes[t * span + Math.round(x * cos[t] + y * sin[t]) + diag] += 1;
  }
  const lines = [];
  for (let round = 0; round < TRIES && lines.length < MAX_LINES; round += 1) {
    let best = 0;
    for (let i = 1; i < votes.length; i += 1) if (votes[i] > votes[best]) best = i;
    if (votes[best] < MIN_VOTES) break;
    const t = Math.floor(best / span);
    let rho = (best % span) - diag;
    // Clear this peak and its neighbours, whatever the line turns out to be.
    for (let dt = -4; dt <= 4; dt += 1) {
      const tt = (t + dt + STEPS) % STEPS;
      const flip = t + dt < 0 || t + dt >= STEPS ? -1 : 1; // past 180 degrees the same line has rho negated
      for (let dr = -4; dr <= 4; dr += 1) {
        const at = flip * (rho + dr) + diag;
        if (at >= 0 && at < span) votes[tt * span + at] = 0;
      }
    }
    const [c, s] = [cos[t], sin[t]];
    // The axis through the middle of the line's thickness: the average offset of the pale pixels close to it.
    let [sum, count] = [0, 0];
    for (let k = 0; k < voters.length; k += 2) {
      const off = voters[k] * c + voters[k + 1] * s - rho;
      if (Math.abs(off) <= 3) { sum += off; count += 1; }
    }
    if (count) rho += sum / count;
    // Walk along it: how much of it outside the box is pale, whether it comes to the box, and how thick it is.
    const [dx, dy] = [-s, c];
    const [ox, oy] = [c * rho, s * rho];
    let [outside, seen, reaches] = [0, 0, false];
    const widths = [];
    for (let step = -diag; step <= diag; step += 1) {
      const [x, y] = [Math.round(ox + dx * step), Math.round(oy + dy * step)];
      if (x < 0 || y < 0 || x >= width || y >= height || !around(x, y)) continue;
      if (near(x, y, 3)) { reaches = true; continue; }
      outside += 1;
      if (!pale[y * width + x]) continue;
      seen += 1;
      let run = 1;
      for (const sign of [-1, 1]) {
        for (let k = 1; k < 20; k += 1) {
          const [px, py] = [Math.round(x + sign * c * k), Math.round(y + sign * s * k)];
          if (px < 0 || py < 0 || px >= width || py >= height || !pale[py * width + px]) break;
          run += 1;
        }
      }
      widths.push(run);
    }
    if (!reaches || seen < MIN_VOTES || seen < COVER * outside) continue;
    widths.sort((a, b) => a - b);
    const thickness = widths[Math.floor(widths.length / 2)];
    if (thickness > Math.max(4, boxH * 0.12)) continue; // a white board or a white kit, not a painted line
    const same = lines.some((line) => {
      const dot = line.cos * c + line.sin * s; // the same line seen at 0 and 180 degrees has its rho negated
      return Math.abs(dot) > 0.995 && Math.abs(line.rho - Math.sign(dot) * rho) <= line.half + 3;
    });
    if (!same) lines.push({ cos: c, sin: s, rho, half: thickness / 2 + 1 });
  }
  return lines;
};

/**
 * The pixels of `lines` in `image` as a 0/1 mask: close to a line's axis, bright, and white or the pitch's own
 * colour (its soft, green-tinged edge), but never a coloured kit. `hue` is the pitch's.
 */
export const lineMask = (image, lines, isGrass, hue) => {
  const { data, width, height } = image;
  const out = new Uint8Array(width * height);
  if (!lines.length) return out;
  const levels = [];
  for (let i = 0; i < width * height; i += 3) if (isGrass(data[i * 4], data[i * 4 + 1], data[i * 4 + 2])) levels.push(Math.max(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]));
  levels.sort((a, b) => a - b);
  const floor = Math.max(60, (levels[Math.floor(levels.length / 4)] || 120) * 0.85);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!lines.some((line) => Math.abs(x * line.cos + y * line.sin - line.rho) <= line.half)) continue;
      const i = y * width + x;
      const [h, saturation, value] = hsv(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
      if (value >= floor && (saturation <= PALE || hueGap(h, hue) <= 40)) out[i] = 1;
    }
  }
  return out;
};

/**
 * Line pixels (in `cut`) that have the player on both sides across the line, within reach: a white shirt or a
 * leg crossing the line. Returns them as a 0/1 mask. `solid` is the not-grass mask with the lines taken out.
 */
export const crossings = (cut, solid, lines, width, height) => {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (!cut[i]) continue;
      out[i] = lines.some((line) => {
        if (Math.abs(x * line.cos + y * line.sin - line.rho) > line.half) return false;
        const reach = line.half * 2 + 2;
        const side = (sign) => {
          for (let k = 1; k <= reach; k += 1) {
            const [px, py] = [Math.round(x + sign * line.cos * k), Math.round(y + sign * line.sin * k)];
            if (px < 0 || py < 0 || px >= width || py >= height) return false;
            const j = py * width + px;
            if (solid[j] && !cut[j]) return true;
          }
          return false;
        };
        return side(1) && side(-1);
      }) ? 1 : 0;
    }
  }
  return out;
};
