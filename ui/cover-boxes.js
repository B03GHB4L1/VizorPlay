// Cover boxes over a player (Intake and Filter): rectangles that blur or black out part of a match's picture in
// every clip cut from it (app/cover_boxes.py does the same to the exported video). A box is kept as fractions of
// the picture ({x, y, w, h, style}), so it sits in the same place at any player size and in the export.
//
// coverLayer(frame, video, {onChange}) lays the boxes over the video's picture (not its letterbox bars). Out of
// editing they only show what the export will look like; in editing they can be added, moved by dragging, resized
// by their corners, switched between blur and black, and removed (button, Delete or Backspace). The arrow keys move
// the chosen box, with Shift they change its size. `onChange(boxes)` is called after each change.

export const MAX_BOXES = 12; // app/cover_boxes.py
const MIN_SIDE = 0.01;
const STYLES = ["blur", "black"];

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const round = (value) => Math.round(value * 100000) / 100000;

/** Boxes as the engine keeps them: inside the picture, at least 1% each way, blur or black, at most MAX_BOXES. */
export const cleanBoxes = (boxes) => (Array.isArray(boxes) ? boxes : []).slice(0, MAX_BOXES).flatMap((box) => {
  const x = clamp(Number(box?.x), 0, 1);
  const y = clamp(Number(box?.y), 0, 1);
  const w = Math.min(clamp(Number(box?.w), 0, 1), 1 - x);
  const h = Math.min(clamp(Number(box?.h), 0, 1), 1 - y);
  if (![x, y, w, h].every(Number.isFinite) || w < MIN_SIDE || h < MIN_SIDE) return [];
  return [{ x: round(x), y: round(y), w: round(w), h: round(h), style: STYLES.includes(box.style) ? box.style : "black" }];
});

/** A new box in the middle of the picture, or stepped down and right from the last one so it is not hidden. */
export const newBox = (boxes, style = "blur") => {
  const last = boxes.at(-1);
  const x = last ? clamp(last.x + 0.03, 0, 0.8) : 0.4;
  const y = last ? clamp(last.y + 0.03, 0, 0.88) : 0.44;
  return { x, y, w: 0.2, h: 0.12, style };
};

/** Move (`edge` "move") or resize from a corner ("nw", "ne", "sw", "se") by dx, dy (fractions), staying inside. */
export const dragBox = (box, edge, dx, dy) => {
  if (edge === "move") {
    return { ...box, x: clamp(box.x + dx, 0, 1 - box.w), y: clamp(box.y + dy, 0, 1 - box.h) };
  }
  let { x, y, w, h } = box;
  const right = x + w;
  const bottom = y + h;
  if (edge.includes("w")) x = clamp(x + dx, 0, right - MIN_SIDE);
  if (edge.includes("n")) y = clamp(y + dy, 0, bottom - MIN_SIDE);
  const newRight = edge.includes("e") ? clamp(right + dx, x + MIN_SIDE, 1) : right;
  const newBottom = edge.includes("s") ? clamp(bottom + dy, y + MIN_SIDE, 1) : bottom;
  return { ...box, x, y, w: newRight - x, h: newBottom - y };
};

/** Where the picture is drawn inside a video element (object-fit: contain), in the element's own pixels. */
export const pictureRect = (boxWidth, boxHeight, videoWidth, videoHeight) => {
  if (!boxWidth || !boxHeight || !videoWidth || !videoHeight) return null;
  const scale = Math.min(boxWidth / videoWidth, boxHeight / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  return { left: (boxWidth - width) / 2, top: (boxHeight - height) / 2, width, height };
};

/** Blur in screen pixels close to the export's (two Gaussian passes of sigma height/40 in the footage). */
const blurPixels = (shownHeight, videoHeight) => Math.max(4, Math.max(6, Math.round(videoHeight / 40)) * 1.4 * (shownHeight / videoHeight));

/** Paint `boxes` on a canvas holding a whole frame (a frame sent to Annotate), as the export does. */
export const paintCover = (context, boxes, width, height) => {
  for (const box of cleanBoxes(boxes)) {
    const x = Math.floor(box.x * width);
    const y = Math.floor(box.y * height);
    const w = Math.max(1, Math.round(box.w * width));
    const h = Math.max(1, Math.round(box.h * height));
    if (box.style === "black") {
      context.fillStyle = "#000";
      context.fillRect(x, y, w, h);
      continue;
    }
    // Shrink and enlarge again, twice: a soft blur every browser draws (canvas filters are not everywhere).
    const factor = Math.max(8, Math.round(height / 60));
    const small = Object.assign(document.createElement("canvas"), { width: Math.max(1, Math.round(w / factor)), height: Math.max(1, Math.round(h / factor)) });
    const tiny = small.getContext("2d");
    tiny.imageSmoothingQuality = "high";
    tiny.drawImage(context.canvas, x, y, w, h, 0, 0, small.width, small.height);
    tiny.drawImage(small, 0, 0, small.width, small.height, 0, 0, Math.max(1, small.width >> 1), Math.max(1, small.height >> 1));
    tiny.drawImage(small, 0, 0, Math.max(1, small.width >> 1), Math.max(1, small.height >> 1), 0, 0, small.width, small.height);
    context.save();
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(small, 0, 0, small.width, small.height, x, y, w, h);
    context.restore();
  }
};

const CORNERS = ["nw", "ne", "sw", "se"];

export const coverLayer = (frame, video, { onChange = () => {} } = {}) => {
  let boxes = [];
  let editing = false;
  let chosen = -1;
  const layer = document.createElement("div");
  layer.className = "cover-layer";
  layer.hidden = true;
  const bar = document.createElement("div");
  bar.className = "cover-bar";
  bar.hidden = true;
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Cover boxes");
  const button = (text, action, label = text) => {
    const item = document.createElement("button");
    item.type = "button";
    item.textContent = text;
    item.setAttribute("aria-label", label);
    item.dataset.coverAction = action;
    return item;
  };
  const add = button("Add box", "add");
  const blur = button("Blur", "blur");
  const black = button("Black", "black");
  const remove = button("Remove", "remove", "Remove box");
  const done = button("Done", "done");
  done.classList.add("cover-done");
  bar.append(add, blur, black, remove, done);
  frame.append(layer, bar);

  // The app's own player (ui/player.js) draws above the page, so it draws the boxes on the picture itself;
  // while they are edited, a still of the frame (without them) stands in for it, under the page's boxes.
  const native = () => Boolean(video.player?.native && !video.player.web);
  const drawOnPlayer = () => { if (native()) video.player.setCover(video.coverBoxes).catch(() => {}); };
  let still = null;
  let stillRequest = 0;
  const showStill = async (on) => {
    const request = ++stillRequest;
    if (!on || !native()) {
      still?.remove();
      still = null;
      if (native()) video.player.cover(false);
      return;
    }
    try {
      const picture = await video.player.grabFrame();
      if (request !== stillRequest || !editing) { picture.close?.(); return; }
      const canvas = still || Object.assign(document.createElement("canvas"), { className: "cover-still" });
      Object.assign(canvas, { width: picture.width, height: picture.height });
      canvas.getContext("2d").drawImage(picture, 0, 0);
      picture.close?.();
      if (!still) frame.insertBefore(canvas, layer);
      still = canvas;
      place();
      video.player.cover(true);
    } catch {
      // No picture to show yet: the boxes are edited over the player as it is.
    }
  };
  const changed = () => {
    video.coverBoxes = cleanBoxes(boxes);
    onChange(video.coverBoxes);
    drawOnPlayer();
  };

  const place = () => {
    const rect = pictureRect(video.clientWidth, video.clientHeight, video.videoWidth, video.videoHeight);
    layer.hidden = !rect || (!boxes.length && !editing);
    if (!rect) return;
    const frameBox = frame.getBoundingClientRect();
    const videoBox = video.getBoundingClientRect();
    const where = {
      left: `${videoBox.left - frameBox.left + rect.left}px`, top: `${videoBox.top - frameBox.top + rect.top}px`,
      width: `${rect.width}px`, height: `${rect.height}px`,
    };
    Object.assign(layer.style, where);
    if (still) Object.assign(still.style, where);
    layer.style.setProperty("--cover-blur", `${blurPixels(rect.height, video.videoHeight).toFixed(1)}px`);
  };

  const render = () => {
    layer.classList.toggle("is-editing", editing);
    bar.hidden = !editing;
    layer.replaceChildren(...boxes.map((box, index) => {
      const item = document.createElement("div");
      item.className = "cover-box";
      item.dataset.style = box.style;
      item.dataset.index = index;
      Object.assign(item.style, { left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` });
      if (editing) {
        item.tabIndex = 0;
        item.setAttribute("role", "button");
        item.setAttribute("aria-label", `Box ${index + 1}, ${box.style}`);
        item.classList.toggle("is-chosen", index === chosen);
        item.append(...CORNERS.map((corner) => Object.assign(document.createElement("span"), { className: `cover-handle cover-${corner}` })));
        item.querySelectorAll(".cover-handle").forEach((handle, at) => { handle.dataset.edge = CORNERS[at]; });
      }
      return item;
    }));
    const box = boxes[chosen];
    blur.setAttribute("aria-pressed", String(box?.style === "blur"));
    black.setAttribute("aria-pressed", String(box?.style === "black"));
    [blur, black, remove].forEach((item) => { item.disabled = !box; });
    add.disabled = boxes.length >= MAX_BOXES;
    // The bar sits away from the box being worked on: at the bottom, unless that box is in the lower half.
    bar.classList.toggle("is-top", Boolean(box) && box.y + box.h / 2 > 0.5);
    place();
  };

  const choose = (index, focus = false) => {
    chosen = index;
    render();
    if (focus) layer.querySelector(`[data-index="${index}"]`)?.focus({ preventScroll: true });
  };

  bar.addEventListener("click", (event) => {
    const action = event.target.closest("[data-cover-action]")?.dataset.coverAction;
    if (!action) return;
    event.stopPropagation();
    if (action === "done") return api.edit(false);
    if (action === "add" && boxes.length < MAX_BOXES) {
      boxes = [...boxes, newBox(boxes, boxes[chosen]?.style || "blur")];
      changed();
      return choose(boxes.length - 1, true);
    }
    if (chosen < 0) return;
    if (action === "remove") {
      boxes = boxes.filter((_, index) => index !== chosen);
      changed();
      return choose(Math.min(chosen, boxes.length - 1), true);
    }
    boxes = boxes.map((box, index) => (index === chosen ? { ...box, style: action } : box));
    changed();
    choose(chosen, true);
  });

  // Drag to move, or by a corner to resize; the change is saved when the pointer is let go.
  layer.addEventListener("pointerdown", (event) => {
    if (!editing) return;
    event.preventDefault();
    event.stopPropagation();
    const item = event.target.closest(".cover-box");
    if (!item) return choose(-1);
    const index = Number(item.dataset.index);
    const edge = event.target.dataset.edge || "move";
    const start = boxes[index];
    const { width, height } = layer.getBoundingClientRect();
    const [x0, y0] = [event.clientX, event.clientY];
    choose(index);
    const target = layer.querySelector(`[data-index="${index}"]`);
    target?.focus({ preventScroll: true });
    layer.setPointerCapture(event.pointerId);
    const move = (moved) => {
      boxes = boxes.map((box, at) => (at === index ? dragBox(start, edge, (moved.clientX - x0) / width, (moved.clientY - y0) / height) : box));
      const box = boxes[index];
      Object.assign(target.style, { left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` });
    };
    const end = () => {
      layer.removeEventListener("pointermove", move);
      layer.removeEventListener("pointerup", end);
      layer.removeEventListener("pointercancel", end);
      if (boxes[index] !== start) changed();
      choose(index, true);
    };
    layer.addEventListener("pointermove", move);
    layer.addEventListener("pointerup", end);
    layer.addEventListener("pointercancel", end);
  });
  layer.addEventListener("click", (event) => { if (editing) event.stopPropagation(); });

  // The page's own shortcuts (play, seek, split) wait while a box has the keys.
  const keys = (event) => {
    if (!editing) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      return api.edit(false);
    }
    const index = Number(event.target.closest?.(".cover-box")?.dataset.index ?? -1);
    if (index < 0) return;
    const step = event.altKey ? 0.002 : 0.01;
    const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (event.key === "Delete" || event.key === "Backspace") {
      boxes = boxes.filter((_, at) => at !== index);
      changed();
      choose(Math.min(index, boxes.length - 1), true);
    } else if (moves[event.key]) {
      const [dx, dy] = moves[event.key];
      boxes = boxes.map((box, at) => (at === index ? dragBox(box, event.shiftKey ? "se" : "move", dx, dy) : box));
      changed();
      choose(index, true);
    } else if (event.key !== "Tab") {
      return;
    }
    if (event.key !== "Tab") event.preventDefault();
    event.stopPropagation();
  };
  layer.addEventListener("keydown", keys);
  bar.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && editing) {
      event.stopPropagation();
      api.edit(false);
    } else if (editing && event.key !== "Tab") {
      event.stopPropagation();
    }
  });

  new ResizeObserver(place).observe(frame);
  ["loadedmetadata", "resize"].forEach((type) => video.addEventListener(type, place));
  // Editing works on a still: a new frame (a seek) refreshes it, and playing ends the editing.
  video.addEventListener("seeked", () => { if (editing && still) showStill(true); });
  video.addEventListener("play", () => { if (editing && native()) api.edit(false); });

  const api = {
    get boxes() { return boxes; },
    get editing() { return editing; },
    setBoxes(next) {
      boxes = cleanBoxes(next);
      video.coverBoxes = boxes;
      chosen = Math.min(chosen, boxes.length - 1);
      render();
      drawOnPlayer();
    },
    edit(on = !editing) {
      editing = Boolean(on);
      if (native()) {
        if (editing) video.pause();
        showStill(editing);
      }
      if (editing && !boxes.length) {
        boxes = [newBox(boxes)];
        changed();
        chosen = 0;
      }
      if (!editing) chosen = -1;
      render();
      frame.dispatchEvent(new CustomEvent("cover-edit", { detail: { editing } }));
      if (editing) layer.querySelector(".cover-box")?.focus({ preventScroll: true });
      return editing;
    },
    place,
  };
  return api;
};

// Saving: a match's boxes, a moment after the last change (a drag sends one save, not one per pixel).
const timers = new Map();
export const saveCover = (matchId, boxes) => new Promise((resolve, reject) => {
  if (!matchId) return reject(new Error("Open a saved match first."));
  clearTimeout(timers.get(matchId));
  timers.set(matchId, setTimeout(async () => {
    timers.delete(matchId);
    try {
      const response = await fetch(`/api/matches/${encodeURIComponent(matchId)}/cover`, {
        method: "POST", headers: { "Content-Type": "application/json" }, keepalive: true,
        body: JSON.stringify({ cover_boxes: cleanBoxes(boxes) }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "The boxes could not be saved.");
      resolve(result.cover_boxes);
    } catch (error) {
      reject(error instanceof TypeError ? new Error("The boxes could not be saved: the engine is not answering.") : error);
    }
  }, 250));
});

/** The "Cover" button that opens and closes editing on a layer. */
export const coverButton = (layer, frame) => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "cover-toggle";
  button.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><rect x="1.5" y="3" width="13" height="10" rx="1.2"/><rect x="8.5" y="4.5" width="4.5" height="3" fill="currentColor" stroke="none"/></svg><span>Cover</span>';
  button.setAttribute("aria-label", "Cover");
  button.setAttribute("aria-pressed", "false");
  button.addEventListener("click", () => layer.edit());
  frame.addEventListener("cover-edit", (event) => button.setAttribute("aria-pressed", String(event.detail.editing)));
  return button;
};
