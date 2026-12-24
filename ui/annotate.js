// The analyst editor: draw on a clip copied into the project
// (docs/TELESTRATION_PLAN.md, M1). Drawings are fixed in place for now;
// tracking (M3) will link their points to players.
import { projectRequest, newProject, rememberProject } from "./projects.js";
import { saveImage, sendToClip, showSaved, showSaveError } from "./save-clip.js";
import { pixelRatio } from "./pixel-ratio.js";
import { watchStalls, showProgress } from "./playback-guard.js";
import { angleFor, changedTiles, cropDrawn, CUTOUTS, drawItem, playerBox, drawItems, handlesFor, itemAt, lensSpecs, magnifies, minimapBox, OVAL_KINDS, shapePolygon, styleOf, textBounds, textBox, textFont, visibleAt, DEFAULT_STYLE, PATTERNS, SHAPES, TEXT_FONTS } from "./annotate/shapes.js";
import { createDocument, dragHandle, moveItem, newId, newItem, ringGeometry, roundGeometry, boxGeometry, tallGeometry, simplify, clampPoint } from "./annotate/document.js";
import { animation, freezeStart, outputToSource, playStart, setFreeze, stops, totalSeconds } from "./annotate/timeline.js";
import { MAX_PARTS, cutClip, cutToSource, deletePart, duplicatePart, movePart, partAt, partSpans, sourceToCut, spansOf, splitAt, trimPart } from "./annotate/parts.js";
import { DEFAULT_TEAM_COLOURS, TEAMS, THEMES, BOARD_SECONDS, PICTURE_COLOURS, PICTURE_FITS, pictureInsert, addBoard, boardAt, boardFrame, changeBoard, changeBoardView, drawBoard,
  itemsAt, newToken, moveInsert, removeInsert, textOn, tokensFromPlayers, placedAt, setMove, dragMove, canMove, keepGlide, clearMoves, handRoute, moveBoard, playersOnPitch } from "./annotate/board.js";
import { LANDMARKS, LINES, VIEWS, calibrate, landmark, projectedLines } from "./annotate/pitch.js";
import { flatAngle, isFlat, PITCH_KINDS, placeFlat, projectItems, rebasedTextSize } from "./annotate/flat.js";
import { clipPitchTrack, keyAt, pitchKeys, withCamera, withKey, withoutKey } from "./annotate/camera.js";
import { minimapPlayers, motionOf, pitchPositions, speedAt } from "./annotate/motion.js";
import { drawSpeedChart, SPEED_PAPER } from "./annotate/speedchart.js";
import { fitBox, pitchHues } from "./annotate/fit.js";
import { cutOut, cutReason } from "./annotate/cutout.js";
import { editorUrl, loadSessions, showLibrary } from "./annotate/library.js";
import { cardName, clipSeconds, drawTextCard, entryAt, showSequence } from "./annotate/sequence.js";
import { REVIEW, LOST, boxAt, flaggedRuns, isLinked, lastFrame, linkTo, linkedTracks, mergeRows, newTrack, pruneTracks,
  resolveItem, resolvePoint, setKeyframe, spanEnd, BODY_KINDS, bodyLink, bodyScale, attachTo, withAttached, withFollowItems, trackLabel } from "./annotate/tracks.js";

const $ = (selector) => document.querySelector(selector);
const params = new URLSearchParams(location.search);
const projectId = params.get("project") || sessionStorage.getItem("clipmaker.active-match") || "";
let clipId = params.get("clip") || ""; // changes when another clip of the session opens in place

// Two video elements: the one on show, and a standby that loads the next clip of a sequence so the cut is instant.
let video = $("[data-video]");
let standby = $("[data-video-standby]");
// A picture (a clip of one frame, kind "picture") shows in this image instead of a video.
const still = $("[data-still]");
const isPicture = () => clip?.kind === "picture";
// What the frame on screen is drawn from (magnifier, loupe, screenshot, cut-outs) and its own size in pixels.
const frameSource = () => (isPicture() ? still : video);
const frameSize = () => (isPicture() ? [still.naturalWidth, still.naturalHeight] : [video.videoWidth, video.videoHeight]);
// Tools a picture has no use for: they follow players through time or need a freeze of a video.
const VIDEO_TOOLS = new Set(["follow", "player", "minimap"]);
const canvas = $("[data-canvas]");
const stage = $("[data-stage]");
const ctx = canvas.getContext("2d");
const textInput = $("[data-text-input]");
const status = $("[data-annotate-status]");
const saveStatus = $("[data-save-status]");

let clip;
let timing; // the clip as the timeline sees it: its parts joined (annotate/parts.js)
let doc;
let selectedPart = null; // a part chosen on the Parts lane
let tool = "select";
let selectedId = null;
let selectedIds = []; // several drawings chosen at once (a drag round them, or Shift+click); empty otherwise
let selectedFreeze = null; // a freeze or board chosen on the Freezes lane (its frame)
let pictureList = []; // the project's picture library (annotate/board.js: picture inserts)
const pictureImages = new Map(); // picture id -> {image, ready}
let gesture = null; // the drag or drawing in progress
let zoneDraft = null; // corners of a zone being drawn
let pointer = null; // last pointer position in fractions, for the zone preview
let textEdit = null; // {id | null, point}
let tokenTeam = "home"; // the team new tokens join
let calib = null; // board from this frame, while the analyst marks the pitch: see "Board from this frame"
const toolStyle = Object.fromEntries(Object.entries(DEFAULT_STYLE).map(([kind, style]) => [kind, { ...style }]));

// ---------------------------------------------------------------------------
// Header: menu, workflow links, back link
// ---------------------------------------------------------------------------
const menu = $("#analysis-menu");
const menuButton = $("[data-analysis-menu]");
const setMenu = (open) => {
  if (!open && menu.contains(document.activeElement)) menuButton.focus();
  menu.hidden = !open;
  menuButton.setAttribute("aria-expanded", String(open));
  if (open) menu.querySelector("button")?.focus();
};
menuButton.onclick = () => setMenu(menu.hidden);
document.addEventListener("click", (event) => { if (!event.target.closest("#analysis-menu, [data-analysis-menu]")) setMenu(false); });
$("[data-new-project]").onclick = async () => {
  try {
    await save();
    if (dirty) return;
    const project = await newProject();
    location.href = `/?project=${project.id}`;
  } catch (error) { status.textContent = error.message; }
};
document.querySelectorAll(".filter-topbar nav a").forEach((link) => {
  const url = new URL(link.href, location.origin);
  url.searchParams.set("project", projectId);
  link.href = url.pathname + url.search;
});
{
  const back = $("[data-annotate-back]");
  const from = document.referrer ? new URL(document.referrer) : null;
  const library = `/annotate.html?project=${encodeURIComponent(projectId)}`;
  if (from && from.origin === location.origin && !from.pathname.endsWith("/annotate.html")) back.href = from.pathname + from.search;
  else if (clipId) {
    // Arrived from the session list or another clip of the session: go back to the list.
    back.href = library;
    $("[data-back-label]").textContent = "All sessions";
  } else back.href = `/analysis.html?view=analyst&project=${encodeURIComponent(projectId)}`;
}

// ---------------------------------------------------------------------------
// Time. The playhead is in output time: source frames with freezes inserted
// (annotate/timeline.js). During a freeze the video waits, silent, on the
// frozen frame while the drawings keep animating.
// ---------------------------------------------------------------------------
const fps = () => clip.fps;
let outTime = 0;
let playing = false;
let run = null; // while playing: {held, next, freeze: {start, end, wall} | null}
const currentTime = () => outTime;
const total = () => totalSeconds(timing, doc.freezes);
// `source()` is a place on the cut clip (its frames are what freezes and boards sit on); the picture, tracks and
// sound need the real source frame (annotate/parts.js).
const source = () => outputToSource(outTime, timing, doc.freezes);
const refreshTiming = () => { timing = cutClip(clip, doc.value.parts); };
const realFrame = (cut) => cutToSource(cut, doc.value.parts, clip.frames);
const sourceSeconds = (at) => (realFrame(at.frame) + (at.time * fps() - at.frame)) / fps(); // the moment `at` shows in the source
const formatTime = (seconds) => {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${(seconds - minutes * 60).toFixed(2).padStart(5, "0")}`;
};
const clampTime = (t) => Math.min(total(), Math.max(0, t));
// Show the frame for output time `outTime`: the middle of that frame, so the decoder shows it and not its neighbour.
const showFrame = () => {
  if (isPicture()) return;
  const frame = realFrame(source().frame);
  const target = Math.min(clip.duration, (frame + 0.5) / fps());
  if (Math.abs(video.currentTime - target) > 0.25 / fps()) video.currentTime = target;
};
const pause = () => {
  playing = false;
  run = null;
  video.pause();
  scheduleRender();
  cardRun = null; // a card being played holds where it is
};
const seekOutput = (t) => {
  if (card) hideCard();
  pause();
  outTime = clampTime(t);
  showFrame();
  scheduleRender();
};
// One stop = the start of a frame, or the start or end of a freeze. Past either end of the clip, the step goes
// on into the next or previous clip or card of the sequence.
const step = (direction, big = false) => {
  if (isPicture()) return; // one frame: nothing to step through
  if (big || card) return seekSequence(seqTime() + direction * (big ? 1 : 1 / fps()));
  const list = stops(timing, doc.freezes);
  const target = direction > 0 ? list.find((t) => t > outTime + 1e-6) : [...list].reverse().find((t) => t < outTime - 1e-6);
  if (target === undefined) {
    const entry = clipEntry();
    if (entry) return seekSequence(direction > 0 ? entry.start + entry.length : entry.start - 1e-3);
  }
  seekOutput(target ?? (direction > 0 ? list[list.length - 1] : 0));
};

const sortedFreezes = () => [...doc.freezes].sort((a, b) => a.atFrame - b.atFrame);
// Each part as {from, to, cutStart}: source frames it plays, and the cut frame it starts at.
const playParts = () => {
  let offset = 0;
  return spansOf(doc.value.parts, clip.frames).map(([from, to]) => { const part = { from, to, cutStart: offset }; offset += to - from; return part; });
};
const cutSeconds = (videoSeconds, part) => (part.cutStart + videoSeconds * fps() - part.from) / fps(); // cut-clip seconds for a video time inside `part`
const play = () => {
  if (card) hideCard();
  if (outTime >= total() - 1e-3) outTime = 0;
  const at = source();
  const freezes = sortedFreezes();
  const parts = playParts();
  const part = partAt(doc.value, clip, at.frame).index;
  if (at.freeze !== null) {
    const index = freezes.findIndex((f) => f.atFrame === at.freeze);
    run = { held: freezes.slice(0, index).reduce((sum, f) => sum + f.seconds, 0), next: index, part, parts,
      freeze: { start: outTime, end: at.freezeStart + freezes[index].seconds, wall: performance.now() } };
    video.pause();
    showFrame();
  } else {
    const index = freezes.findIndex((f) => f.atFrame > at.frame);
    const next = index < 0 ? freezes.length : index;
    run = { held: freezes.slice(0, next).reduce((sum, f) => sum + f.seconds, 0), next, part, parts, freeze: null };
    const target = sourceSeconds(at);
    if (Math.abs(video.currentTime - target) > 1 / fps()) video.currentTime = target; // a preloaded clip is already there: no seek at the cut
    video.play().catch(() => pause());
  }
  playing = true;
  requestAnimationFrame(tick);
  preloadNext();
};
const togglePlay = () => (playing ? pause() : playSequence());
// A hidden window gets no animation frames, so the clock could not hold a
// freeze while the video ran on; stop instead.
document.addEventListener("visibilitychange", () => { if (document.hidden && playing) pause(); });

function tick(now) {
  if (!playing || !run) return;
  const freezes = sortedFreezes();
  if (run.freeze) {
    outTime = run.freeze.start + (now - run.freeze.wall) / 1000;
    if (outTime >= run.freeze.end) {
      outTime = run.freeze.end;
      run.held += freezes[run.next].seconds;
      run.next += 1;
      run.freeze = null;
      video.play().catch(() => pause());
    }
  } else {
    const next = freezes[run.next];
    const here = run.parts[run.part];
    const cutTime = cutSeconds(video.currentTime, here);
    if (next && cutTime >= next.atFrame / fps() - 1e-4) {
      video.pause();
      outTime = freezeStart(next.atFrame, timing, freezes);
      run.freeze = { start: outTime, end: outTime + next.seconds, wall: now };
      video.currentTime = (realFrame(next.atFrame) + 0.5) / fps();
    } else if (video.ended || video.currentTime >= (here.to - 0.5) / fps()) {
      // This part is over: carry on into the next one (a seek when it does not follow on in the source), or stop.
      const following = run.parts[run.part + 1];
      if (!following) {
        outTime = total();
        run = null;
        advanceFrom(clipEntry()); // on to the next clip or card of the sequence, or stop at its end
      } else {
        run.part += 1;
        if (following.from !== here.to) video.currentTime = (following.from + 0.1) / fps();
        outTime = Math.min(total(), following.cutStart / fps() + run.held);
      }
    } else {
      outTime = Math.min(total(), cutTime + run.held);
    }
  }
  render();
  showTime();
  if (playing) requestAnimationFrame(tick);
}

const showTime = () => {
  const at = source();
  const frozen = at.freeze !== null ? ` · <span class="is-frozen">${boardNow() ? "board" : "frozen"}</span>` : "";
  // Times are the sequence's: this clip alone when it is not in one.
  const where = card ? ` · <span class="is-frozen">${cardEntry()?.media === "picture" ? "picture" : "card"}</span>`
    : ` · frame ${at.frame + 1}/${timing.frames}${doc.value.parts?.length > 1 ? ` · part ${partAt(doc.value, clip, at.frame).index + 1}/${doc.value.parts.length}` : ""}${frozen}`;
  $("[data-time]").innerHTML = `${formatTime(seqTime())} / ${formatTime(seqTotal())}${where}`;
  if (speedTrack) showSpeed();
  const scrub = $("[data-scrub]");
  scrub.max = String(seqTotal());
  if (document.activeElement !== scrub) scrub.value = String(seqTime());
  $("[data-play]").classList.toggle("is-playing", playing);
  $("[data-play]").setAttribute("aria-label", playing ? "Pause" : "Play");
  movePlayhead();
  document.querySelectorAll("[data-lane-freeze]").forEach((block) => block.classList.toggle("is-current", Number(block.dataset.laneFreeze) === at.freeze));
};

// ---------------------------------------------------------------------------
// Drawing the overlay
// ---------------------------------------------------------------------------
const size = () => ({ w: canvas.width, h: canvas.height });
const measure = (line, font) => { ctx.font = font; return ctx.measureText(line).width; };
const toFraction = (event) => {
  const rect = canvas.getBoundingClientRect();
  return [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height];
};
const toPixels = ([x, y]) => [x * canvas.width, y * canvas.height];
const handleRadius = () => 7 * pixelRatio();

const draftItem = () => (gesture?.draft ? gesture.draft : null);
// Linked points follow their player: drawings are placed for the frame on screen.
const tracks = () => doc.value.tracks || [];
const trackById = (id) => tracks().find((track) => track.id === id) || null;
const frameNow = () => realFrame(source().frame); // the source frame on screen: tracks and the picture use it
const cutFrameNow = () => source().frame; // its place on the cut clip: freezes and boards sit there
const boardNow = () => (clip ? boardAt(doc.value, timing, outTime) : null);
// On a board only its own drawings show; elsewhere the clip's drawings (annotate/board.js).
// Moving board tokens are placed for the moment on screen (M8).
// Flat drawings keep their place on the pitch as the camera moves (P2, annotate/camera.js).
// Fixed points are carried with the camera first, then points linked to players are found on this frame.
const flatPlaced = (item) => placeFlat(placedAt(doc.value, timing, item, outTime), clipTrack(), frameNow());
const placeNow = (item) => {
  const placed = withPitch(resolveItem(flatPlaced(item), tracks(), frameNow()));
  if (item.kind !== "follow") return placed;
  const track = trackById(item.points[0].track);
  const at = track && boxAt(track, frameNow());
  return at ? { ...placed, box: at.box } : placed;
};
// An offside line's or measure's place on the grass on this frame, so it can be hit-tested and outlined as drawn.
const withPitch = (item) => ((PITCH_KINDS.has(item.kind) || ((item.kind === "shape" || item.kind === "text") && isFlat(item))) && !item.offPitch
  ? projectItems([item], pitchHere()?.calibration || null)[0]
  : item.kind === "minimap" ? withMinimap(item, tracks(), pitchHere()?.calibration || null, frameNow()) : item);
// A minimap's players on this frame: the followed players' feet through the pitch (annotate/motion.js).
const withMinimap = (item, trackList, calibration, frame) => ({ ...item, projected: { players: minimapPlayers(trackList, calibration, frame) } });
const shown = () => itemsAt(doc.value, timing, outTime).map(placeNow).filter((item) => !item.offPitch);
const shownItem = (id) => { const item = doc.find(id); const placed = item && placeNow(item); return placed && !placed.offPitch ? placed : null; };
// Seconds into the board that drawing `item` is on, at the playhead.
const boardSeconds = (item) => outTime - freezeStart(item.on, timing, doc.freezes);
// A marker dragged on a board, or on a freeze frame of the video (or one that already has moves), glides there
// at this moment instead of jumping: it is a move key at the playhead.
const glides = (item) => canMove(item) && (item.on !== undefined || (!boardNow() && (item.moves?.length || source().freeze !== null)));
// `route` is where the pointer went during the drag: a marker set to move "along the drag" glides that way.
const glideTo = (item, point, route = null) => {
  const via = item.route === "hand" && route ? handRoute(route) : [];
  return item.on !== undefined ? setMove(item, boardSeconds(item), point, via)
    : dragMove(item, outTime, point, source().freezeStart ?? undefined, via);
};
// A marker that glides, made still where it is at the playhead (for one that is laid flat or follows a player).
const stillHere = (item) => {
  if (!item.moves?.length) return item;
  const { moves, ...rest } = item;
  return { ...rest, points: placedAt(doc.value, timing, item, outTime).points };
};
const glideStatus = (item) => {
  const seconds = item.on !== undefined ? boardSeconds(item) : outTime - item.show.from;
  if (seconds < 0.05) return;
  trackStatus(item.on !== undefined
    ? `Move set at ${seconds.toFixed(1)} s into the board: it glides there. Drag it at the board's start to change where it begins.`
    : `Move set: it glides there by ${outTime.toFixed(1)} s. Scrub to another moment in the freeze and drag again to add a stop; Clear moves in its settings puts it back.`);
};
const playerName = (track) => trackLabel(track, tracks());

const boxPixels = ([fx, fy, w, h]) => [(fx - w / 2) * canvas.width, (fy - h) * canvas.height, w * canvas.width, h * canvas.height];
// The corners of a player box [footX, footY, w, h] (fractions), named by compass point.
const boxCorners = ([fx, fy, w, h]) => [[fx - w / 2, fy - h, "nw"], [fx + w / 2, fy - h, "ne"], [fx - w / 2, fy, "sw"], [fx + w / 2, fy, "se"]];
// A followed player's tracking box (editor only, never exported). `strong`: the selected player, or the one a
// selected drawing follows, with corner handles; the others thin, with their name, so they can be found and picked.
const drawPlayerBox = (track, strong = true) => {
  const at = boxAt(track, frameNow());
  if (!at) return;
  const ratio = pixelRatio();
  const resizing = gesture?.type === "resize" && gesture.trackId === track.id;
  let box = resizing ? gesture.box : at.box;
  const dragged = gesture?.type === "move" && gesture.moved && gesture.preview && doc.find(gesture.id)?.kind === "follow"
    && linkedTracks(doc.find(gesture.id)).has(track.id);
  if (dragged) box = [gesture.preview.points[0][0], gesture.preview.points[0][1], box[2], box[3]]; // the box moves with the drag
  const [x, y, w, h] = boxPixels(box);
  ctx.save();
  ctx.setLineDash(strong ? [5, 4] : [3, 4]);
  ctx.lineWidth = (strong ? 1.5 : 1) * ratio;
  ctx.strokeStyle = at.held || at.state === REVIEW ? "#e8a317" : at.state === 1 || resizing || dragged ? "#c8f135"
    : strong ? "rgba(255, 255, 255, 0.85)" : "rgba(255, 255, 255, 0.5)";
  ctx.strokeRect(x, y, w, h);
  ctx.setLineDash([]);
  // The player's name on a small tab over the box, unless their name tag (in the video) already shows it.
  const tagged = itemsAt(doc.value, timing, outTime).some((item) => item.kind === "follow" && styleOf(item).tag && linkedTracks(item).has(track.id));
  const name = tagged ? "" : playerName(track);
  ctx.font = `600 ${10 * ratio}px system-ui, sans-serif`;
  if (name) {
    const tab = ctx.measureText(name).width + 8 * ratio;
    ctx.fillStyle = strong ? "rgba(23, 24, 23, 0.85)" : "rgba(23, 24, 23, 0.55)";
    ctx.fillRect(x, y - 15 * ratio, tab, 14 * ratio);
    ctx.fillStyle = strong ? "#ffffff" : "rgba(255, 255, 255, 0.8)";
    ctx.textBaseline = "middle";
    ctx.fillText(name, x + 4 * ratio, y - 8 * ratio);
  }
  ctx.restore();
  // Corner handles: drag one to fit the box to the player (a tight box tracks better).
  if (strong) boxCorners(box).forEach(([cx, cy]) => drawSquareHandle([cx, cy]));
};
// Ends that follow a player from wherever on them they are dropped (an arrow pointing at a player's chest);
// other ends follow only from the feet.
const ON_BODY_ENDS = new Set(["arrow", "line"]);
// Where a point dropped near a followed player's feet links to them; with `onBody`, anywhere on their box links
// too, keeping its place beside them.
const snapPoint = (point, onBody = false) => {
  if (boardNow()) return point; // a board has no players to follow
  const [x, y] = toPixels(point);
  for (const track of tracks()) {
    const at = boxAt(track, frameNow());
    if (!at) continue;
    const [fx, fy] = toPixels(at.box);
    if (Math.hypot(fx - x, fy - y) <= handleRadius() * 2.2) return { track: track.id, dx: 0, dy: 0 };
  }
  const on = onBody && playerAt(point);
  return on ? linkTo(on, point, frameNow()) : point;
};

// Text placed or dropped with the pointer on a followed player (inside their box, or on their feet) follows them,
// keeping its place beside them: the link to `point` from that player on this frame, or null.
// The followed player whose box (with a little margin) holds `point` on this frame, or null.
const playerAt = (point) => {
  if (boardNow() || !point) return null;
  const [x, y] = toPixels(point);
  const margin = handleRadius() * 1.5;
  for (const track of [...tracks()].reverse()) {
    const at = boxAt(track, frameNow());
    if (!at) continue;
    const [bx, by, bw, bh] = boxPixels(at.box);
    if (x >= bx - margin && x <= bx + bw + margin && y >= by - margin && y <= by + bh + margin) return track;
  }
  return null;
};
const linkToPlayerAt = (point, pointerAt = point) => {
  if (boardNow() || !pointerAt) return null;
  const [x, y] = toPixels(pointerAt);
  const margin = handleRadius() * 1.5;
  for (const track of [...tracks()].reverse()) {
    const at = boxAt(track, frameNow());
    if (!at) continue;
    const [bx, by, bw, bh] = boxPixels(at.box);
    if (x >= bx - margin && x <= bx + bw + margin && y >= by - margin && y <= by + bh + margin) return linkTo(track, point, frameNow());
  }
  return null;
};

// Moved players' pictures (O3), loaded once each from the project; a redraw follows when one arrives.
const cutoutPath = (id) => `/api/projects/${encodeURIComponent(projectId)}/cutouts/${id}`;
const loadCutout = (id) => {
  let image = CUTOUTS.get(id);
  if (!image) {
    image = new Image();
    image.onload = () => scheduleRender();
    image.src = cutoutPath(id);
    CUTOUTS.set(id, image);
  }
  return image.decode ? image.decode().catch(() => {}) : Promise.resolve();
};
const cutoutsReady = (items) => Promise.all((items || []).filter((item) => item.kind === "player").map((item) => loadCutout(item.cut.id)));

const render = () => {
  if (!clip) return;
  (doc.value.items || []).forEach((item) => { if (item.kind === "player" && !CUTOUTS.has(item.cut.id)) loadCutout(item.cut.id); });
  const { w, h } = size();
  ctx.clearRect(0, 0, w, h);
  const time = currentTime();
  const board = boardNow();
  if (board) drawBoard(ctx, w, h, board.background, pictureOf);
  const items = shown().map((item) => (gesture?.previews?.[item.id] || (gesture?.preview && item.id === gesture.preview.id ? gesture.preview : item)))
    .map((item) => (item.kind === "follow" && item.box && Array.isArray(item.points[0]) && item.points[0][0] !== item.box[0]
      ? { ...item, box: [item.points[0][0], item.points[0][1], item.box[2], item.box[3]] } : item)); // a dragged box takes its tag along
  const here = board ? null : pitchHere();
  const pitch = here?.calibration || null;
  drawItems(ctx, projectItems(items, pitch), w, h, time, board ? null : frameSource());
  const draft = draftItem();
  const drawDraft = () => drawItem(ctx, projectItems([draft], pitch)[0], w, h, undefined, board ? null : frameSource());
  if (draft && magnifies(draft)) drawDraft(); // before the editor's own marks, which it must not enlarge
  if (calib) return drawCalibration();
  if (pitchLines && pitch) drawPitchLines(pitch, here.state === "check");
  const original = doc.find(selectedId);
  if (!board) {
    // Every followed player shown now has their tracking box; the selected one (or the one the selected drawing
    // follows) on top, with corners.
    const strong = original ? linkedTracks(original) : new Set();
    items.filter((item) => item.kind === "follow").forEach((item) => {
      const track = trackById(item.points[0].track);
      if (track && !strong.has(track.id)) drawPlayerBox(track, false);
    });
    strong.forEach((id) => { const track = trackById(id); if (track) drawPlayerBox(track); });
  }
  if (!board && ["ring", "spotlight", "vignette", "magnifier", "arrow", "line", "zone", "text", "measure"].includes(tool)) {
    // Feet a new drawing can link to.
    tracks().forEach((track) => { const at = boxAt(track, frameNow()); if (at) drawLinkDot([at.box[0], at.box[1]]); });
  }
  if (splitting && tool === "player" && splitting.freeze === source().freeze) {
    // The player being split, and the dividers drawn so far (and the one being drawn).
    const [bx, by, bw, bh] = boxPixels(splitting.box);
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 2 * pixelRatio();
    ctx.strokeStyle = "#c8f135";
    ctx.strokeRect(bx, by, bw, bh);
    ctx.setLineDash([]);
    ctx.lineCap = "round";
    ctx.lineWidth = 3 * pixelRatio();
    ctx.strokeStyle = "#ff3b6b";
    const lines = gesture?.type === "divide" ? [...splitting.dividers, [gesture.start, gesture.end]] : splitting.dividers;
    lines.forEach(([a, b]) => { const [ax, ay] = toPixels(a); const [ex, ey] = toPixels(b); ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(ex, ey); ctx.stroke(); });
    ctx.restore();
  }
  if (gesture?.type === "box") {
    const [x0, y0] = toPixels(gesture.start);
    const [x1, y1] = toPixels(gesture.end);
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 2 * pixelRatio();
    ctx.strokeStyle = "#c8f135";
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
  }
  if (draft && !magnifies(draft)) drawDraft();
  if (zoneDraft) {
    const placed = zoneDraft.map((point) => resolvePoint(point, tracks(), frameNow()));
    const points = pointer ? [...placed, pointer] : placed;
    ctx.save();
    ctx.strokeStyle = toolStyle.zone.stroke;
    ctx.lineWidth = 2 * pixelRatio();
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    points.forEach((point, index) => { const [x, y] = toPixels(point); index ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.stroke();
    ctx.restore();
    placed.forEach((point, index) => drawHandle(point, index === 0));
  }
  const selected = items.find((item) => item.id === selectedId);
  if (selected && !draft) {
    const source = doc.find(selected.id);
    handlesFor(selected, aspect()).forEach(({ index, point }) => (index === "bend" ? drawBendHandle(point)
      : typeof index === "string" ? drawSquareHandle(point)
      : isLinked(source?.points[index]) ? drawLinkDot(point) : drawHandle(point)));
  }
  // Several drawings selected: a thin outline round each.
  if (selectedIds.length > 1) items.filter((item) => selectedIds.includes(item.id)).forEach((item) => outlineBox(itemBounds(item)));
  if (gesture?.type === "marquee") {
    const [x0, y0] = toPixels(gesture.start);
    const [x1, y1] = toPixels(gesture.end);
    ctx.save();
    ctx.fillStyle = "rgba(200, 241, 53, 0.12)";
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.strokeStyle = "#c8f135";
    ctx.lineWidth = pixelRatio();
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
  }
};

// The box round a drawing as placed on screen, in pixels: [left, top, right, bottom].
function itemBounds(item) {
  const { w, h } = size();
  if (item.kind === "text") return textBounds(item, w, h, measure);
  if (item.kind === "minimap") {
    const box = minimapBox(item, w, h);
    return [box.x, box.y, box.x + box.width, box.y + box.height];
  }
  const points = item.kind === "offside" && item.projected ? [...item.projected.segments.flat(), item.points[0]].map(toPixels) : item.points.map(toPixels);
  if (OVAL_KINDS.has(item.kind)) {
    const [cx, cy] = points[0];
    const rx = item.geometry.rx * w;
    const ry = item.geometry.ry * h;
    return [cx - rx, cy - (item.kind === "spotlight" ? item.geometry.h * h : ry), cx + rx, cy + ry];
  }
  if (item.kind === "token") {
    const r = (styleOf(item).size / 2) * (h / 1080);
    return [points[0][0] - r, points[0][1] - r, points[0][0] + r, points[0][1] + r];
  }
  if (item.kind === "player") {
    const [x0, y0, x1, y1] = playerBox(item);
    return [x0 * w, y0 * h, x1 * w, y1 * h];
  }
  if (item.kind === "follow" && item.box) {
    const [x, y, bw, bh] = boxPixels(item.box);
    return [x, y, x + bw, y + bh];
  }
  const outline = item.kind === "shape" && points.length === 2 ? shapePolygon(item, points) : points; // a turned shape's own extent
  const xs = outline.map((p) => p[0]);
  const ys = outline.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
function outlineBox([x0, y0, x1, y1]) {
  const pad = 4 * pixelRatio();
  ctx.save();
  ctx.strokeStyle = "#c8f135";
  ctx.lineWidth = pixelRatio();
  ctx.setLineDash([4, 3]);
  ctx.strokeRect(x0 - pad, y0 - pad, x1 - x0 + pad * 2, y1 - y0 + pad * 2);
  ctx.restore();
}

// Handles are drawn small and thin, like a design tool's, so they never hide the picture; the area that
// catches the pointer (handleRadius) stays larger than what is drawn.
function drawHandle(point, strong = false) {
  const ratio = pixelRatio();
  const [x, y] = toPixels(point);
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, (strong ? 3.5 : 3) * ratio, 0, Math.PI * 2);
  ctx.fillStyle = strong ? "#c8f135" : "#ffffff";
  ctx.strokeStyle = "rgba(23, 24, 23, 0.9)";
  ctx.lineWidth = ratio;
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}
// A followed player's feet, where a drawing can be dropped to follow them: larger than a handle so it is easy to
// see and hit.
function drawLinkDot(point) {
  const ratio = pixelRatio();
  const [x, y] = toPixels(point);
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, 6 * ratio, 0, Math.PI * 2);
  ctx.fillStyle = "#c8f135";
  ctx.strokeStyle = "rgba(23, 24, 23, 0.9)";
  ctx.lineWidth = 1.5 * ratio;
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y, 2 * ratio, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(23, 24, 23, 0.9)";
  ctx.fill();
  ctx.restore();
}
// A square handle: a size or a corner (resize), as opposed to a round point handle.
/** The handle that bends a line or arrow: a diamond, apart from the round ends it sits between. */
function drawBendHandle(point) {
  const ratio = pixelRatio();
  const [x, y] = toPixels(point);
  const half = 4.5 * ratio;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x, y - half);
  ctx.lineTo(x + half, y);
  ctx.lineTo(x, y + half);
  ctx.lineTo(x - half, y);
  ctx.closePath();
  ctx.fillStyle = "#c8f135";
  ctx.strokeStyle = "rgba(23, 24, 23, 0.9)";
  ctx.lineWidth = ratio;
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function drawSquareHandle(point) {
  const ratio = pixelRatio();
  const [x, y] = toPixels(point);
  const half = 3.5 * ratio;
  ctx.save();
  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "rgba(23, 24, 23, 0.9)";
  ctx.lineWidth = ratio;
  ctx.fillRect(x - half, y - half, half * 2, half * 2);
  ctx.strokeRect(x - half + ratio / 2, y - half + ratio / 2, half * 2 - ratio, half * 2 - ratio);
  ctx.restore();
}

let frameRequest = 0;
const scheduleRender = () => {
  if (frameRequest) return;
  frameRequest = requestAnimationFrame(() => { frameRequest = 0; render(); showTime(); });
};

const fitCanvas = () => {
  const rect = stage.getBoundingClientRect();
  const ratio = pixelRatio();
  canvas.width = Math.max(1, Math.round(rect.width * ratio));
  canvas.height = Math.max(1, Math.round(rect.height * ratio));
  scheduleRender();
};

// ---------------------------------------------------------------------------
// Saving: debounced, whole document, validated by the engine
// ---------------------------------------------------------------------------
let saveTimer = 0;
let saving = Promise.resolve();
let dirty = false;
const setSaveStatus = (text, failed = false) => {
  saveStatus.textContent = text;
  saveStatus.classList.toggle("save-failed", failed);
};
let savingInFlight = false;
const save = () => {
  clearTimeout(saveTimer);
  if (!dirty) return saving;
  dirty = false;
  savingInFlight = true;
  const body = { annotations: doc.value };
  const path = `/api/editor/${encodeURIComponent(projectId)}/${encodeURIComponent(clipId)}`; // this clip, even if another opens before the save runs
  setSaveStatus("Saving...");
  saving = saving.then(() => projectRequest(path, body))
    .then(() => { if (!dirty) setSaveStatus("Saved locally"); })
    .catch((error) => { dirty = true; setSaveStatus(`Save failed: ${error.message}`, true); })
    .finally(() => { savingInFlight = false; });
  return saving;
};
const queueSave = () => {
  dirty = true;
  setSaveStatus("Unsaved changes");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 600);
};
window.addEventListener("beforeunload", (event) => {
  if (!dirty && !savingInFlight) return;
  // Try once more on the way out, then warn.
  fetch(`/api/editor/${encodeURIComponent(projectId)}/${encodeURIComponent(clipId)}`, {
    method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ annotations: doc.value }),
  }).catch(() => {});
  event.preventDefault();
  event.returnValue = "";
});
// Leaving through a link waits for the save first.
document.addEventListener("click", async (event) => {
  const link = event.target.closest("a[href]");
  if (!link || (!dirty && !savingInFlight) || link.closest("[data-sequence-lane]")) return; // a clip of the sequence opens in place, after a save
  event.preventDefault();
  event.stopImmediatePropagation();
  await save();
  if (!dirty) location.href = link.href;
}, true);

// ---------------------------------------------------------------------------
// Tools and the inspector
// ---------------------------------------------------------------------------
const HINTS = {
  select: "Click a drawing to edit it, or drag round several to select them all. Shift+click adds one.",
  ring: "Drag from a player's feet outwards to size the ring.",
  spotlight: "Drag from a player's feet outwards; drag the top handle to change the beam.",
  vignette: "Drag from the middle of a player outwards: everything outside the oval darkens. Started on a followed player, it stays on them and grows with them. Drag its side or top handle to change its shape.",
  magnifier: "Drag from the middle of a player outwards. On a followed player, it follows them. It enlarges the drawings under it too.",
  arrow: "Drag from where the arrow starts to where it points. To bend it, select it and drag the diamond in its middle. An end on a followed player follows them.",
  line: "Drag to draw a line. To bend it, select it and drag the diamond in its middle. An end on a followed player follows them.",
  freehand: "Hold and draw.",
  text: "Click where the text goes, type, then press Enter (Shift+Enter for a new line). Click on a followed player to make the text follow them.",
  zone: "Click each corner. Finish with Enter, a double-click or a click on the first corner.",
  shape: "Drag to draw the shape. Hold Shift for equal sides, as a square or a circle.",
  minimap: "Click where the minimap's top-left corner goes. It shows the players you follow on a small pitch, and needs the pitch marked.",
  offside: "Click the spot to draw the offside line through, such as a defender's boot. The line lies across the pitch and follows the camera.",
  measure: "Drag from one spot on the grass to another to read the distance between them in metres. An end dropped on a followed player's feet follows that player.",
  follow: "Drag a box around a player, head to boots: their tracking box follows them through the clip (it is never in the export). Then add what viewers see: turn on their name tag, drop a ring on their feet, drop text or an arrow end on them, or pick them under Follow in any drawing's settings.",
  player: "On a freeze, drag a box round a player, head to boots, to lift them off the picture. If another player touches them, drag a line across where the two meet to cut them apart.",
  token: "Click to place a player token. On a board it belongs to that board; on the video it is a fixed marker that does not follow anyone.",
};
// Drawings that can follow a player: kept where they are beside the player as they move.
const FOLLOWABLE = ["ring", "spotlight", "vignette", "magnifier", "text", "arrow", "line", "freehand", "zone", "shape"];
let followTarget = null; // the drawing "Follow player" will link, or null for a new ring

const setTool = (next) => {
  if (isPicture() && VIDEO_TOOLS.has(next)) return; // hidden on a picture
  finishText();
  zoneDraft = null;
  splitting = null;
  tool = next;
  document.querySelectorAll("button[data-tool]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.tool === tool)));
  $("[data-shape-button]").setAttribute("aria-pressed", String(tool === "shape"));
  canvas.dataset.tool = tool;
  const hint = isPicture() ? HINTS[tool].replace(/\bthe video\b/g, "the picture") : HINTS[tool];
  $("[data-hint]").textContent = hint;
  $("[data-hint]").title = hint;
  if (tool !== "select") { selectedId = null; selectedIds = []; }
  canvas.style.cursor = "";
  renderInspector();
  scheduleRender();
};

const select = (id) => {
  selectedId = id;
  selectedIds = id ? [id] : [];
  if (id) { selectedPart = null; selectedFreeze = null; }
  renderParts();
  renderInspector();
  scheduleRender();
};

const KIND_NAMES = { ring: "Ring", spotlight: "Spotlight", vignette: "Vignette", magnifier: "Magnifier", arrow: "Arrow", line: "Line", freehand: "Freehand", text: "Text", zone: "Zone", token: "Token", shape: "Shape", offside: "Offside line", measure: "Measure", minimap: "Minimap", player: "Moved player", follow: "Followed player" };
const itemName = (item) => (item.kind === "text" ? `Text: ${item.text.split("\n")[0].slice(0, 24)}`
  : item.kind === "shape" ? SHAPES[item.geometry?.shape] || "Shape"
  : item.kind === "token" ? ["Token", item.label, item.name].filter(Boolean).join(" ")
  : item.kind === "player" ? (item.name ? `${item.name} (moved)` : "Moved player") // the name first: a short bar clips the end
  : item.kind === "follow" ? (trackById(item.points[0].track) ? `${playerName(trackById(item.points[0].track))} (followed)` : "Followed player")
  : KIND_NAMES[item.kind]);
// Some settings read differently on a token.
const KIND_LABELS = {
  token: { fill: "Colour", color: "Number colour", stroke: "Outline", size: "Size", width: "Outline width" },
  vignette: { fill: "Shade colour", fillOpacity: "Darkness" },
  magnifier: { stroke: "Rim colour", width: "Rim thickness" },
  minimap: { fill: "Pitch colour", color: "Other players", stroke: "Line colour", size: "Size", width: "Line thickness" },
  player: { stroke: "Glow colour", fillOpacity: "Glow", size: "Name size" },
  follow: { fill: "Tag colour", size: "Tag size" },
};
const KIND_RANGES = { follow: { size: { min: 10, max: 40 } }, token: { size: { min: 16, max: 80 }, width: { min: 0, max: 8 } }, minimap: { size: { min: 30, max: 100 }, width: { min: 1, max: 6 } } };

const FIELDS = {
  stroke: { label: "Line colour", type: "color" },
  fill: { label: "Fill colour", type: "color" },
  pattern: { label: "Fill style", type: "select", options: PATTERNS },
  color: { label: "Text colour", type: "color" },
  home: { label: "Home players", type: "color" },
  away: { label: "Away players", type: "color" },
  background: { label: "Background", type: "color", transparent: true },
  width: { label: "Thickness", type: "range", min: 1, max: 20, step: 1, show: (v) => `${v}` },
  fillOpacity: { label: "Fill strength", type: "range", min: 0, max: 1, step: 0.05, show: (v) => `${Math.round(v * 100)}%` },
  size: { label: "Text size", type: "range", min: 12, max: 120, step: 2, show: (v) => `${v}` },
  font: { label: "Font", type: "select", options: Object.fromEntries(Object.entries(TEXT_FONTS).map(([key, { label }]) => [key, label])) },
  angle: { label: "Rotate", type: "range", min: -180, max: 180, step: 1, show: (v) => `${v}°` },
  curve: { label: "Curve", type: "range", min: -100, max: 100, step: 5, show: (v) => (v > 0 ? `${v}% arch` : v < 0 ? `${-v}% sag` : "Straight") },
  softness: { label: "Soft edge", type: "range", min: 0, max: 1, step: 0.05, show: (v) => `${Math.round(v * 100)}%` },
  outline: { label: "Shape", type: "select", options: { oval: "Oval", box: "Box" } },
  zoom: { label: "Zoom", type: "range", min: 1.2, max: 6, step: 0.1, show: (v) => `${Number(v).toFixed(1)}×` },
  magnify: { label: "Magnify what is under it", type: "checkbox" },
  dashed: { label: "Dashed", type: "checkbox" },
  flat: { label: "Flat on the pitch", type: "checkbox" },
  bold: { label: "Bold", type: "checkbox" },
  tag: { label: "Name tag in the video", type: "checkbox" },
};

const updateStyle = (key, value) => {
  const item = doc.find(selectedId);
  if (item && key === "flat") {
    // Laid flat on this frame, or taken off the pitch where it is on screen now. A marker that glides stops
    // gliding, where it is now: a flat drawing keeps its own place on the grass.
    const base = value ? stillHere(item) : rebased(item);
    if (value && item.moves?.length) trackStatus("Its moves were cleared: a drawing flat on the pitch keeps its place on the grass.");
    const next = { ...base, style: { ...base.style, flat: value } };
    if (value) next.at = frameNow();
    else delete next.at;
    doc.replace(next);
  } else if (item) {
    doc.replace({ ...item, style: { ...item.style, [key]: value } });
  } else {
    const kind = DEFAULT_STYLE[tool] ? tool : null;
    if (kind) toolStyle[kind][key] = value;
    if (kind && key === "magnify") renderInspector(); // the zoom takes the fill's place
  }
};

// What an offside line or measure reads off the pitch, or what it needs.
const pitchToolNote = (item, kind) => {
  const note = (text) => Object.assign(document.createElement("p"), { className: "annotate-muted", textContent: text });
  if (!pitchKeys(doc.value).length) return note('Mark the pitch first (under "Add at this frame"): this is read from it.');
  const reading = item && shownItem(item.id)?.projected;
  if (!item) return note(kind === "offside" ? "Click the spot to draw the line through." : "Drag between two spots on the grass.");
  if (!reading) return note("This frame has no pitch to read it from. Mark the pitch here, or move to a frame that has it.");
  return note(kind === "measure" ? `${reading.metres.toFixed(1)} m on the pitch.`
    : `${reading.fromLeft.toFixed(1)} m from the left goal line, ${reading.fromRight.toFixed(1)} m from the right.`);
};

const minimapNote = (item) => {
  const note = (text) => Object.assign(document.createElement("p"), { className: "annotate-muted", textContent: text });
  if (!pitchKeys(doc.value).length) return note('Mark the pitch first (under "Add at this frame"): the players are placed through it.');
  if (!tracks().length) return note("Follow players (Follow tool) to put them on the map.");
  if (!item) return note("Click where the map's top-left corner goes.");
  const players = shownItem(item.id)?.projected?.players;
  return note(players ? `${players.length} of ${tracks().length} followed player${tracks().length === 1 ? "" : "s"} on the pitch on this frame.`
    : "This frame has no pitch to place the players on.");
};

const renderInspector = () => {
  const item = selectedId ? doc.find(selectedId) : null;
  const kind = item ? item.kind : DEFAULT_STYLE[tool] ? tool : null; // select and follow have no drawing style
  const fields = $("[data-style-fields]");
  fields.replaceChildren();
  const empty = !doc?.items.length && !doc?.freezes.length && !(doc?.value.parts?.length > 1);
  const many = selectedIds.length > 1;
  const freeze = selectedFreeze !== null ? doc.freezes.find((f) => f.atFrame === selectedFreeze) : null;
  $("[data-inspector-title]").textContent = many ? `${selectedIds.length} drawings selected`
    : freeze ? `${insertName(freeze)} at frame ${freeze.atFrame + 1}`
      : item ? `${KIND_NAMES[item.kind]} settings` : kind ? `New ${KIND_NAMES[kind].toLowerCase()}` : empty ? "How to start" : "Nothing selected";
  if (many) {
    fields.append(Object.assign(document.createElement("p"), { className: "annotate-muted",
      textContent: "Drag one of them to move them all, drag the ends of any bar on the timeline to change how long they all show, or press Delete to remove them. Shift+click adds or removes a drawing; Esc clears the selection." }));
    // How long they show: one length for all, or longer / shorter by the same time at the end.
    const timed = timedIds(selectedIds);
    const group = Object.assign(document.createElement("div"), { className: "annotate-length-edit" });
    const label = Object.assign(document.createElement("label"), { textContent: "Show each for (seconds) " });
    const length = Object.assign(document.createElement("input"), { type: "number", min: String(MIN_SHOW), step: "0.1", disabled: !timed.length,
      value: timed.length && timed.every((id) => Math.abs((doc.find(id).show.to - doc.find(id).show.from) - (doc.find(timed[0]).show.to - doc.find(timed[0]).show.from)) < 0.0005)
        ? (doc.find(timed[0]).show.to - doc.find(timed[0]).show.from).toFixed(2) : "" });
    length.placeholder = "mixed";
    length.setAttribute("aria-label", "Show each selected drawing for this many seconds");
    length.onchange = () => (length.value === "" ? renderInspector() : setDrawingLengths(selectedIds, Number(length.value)));
    label.append(length);
    group.append(label);
    for (const [text, seconds] of [["Shorter", -0.5], ["Longer", 0.5]]) {
      const step = Object.assign(document.createElement("button"), { type: "button", textContent: `${text} by 0.5 s`, disabled: !timed.length });
      step.onclick = () => resizeDrawings(selectedIds, "to", seconds);
      group.append(step);
    }
    if (timed.length < selectedIds.length) group.append(Object.assign(document.createElement("p"), { className: "annotate-muted",
      textContent: "Drawings on a board keep to their board's length and are left as they are." }));
    fields.append(group);
    const remove = Object.assign(document.createElement("button"), { type: "button", className: "annotate-danger", textContent: `Delete ${selectedIds.length} drawings` });
    remove.onclick = removeSelected;
    fields.append(remove);
  } else if (freeze) {
    fields.append(Object.assign(document.createElement("p"), { className: "annotate-muted",
      textContent: freeze.background?.kind === "picture"
        ? "An inserted picture, with its own drawings on top. Change how it fits in the Freezes list. Press Delete to remove it with everything on it; Undo brings it back."
        : freeze.background
          ? "A tactical board, with its own tokens and drawings. Press Delete to remove it with everything on it; Undo brings it back."
          : "The picture holds still here. Drag its right edge on the timeline to change the length, or press Delete to remove it." }));
    const remove = Object.assign(document.createElement("button"), { type: "button", className: "annotate-danger",
      textContent: `Delete ${insertName(freeze).toLowerCase()}` });
    remove.onclick = () => removeFreeze(freeze.atFrame);
    fields.append(remove);
  } else if (!kind && empty) {
    // First use: the four steps from a blank clip to an exported video.
    const steps = document.createElement("ol");
    steps.className = "annotate-steps";
    steps.append(...(isPicture() ? [
      ["Pick a tool", "Choose one under Draw, Highlight, Pitch or Write, then drag on the picture."],
      ["Adjust it", "Click a drawing to change its look."],
      ["Export picture", "When you are done, as PNG or JPEG. Your work saves as you go."],
    ] : [
      ["Find the moment", "Play, or drag the playhead under the video."],
      ["Cut the clip", "Optional: press X to split at the playhead. Then drag parts to move them, drag their edges to trim, or press Delete to remove one."],
      ["Pick a tool", "Choose one under Draw, Highlight or Mark a player, then drag on the video."],
      ["Adjust it", "Click a drawing to change its look and when it shows."],
      ["Export video", "When you are done. Your work saves as you go."],
    ]).map(([title, text]) => {
      const step = document.createElement("li");
      step.append(Object.assign(document.createElement("strong"), { textContent: title }), Object.assign(document.createElement("span"), { textContent: text }));
      return step;
    }));
    fields.append(steps);
  } else if (!kind) {
    fields.append(Object.assign(document.createElement("p"), { className: "annotate-muted", textContent: `Click a drawing on the ${isPicture() ? "picture" : "video"} or in Drawings below to change it, or pick a tool to add one.` }));
  } else {
    const style = item ? styleOf(item) : toolStyle[kind];
    if (kind === "token") fields.append(...tokenFields(item));
    else if (kind === "player" && item) fields.append(playerNameField(item), movesRow(item));
    else if (item && item.on === undefined && canMove(item) && !isPicture()) fields.append(movesRow(item)); // a picture has no time to glide in
    if (kind === "shape") fields.append(shapeField(item), ...(item ? [turnField(item)] : []));
    if (kind === "magnifier") fields.append(lensField(item));
    let flatNote = null;
    Object.keys(DEFAULT_STYLE[kind]).forEach((key) => {
      if (key === "flat" && PITCH_KINDS.has(kind)) return; // always on the pitch
      if ("magnify" in style && (style.magnify ? ["fill", "pattern", "fillOpacity"] : ["zoom"]).includes(key)) return; // enlarged or filled, not both
      if (kind === "follow" && key !== "tag" && !style.tag) return; // the tag's colour and size, once it is on
      if (key === "flat" && !pitchKeys(doc.value).length) {
        // Flat drawings need the clip's pitch first (P1).
        fields.append(Object.assign(document.createElement("p"), { className: "annotate-muted",
          textContent: `Mark the pitch (under "Add at this frame") to lay this flat on the grass.` }));
        return;
      }
      if (key === "flat" && item && style.flat) {
        const flat = projectItems([shownItem(item.id) || item], pitchHere()?.calibration)[0].projected;
        if (flat) {
          flatNote = Object.assign(document.createElement("p"), { className: "annotate-muted", // shown under the checkbox
            textContent: flat.note || (kind === "ring" ? `${(flat.metres * 2).toFixed(1)} m across on the pitch.` : `${flat.metres.toFixed(1)} m long on the pitch.`) });
        } else if (["line", "freehand", "zone"].includes(kind)) {
          flatNote = Object.assign(document.createElement("p"), { className: "annotate-muted",
            textContent: "It keeps its place on the grass as the camera moves: follow the camera to use that." });
        }
      }
      const spec = { ...FIELDS[key], ...KIND_RANGES[kind]?.[key], ...(KIND_LABELS[kind]?.[key] ? { label: KIND_LABELS[kind][key] } : {}) };
      const label = document.createElement("label");
      label.className = spec.type === "checkbox" ? "annotate-check" : "";
      if (spec.type === "select") {
        const choose = document.createElement("select");
        choose.append(...Object.entries(spec.options).map(([value, text]) => new Option(text, value, false, style[key] === value)));
        choose.onchange = () => updateStyle(key, choose.value);
        label.append(`${spec.label} `, choose);
        fields.append(label);
        return;
      }
      const input = document.createElement("input");
      input.type = spec.type;
      if (spec.type === "checkbox") {
        input.checked = Boolean(style[key]);
        input.onchange = () => updateStyle(key, input.checked);
        label.append(input, ` ${spec.label}`);
      } else if (spec.type === "color") {
        input.value = style[key] || "#171817";
        input.disabled = spec.transparent && style[key] === null;
        input.onchange = () => updateStyle(key, input.value);
        label.append(`${spec.label} `, input);
        if (spec.transparent) {
          const clear = document.createElement("input");
          clear.type = "checkbox";
          clear.checked = style[key] === null;
          clear.onchange = () => updateStyle(key, clear.checked ? null : input.value);
          const wrap = document.createElement("span");
          wrap.className = "annotate-check";
          wrap.append(clear, " None");
          label.append(wrap);
        }
      } else {
        Object.assign(input, { min: spec.min, max: spec.max, step: spec.step, value: style[key] });
        const readout = Object.assign(document.createElement("output"), { textContent: spec.show(Number(input.value)) });
        input.addEventListener("input", () => { readout.textContent = spec.show(Number(input.value)); });
        input.oninput = () => {
          // Live preview while dragging the slider; one undo step on release.
          const current = doc.find(selectedId);
          if (current) {
            gesture = { preview: { ...current, style: { ...current.style, [key]: Number(input.value) } } };
            scheduleRender();
          }
        };
        input.onchange = () => { gesture = null; updateStyle(key, Number(input.value)); };
        const slider = Object.assign(document.createElement("span"), { className: "annotate-slider" });
        slider.append(input, readout);
        label.append(`${spec.label} `, slider);
      }
      fields.append(label);
    });
    if (flatNote) fields.append(flatNote);
    if (kind === "follow" && item) fields.append(followNote(item));
    if (PITCH_KINDS.has(kind)) fields.append(pitchToolNote(item, kind));
    if (kind === "minimap") fields.append(minimapNote(item));
    if (item && kind !== "follow" && doc.items.length > 1) fields.append(orderField(item));
  }
  renderFollowPanel(many ? null : item);
  const timing = $("[data-timing]");
  timing.hidden = !item || many;
  $("[data-delete]").disabled = !item && !many && !freeze;
  if (item) {
    $("[data-from]").value = item.show.from;
    $("[data-to]").value = item.show.to;
    $("[data-from]").max = $("[data-to]").max = total();
    $("[data-anim-in]").value = item.show.animate || "none";
    $("[data-anim-out]").value = item.show.animateOut || "none";
    $("[data-anim-seconds]").value = item.show.animSeconds ?? 0.5;
    $("[data-ease]").value = item.show.ease || "ease-out";
    const animated = (item.show.animate || "none") !== "none" || (item.show.animateOut || "none") !== "none";
    document.querySelectorAll("[data-anim-detail]").forEach((row) => { row.hidden = !animated; });
    $("[data-pulse-row]").hidden = !["ring", "spotlight", "zone", "shape"].includes(item.kind);
    $("[data-pulse]").checked = Boolean(item.show.pulse);
  }
  renderList();
  renderEffects();
};

// Which shape a shape drawing is (or the next one drawn).
function shapeField(item) {
  const label = document.createElement("label");
  const choose = document.createElement("select");
  const current = item?.geometry?.shape || shapeKind;
  choose.append(...Object.entries(SHAPES).map(([value, text]) => new Option(text, value, false, value === current)));
  choose.onchange = () => {
    if (item) {
      const latest = doc.find(item.id);
      if (latest) doc.replace({ ...latest, geometry: { ...latest.geometry, shape: choose.value } });
    } else chooseShape(choose.value, false);
  };
  label.append("Shape ", choose);
  return label;
}

// Which shape a magnifier is (or the next one drawn): the round lens, or any of the Shape tool's shapes.
let lensShape = "ellipse";
function lensField(item) {
  const label = document.createElement("label");
  const choose = document.createElement("select");
  const current = item ? item.geometry.shape || "ellipse" : lensShape;
  const names = { ellipse: "Oval", ...Object.fromEntries(Object.entries(SHAPES).filter(([name]) => name !== "ellipse")) };
  choose.append(...Object.entries(names).map(([value, text]) => new Option(text, value, false, value === current)));
  choose.onchange = () => {
    if (!item) { lensShape = choose.value; return; }
    const latest = doc.find(item.id);
    if (!latest) return;
    const { shape, ...geometry } = latest.geometry;
    doc.replace({ ...latest, geometry: choose.value === "ellipse" ? geometry : { ...geometry, shape: choose.value } });
  };
  label.append("Shape ", choose);
  return label;
}

// Which drawings are over which: later ones go on top, and a magnifier enlarges only what is under it.
function orderField(item) {
  const row = Object.assign(document.createElement("div"), { className: "annotate-length-edit annotate-order" });
  const others = doc.items.filter((each) => each.kind !== "follow");
  for (const [text, front] of [["Bring to front", true], ["Send to back", false]]) {
    const button = Object.assign(document.createElement("button"), { type: "button", textContent: text,
      disabled: others[front ? others.length - 1 : 0]?.id === item.id });
    button.onclick = () => { doc.restack(item.id, front); };
    row.append(button);
  }
  if (magnifies(item)) row.append(Object.assign(document.createElement("p"), { className: "annotate-muted", textContent: "It enlarges the drawings under it. Bring it to the front to enlarge them all." }));
  return row;
}

// How far a drawn shape is turned, in degrees clockwise (also dragged with the handle above it).
function turnField(item) {
  const label = document.createElement("label");
  const input = document.createElement("input");
  input.type = "number";
  input.min = "-180";
  input.max = "180";
  input.step = "5";
  input.value = String(item.geometry?.angle || 0);
  input.setAttribute("aria-label", "Turn in degrees");
  input.onchange = () => {
    const latest = doc.find(item.id);
    if (!latest) return;
    const angle = Math.max(-180, Math.min(180, Math.round(Number(input.value) || 0)));
    const geometry = { ...latest.geometry };
    if (angle) geometry.angle = angle; else delete geometry.angle;
    doc.replace({ ...latest, geometry });
  };
  label.append("Turn ° ", input);
  return label;
}

// ---------------------------------------------------------------------------
// The Shape tool's menu: opens beside its button (below it on a phone, where the tools are a row)
// ---------------------------------------------------------------------------
// Timeline view: a ruler, zoom, and one playhead through every track. Lanes keep their percent positions;
// zooming only widens them (--lane-width) and the scroller moves sideways.
// ---------------------------------------------------------------------------
const headWidth = () => parseFloat(getComputedStyle($("[data-tl-body]")).getPropertyValue("--head-width")) || 120;
const MAX_ZOOM = 60;
let timelineZoom = 1;
let rulerKey = "";
const laneWidth = () => Math.max(1, $("[data-tl-body]").clientWidth - headWidth());
// Ideas borrowed from OpenCut's ruler (MIT): labels and ticks are spaced apart on their own, and zoomed far in the
// ruler counts frames.
const LABEL_SPACING = 110; // px between labels
const TICK_SPACING = 14; // px between ticks
const FRAME_STEPS = [1, 2, 3, 5, 10, 15];
const SECOND_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];
const rulerLabel = (seconds, fps, withFrames) => {
  const frames = Math.round(seconds * fps);
  const whole = Math.floor(frames / fps + 1e-9);
  const minutes = Math.floor(whole / 60);
  const text = `${minutes}:${String(whole - minutes * 60).padStart(2, "0")}`;
  return withFrames ? `${text}:${String(frames - whole * fps).padStart(2, "0")}` : text;
};
const renderRuler = () => {
  if (!clip) return;
  const length = seqTotal();
  const width = laneWidth();
  const key = `${length.toFixed(3)}|${Math.round(width)}`;
  if (key === rulerKey) return;
  rulerKey = key;
  const fps = clip.fps || 25;
  const perSecond = width / length;
  const candidates = [...FRAME_STEPS.filter((frames) => frames < fps).map((frames) => frames / fps), ...SECOND_STEPS];
  const label = candidates.find((step) => step * perSecond >= LABEL_SPACING) || candidates[candidates.length - 1];
  const tick = candidates.find((step) => step * perSecond >= TICK_SPACING && Math.abs(label / step - Math.round(label / step)) < 1e-6) || label;
  const marks = [];
  for (let n = 0; n * tick <= length + 1e-6; n += 1) {
    const at = n * tick;
    const major = Math.abs(at / label - Math.round(at / label)) < 1e-6;
    const mark = document.createElement("span");
    mark.className = `annotate-tick${major ? " is-major" : ""}`;
    mark.style.left = `${(at / length) * 100}%`;
    if (major) mark.textContent = rulerLabel(at, fps, label < 1);
    marks.push(mark);
  }
  $("[data-ruler]").replaceChildren(...marks);
};
const layoutTimeline = () => {
  if (!clip) return;
  const scroller = $("[data-tl-scroll]");
  const body = $("[data-tl-body]");
  body.style.setProperty("--lane-width", `${Math.max(160, (scroller.clientWidth - headWidth()) * timelineZoom)}px`);
  rulerKey = "";
  renderRuler();
  movePlayhead();
};
const setZoom = (zoom, anchor = 0.5) => {
  const scroller = $("[data-tl-scroll]");
  const room = scroller.clientWidth - headWidth();
  const before = (scroller.scrollLeft + anchor * room) / laneWidth();
  timelineZoom = Math.min(MAX_ZOOM, Math.max(1, zoom));
  layoutTimeline();
  scroller.scrollLeft = before * laneWidth() - anchor * room;
  document.querySelectorAll("[data-tl-zoom]").forEach((button) => {
    const which = button.dataset.tlZoom;
    button.disabled = (which === "out" && timelineZoom <= 1) || (which === "in" && timelineZoom >= MAX_ZOOM) || (which === "fit" && timelineZoom === 1);
  });
};
// One playhead line through the ruler and every track; while it plays, the view follows it.
function movePlayhead() {
  const body = $("[data-tl-body]");
  if (!clip || !body) return;
  layoutSequence();
  const fraction = seqTime() / seqTotal();
  body.style.setProperty("--head", String(fraction));
  renderRuler();
  const scroller = $("[data-tl-scroll]");
  const x = headWidth() + fraction * laneWidth();
  if (x < scroller.scrollLeft + headWidth() || x > scroller.scrollLeft + scroller.clientWidth - 16) {
    scroller.scrollLeft = Math.max(0, x - headWidth() - (scroller.clientWidth - headWidth()) * 0.25);
  }
}
{
  document.querySelectorAll("[data-tl-zoom]").forEach((button) => {
    button.onclick = () => {
      // Zoom around the playhead, wherever it sits in the view.
      const room = Math.max(1, $("[data-tl-scroll]").clientWidth - headWidth());
      const anchor = Math.min(1, Math.max(0, (seqTime() / seqTotal() * laneWidth() - $("[data-tl-scroll]").scrollLeft) / room));
      setZoom(button.dataset.tlZoom === "fit" ? 1 : timelineZoom * (button.dataset.tlZoom === "in" ? 1.6 : 1 / 1.6), anchor);
    };
  });
  const scroller = $("[data-tl-scroll]");
  scroller.addEventListener("wheel", (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const rect = scroller.getBoundingClientRect();
    const anchor = Math.min(1, Math.max(0, (event.clientX - rect.left - headWidth()) / Math.max(1, rect.width - headWidth())));
    setZoom(timelineZoom * (event.deltaY < 0 ? 1.25 : 0.8), anchor);
  }, { passive: false });
  new ResizeObserver(() => layoutTimeline()).observe(scroller);
  setZoom(1);
  // Click or drag the ruler to move the playhead.
  const ruler = $("[data-ruler]");
  const seekFromRuler = (event) => {
    const rect = ruler.getBoundingClientRect();
    seekSequence(((event.clientX - rect.left) / rect.width) * seqTotal());
  };
  ruler.addEventListener("pointerdown", (event) => { ruler.setPointerCapture(event.pointerId); seekFromRuler(event); });
  ruler.addEventListener("pointermove", (event) => { if (ruler.hasPointerCapture(event.pointerId)) seekFromRuler(event); });
}

// Dragged edges snap to the playhead, the clip's ends and other blocks' edges within 10 px (hold Alt to place freely).
const SNAP_PX = 10;
const snapTimes = (exceptId = null) => {
  const times = [0, total(), outTime];
  doc.freezes.forEach((freeze) => { const start = freezeStart(freeze.atFrame, timing, doc.freezes); times.push(start, start + freeze.seconds); });
  doc.items.forEach((item) => { if (item.id !== exceptId) times.push(item.show.from, item.show.to); });
  partSpans(doc.value, clip).forEach((span) => times.push(span.outStart, span.outEnd));
  return times;
};
const showSnap = (time) => {
  const mark = $("[data-snap]");
  mark.hidden = time === null;
  if (time !== null) mark.style.setProperty("--snap", String(((clipEntry()?.start || 0) + time) / seqTotal()));
};
/** `time` moved to the nearest snap point within the threshold (and shown), or left as it is. */
const snapTime = (time, exceptId, event) => {
  if (event?.altKey) { showSnap(null); return time; }
  const reach = (SNAP_PX / laneWidth()) * seqTotal(); // the clip's lane is its share of the sequence
  let best = null;
  snapTimes(exceptId).forEach((candidate) => { if (Math.abs(candidate - time) <= reach && (best === null || Math.abs(candidate - time) < Math.abs(best - time))) best = candidate; });
  showSnap(best);
  return best === null ? time : best;
};

// ---------------------------------------------------------------------------
let shapeKind = "rect";
const shapeMenu = $("[data-shape-menu]");
const shapeButton = $("[data-shape-button]");
const shapeItems = () => [...shapeMenu.querySelectorAll("[data-shape]")];
function placeShapeMenu() {
  const box = shapeButton.getBoundingClientRect();
  const column = getComputedStyle($("[data-tools]")).flexDirection === "column";
  const width = shapeMenu.offsetWidth;
  const height = shapeMenu.offsetHeight;
  const margin = 8;
  let left = column ? box.right + 6 : box.left;
  let top = column ? box.top : box.bottom + 6;
  left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
  top = Math.max(margin, Math.min(top, window.innerHeight - height - margin));
  shapeMenu.style.left = `${left}px`;
  shapeMenu.style.top = `${top}px`;
}
function openShapeMenu() {
  shapeMenu.hidden = false;
  shapeButton.setAttribute("aria-expanded", "true");
  placeShapeMenu();
  (shapeItems().find((button) => button.dataset.shape === shapeKind) || shapeItems()[0]).focus();
}
function closeShapeMenu(refocus = false) {
  if (shapeMenu.hidden) return;
  shapeMenu.hidden = true;
  shapeButton.setAttribute("aria-expanded", "false");
  if (refocus) shapeButton.focus();
}
/** The shape the Shape tool draws next; `start` picks the tool too. */
function chooseShape(name, start = true) {
  if (!SHAPES[name]) return;
  shapeKind = name;
  shapeItems().forEach((button) => button.setAttribute("aria-checked", String(button.dataset.shape === name)));
  const icon = shapeItems().find((button) => button.dataset.shape === name).querySelector("svg").cloneNode(true);
  $("[data-shape-icon]").replaceChildren(icon);
  shapeButton.title = `Shape (G): ${SHAPES[name].toLowerCase()}. Click for other shapes.`;
  if (start) setTool("shape");
}
function wireShapeMenu() {
  shapeButton.onclick = () => (shapeMenu.hidden ? openShapeMenu() : closeShapeMenu());
  shapeItems().forEach((button) => {
    button.onclick = () => { chooseShape(button.dataset.shape); closeShapeMenu(true); };
  });
  shapeMenu.addEventListener("keydown", (event) => {
    const buttons = shapeItems();
    const index = buttons.indexOf(document.activeElement);
    const moves = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    if (event.key in moves) buttons[(index + moves[event.key] + buttons.length) % buttons.length].focus();
    else if (event.key === "Home") buttons[0].focus();
    else if (event.key === "End") buttons[buttons.length - 1].focus();
    else if (event.key === "Escape") closeShapeMenu(true);
    else if (event.key === "Tab") closeShapeMenu();
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!shapeMenu.hidden && !shapeMenu.contains(event.target) && !shapeButton.contains(event.target)) closeShapeMenu();
  });
  window.addEventListener("resize", () => closeShapeMenu());
  window.addEventListener("scroll", () => { if (!shapeMenu.hidden) placeShapeMenu(); }, { passive: true });
  $("[data-tools]").addEventListener("scroll", () => closeShapeMenu(), { passive: true });
}

// Team, number and name of a token (or the team of the next one).
// A moved player's name, shown on a pill above their head (O3).
function playerNameField(item) {
  const label = document.createElement("label");
  const input = Object.assign(document.createElement("input"), { type: "text", maxLength: 30, value: item.name || "", placeholder: "Optional" });
  input.dataset.playerName = "";
  input.onchange = () => {
    const current = doc.find(item.id);
    if (!current) return;
    const next = { ...current, name: input.value.trim().slice(0, 30) };
    if (!next.name) delete next.name;
    doc.replace(next);
  };
  input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); input.blur(); canvas.focus(); } });
  label.append("Name ", input);
  return label;
}

function tokenFields(item) {
  const team = document.createElement("label");
  const choose = document.createElement("select");
  choose.append(...Object.entries(TEAMS).map(([value, text]) => new Option(text, value, false, (item?.team || tokenTeam) === value)));
  choose.onchange = () => {
    tokenTeam = choose.value;
    if (!item) return;
    const current = doc.find(item.id);
    const fill = teamColours(current.on)[choose.value];
    doc.replace({ ...current, team: choose.value, style: { ...current.style, fill, color: textOn(fill) } });
  };
  team.append("Team ", choose);
  if (!item) return [team];
  const text = (labelText, key, max, placeholder) => {
    const label = document.createElement("label");
    const input = Object.assign(document.createElement("input"), { type: "text", maxLength: max, value: item[key] || "", placeholder });
    input.dataset.tokenField = key;
    input.onchange = () => {
      const current = doc.find(item.id);
      if (!current) return;
      const value = input.value.trim().slice(0, max);
      const next = { ...current, [key]: value };
      if (key === "name" && !value) delete next.name;
      doc.replace(next);
    };
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); input.blur(); canvas.focus(); } });
    label.append(`${labelText} `, input);
    return label;
  };
  const rows = [team, text("Number", "label", 3, "10"), text("Name", "name", 30, "Optional")];
  if (item.on !== undefined) rows.push(movesRow(item));
  return rows;
}

// How many places a marker glides to, with a button to make it still again.
function movesRow(item) {
  const count = item.moves?.length || 0;
  const board = item.on !== undefined;
  const row = Object.assign(document.createElement("span"), { className: "annotate-token-moves" });
  const note = Object.assign(document.createElement("span"), { className: "annotate-muted",
    textContent: count ? `${count} move${count === 1 ? "" : "s"} ${board ? "on this board" : "in this clip"}`
      : board ? "Still. Drag it later in the board to make it move."
        : "Still. On a freeze frame, scrub into the freeze and drag it to a new place to make it glide there." });
  row.append(note);
  if (count) {
    const clear = Object.assign(document.createElement("button"), { type: "button", textContent: "Clear moves" });
    clear.onclick = () => { const current = doc.find(item.id); if (current) doc.replace(clearMoves(current)); };
    row.append(clear);
  }
  const wrap = document.createElement("div");
  wrap.className = "annotate-move-options";
  wrap.append(row, moveRouteField(item));
  if (!board) wrap.append(trailField(item));
  return wrap;
}

// What a followed player's box is for, and which name their tag will show: the controls come first, this after.
function followNote(item) {
  const track = trackById(item.points[0].track);
  const name = track ? playerName(track) : "";
  const tagged = Boolean(styleOf(item).tag);
  const note = Object.assign(document.createElement("p"), { className: "annotate-muted" });
  note.append(tagged
    ? `The tag shows “${name}”. Change the name under Follow a player. `
    : "The box is for you; viewers see the name tag and whatever you attach to the player. ",
  "Deleting the player deletes what follows them.");
  return note;
}

// How the next drag makes a marker glide: in a straight line, or along the way the pointer went.
function moveRouteField(item) {
  const label = document.createElement("label");
  const select = document.createElement("select");
  select.dataset.moveRoute = "";
  [["", "Straight line"], ["hand", "Along my drag"]].forEach(([value, text]) => select.append(new Option(text, value)));
  select.value = item.route || "";
  select.onchange = () => {
    const current = doc.find(item.id);
    if (!current) return;
    const { route, ...rest } = current;
    doc.replace(select.value ? { ...rest, route: select.value } : rest);
    trackStatus(select.value ? "Drag it along the way it should go; it glides along that path. Moves made before keep their shape."
      : "Its next move glides in a straight line. Moves made before keep their shape.");
  };
  label.append("Moves ", select);
  return label;
}

// Whether the dashed line showing where a marker went is drawn (in the editor and the export).
function trailField(item) {
  const label = document.createElement("label");
  label.className = "annotate-check";
  const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: item.trail !== false });
  box.dataset.moveTrail = "";
  box.onchange = () => {
    const current = doc.find(item.id);
    if (!current) return;
    const { trail, ...rest } = current;
    doc.replace(box.checked ? rest : { ...rest, trail: false });
  };
  label.append(box, " Show its trail");
  return label;
}

// The colours of the teams on board `frame` (found from the shirts), or the defaults.
function teamColours(frame = boardNow()?.atFrame) {
  const board = doc.freezes.find((f) => f.atFrame === frame)?.background;
  return { ...DEFAULT_TEAM_COLOURS, ...(board?.home ? { home: board.home } : {}), ...(board?.away ? { away: board.away } : {}) };
}

// Speed on the pitch (P3b): a followed player's feet through each frame's own calibration (annotate/motion.js).
const motionCache = new WeakMap();
let speedTrack = null; // the followed player whose speed the panel shows
const trackMotion = (track) => {
  const pitch = clipTrack();
  if (!pitch?.keys.length) return null;
  const cached = motionCache.get(track);
  if (cached?.pitch === pitch) return cached.motion;
  const first = Math.min(track.from, ...Object.keys(track.keyframes).map(Number));
  const motion = motionOf(pitchPositions(track, pitch, first, lastFrame(track)), clip.fps, first);
  motionCache.set(track, { pitch, motion });
  return motion;
};
// The chart in the panel uses the page's colours; the saved picture is always on paper.
const drawSpeedPanel = (motion) => {
  const canvas = $("[data-speed-chart]");
  const style = getComputedStyle(canvas);
  const read = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
  drawSpeedChart(canvas.getContext("2d"), canvas.width, canvas.height, motion, clip.fps, {
    frame: frameNow(),
    colours: { background: null, ink: read("--cm-ink", "#2b2b2a"), muted: read("--cm-muted", "#6b6a66"), rule: read("--cm-rule", "#d9d6cc"), line: "#4a8cf0", marker: "#e8a317" },
  });
};
const speedPicture = async (send, button) => {
  const motion = speedTrack && trackMotion(speedTrack);
  if (!motion) return;
  const canvas = document.createElement("canvas");
  canvas.width = 1600;
  canvas.height = 700;
  const name = playerName(speedTrack);
  drawSpeedChart(canvas.getContext("2d"), canvas.width, canvas.height, motion, clip.fps, { title: `${name}: speed on the pitch, ${clip.name}`, scale: 2 });
  button.disabled = true;
  try {
    const { brandPicture } = await import("./analysis/brand-export.js");
    const picture = await brandPicture(canvas);
    await (send ? sendToClip : saveImage)(picture, `${clip.name} ${name} speed.png`);
  } finally { button.disabled = false; }
};
const showSpeed = () => {
  const text = $("[data-follow-speed]");
  const chart = $("[data-speed-chart]");
  const buttons = document.querySelectorAll("[data-speed-save], [data-speed-send]");
  const motion = speedTrack ? trackMotion(speedTrack) : null;
  chart.hidden = !motion;
  buttons.forEach((button) => { button.hidden = !motion; });
  if (motion) drawSpeedPanel(motion);
  if (!speedTrack) { text.textContent = ""; return; }
  if (!motion) { text.textContent = 'Mark the pitch (under "Add at this frame") to read speed and distance.'; return; }
  const now = speedAt(motion, frameNow());
  const parts = [now === null ? "No speed on this frame: the player or the pitch is not known here, or it is too early in their run."
    : `${now.toFixed(1)} km/h on this frame.`];
  if (motion.topFrame !== null) parts.push(`Top ${motion.top.toFixed(1)} km/h at frame ${motion.topFrame + 1}.`);
  if (motion.seconds > 0) parts.push(`${motion.distance.toFixed(0)} m covered over ${motion.seconds.toFixed(1)} s on the pitch.`);
  text.textContent = parts.join(" ");
};

function renderFollowPanel(item) {
  const panel = $("[data-follow-panel]");
  const linked = item ? [...linkedTracks(item)] : [];
  panel.hidden = !item || (!linked.length && !FOLLOWABLE.includes(item.kind));
  if (panel.hidden) return;
  const track = linked.length === 1 ? trackById(linked[0]) : null;
  speedTrack = track;
  showSpeed();
  $("[data-follow-start]").hidden = linked.length > 0;
  $("[data-follow-start]").textContent = tracks().length ? "Follow a new player" : "Follow player";
  const pick = $("[data-follow-choose]");
  const players = tracks().filter((each) => boxAt(each, frameNow()));
  pick.closest("label").hidden = linked.length > 0 || !players.length || item.on !== undefined || Boolean(boardNow()); // a board has no players
  pick.replaceChildren(new Option("Choose a player", ""), ...players.map((each) => new Option(playerName(each), each.id)));
  $("[data-follow-stop]").hidden = item.kind === "follow";
  document.querySelectorAll("[data-follow-linked]").forEach((row) => { row.hidden = !track; });
  const state = $("[data-follow-state]");
  if (!linked.length) {
    state.textContent = item.style?.flat ? "This drawing lies flat on the pitch, so it stays on the grass. Turn that off to make it follow a player."
      : "Make this drawing follow a player through the clip: it keeps its place beside them.";
  } else if (!track) {
    state.textContent = `Corners follow ${linked.length} players. Drag a corner to correct that player on this frame.`;
  } else {
    const at = boxAt(track, frameNow());
    const job = jobs.get(track.id);
    state.textContent = job ? `Following ${playerName(track)}: tracking ${Math.round(job.progress * 100)}%...`
      : !at ? `Following ${playerName(track)}.`
        : at.held ? `${playerName(track)}: not tracked on this frame, so the drawing holds its last place. Drag it onto the player to carry on.`
          : at.state === REVIEW ? `${playerName(track)}: the tracker was unsure here. If the drawing is on them, press Confirm this frame; if not, drag it onto them.`
            : at.state === 1 ? `${playerName(track)}: placed by you on this frame.`
              : `Following ${playerName(track)}.`;
    $("[data-follow-label]").value = track.label || "";
    $("[data-follow-label]").placeholder = playerName(track);
    $("[data-follow-confirm]").disabled = !at || (!at.held && at.state !== REVIEW);
    $("[data-follow-next]").disabled = !nextCheck(track);
  }
}

const renderList = () => {
  renderDrawingLane();
  const list = $("[data-list]");
  $("[data-count]").textContent = `(${doc.items.length})`;
  list.replaceChildren(...doc.items.map((item) => {
    const entry = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = selectedIds.includes(item.id) ? "is-selected" : "";
    button.textContent = `${itemName(item)}${item.on !== undefined ? " (board)" : ""} · ${item.show.from.toFixed(2)}–${item.show.to.toFixed(2)}s`;
    button.onclick = (event) => (addsToSelection(event) ? toggleSelected(item.id) : selectDrawing(item));
    entry.append(button);
    return entry;
  }));
};

// Drawings lane: one bar per drawing in output time, stacked so overlapping drawings stay apart.
// Click a bar to select it; drag the selected bar's ends to change when it shows.
const BAR_ROW = 20;
const renderDrawingLane = () => {
  const lane = $("[data-drawing-lane]");
  lane.querySelectorAll("[data-bar]").forEach((bar) => bar.remove());
  if (!clip) return;
  const length = total();
  // A board's tokens and drawings share one row (boards never overlap); the clip's drawings stack below.
  const boardRow = doc.items.some((item) => item.on !== undefined) ? 1 : 0;
  const rowsEnd = [];
  [...doc.items].sort((a, b) => a.show.from - b.show.from).forEach((item) => {
    let row = 0;
    if (item.on === undefined) {
      row = rowsEnd.findIndex((end) => end <= item.show.from);
      if (row < 0) row = rowsEnd.push(0) - 1;
      rowsEnd[row] = item.show.to;
      row += boardRow;
    }
    const bar = document.createElement("span");
    bar.className = `annotate-lane-drawing${selectedIds.includes(item.id) ? " is-selected" : ""}`;
    bar.dataset.bar = item.id;
    bar.title = `${itemName(item)}, ${item.show.from.toFixed(2)}–${item.show.to.toFixed(2)} s`;
    bar.style.left = `${(item.show.from / length) * 100}%`;
    bar.style.width = `${(Math.max(0, item.show.to - item.show.from) / length) * 100}%`;
    bar.style.top = `${4 + row * BAR_ROW}px`;
    bar.append(Object.assign(document.createElement("span"), { className: "annotate-block-label", textContent: itemName(item) }));
    // One selected drawing, or several: the ends can be dragged (several move their ends together).
    if (item.id === selectedId || (selectedIds.length > 1 && selectedIds.includes(item.id) && item.on === undefined)) {
      for (const grip of ["from", "to"]) {
        const handle = document.createElement("span");
        handle.className = "annotate-lane-grip";
        handle.dataset.grip = grip;
        bar.append(handle);
      }
    }
    lane.append(bar);
  });
  lane.style.height = `${Math.max(28, (rowsEnd.length + boardRow) * BAR_ROW + 8)}px`;
};

// A drawing made on a board belongs to it: it shows only there, for the board's time.
const placeNew = (item) => {
  const board = boardNow();
  if (!board) return item;
  const start = Math.round(freezeStart(board.atFrame, timing, doc.freezes) * 1000) / 1000;
  const end = Math.round((start + board.seconds) * 1000) / 1000;
  return { ...item, on: board.atFrame, show: { ...item.show, from: Math.min(end, Math.max(start, item.show.from)), to: end } };
};

const selectDrawing = (item) => {
  if (tool !== "select") setTool("select");
  if (currentTime() < item.show.from || currentTime() > item.show.to) seekOutput(item.show.from);
  select(item.id);
};

const removeSelected = () => {
  if (selectedFreeze !== null && !selectedIds.length) return removeFreeze(selectedFreeze);
  const ids = new Set(selectedIds.length ? selectedIds : selectedId ? [selectedId] : []);
  if (!ids.size) return;
  const gone = withAttached(doc.value, ids);
  doc.commitDocument((value) => pruneTracks({ ...value, items: value.items.filter((item) => !gone.has(item.id)) }));
  select(null);
  const attached = gone.size - ids.size;
  if (attached) trackStatus(`Deleted, with the ${attached === 1 ? "drawing" : `${attached} drawings`} that followed them. Undo brings them back.`);
  else if (ids.size > 1) trackStatus(`${ids.size} drawings deleted. Undo brings them back.`);
};

// Several drawings at once: Shift+click adds or removes one; one left behaves as a normal selection.
const selectMany = (ids) => {
  if (ids.length <= 1) return select(ids[0] || null);
  selectedId = null;
  selectedIds = ids;
  selectedPart = null;
  selectedFreeze = null;
  renderParts();
  renderInspector();
  scheduleRender();
};
// Shift or Ctrl (Cmd on a Mac) held: a click adds to or takes from what is selected, and a drag keeps it.
const addsToSelection = (event) => event.shiftKey || event.ctrlKey || event.metaKey;
const toggleSelected = (id) => {
  const current = selectedIds.length ? selectedIds : selectedId ? [selectedId] : [];
  selectMany(current.includes(id) ? current.filter((each) => each !== id) : [...current, id]);
};

// The timing of a drawing with `patch` applied, keeping only the settings that matter (the schema refuses stray ones).
const withAnimation = (current, patch) => {
  const show = { ...current, ...patch };
  if ((show.animate || "none") === "none" && (show.animateOut || "none") === "none") {
    delete show.animSeconds;
    delete show.ease;
  } else {
    show.animSeconds = show.animSeconds ?? 0.5;
    show.ease = show.ease || "ease-out";
  }
  if (!show.animateOut || show.animateOut === "none") delete show.animateOut;
  if (!show.pulse) delete show.pulse;
  if (!show.loop) delete show.loop;
  if (!show.pulse && !show.loop) delete show.loopSeconds;
  return show;
};

const setAnimation = (patch) => {
  const item = doc.find(selectedId);
  if (!item) return;
  doc.replace({ ...item, show: withAnimation(item.show, patch) });
};

// The Animations panel: preset effects, applied to every selected drawing in one undo step.
const PULSE_ITEMS = ["ring", "spotlight", "zone", "shape"];
const effectTargets = () => {
  const ids = selectedIds.length ? selectedIds : selectedId ? [selectedId] : [];
  return ids.map((id) => doc.find(id)).filter(Boolean);
};
const effectApplies = (item, effect) => effect !== "loop:pulse" || PULSE_ITEMS.includes(item.kind);
const effectIsOn = (show, effect) => {
  const [group, name] = effect.split(":");
  if (group === "in") return (show.animate || "none") === name;
  if (group === "out") return (show.animateOut || "none") === name;
  return name === "pulse" ? Boolean(show.pulse) : show.loop === name;
};
const effectPatch = (effect, on) => {
  const [group, name] = effect.split(":");
  if (group === "in") return { animate: on ? name : "none" };
  if (group === "out") return { animateOut: on ? name : "none" };
  return name === "pulse" ? { pulse: on } : { loop: on ? name : undefined };
};
const renderEffects = () => {
  const panel = $("[data-animations]");
  if (!panel) return;
  const targets = effectTargets();
  const hint = $("[data-effects-hint]");
  hint.textContent = !targets.length ? "Select a drawing to animate it."
    : targets.length === 1 ? "Play the clip to see it. Press a button again to turn it off."
      : `Applies to all ${targets.length} selected drawings.`;
  panel.querySelectorAll("[data-effect]").forEach((button) => {
    const usable = targets.filter((item) => effectApplies(item, button.dataset.effect));
    button.disabled = !usable.length;
    button.setAttribute("aria-pressed", String(usable.length > 0 && usable.every((item) => effectIsOn(item.show, button.dataset.effect))));
  });
  $("[data-effect-clear]").disabled = !targets.some((item) => (item.show.animate || "none") !== "none" || item.show.animateOut || item.show.pulse || item.show.loop);
  const looping = targets.filter((item) => item.show.pulse || item.show.loop);
  $("[data-loop-row]").hidden = !looping.length;
  if (looping.length) $("[data-loop-seconds]").value = looping[0].show.loopSeconds ?? 1.2;
};
const applyEffect = (effect) => {
  const usable = effectTargets().filter((item) => effectApplies(item, effect));
  if (!usable.length) return;
  const turnOn = !usable.every((item) => effectIsOn(item.show, effect));
  const ids = new Set(usable.map((item) => item.id));
  doc.commit((items) => items.map((item) => (ids.has(item.id)
    ? { ...item, show: withAnimation(item.show, effectPatch(effect, turnOn)) } : item)));
};
const clearEffects = () => {
  const ids = new Set(effectTargets().map((item) => item.id));
  doc.commit((items) => items.map((item) => (ids.has(item.id)
    ? { ...item, show: withAnimation(item.show, { animate: "none", animateOut: "none", pulse: false, loop: undefined }) } : item)));
};
const setLoopSeconds = (value) => {
  const looping = effectTargets().filter((item) => item.show.pulse || item.show.loop);
  if (!Number.isFinite(value) || value < 0.3 || value > 5 || !looping.length) return renderEffects();
  const ids = new Set(looping.map((item) => item.id));
  doc.commit((items) => items.map((item) => (ids.has(item.id) ? { ...item, show: { ...item.show, loopSeconds: value } } : item)));
};
const openAnimations = () => {
  const panel = $("[data-animations]");
  panel.open = true;
  panel.scrollIntoView({ block: "nearest" });
  panel.querySelector("[data-effect]:not(:disabled)")?.focus();
};

const setTiming = (key, value) => {
  const item = doc.find(selectedId);
  if (!item || !Number.isFinite(value)) return renderInspector();
  const show = { ...item.show, [key]: Math.round(clampTime(value) * 1000) / 1000 };
  if (show.to < show.from) show[key === "from" ? "to" : "from"] = show[key];
  doc.replace(keepGlide({ ...item, show }, item.show.from));
};

// ---------------------------------------------------------------------------
// Following players: tracking jobs, corrections and lanes
// ---------------------------------------------------------------------------
const editorPath = () => `/api/editor/${encodeURIComponent(projectId)}/${encodeURIComponent(clipId)}`;
const jobs = new Map(); // track id -> {id, progress, start, end}
const queued = new Map(); // track id -> spans to track once the running job ends: [{start, limit}]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const trackStatus = (text, problem = false) => {
  const line = $("[data-track-status]");
  line.textContent = text;
  line.hidden = !text;
  line.classList.toggle("is-problem", problem);
};
const updateTrack = (id, change) => doc.commitDocument((value) => ({
  ...value, tracks: (value.tracks || []).map((track) => (track.id === id ? change(track) : track)),
}));
// The source frame a drawing stops showing on.
const endFrame = (item) => realFrame(outputToSource(item.show.to, timing, doc.freezes).frame);
const followLimit = (trackId) => {
  const frames = doc.items.filter((item) => linkedTracks(item).has(trackId)).map(endFrame);
  return Math.min(clip.frames - 1, Math.max(frameNow(), ...frames));
};

async function startTracking(trackId, start, box, limit = followLimit(trackId)) {
  const track = trackById(trackId);
  if (!track) return;
  const end = spanEnd(track, start, Math.min(clip.frames - 1, limit));
  if (end <= start) {
    renderPlayers();
    return runQueued(trackId);
  }
  await cancelTracking(trackId, true);
  // A keyframe just after the span: the engine also tracks back from it and blends the two (M5),
  // so the drawing arrives on that keyframe instead of jumping to it.
  const next = track.keyframes[String(end + 1)];
  try {
    const { job } = await projectRequest(`${editorPath()}/track`, { from_frame: start, to_frame: end, box, ...(next ? { to_box: next } : {}) });
    jobs.set(trackId, { id: job.id, progress: 0, start, end });
    trackStatus("");
    renderPlayers();
    pollTracking(trackId, job.id);
  } catch (error) {
    trackStatus(`Could not follow the player: ${error.message}`, true);
  }
}

// The next span waiting for this player, if any (see correctTrack).
function runQueued(trackId) {
  const following = queued.get(trackId)?.shift();
  if (!queued.get(trackId)?.length) queued.delete(trackId);
  const track = following && trackById(trackId);
  const seed = track && track.keyframes[String(following.start)];
  if (seed) startTracking(trackId, following.start, seed, following.limit);
}

async function pollTracking(trackId, jobId) {
  for (;;) {
    await sleep(250);
    const entry = jobs.get(trackId);
    if (!entry || entry.id !== jobId) return; // replaced or cancelled
    let job;
    try {
      ({ job } = await projectRequest(`/api/editor-jobs/${jobId}`));
    } catch (error) {
      jobs.delete(trackId);
      trackStatus(`Tracking stopped: ${error.message}`, true);
      return renderPlayers();
    }
    if (job.status === "running") {
      entry.progress = job.progress || 0;
      renderPlayers();
      continue;
    }
    jobs.delete(trackId);
    if (job.status === "done") applyTracking(trackId, entry, job.result);
    else if (job.status === "failed") trackStatus(`Tracking failed: ${job.error}`, true);
    else trackStatus("Tracking cancelled.");
    renderPlayers();
    renderInspector();
    if (job.status === "done") runQueued(trackId);
    else queued.delete(trackId);
    return;
  }
}

function applyTracking(trackId, entry, result) {
  if (!trackById(trackId)) return;
  updateTrack(trackId, (track) => mergeRows(track, entry.start, entry.end, result.rows));
  const track = trackById(trackId);
  const checks = flaggedRuns(track, REVIEW).filter(([first]) => first >= entry.start && first <= entry.end).length;
  const messages = [];
  if (result.notice) messages.push(result.notice);
  if (result.stopped?.reason === "scene-cut") {
    messages.push(`Scene cut at frame ${result.stopped.frame + 1}: ${playerName(track)} is held in place after it. Drag the drawing onto them after the cut to carry on.`);
  } else if (result.stopped?.reason === "lost") {
    messages.push(`Lost ${playerName(track)} at frame ${result.stopped.frame + 1}. Drag the drawing back onto them to carry on.`);
  }
  if (checks) messages.push(`${checks} moment${checks === 1 ? "" : "s"} marked amber to check.`);
  trackStatus(messages.join(" ") || `${playerName(track)} followed to frame ${entry.end + 1}.`,
    Boolean(result.notice || result.stopped?.reason === "scene-cut" || result.stopped?.reason === "lost" || checks));
}

async function cancelTracking(trackId, quiet = false) {
  if (!quiet) queued.delete(trackId);
  const entry = jobs.get(trackId);
  if (!entry) return;
  jobs.delete(trackId);
  try { await projectRequest(`/api/editor-jobs/${entry.id}/cancel`, {}); } catch { /* it may have just finished */ }
  if (!quiet) trackStatus("Tracking cancelled.");
  renderPlayers();
}

// A box fitted to the player inside `box` ([footX, footY, w, h] fractions of the frame) on the frame on screen,
// or null when their outline cannot be told from what is round them (annotate/fit.js).
const fitCut = document.createElement("canvas");
// The pitch's colours over the whole frame (sun and shade can each be most of a small piece of it), read small.
const frameHues = () => {
  const small = Object.assign(document.createElement("canvas"), { width: 192, height: 108 });
  try {
    const ctx = small.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(frameSource(), 0, 0, small.width, small.height);
    return pitchHues(ctx.getImageData(0, 0, small.width, small.height).data);
  } catch {
    return null; // the picture cannot be read back: each piece reads its own
  }
};
const fitPlayerBox = (box) => {
  const [vw, vh] = frameSize();
  if (!vw || !vh || boardNow()) return null;
  const [fx, fy, w, h] = box;
  const [x0, x1, y0, y1] = [(fx - w / 2) * vw, (fx + w / 2) * vw, (fy - h) * vh, fy * vh];
  const [mx, my] = [(x1 - x0) * 0.25, (y1 - y0) * 0.25]; // room round the box, for a box that cuts the player off
  const [sx, sy] = [Math.max(0, Math.floor(x0 - mx)), Math.max(0, Math.floor(y0 - my))];
  const [ex, ey] = [Math.min(vw, Math.ceil(x1 + mx)), Math.min(vh, Math.ceil(y1 + my))];
  if (ex - sx < 8 || ey - sy < 12) return null;
  const scale = Math.min(1, 360 / (ey - sy)); // at most 360 px high: plenty to see a player, and quick
  fitCut.width = Math.max(1, Math.round((ex - sx) * scale));
  fitCut.height = Math.max(1, Math.round((ey - sy) * scale));
  const cutCtx = fitCut.getContext("2d", { willReadFrequently: true });
  let image;
  try {
    cutCtx.drawImage(frameSource(), sx, sy, ex - sx, ey - sy, 0, 0, fitCut.width, fitCut.height);
    image = cutCtx.getImageData(0, 0, fitCut.width, fitCut.height);
  } catch {
    return null; // the picture cannot be read back
  }
  const rect = [(x0 - sx) * scale, (y0 - sy) * scale, (x1 - sx) * scale, (y1 - sy) * scale];
  const found = fitBox(image, rect, { left: sx === 0, right: ex === vw, top: sy === 0, bottom: ey === vh }, {}, frameHues());
  if (!found) return null;
  const [a0, b0, a1, b1] = [sx + found[0] / scale, sy + found[1] / scale, sx + found[2] / scale, sy + found[3] / scale];
  return [(a0 + a1) / 2 / vw, b1 / vh, (a1 - a0) / vw, (b1 - b0) / vh].map((value) => Math.round(value * 1e5) / 1e5);
};

// The analyst moved the player's drawing on this frame: that frame becomes a
// keyframe and the spans on both sides of it are tracked again.
const correctTrack = (trackId, dx, dy) => {
  const track = trackById(trackId);
  const at = track && boxAt(track, frameNow());
  if (!at) return;
  keyTrack(trackId, [at.box[0] + dx, at.box[1] + dy, at.box[2], at.box[3]]);
};
// Make `box` the player's keyframe on this frame and track the clip again either side of it.
const keyTrack = (trackId, box) => {
  const track = trackById(trackId);
  const frame = frameNow();
  if (!track) return;
  const limit = Math.max(lastFrame(track), followLimit(trackId));
  updateTrack(trackId, (current) => setKeyframe(current, frame, box));
  // Then track the stretch before the correction again, back from it, so the drawing glides
  // onto the corrected position instead of jumping there.
  const earlier = Object.keys(track.keyframes).map(Number).filter((key) => key < frame);
  if (earlier.length && frame - Math.max(...earlier) > 1) queued.set(trackId, [{ start: Math.max(...earlier), limit: frame - 1 }]);
  else queued.delete(trackId);
  return startTracking(trackId, frame, box, limit); // resolves once the job has started (its status line then clears)
};

function nextCheck(track) {
  const frame = frameNow();
  const runs = [...flaggedRuns(track, REVIEW), ...flaggedRuns(track, LOST)].sort((a, b) => a[0] - b[0]);
  return runs.find(([first]) => first > frame) || null;
}

const followSelected = (action) => {
  const item = doc.find(selectedId);
  const ids = item ? [...linkedTracks(item)] : [];
  const track = ids.length === 1 ? trackById(ids[0]) : null;
  if (action === "start") {
    followTarget = selectedId;
    setTool("follow");
    return;
  }
  if (!track) return;
  const frame = frameNow();
  const at = boxAt(track, frame);
  if (action === "fit" && at) {
    const fitted = fitPlayerBox(at.box);
    if (!fitted) {
      trackStatus("Could not tell the player's outline from what is round them on this frame. Drag a corner of the dashed box to fit it by hand.", true);
      return;
    }
    keyTrack(track.id, fitted).then(() => {
      if (!status.classList.contains("error")) {
        trackStatus("Box fitted to the player on this frame; the rest of the clip is tracked again from it. Undo puts it back.");
      }
    });
    return;
  }
  if (action === "confirm" && at) updateTrack(track.id, (current) => setKeyframe(current, frame, at.box));
  if (action === "next") {
    const run = nextCheck(track);
    const place = run && sourceToCut(run[0], doc.value.parts, clip.frames)[0];
    if (place !== undefined) seekOutput(playStart(place, timing, doc.freezes));
    else if (run) trackStatus("That frame is not in any part of the clip now.", true);
  }
  if (action === "retrack" && at) {
    updateTrack(track.id, (current) => setKeyframe(current, frame, at.box));
    startTracking(track.id, frame, at.box);
  }
  if (action === "stop") {
    // The player stays followed while their tracking box is there; only the tracking itself is let go otherwise.
    if (!doc.items.some((each) => each.kind === "follow" && linkedTracks(each).has(track.id))) cancelTracking(track.id, true);
    const placed = resolveItem(item, tracks(), frame);
    const geometry = placed.geometry && { ...placed.geometry, rx: Math.round(placed.geometry.rx * 1e5) / 1e5, ry: Math.round(placed.geometry.ry * 1e5) / 1e5 };
    doc.commitDocument((value) => pruneTracks({ ...value, items: value.items.map((each) => (each.id === item.id ? { ...each,
      ...(geometry ? { geometry } : {}), points: placed.points.map((p) => p.map((v) => Math.round(v * 1e5) / 1e5)) } : each)) }));
    trackStatus(`${playerName(track)} no longer followed by this drawing.`);
  }
};

// A box drawn round a player: follow them with the chosen drawing, or a new ring.
// Move player (O3): cut the player inside `box` ([footX, footY, w, h] fractions) off the frozen frame, keep the
// picture in the project, and add a drawing that shows the grass where they stood and the player, who can then be
// dragged to where they should have been (the same glide and hold as other markers).
let cutting = false;
// A player the cut-out refused because another touches them: their box and the dividers drawn so far. The next
// drag on the picture draws a divider where the two meet and the cut is tried again; Esc gives up.
let splitting = null;
const SPLITTABLE = /^shape|^thin|runs past the box|bigger than the box/;
const CUTOUT_SIDE = 1024; // app/telestration/cutouts.py: MAX_SIDE, two halves side by side
const cutPlayer = async (box, dividers = []) => {
  if (cutting) return;
  const [vw, vh] = frameSize();
  const at = source();
  if (!vw || !vh || at.freeze === null) return;
  const [fx, fy, w, h] = box;
  const [x0, x1, y0, y1] = [(fx - w / 2) * vw, (fx + w / 2) * vw, (fy - h) * vh, fy * vh];
  const [mx, my] = [Math.max(12, (x1 - x0) * 0.6), Math.max(12, (y1 - y0) * 0.35)]; // grass all round to fill from
  const [sx, sy] = [Math.max(0, Math.floor(x0 - mx)), Math.max(0, Math.floor(y0 - my))];
  const [ex, ey] = [Math.min(vw, Math.ceil(x1 + mx)), Math.min(vh, Math.ceil(y1 + my))];
  if (ex - sx < 8 || ey - sy < 12) { trackStatus(cutReason("box too small"), true); return; }
  const piece = Object.assign(document.createElement("canvas"), { width: ex - sx, height: ey - sy });
  const pieceCtx = piece.getContext("2d", { willReadFrequently: true });
  let image;
  try {
    pieceCtx.drawImage(frameSource(), sx, sy, ex - sx, ey - sy, 0, 0, piece.width, piece.height);
    image = pieceCtx.getImageData(0, 0, piece.width, piece.height);
  } catch {
    trackStatus("The frame cannot be read back, so the player cannot be cut out.", true);
    return;
  }
  const rect = [x0 - sx, y0 - sy, x1 - sx, y1 - sy];
  const lines = dividers.map(([a, b]) => [a[0] * vw - sx, a[1] * vh - sy, b[0] * vw - sx, b[1] * vh - sy]);
  const cut = cutOut(image, rect, { left: sx === 0, right: ex === vw, top: sy === 0, bottom: ey === vh }, frameHues(), lines);
  if (cut.reason && SPLITTABLE.test(cut.reason)) {
    splitting = { box, dividers, freeze: at.freeze };
    trackStatus(dividers.length
      ? "Still joined to another player. Drag another line across where they meet, or press Esc to give up."
      : "Another player is touching them. Drag a line across where the two meet to cut them apart (Esc to give up).", true);
    scheduleRender();
    return;
  }
  if (cut.reason) { trackStatus(`Could not cut this player out: ${cutReason(cut.reason)}`, true); return; }
  splitting = null;
  // One picture, two halves: the grass patch on the left, the player on the right (app/telestration/cutouts.py).
  // Each half at most 1024 px (the engine's limit): a close-up or a 4K frame is scaled down; it is placed by its
  // box on the frame, so it still covers the same spot.
  const { width, height } = cut.player;
  const fit = Math.min(1, CUTOUT_SIDE / width, CUTOUT_SIDE / height);
  const [half, tall] = [Math.max(1, Math.round(width * fit)), Math.max(1, Math.round(height * fit))];
  const atlas = Object.assign(document.createElement("canvas"), { width: half * 2, height: tall });
  const atlasCtx = atlas.getContext("2d");
  [cut.patch, cut.player].forEach((part, index) => {
    const full = Object.assign(document.createElement("canvas"), { width, height });
    full.getContext("2d").putImageData(new ImageData(part.data, width, height), 0, 0);
    atlasCtx.drawImage(full, 0, 0, width, height, index * half, 0, half, tall);
  });
  cutting = true;
  trackStatus("Cutting the player out...");
  try {
    const blob = await new Promise((resolve) => atlas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("The cut-out could not be made.");
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/cutouts`, {
      method: "POST", body: blob, headers: { "Content-Type": "application/octet-stream" } });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
    const loaded = new Image();
    const objectUrl = URL.createObjectURL(blob);
    loaded.src = objectUrl; // drawn at once from what was just cut, not fetched back
    await loaded.decode().catch(() => {});
    URL.revokeObjectURL(objectUrl);
    CUTOUTS.set(payload.id, loaded);
    const round = (v) => Math.round(v * 1e5) / 1e5;
    const frac = (x, y) => [round(Math.min(1, Math.max(0, (sx + x) / vw))), round(Math.min(1, Math.max(0, (sy + y) / vh)))];
    const [bx0, by0] = frac(cut.box[0], cut.box[1]);
    const [bx1, by1] = frac(cut.box[2], cut.box[3]);
    const feet = frac(cut.feet[0], cut.feet[1]);
    const freeze = doc.freezes.find((f) => f.atFrame === at.freeze);
    const from = Math.round(at.freezeStart * 1000) / 1000;
    const to = Math.round((at.freezeStart + (freeze?.seconds || 0)) * 1000) / 1000;
    const item = { ...newItem("player", [feet], { from, to: Math.max(to, from + 0.04), style: toolStyle.player }),
      cut: { id: payload.id, box: [bx0, by0, bx1, by1], at: feet } };
    doc.add(item);
    setTool("select");
    select(item.id);
    trackStatus("Player lifted. Move the playhead to when they should arrive, then drag them to where they should have been.");
  } catch (error) {
    trackStatus(`Could not cut this player out: ${error.message}`, true);
  } finally {
    cutting = false;
  }
};
const cutFromBox = (start, end) => {
  const [x0, x1] = [Math.min(start[0], end[0]), Math.max(start[0], end[0])];
  const [y0, y1] = [Math.min(start[1], end[1]), Math.max(start[1], end[1])];
  if ((x1 - x0) * canvas.width < 6 || (y1 - y0) * canvas.height < 10) {
    trackStatus("Drag a box around the whole player, head to boots.", true);
    return;
  }
  cutPlayer([(x0 + x1) / 2, y1, x1 - x0, y1 - y0]);
};

const followFromBox = (start, end) => {
  const [x0, x1] = [Math.min(start[0], end[0]), Math.max(start[0], end[0])];
  const [y0, y1] = [Math.min(start[1], end[1]), Math.max(start[1], end[1])];
  if ((x1 - x0) * canvas.width < 6 || (y1 - y0) * canvas.height < 10) {
    trackStatus("Drag a box around the whole player, head to boots.", true);
    return;
  }
  const frame = frameNow();
  const drawn = [(x0 + x1) / 2, y1, x1 - x0, y1 - y0].map((v) => Math.round(Math.min(1.5, Math.max(-0.5, v)) * 1e5) / 1e5);
  const box = fitPlayerBox(drawn) || drawn; // a tight box tracks far better than a loose one
  const track = newTrack(frame, box);
  const target = followTarget && doc.find(followTarget);
  followTarget = null;
  let itemId;
  doc.commitDocument((value) => {
    const next = { ...value, tracks: [...(value.tracks || []), track] };
    if (target) {
      const placed = resolveItem(stillHere(target), value.tracks || [], frame);
      itemId = target.id;
      next.items = value.items.map((item) => (item.id === target.id
        ? { ...stillHere(item), points: item.points.map((point, index) => (index !== 0 ? point
          : BODY_KINDS.has(item.kind) ? bodyLink(track, frame) : linkTo(track, placed.points[0], frame))) } : item));
    }
    // The player's own tracking box, a drawing of its own at the back, so the tracking stays whatever is added or
    // removed on them.
    const player = newItem("follow", [{ track: track.id, dx: 0, dy: 0 }], { from: target ? target.show.from : currentTime(), to: target ? target.show.to : total() });
    if (!target) itemId = player.id;
    next.items = [player, ...next.items || value.items];
    return next;
  });
  setTool("select");
  select(itemId);
  startTracking(track.id, frame, box);
  if (!target) trackStatus("Following them. To show them in the video, turn on their name tag, drop a ring on their feet (the green dot), drop text or an arrow end on them, or pick them under Follow in any drawing's settings.");
};

// Where source frames `first` to `last` play on the timeline: [left %, width %], one for each place they play
// (a repeated part plays them again, a cut part not at all).
const laneSpans = (first, last) => {
  const found = [];
  let offset = 0;
  for (const [from, to] of spansOf(doc.value.parts, clip.frames)) {
    const a = Math.max(first, from);
    const b = Math.min(last + 1, to);
    if (b > a) {
      const left = playStart(offset + a - from, timing, doc.freezes);
      const right = offset + b - from >= timing.frames ? total() : freezeStart(offset + b - from, timing, doc.freezes);
      found.push([(left / total()) * 100, (Math.max(right - left, 0) / total()) * 100]);
    }
    offset += to - from;
  }
  return found;
};

// The side a followed player is on, as one undo step ("" takes it away).
function setTrackTeam(trackId, team) {
  doc.commitDocument((value) => ({
    ...value,
    tracks: (value.tracks || []).map((track) => {
      if (track.id !== trackId) return track;
      const { team: _old, ...rest } = track;
      return team ? { ...rest, team } : rest;
    }),
  }));
}

function renderPlayers() {
  const box = $("[data-players]");
  box.replaceChildren(...tracks().map((track) => {
    const row = document.createElement("div");
    row.className = "annotate-row annotate-player";
    const name = Object.assign(document.createElement("span"), { className: "annotate-row-name", textContent: playerName(track), title: playerName(track) });
    const lane = document.createElement("div");
    lane.className = "annotate-lane";
    lane.setAttribute("aria-hidden", "true");
    const keys = Object.keys(track.keyframes).map(Number);
    const first = Math.min(track.from, ...keys);
    const last = lastFrame(track);
    const add = (className, left, width) => {
      const mark = document.createElement("span");
      mark.className = className;
      mark.style.left = left;
      if (width) mark.style.width = width;
      lane.append(mark);
    };
    const place = (className, a, b) => laneSpans(a, b).forEach(([left, width]) => add(className, `${left}%`, `${width}%`));
    place("annotate-cover", first, last);
    flaggedRuns(track, REVIEW).forEach(([a, b]) => place("annotate-flag is-review", a, b));
    flaggedRuns(track, LOST).forEach(([a, b]) => place("annotate-flag is-lost", a, b));
    keys.forEach((frame) => laneSpans(frame, frame).forEach(([left]) => add("annotate-key", `${left}%`)));
    const job = jobs.get(track.id);
    if (job) laneSpans(job.start, job.end).forEach(([left, width]) => add("annotate-progress", `${left}%`, `${job.progress * width}%`));
    lane.addEventListener("pointerdown", (event) => {
      const rect = lane.getBoundingClientRect();
      seekOutput(((event.clientX - rect.left) / rect.width) * total());
    });
    const action = document.createElement("button");
    action.type = "button";
    action.className = job ? "annotate-row-action is-busy" : "annotate-row-action";
    if (job) {
      action.textContent = `Cancel ${Math.round(job.progress * 100)}%`;
      action.onclick = () => cancelTracking(track.id);
    } else {
      action.textContent = "Select";
      action.title = `Select the drawing following ${playerName(track)}`;
      action.onclick = () => {
        const item = doc.items.find((each) => linkedTracks(each).has(track.id));
        if (item) { setTool("select"); select(item.id); }
      };
    }
    // Which side the player is on: the minimap's dot takes that team's colour.
    const side = document.createElement("select");
    side.className = "annotate-row-team";
    side.setAttribute("aria-label", `${playerName(track)}'s team`);
    side.title = "Team (colours the minimap dot)";
    side.append(new Option("No team", "", false, !track.team), new Option("Home", "home", false, track.team === "home"), new Option("Away", "away", false, track.team === "away"));
    side.onchange = () => setTrackTeam(track.id, side.value);
    const head = Object.assign(document.createElement("span"), { className: "annotate-row-head" });
    head.append(name, side, action);
    row.append(head, lane);
    return row;
  }));
  const item = doc.find(selectedId);
  if (item) renderFollowPanel(item);
}

// ---------------------------------------------------------------------------
// Freezes
// ---------------------------------------------------------------------------
const changeFreeze = (frame, seconds) => doc.commitDocument((value) => (seconds > 0 ? setFreeze(value, timing, frame, seconds) : removeInsert(value, timing, frame)));
// "Freeze", "Board" or "Picture": what the insert at a freeze is.
const insertName = (freeze) => (freeze.background?.kind === "picture" ? "Picture" : freeze.background ? "Board" : "Freeze");
// Remove a freeze, or a board or picture with its tokens and drawings, in one undoable step.
const removeFreeze = (frame) => {
  const freeze = doc.freezes.find((f) => f.atFrame === frame);
  if (!freeze) return;
  if (selectedFreeze === frame) selectedFreeze = null;
  changeFreeze(frame, 0);
  trackStatus(`${insertName(freeze)} at frame ${frame + 1} deleted. Undo brings it back.`);
};
const selectFreeze = (frame) => {
  selectedFreeze = frame;
  selectedId = null;
  selectedIds = [];
  selectedPart = null;
  renderParts();
  renderFreezes();
  renderInspector();
  scheduleRender();
};
const freezeHere = () => {
  const at = source();
  if (at.freeze === null && !doc.freezes.some((f) => f.atFrame === at.frame)) changeFreeze(at.frame, 2);
  seekOutput(freezeStart(at.frame, timing, doc.freezes)); // into the freeze, ready to draw on it
  document.querySelector(`[data-freeze-seconds="${at.frame}"]`)?.focus();
};

let freezesShown = 0;
const renderFreezes = () => {
  const freezes = sortedFreezes();
  if (freezes.length > freezesShown) $("[data-freeze-panel]").open = true;
  freezesShown = freezes.length;
  $("[data-freeze-count]").textContent = `(${freezes.length})`;
  $("[data-freeze-empty]").hidden = freezes.length > 0;
  $("[data-freeze-list]").replaceChildren(...freezes.map((freeze) => {
    const entry = document.createElement("li");
    const board = freeze.background;
    const start = freezeStart(freeze.atFrame, timing, freezes);
    const go = Object.assign(document.createElement("button"), { type: "button",
      textContent: `${insertName(freeze) === "Freeze" ? "Frame" : insertName(freeze)} ${freeze.atFrame + 1} · ${formatTime(start)}` });
    go.onclick = () => seekOutput(start);
    const seconds = Object.assign(document.createElement("input"), { type: "number", min: "0.04", max: "60", step: "0.1", value: String(freeze.seconds) });
    seconds.dataset.freezeSeconds = String(freeze.atFrame);
    seconds.setAttribute("aria-label", `Freeze length in seconds at frame ${freeze.atFrame + 1}`);
    seconds.onchange = () => {
      const value = Number(seconds.value);
      if (Number.isFinite(value) && value >= 0.04 && value <= 60) changeFreeze(freeze.atFrame, value);
      else seconds.value = String(freeze.seconds);
    };
    const remove = Object.assign(document.createElement("button"), { type: "button", className: "annotate-remove", title: "Remove this freeze",
      innerHTML: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>' });
    remove.setAttribute("aria-label", `Remove the ${insertName(freeze).toLowerCase()} at frame ${freeze.atFrame + 1}`);
    if (board) remove.title = `Remove this ${insertName(freeze).toLowerCase()} with its drawings`;
    remove.onclick = () => removeFreeze(freeze.atFrame);
    entry.append(go, seconds, Object.assign(document.createElement("span"), { textContent: "s" }), remove);
    if (board) {
      entry.className = "is-board";
      const settings = Object.assign(document.createElement("span"), { className: "annotate-board-settings" });
      const choice = (label, options, value, change) => {
        const select = document.createElement("select");
        select.setAttribute("aria-label", `${label} of the ${insertName(freeze).toLowerCase()} at frame ${freeze.atFrame + 1}`);
        select.append(...Object.entries(options).map(([key, text]) => new Option(typeof text === "string" ? text : text.name, key, false, key === value)));
        select.onchange = () => change(select.value);
        return select;
      };
      if (board.kind === "picture") {
        const name = pictureList.find((picture) => picture.id === board.id)?.name || "Missing picture";
        settings.append(
          Object.assign(document.createElement("span"), { className: "annotate-picture-name", textContent: name, title: name }),
          choice("Fit", PICTURE_FITS, board.fit, (fit) => doc.commitDocument((value) => changeBoard(value, freeze.atFrame, { fit }))),
          choice("Background", PICTURE_COLOURS, board.colour, (colour) => doc.commitDocument((value) => changeBoard(value, freeze.atFrame, { colour }))),
        );
      } else {
        settings.append(
          choice("View", VIEWS, board.view, (view) => doc.commitDocument((value) => changeBoardView(value, freeze.atFrame, view, aspect()))),
          choice("Look", THEMES, board.theme, (theme) => doc.commitDocument((value) => changeBoard(value, freeze.atFrame, { theme }))),
        );
      }
      entry.append(settings);
    }
    return entry;
  }));
  const lane = $("[data-lane]");
  lane.querySelectorAll("[data-lane-freeze]").forEach((block) => block.remove());
  const length = total();
  freezes.forEach((freeze) => {
    const block = document.createElement("span");
    block.className = `annotate-lane-freeze${freeze.background ? " is-board" : ""}${freeze.atFrame === selectedFreeze ? " is-selected" : ""}`;
    block.append(Object.assign(document.createElement("span"), { className: "annotate-block-label", textContent: `${insertName(freeze)} · ${freeze.seconds} s` }));
    block.dataset.laneFreeze = String(freeze.atFrame);
    block.title = `${insertName(freeze)} at frame ${freeze.atFrame + 1}: ${freeze.seconds} s. Click to select it (Delete removes it); drag it to move it, or its right edge to change the length.`;
    const remove = Object.assign(document.createElement("button"), { type: "button", className: "annotate-lane-remove",
      innerHTML: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>' });
    remove.dataset.freezeRemove = String(freeze.atFrame);
    remove.title = freeze.background ? `Delete this ${insertName(freeze).toLowerCase()} with its drawings` : "Delete this freeze";
    remove.setAttribute("aria-label", remove.title);
    block.append(remove);
    block.style.left = `${(freezeStart(freeze.atFrame, timing, freezes) / length) * 100}%`;
    block.style.width = `${(freeze.seconds / length) * 100}%`;
    const edge = document.createElement("span");
    edge.className = "annotate-lane-edge";
    edge.dataset.edge = String(freeze.atFrame);
    block.append(edge);
    lane.append(block);
  });
};

// ---------------------------------------------------------------------------
// Parts: cut, reorder and repeat (annotate/parts.js)
// ---------------------------------------------------------------------------
const partName = (index) => `Part ${index + 1}`;
const ICONS = {
  earlier: '<path d="M10 3L5 8l5 5"/>', later: '<path d="M6 3l5 5-5 5"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.5a1 1 0 00-1-1h-6a1 1 0 00-1 1v6a1 1 0 001 1h.5"/>',
  remove: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M7 7v3.5M9 7v3.5"/>',
};
const partAction = (name, text, label, onclick, disabled = false) => {
  const button = Object.assign(document.createElement("button"), { type: "button", className: "annotate-part-act", title: label, disabled,
    innerHTML: `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>${text}` });
  button.setAttribute("aria-label", label);
  button.onclick = onclick;
  return button;
};

const selectPart = (index) => {
  selectedPart = index;
  if (index !== null) { selectedId = null; selectedIds = []; selectedFreeze = null; }
  renderParts();
  renderInspector();
  scheduleRender();
};

const editParts = (change) => {
  let changed = false;
  doc.commitDocument((value) => {
    const next = change(value);
    changed = next !== null;
    return next || value;
  });
  return changed;
};

function splitHere() {
  if (!clip || playing || isPicture()) return;
  const frame = cutFrameNow();
  if (!editParts((value) => splitAt(value, clip, frame))) {
    trackStatus("Move the playhead to a frame inside a part to split it there.", true);
    return;
  }
  selectedPart = partAt(doc.value, clip, frame).index;
  renderParts();
  trackStatus(`Split at ${formatTime(outTime)}. Drag a part to move it, drag its edges to trim it, or select one and press Delete.`);
}

function removePart(index) {
  const gone = partSpans(doc.value, clip)[index];
  if (!gone || !editParts((value) => deletePart(value, clip, index))) {
    trackStatus("A clip keeps at least one part.", true);
    return;
  }
  selectedPart = null;
  renderParts();
  seekOutput(gone.outStart);
  trackStatus(`${partName(index)} removed: the clip is ${formatTime(gone.outEnd - gone.outStart)} shorter, with its drawings. Undo brings it back.`);
}

function moveSelectedPart(index, target) {
  if (!editParts((value) => movePart(value, clip, index, target))) return;
  selectedPart = target;
  renderParts();
  seekOutput(partSpans(doc.value, clip)[target].outStart);
  trackStatus(`${partName(index)} is now part ${target + 1}. Its freezes, boards and drawings went with it.`);
}

function duplicateAt(index) {
  if (!editParts((value) => duplicatePart(value, clip, index))) {
    trackStatus(`A clip can hold up to ${MAX_PARTS} parts.`, true);
    return;
  }
  selectedPart = index + 1;
  renderParts();
  seekOutput(partSpans(doc.value, clip)[index + 1].outStart);
  trackStatus(`${partName(index)} repeated as part ${index + 2}. Its drawings came too; freezes and boards stay with the first.`);
}

let partsShown = 1;
function renderParts() {
  if (!clip || !doc) return;
  const spans = partSpans(doc.value, clip);
  if (selectedPart !== null && selectedPart >= spans.length) selectedPart = null;
  if (spans.length > partsShown) $("[data-parts-panel]").open = true;
  partsShown = spans.length;
  const length = total();
  const lane = $("[data-parts-lane]");
  lane.querySelectorAll(".annotate-part").forEach((block) => block.remove());
  spans.forEach((span) => {
    const block = document.createElement("span");
    block.className = `annotate-part${span.index === selectedPart ? " is-selected" : ""}`;
    block.dataset.part = String(span.index);
    block.style.left = `${(span.outStart / length) * 100}%`;
    block.style.width = `${((span.outEnd - span.outStart) / length) * 100}%`;
    block.title = `${partName(span.index)}, ${formatTime(span.outEnd - span.outStart)}. Click to select, drag to move it, drag an edge to trim it.`;
    block.append(Object.assign(document.createElement("span"), { className: "annotate-part-label", textContent: spans.length > 1 ? `${span.index + 1} · ${clip.name} · ${formatTime(span.outEnd - span.outStart)}` : clip.name }));
    ["from", "to"].forEach((edge) => {
      const handle = Object.assign(document.createElement("span"), { className: `annotate-part-edge is-${edge}` });
      handle.dataset.partEdge = edge;
      block.append(handle);
    });
    lane.append(block);
  });
  $("[data-parts-count]").textContent = `(${spans.length})`;
  $("[data-parts-list]").replaceChildren(...spans.map((span) => {
    const entry = document.createElement("li");
    entry.className = span.index === selectedPart ? "is-selected" : "";
    const go = Object.assign(document.createElement("button"), { type: "button", className: "annotate-part-go",
      textContent: `${partName(span.index)} · ${formatTime(span.outEnd - span.outStart)}` });
    go.title = `Frames ${span.from + 1} to ${span.to} of the source clip`;
    go.setAttribute("aria-pressed", String(span.index === selectedPart));
    go.onclick = () => { selectPart(span.index); seekOutput(span.outStart); };
    entry.append(go);
    if (span.index === selectedPart) {
      // The selected part's actions, with words: Earlier and Later change its place in the clip.
      const actions = Object.assign(document.createElement("span"), { className: "annotate-part-actions" });
      actions.append(
        partAction("earlier", "Earlier", `Move ${partName(span.index)} earlier`, () => moveSelectedPart(span.index, span.index - 1), span.index === 0),
        partAction("later", "Later", `Move ${partName(span.index)} later`, () => moveSelectedPart(span.index, span.index + 1), span.index === spans.length - 1),
        partAction("copy", "Repeat", `Repeat ${partName(span.index)} after itself`, () => duplicateAt(span.index), spans.length >= MAX_PARTS),
        partAction("remove", "Remove", `Remove ${partName(span.index)} and close the gap`, () => removePart(span.index), spans.length < 2));
      entry.append(actions);
    }
    return entry;
  }));
  $("[data-parts-empty]").hidden = spans.length > 1;
}

{
  // Click a part to select it and put the playhead there. Drag it to move it; drag an edge to trim it.
  const lane = $("[data-parts-lane]");
  let drag = null;
  const timeAt = (event) => {
    const rect = lane.getBoundingClientRect();
    return Math.min(total(), Math.max(0, ((event.clientX - rect.left) / rect.width) * total()));
  };
  lane.addEventListener("pointerdown", (event) => {
    if (!clip || event.button !== 0) return;
    const block = event.target.closest("[data-part]");
    if (!block) { seekOutput(timeAt(event)); return; }
    const index = Number(block.dataset.part);
    const span = partSpans(doc.value, clip)[index];
    drag = { index, span, edge: event.target.closest("[data-part-edge]")?.dataset.partEdge || null, x: event.clientX, width: lane.getBoundingClientRect().width,
      length: total(), block, moved: false, target: index, next: null, click: timeAt(event) };
    lane.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  lane.addEventListener("pointermove", (event) => {
    if (!drag) return;
    const dx = event.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < 4) return;
    drag.moved = true;
    if (drag.edge) {
      const frames = Math.round(((dx / drag.width) * drag.length) * fps());
      const base = drag.edge === "to" ? drag.span.to : drag.span.from;
      drag.next = Math.min(drag.edge === "to" ? clip.frames : drag.span.to - 1, Math.max(drag.edge === "to" ? drag.span.from + 1 : 0, base + frames));
      const grew = drag.edge === "to" ? drag.next - drag.span.to : drag.span.from - drag.next;
      drag.block.style.width = `${(((drag.span.outEnd - drag.span.outStart) + grew / fps()) / drag.length) * 100}%`;
      drag.block.title = `${grew >= 0 ? "+" : ""}${grew} frames`;
    } else {
      const t = timeAt(event);
      const spans = partSpans(doc.value, clip);
      drag.target = (spans.find((span) => t >= span.outStart && t < span.outEnd) || spans[spans.length - 1]).index;
      drag.block.classList.add("is-dragging");
      lane.querySelectorAll(".annotate-part").forEach((block) => block.classList.toggle("is-drop", Number(block.dataset.part) === drag.target && drag.target !== drag.index));
    }
  });
  const finish = () => {
    const done = drag;
    drag = null;
    if (!done) return;
    if (!done.moved) { selectPart(done.index); seekOutput(done.click); return; }
    if (done.edge) {
      if (done.next === null || !editParts((value) => trimPart(value, clip, done.index, done.edge, done.next))) { renderParts(); return; }
      selectedPart = done.index;
      renderParts();
      trackStatus(`${partName(done.index)} trimmed: it is now ${formatTime(partSpans(doc.value, clip)[done.index].cutLength / fps())} long.`);
    } else if (done.target !== done.index) moveSelectedPart(done.index, done.target);
    else renderParts();
  };
  lane.addEventListener("pointerup", finish);
  lane.addEventListener("pointercancel", () => { drag = null; renderParts(); });
}

{
  // Click or drag on the lane to move the playhead; drag a freeze or insert to move it, or its right edge to resize it.
  const lane = $("[data-lane]");
  let drag = null;
  const timeAt = (event) => {
    const rect = lane.getBoundingClientRect();
    return ((event.clientX - rect.left) / rect.width) * total();
  };
  lane.addEventListener("pointerdown", (event) => {
    if (!clip) return;
    const removeButton = event.target.closest("[data-freeze-remove]");
    if (removeButton) { event.preventDefault(); removeFreeze(Number(removeButton.dataset.freezeRemove)); return; }
    const edge = event.target.closest("[data-edge]");
    const block = event.target.closest("[data-lane-freeze]");
    if (block && !edge) {
      const frame = Number(block.dataset.laneFreeze);
      selectFreeze(frame);
      seekOutput(freezeStart(frame, timing, doc.freezes));
      // Dragging it moves it: it lands on the footage frame under its left edge.
      const without = doc.freezes.filter((f) => f.atFrame !== frame);
      const startNow = freezeStart(frame, timing, doc.freezes);
      drag = { move: true, frame, without, x: event.clientX, grab: timeAt(event) - startNow, block, target: frame, moved: false };
      lane.setPointerCapture(event.pointerId);
      return;
    }
    if (edge) {
      const frame = Number(edge.dataset.edge);
      const freeze = doc.freezes.find((f) => f.atFrame === frame);
      drag = { frame, x: event.clientX, seconds: freeze.seconds, length: total(), width: lane.getBoundingClientRect().width, block: edge.parentElement };
    } else {
      drag = { seek: true };
      seekOutput(timeAt(event));
    }
    lane.setPointerCapture(event.pointerId);
  });
  lane.addEventListener("pointermove", (event) => {
    if (!drag) return;
    if (drag.seek) return seekOutput(timeAt(event));
    if (drag.move) {
      if (!drag.moved && Math.abs(event.clientX - drag.x) < 4) return;
      drag.moved = true;
      const wanted = outputToSource(Math.max(0, timeAt(event) - drag.grab), timing, drag.without).frame;
      const free = boardFrame({ freezes: drag.without }, timing, wanted);
      drag.target = free === undefined ? drag.frame : free;
      const length = total();
      drag.block.style.left = `${(freezeStart(drag.target, timing, drag.without) / length) * 100}%`;
      drag.block.title = `Starts at ${formatTime(freezeStart(drag.target, timing, drag.without))}`;
      return;
    }
    const start = freezeStart(drag.frame, timing, doc.freezes);
    const raw = drag.seconds + ((event.clientX - drag.x) / drag.width) * drag.length;
    const snapped = snapTime(start + raw, null, event);
    drag.next = Math.min(60, Math.max(0.04, snapped !== start + raw ? Math.round((snapped - start) * 100) / 100 : Math.round(raw * 10) / 10));
    drag.block.style.width = `${(drag.next / drag.length) * 100}%`;
    drag.block.title = `${drag.next} s`;
  });
  const finish = () => {
    if (drag?.move) {
      const { frame, target, moved } = drag;
      drag = null;
      if (moved && target !== frame) {
        doc.commitDocument((value) => moveInsert(value, timing, frame, target));
        selectedFreeze = target;
        renderFreezes();
        seekOutput(freezeStart(target, timing, doc.freezes));
        trackStatus(`Moved to ${formatTime(freezeStart(target, timing, doc.freezes))}. Undo puts it back.`);
      } else renderFreezes();
      return;
    }
    if (drag?.next) changeFreeze(drag.frame, drag.next);
    drag = null;
    showSnap(null);
  };
  lane.addEventListener("pointerup", finish);
  lane.addEventListener("pointercancel", () => { drag = null; renderFreezes(); });
}

// Drawings moved in time together, as one undo step: each keeps how long it shows.
function moveDrawings(ids, seconds) {
  const wanted = new Set(ids);
  const round = (value) => Math.round(value * 1000) / 1000;
  doc.commit((items) => items.map((item) => (wanted.has(item.id)
    ? { ...item, show: { ...item.show, from: round(clampTime(item.show.from + seconds)), to: round(clampTime(item.show.to + seconds)) } } : item)));
  if (wanted.size > 1) trackStatus(`${wanted.size} drawings moved together. Undo puts them back.`);
}

// Several drawings, one edge each: `key` is "from" (when they start showing) or "to" (when they stop).
// Every drawing's edge moves by the same time, held so none gets shorter than MIN_SHOW or leaves the clip.
const MIN_SHOW = 0.1;
const roundMs = (value) => Math.round(value * 1000) / 1000;
const timedIds = (ids) => ids.filter((id) => { const item = doc.find(id); return item && item.on === undefined; });
const edgeLimits = (ids, key) => {
  const shows = ids.map((id) => doc.find(id).show);
  return key === "to"
    ? { low: Math.max(...shows.map((s) => s.from + MIN_SHOW - s.to)), high: Math.min(...shows.map((s) => total() - s.to)) }
    : { low: Math.max(...shows.map((s) => -s.from)), high: Math.min(...shows.map((s) => s.to - MIN_SHOW - s.from)) };
};
function resizeDrawings(ids, key, seconds) {
  const wanted = new Set(timedIds(ids));
  if (!wanted.size || !Number.isFinite(seconds)) return;
  const { low, high } = edgeLimits([...wanted], key);
  const delta = Math.max(Math.min(low, high), Math.min(high, seconds));
  if (Math.abs(delta) < 0.0005) return;
  doc.commit((items) => items.map((item) => {
    if (!wanted.has(item.id)) return item;
    const show = { ...item.show, [key]: roundMs(item.show[key] + delta) };
    return keepGlide({ ...item, show }, item.show.from);
  }));
  trackStatus(`${wanted.size} drawings now ${delta > 0 ? "longer" : "shorter"} by ${Math.abs(delta).toFixed(2)} s at the ${key === "to" ? "end" : "start"}. Undo puts them back.`);
}
// The same length for every selected drawing, kept from where each one starts (held inside the clip).
function setDrawingLengths(ids, seconds) {
  const wanted = new Set(timedIds(ids));
  if (!wanted.size || !Number.isFinite(seconds)) return renderInspector();
  const length = Math.max(MIN_SHOW, seconds);
  doc.commit((items) => items.map((item) => (wanted.has(item.id)
    ? { ...item, show: { ...item.show, to: roundMs(Math.min(total(), Math.max(item.show.from + MIN_SHOW, item.show.from + length))) } } : item)));
  trackStatus(`${wanted.size} drawings now show for ${length.toFixed(2)} s each. Undo puts them back.`);
}

{
  const lane = $("[data-drawing-lane]");
  let drag = null;
  const timeAt = (event) => {
    const rect = lane.getBoundingClientRect();
    return Math.min(total(), Math.max(0, ((event.clientX - rect.left) / rect.width) * total()));
  };
  // Dragging across the lane draws a box that selects every bar it touches (Shift or Ctrl keeps what is selected);
  // a plain click seeks. Dragging a selected bar moves every selected drawing together in time.
  const MOVE_AFTER = 4; // pixels of travel before a press becomes a drag
  const marqueeBox = (drag, event) => {
    const rect = lane.getBoundingClientRect();
    const [x0, x1] = [Math.min(drag.x, event.clientX), Math.max(drag.x, event.clientX)];
    const [y0, y1] = [Math.min(drag.y, event.clientY), Math.max(drag.y, event.clientY)];
    return { x0, x1, y0, y1, rect };
  };
  const drawMarquee = (drag, event) => {
    const { x0, x1, y0, y1, rect } = marqueeBox(drag, event);
    drag.box ??= Object.assign(document.createElement("span"), { className: "annotate-lane-marquee" });
    if (!drag.box.isConnected) lane.append(drag.box);
    Object.assign(drag.box.style, { left: `${x0 - rect.left}px`, top: `${y0 - rect.top}px`, width: `${x1 - x0}px`, height: `${y1 - y0}px` });
  };
  const barsIn = (drag, event) => {
    const { x0, x1, y0, y1 } = marqueeBox(drag, event);
    return [...lane.querySelectorAll("[data-bar]")].filter((bar) => {
      const box = bar.getBoundingClientRect();
      return box.right >= x0 && box.left <= x1 && box.bottom >= y0 && box.top <= y1;
    }).map((bar) => bar.dataset.bar);
  };
  const finishLane = (event) => {
    const current = drag;
    drag = null;
    showSnap(null);
    if (!current) return;
    if (current.box) current.box.remove();
    if (current.marquee) {
      if (current.moved) selectMany([...new Set([...current.keep, ...barsIn(current, event)])]);
    } else if (current.edges) {
      if (current.moved && current.delta) resizeDrawings(current.ids, current.key, current.delta);
      else renderDrawingLane();
    } else if (current.group) {
      if (current.moved && current.shift) moveDrawings(current.ids, current.shift);
      else if (!current.moved && !current.added) selectDrawing(doc.find(current.group)); // a plain click on one of several: just that one
      else renderDrawingLane();
    } else if (current.next !== undefined && selectedId === current.item?.id) {
      const { key, item, next } = current;
      setTiming(key, key === "from" ? Math.min(next, item.show.to) : Math.max(next, item.show.from));
    }
  };
  lane.addEventListener("pointerdown", (event) => {
    if (!clip || event.button !== 0) return;
    const bar = event.target.closest("[data-bar]");
    const grip = event.target.closest("[data-grip]");
    if (grip && bar && selectedIds.length > 1 && selectedIds.includes(bar.dataset.bar)) {
      // An end of one of several selected drawings: every selected drawing's end moves with it.
      const ids = timedIds(selectedIds);
      drag = { edges: true, key: grip.dataset.grip, ids, x: event.clientX, y: event.clientY, start: timeAt(event), moved: false, delta: 0 };
    } else if (grip && bar) {
      drag = { key: grip.dataset.grip, bar, item: doc.find(bar.dataset.bar) };
    } else if (bar) {
      const item = doc.find(bar.dataset.bar);
      if (!item) return;
      if (addsToSelection(event)) { toggleSelected(item.id); return; }
      const chosen = selectedIds.length ? selectedIds : selectedId ? [selectedId] : [];
      const inGroup = chosen.length > 1 && chosen.includes(item.id);
      if (!inGroup) selectDrawing(item);
      const ids = inGroup ? chosen.slice() : [item.id];
      // Press on a bar: dragging moves its drawings in time (those on boards keep to their board).
      drag = { group: item.id, ids: ids.filter((id) => doc.find(id)?.on === undefined), x: event.clientX, y: event.clientY, start: timeAt(event), moved: false, added: !inGroup };
    } else {
      // Press on empty lane: seek now; moving on turns it into a selection box.
      const keep = addsToSelection(event) ? (selectedIds.length ? selectedIds.slice() : selectedId ? [selectedId] : []) : [];
      drag = { marquee: true, x: event.clientX, y: event.clientY, moved: false, keep };
      if (!addsToSelection(event)) { seekOutput(timeAt(event)); select(null); }
    }
    lane.setPointerCapture(event.pointerId);
  });
  lane.addEventListener("pointermove", (event) => {
    if (!drag) return;
    if (drag.marquee || drag.group || drag.edges) {
      if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < MOVE_AFTER) return;
      drag.moved = true;
    }
    if (drag.marquee) return drawMarquee(drag, event);
    if (drag.edges) {
      const { low, high } = edgeLimits(drag.ids, drag.key);
      drag.delta = Math.max(Math.min(low, high), Math.min(high, timeAt(event) - drag.start));
      lane.querySelectorAll("[data-bar]").forEach((bar) => {
        if (!drag.ids.includes(bar.dataset.bar)) return;
        const { from, to } = doc.find(bar.dataset.bar).show;
        const [a, b] = drag.key === "from" ? [from + drag.delta, to] : [from, to + drag.delta];
        bar.style.left = `${(a / total()) * 100}%`;
        bar.style.width = `${(Math.max(0, b - a) / total()) * 100}%`;
      });
      return;
    }
    if (drag.group) {
      const times = drag.ids.map((id) => doc.find(id)?.show).filter(Boolean);
      if (!times.length) return;
      // Everything moves by the same time, held inside the clip.
      const wanted = timeAt(event) - drag.start;
      drag.shift = Math.max(-Math.min(...times.map((show) => show.from)), Math.min(total() - Math.max(...times.map((show) => show.to)), wanted));
      lane.querySelectorAll("[data-bar]").forEach((bar) => {
        if (!drag.ids.includes(bar.dataset.bar)) return;
        bar.style.left = `${((doc.find(bar.dataset.bar).show.from + drag.shift) / total()) * 100}%`;
      });
      return;
    }
    drag.next = snapTime(timeAt(event), drag.item.id, event);
    const from = drag.key === "from" ? Math.min(drag.next, drag.item.show.to) : drag.item.show.from;
    const to = drag.key === "to" ? Math.max(drag.next, drag.item.show.from) : drag.item.show.to;
    drag.bar.style.left = `${(from / total()) * 100}%`;
    drag.bar.style.width = `${((to - from) / total()) * 100}%`;
    drag.bar.title = `${from.toFixed(2)}–${to.toFixed(2)} s`;
  });
  lane.addEventListener("pointerup", finishLane);
  lane.addEventListener("pointercancel", () => { drag?.box?.remove(); drag = null; renderDrawingLane(); });
}

// ---------------------------------------------------------------------------
// Board from this frame (M7). The analyst marks pitch points on the frame;
// the pitch lines are drawn back through the fit so a bad fit shows; then the
// player finder puts a token for each player on a board inserted at the frame.
// ---------------------------------------------------------------------------
const SVG = "http://www.w3.org/2000/svg";
const calibPanel = $("[data-calibrate]");
// The clip's own pitch (P1): marks kept on one frame, so drawings can lie flat on the grass.
let pitchLines = false;
const clipTrack = () => (clip ? clipPitchTrack(doc.value, aspect()) : null);
const pitchHere = () => clipTrack()?.at(frameNow()) || null; // {calibration, state} on the frame on screen
const CAMERA_FRAMES = 4500; // the engine follows the camera for up to 3 minutes at a time
let cameraJob = null; // {id, progress} while the camera is being followed
// A flat drawing is kept for the frame it was placed on (`at`). Edited on another frame, it is kept
// as it is on screen now, for this frame: what the analyst sees is what is saved.
const rebased = (original) => {
  if (!original || !isFlat(original) || !pitchHere()) return original;
  const rest = flatPlaced(original); // keeps links to players as links
  if (rest.offPitch) return original;
  // Text carried to a zoomed frame is drawn bigger there; laid down again on this frame it keeps that size.
  const size = rebasedTextSize(rest, pitchHere().calibration);
  return { ...original, points: rest.points, ...(rest.geometry ? { geometry: rest.geometry } : {}),
    ...(size ? { style: { ...original.style, size } } : {}), at: frameNow() };
};
// Offside lines and measures are read from the pitch: say what is missing rather than draw nothing.
const pitchToolBlocked = () => {
  const why = boardNow() ? "Offside lines and measurements go on the video, not on a board."
    : !pitchKeys(doc.value).length ? 'Mark the pitch first (under "Add at this frame"): offside lines and distances are read from it.'
      : !pitchHere() ? "This frame has no pitch (after a cut). Mark the pitch here, or move to a frame that has it." : "";
  if (why) trackStatus(why, true);
  return Boolean(why);
};
const calibPair = (id) => (calib && id ? calib.pairs.find((pair) => pair.id === id) || null : null);
const calibFit = () => (calib ? calibrate(calib.pairs, aspect()) : null);
const round5 = (value) => Math.round(value * 1e5) / 1e5;

function buildPitch() {
  const svg = $("[data-calib-pitch]");
  if (svg.childElementCount) return;
  const make = (name, attributes) => {
    const element = document.createElementNS(SVG, name);
    Object.entries(attributes).forEach(([key, value]) => element.setAttribute(key, String(value)));
    return element;
  };
  svg.append(make("rect", { x: -56, y: -37.5, width: 112, height: 75, rx: 1.5, class: "annotate-pitch-ground" }));
  LINES.forEach((line) => svg.append(make("polyline", { points: line.map(([x, y]) => `${x},${y}`).join(" "), class: "annotate-pitch-line" })));
  LANDMARKS.forEach((mark) => {
    const group = make("g", { class: "annotate-pitch-mark", tabindex: 0, role: "button", "aria-label": mark.name, "data-mark": mark.id });
    const title = make("title", {});
    title.textContent = mark.name;
    group.append(title, make("circle", { cx: mark.at[0], cy: mark.at[1], r: 2.8, class: "annotate-pitch-hit" }),
      make("circle", { cx: mark.at[0], cy: mark.at[1], r: 1.2, class: "annotate-pitch-dot" }));
    group.addEventListener("click", () => pickMark(mark.id));
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pickMark(mark.id); }
    });
    svg.append(group);
  });
}

function openCalibration(mode = "board") {
  if (!clip || calib || exporting) return;
  if (boardNow()) { trackStatus(mode === "pitch" ? "Go to a frame of the clip to mark the pitch on it." : "Go to a frame of the clip to make a board from it.", true); return; }
  finishText();
  zoneDraft = null;
  pause();
  select(null);
  // The clip's pitch marks come back when it is reopened on their frame, for either mode.
  const saved = keyAt(doc.value, frameNow());
  const pairs = saved ? saved.pairs.map((pair) => ({ id: pair.id, at: [...pair.at] })) : [];
  calib = { mode, frame: frameNow(), cut: cutFrameNow(), pairs, pick: null, selected: null, drag: null, job: null, model: null, message: null };
  buildPitch();
  const board = mode === "board";
  $("[data-calib-title]").textContent = board ? "Board from frame" : isPicture() ? "Mark the pitch on the picture" : "Mark the pitch on frame";
  $("[data-calib-find]").hidden = $("[data-calib-empty]").hidden = $("[data-calib-board-note]").hidden = !board;
  $("[data-calib-save]").hidden = board;
  $("[data-calib-forget]").hidden = board || !saved;
  // Boards before this frame with tokens: their players can glide to where they are here (M8).
  const earlier = sortedFreezes().filter((f) => f.background?.kind === "board" && f.atFrame < calib.cut
    && doc.items.some((item) => item.on === f.atFrame && item.kind === "token"));
  const target = $("[data-calib-target]");
  target.replaceChildren(new Option("A new board", ""), ...earlier.reverse().map((f) => new Option(`Players of board ${f.atFrame + 1} move here`, String(f.atFrame))));
  target.value = "";
  $("[data-calib-target-row]").hidden = !earlier.length || !board;
  calibPanel.hidden = false;
  document.querySelectorAll("[data-calib-hide]").forEach((element) => { element.hidden = true; });
  $(board ? "[data-board]" : "[data-pitch]").setAttribute("aria-expanded", "true");
  renderCalibration();
  calibPanel.querySelector("[data-mark]")?.focus({ preventScroll: true });
}

function closeCalibration() {
  if (!calib) return;
  if (calib.job) projectRequest(`/api/editor-jobs/${calib.job.id}/cancel`, {}).catch(() => {});
  calib = null;
  pointer = null;
  calibPanel.hidden = true;
  document.querySelectorAll("[data-calib-hide]").forEach((element) => { element.hidden = false; });
  $("[data-board]").setAttribute("aria-expanded", "false");
  $("[data-pitch]").setAttribute("aria-expanded", "false");
  scheduleRender();
  showTime();
}

/** Keep the marks as the pitch on this frame: a new marked frame, or new marks for this one (P2). */
function savePitch() {
  if (!calib || calib.mode !== "pitch" || !calibFit()) return;
  const frame = calib.frame;
  const pairs = calib.pairs.map((pair) => ({ id: pair.id, at: pair.at }));
  const first = !pitchKeys(doc.value).length;
  doc.commitDocument((value) => withKey(value, frame, pairs));
  closeCalibration();
  pitchLines = true;
  renderPitchSaved();
  trackStatus(first
    ? `Pitch marked on frame ${frame + 1}. Drawings can now lie flat on it: tick "Flat on the pitch" in a drawing's settings (rings, arrows, lines, strokes, zones, shapes and text). Follow the camera to keep them on the grass as it moves.`
    : `Pitch marked on frame ${frame + 1} too: the pitch is taken from the nearest marked frames either side.`);
}

function forgetPitch() {
  if (!calib || !keyAt(doc.value, calib.frame)) return;
  const frame = calib.frame;
  doc.commitDocument((value) => withoutKey(value, frame));
  closeCalibration();
  renderPitchSaved();
  trackStatus(pitchKeys(doc.value).length
    ? `The pitch marks on frame ${frame + 1} are removed. Undo brings them back.`
    : "The clip's pitch is removed; flat drawings are drawn as usual again. Undo brings it back.");
}

function renderPitchSaved() {
  const keys = clip ? pitchKeys(doc.value) : [];
  $("[data-pitch-saved]").hidden = !keys.length;
  if (!keys.length) return;
  const track = clipTrack();
  $("[data-pitch-lines]").setAttribute("aria-pressed", String(pitchLines));
  $("[data-pitch-go]").textContent = keys.length === 1 ? `Go to frame ${keys[0].frame + 1}` : "Next marked frame";
  $("[data-pitch-follow]").textContent = track?.followed ? "Follow again" : "Follow the camera";
  $("[data-pitch-follow]").disabled = Boolean(cameraJob || exporting);
  $("[data-pitch-progress]").hidden = !cameraJob;
  if (cameraJob) $("[data-pitch-progress] progress").value = cameraJob.progress;
  const marked = `Marked on ${keys.length} frame${keys.length === 1 ? "" : "s"}.`;
  let state = isPicture() ? "Pitch marked. Offside lines, distances and flat drawings now lie on the grass; Pitch lines shows the fit."
    : `${marked} Follow the camera so flat drawings and pitch lines stay on the grass as it moves.`;
  let todo = 0;
  if (cameraJob) state = `${marked} Following the camera...`;
  else if (track?.followed) {
    const checks = track.runs("check").length;
    const none = track.runs("none").length;
    todo = checks + none;
    const parts = [`${marked} Camera followed.`];
    if (checks) parts.push(`${checks} stretch${checks === 1 ? " was" : "es were"} hard to follow: check the pitch lines there.`);
    if (none) parts.push(`${none} stretch${none === 1 ? " has" : "es have"} no pitch (after a cut, or where the camera was lost): mark the pitch there.`);
    if (!todo) parts.push("Turn on Pitch lines and play to check it.");
    state = parts.join(" ");
  }
  $("[data-pitch-state]").textContent = state;
  $("[data-pitch-next]").hidden = !todo || Boolean(cameraJob);
}

/** Show recorded frame `frame` (pausing), or say it was cut out. */
function goToSourceFrame(frame, what) {
  const place = sourceToCut(frame, doc.value.parts, clip.frames)[0];
  if (place === undefined) { trackStatus(`Frame ${frame + 1}, ${what}, is cut out of the clip now.`, true); return false; }
  pause();
  seekOutput(playStart(place, timing, doc.freezes));
  return true;
}

/** The next marked frame after the one on screen (round to the first). */
function goToPitchFrame() {
  const keys = pitchKeys(doc.value).map((key) => key.frame);
  if (!keys.length) return;
  const next = keys.find((frame) => frame > frameNow()) ?? keys[0];
  goToSourceFrame(next, "where the pitch is marked");
}

/** The next stretch to check, or without a pitch, after the frame on screen (round to the first). */
function goToPitchCheck() {
  const track = clipTrack();
  if (!track) return;
  const runs = [...track.runs("check"), ...track.runs("none")].sort((a, b) => a[0] - b[0]);
  if (!runs.length) return;
  const [first, last] = runs.find(([start]) => start > frameNow()) || runs[0];
  if (!goToSourceFrame(first, "the start of the stretch to check")) return;
  pitchLines = true;
  renderPitchSaved();
  trackStatus(track.at(first)
    ? `Frames ${first + 1} to ${last + 1} were hard to follow. If the pitch lines are off, mark the pitch on one of these frames.`
    : `Frames ${first + 1} to ${last + 1} have no pitch. Mark the pitch on one of them to carry on.`, true);
}

/** Follow the camera through the clip in the background (P2), then keep its path with the pitch. */
async function followCamera() {
  const keys = pitchKeys(doc.value).map((key) => key.frame);
  if (!clip || cameraJob || exporting || !keys.length) return;
  const span = Math.min(clip.frames, CAMERA_FRAMES);
  const start = Math.max(0, Math.min(clip.frames - span, keys[0] - Math.floor(span / 2)));
  const end = start + span - 1;
  try {
    const { job } = await projectRequest(`${editorPath()}/camera`, { from_frame: start, to_frame: end });
    cameraJob = { id: job.id, progress: 0 };
    renderPitchSaved();
    for (;;) {
      await sleep(250);
      if (cameraJob?.id !== job.id) return; // cancelled
      const { job: now } = await projectRequest(`/api/editor-jobs/${job.id}`);
      if (now.status === "running") { cameraJob.progress = now.progress || 0; renderPitchSaved(); continue; }
      cameraJob = null;
      if (now.status === "done") {
        doc.commitDocument((value) => (value.pitch ? withCamera(value, now.result) : value));
        pitchLines = true;
        trackStatus(span < clip.frames
          ? `Camera followed from frame ${start + 1} to ${end + 1} (3 minutes at a time, round the first marked frame).`
          : "Camera followed through the clip. Flat drawings now keep their place on the grass.");
      } else if (now.status === "failed") trackStatus(`Following the camera failed: ${now.error}`, true);
      else trackStatus("Following the camera was cancelled.");
      renderPitchSaved();
      scheduleRender();
      return;
    }
  } catch (error) {
    cameraJob = null;
    renderPitchSaved();
    trackStatus(`Could not follow the camera: ${error.message}`, true);
  }
}

function stopCamera() {
  if (!cameraJob) return;
  const { id } = cameraJob;
  cameraJob = null;
  projectRequest(`/api/editor-jobs/${id}/cancel`, {}).catch(() => {});
  renderPitchSaved();
  trackStatus("Following the camera was cancelled.");
}

function pickMark(id) {
  if (!calib || calib.job) return;
  calib.pick = calib.pick === id ? null : id;
  calib.selected = calibPair(id) ? id : null;
  calib.message = null;
  renderCalibration();
}

function removeCalibrationPoint() {
  if (!calib || !calib.selected) return;
  calib.pairs = calib.pairs.filter((pair) => pair.id !== calib.selected);
  if (calib.pick === calib.selected) calib.pick = null;
  calib.selected = null;
  renderCalibration();
}

function calibrationDown(event, at) {
  if (calib.job) return;
  const [x, y] = toPixels(at);
  const near = calib.pairs.find((pair) => {
    const [px, py] = toPixels(pair.at);
    return Math.hypot(px - x, py - y) <= handleRadius() * 1.8;
  });
  calib.message = null;
  if (near && near.id !== calib.pick) {
    calib.drag = near.id; // drag a placed mark to fine-tune it
    calib.selected = near.id;
  } else if (calib.pick) {
    const point = [round5(Math.min(1, Math.max(0, at[0]))), round5(Math.min(1, Math.max(0, at[1])))];
    calib.pairs = [...calib.pairs.filter((pair) => pair.id !== calib.pick), { id: calib.pick, at: point }];
    calib.selected = calib.drag = calib.pick;
    calib.pick = null;
  } else {
    calib.selected = null;
    calib.message = "Pick a mark on the pitch first, then click the same spot on the video.";
    return renderCalibration();
  }
  canvas.setPointerCapture(event.pointerId);
  renderCalibration();
}

function calibrationMove(at) {
  const pair = calibPair(calib.drag);
  if (pair) pair.at = [round5(Math.min(1, Math.max(0, at[0]))), round5(Math.min(1, Math.max(0, at[1])))];
  scheduleRender();
}

function renderCalibration() {
  if (!calib) return;
  $("[data-calib-frame]").textContent = isPicture() ? "" : String(calib.frame + 1); // a picture has one frame
  document.querySelectorAll("[data-mark]").forEach((group) => {
    const id = group.dataset.mark;
    group.classList.toggle("is-placed", Boolean(calibPair(id)));
    group.classList.toggle("is-picked", calib.pick === id);
    group.classList.toggle("is-selected", calib.selected === id && calib.pick !== id);
    group.setAttribute("aria-pressed", String(calib.pick === id));
  });
  const count = calib.pairs.length;
  const fit = calibFit();
  $("[data-calib-help]").textContent = calib.pick
    ? `Now click "${landmark(calib.pick).name}" on the video. Hold and drag to place it exactly; the loupe shows the detail.`
    : "Pick a mark on the pitch, then click the same spot on the video. Use at least 4 marks spread across the frame; 6 or more is better.";
  let state;
  let problem = false;
  if (calib.job) state = calib.job.text;
  else if (calib.message) [state, problem] = [calib.message, /fail|stopp|could not|not fit|first/i.test(calib.message)];
  else if (count < 4) state = `${count} of 4 marks placed.`;
  else if (!fit) [state, problem] = ["These marks do not pin the pitch down: several lie on one line. Add marks away from that line, spread across the frame.", true];
  else if (count === 4) state = "4 marks always fit exactly, so check the green lines on the video. More marks across the frame give a better fit.";
  else if (fit.worst < 1.5) state = `Good fit: the marks agree within ${fit.worst.toFixed(1)} m. Check the green lines on the video.`;
  else if (fit.worst < 4) [state, problem] = [`Rough fit: one mark is ${fit.worst.toFixed(1)} m out. Move marks that sit off their lines.`, true];
  else [state, problem] = [`Poor fit: one mark is ${Math.round(fit.worst)} m out and may be on the wrong mark.`, true];
  if (isPicture()) {
    state = state.replace(/\bthe video\b/g, "the picture").replace(/\bthe frame\b/g, "the picture");
    $("[data-calib-help]").textContent = $("[data-calib-help]").textContent.replace(/\bthe video\b/g, "the picture").replace(/\bthe frame\b/g, "the picture");
  }
  const line = $("[data-calib-state]");
  line.textContent = state;
  line.classList.toggle("is-problem", problem);
  const busy = Boolean(calib.job);
  const moving = $("[data-calib-target]").value !== "";
  $("[data-calib-find]").disabled = !fit || busy;
  $("[data-calib-find]").textContent = moving ? "Find players and move" : "Find players";
  $("[data-calib-empty]").disabled = busy || moving;
  $("[data-calib-remove]").disabled = !calibPair(calib.selected) || busy;
  $("[data-calib-save]").disabled = !fit || busy;
  const others = pitchKeys(doc.value).filter((key) => key.frame !== calib.frame).length;
  if (calib.mode === "pitch" && others && !keyAt(doc.value, calib.frame) && !problem && count >= 4) {
    line.textContent = `${state} Saving adds this frame to the ${others} marked already.`;
  }
  $("[data-calib-progress]").hidden = !busy;
  if (busy) $("[data-calib-progress] progress").value = calib.job.progress;
  $("[data-calib-stop]").disabled = Boolean(calib.job?.stopping);
  const install = $("[data-calib-install]");
  install.hidden = !calib.model || busy;
  if (calib.model) {
    const megabytes = (calib.model.bytes / 1e6).toFixed(1);
    $("[data-calib-install-text]").textContent = `Finding players needs a one-time ${megabytes} MB download: ${calib.model.label}, from the official YOLOX release. It is checked against its known fingerprint, kept with VizorPlay's data and run only on this computer.`;
    $("[data-calib-download]").textContent = `Download ${megabytes} MB`;
  }
  scheduleRender();
}

// The pitch lines through the fit, the placed marks, and a loupe while placing.
function drawCalibration() {
  const fit = calibFit();
  if (fit) drawPitchLines(fit);
  calib.pairs.forEach((pair) => drawMark(pair.at, pair.id === calib.selected));
  const focus = calibPair(calib.drag)?.at || (calib.pick && pointer) || null;
  if (focus) drawLoupe(focus);
}

function drawPitchLines(fit, doubtful = false) {
  const ratio = pixelRatio();
  {
    ctx.save(); // the fitted pitch markings, in the calibration's green (amber where the camera was hard to follow)
    ctx.strokeStyle = doubtful ? "rgba(232, 163, 23, 0.95)" : "rgba(200, 241, 53, 0.9)";
    ctx.lineWidth = 1.5 * ratio;
    ctx.lineJoin = "round";
    projectedLines(fit).forEach((line) => {
      ctx.beginPath();
      let open = false;
      line.forEach((point) => {
        // Points behind the camera or far off screen break the line.
        if (!point || !(Math.abs(point[0] - 0.5) < 3 && Math.abs(point[1] - 0.5) < 3)) { open = false; return; }
        const [x, y] = toPixels(point);
        if (open) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        open = true;
      });
      ctx.stroke();
    });
    ctx.restore();
  }
}

function drawMark(point, strong) {
  const [x, y] = toPixels(point);
  const r = handleRadius();
  ctx.save();
  ctx.lineWidth = 3;
  ctx.strokeStyle = "rgba(23, 24, 23, 0.85)";
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = strong ? "#c8f135" : "#ffffff";
  ctx.stroke();
  ctx.fillStyle = strong ? "#c8f135" : "#ffffff";
  ctx.fillRect(x - 1, y - 1, 2, 2);
  ctx.restore();
}

function drawLoupe(point) {
  const source = frameSource();
  const [fw, fh] = frameSize();
  if (!fw) return;
  const ratio = pixelRatio();
  const radius = 58 * ratio;
  const zoom = 3;
  const [x, y] = toPixels(point);
  // Beside the pointer, away from the edges, so it never hides the spot being placed.
  const cx = x + (x > canvas.width - radius * 3 ? -1 : 1) * radius * 1.7;
  const cy = y + (y < radius * 2.2 ? 1 : -1) * radius * 1.7;
  const sw = ((2 * radius) / zoom) * (fw / canvas.width);
  const sh = ((2 * radius) / zoom) * (fh / canvas.height);
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#0d0e0c";
  ctx.fill();
  ctx.clip();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(source, point[0] * fw - sw / 2, point[1] * fh - sh / 2, sw, sh, cx - radius, cy - radius, radius * 2, radius * 2);
  ctx.strokeStyle = "#c8f135";
  ctx.lineWidth = ratio;
  ctx.beginPath();
  ctx.moveTo(cx - radius, cy); ctx.lineTo(cx - 4 * ratio, cy);
  ctx.moveTo(cx + 4 * ratio, cy); ctx.lineTo(cx + radius, cy);
  ctx.moveTo(cx, cy - radius); ctx.lineTo(cx, cy - 4 * ratio);
  ctx.moveTo(cx, cy + 4 * ratio); ctx.lineTo(cx, cy + radius);
  ctx.stroke();
  ctx.restore();
  ctx.save();
  ctx.lineWidth = 2 * ratio;
  ctx.strokeStyle = "#ffffff";
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

// A job of the player finder (download or search), shown in the panel with its progress.
async function runCalibrationJob(job, text) {
  const mine = calib;
  mine.job = { id: job.id, progress: 0, text: `${text}...` };
  renderCalibration();
  for (;;) {
    await sleep(250);
    if (calib !== mine || mine.job?.id !== job.id) return null; // closed
    const { job: now } = await projectRequest(`/api/editor-jobs/${job.id}`);
    if (calib !== mine) return null;
    if (now.status === "running") {
      mine.job.progress = now.progress || 0;
      if (!mine.job.stopping) mine.job.text = `${text}: ${Math.round(mine.job.progress * 100)}%`;
      renderCalibration();
      continue;
    }
    mine.job = null;
    if (now.status === "done") return now.result;
    mine.message = now.status === "cancelled" ? `${text} cancelled.` : `${text} failed: ${now.error}`;
    renderCalibration();
    return null;
  }
}

function stopCalibrationJob() {
  if (!calib?.job) return;
  calib.job.stopping = true;
  calib.job.text = "Cancelling...";
  renderCalibration();
  projectRequest(`/api/editor-jobs/${calib.job.id}/cancel`, {}).catch(() => {});
}

async function findPlayers() {
  if (!calib || calib.job || !calibFit()) return;
  const mine = calib;
  mine.message = null;
  mine.model = null;
  try {
    // Ask first, so a missing model is an offer to download rather than a failed request.
    const { players: model } = await projectRequest("/api/editor-models");
    if (calib !== mine) return;
    if (!model.installed) { mine.model = model; return renderCalibration(); }
    const response = await fetch(`${editorPath()}/players`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ frame: mine.frame }),
    });
    const payload = await response.json().catch(() => ({}));
    if (calib !== mine) return;
    if (response.status === 409 && payload.model) { mine.model = payload.model; return renderCalibration(); }
    if (!response.ok) throw new Error(payload.error || `request failed (${response.status})`);
    const result = await runCalibrationJob(payload.job, "Finding players");
    if (result && calib === mine) makeBoard(result);
  } catch (error) {
    if (calib !== mine) return;
    mine.job = null;
    mine.message = `Could not find players: ${error.message}`;
    renderCalibration();
  }
}

async function downloadModel() {
  if (!calib || calib.job) return;
  const mine = calib;
  mine.model = null;
  mine.message = null;
  try {
    const { job } = await projectRequest("/api/editor-models/players", {});
    if (job && !(await runCalibrationJob(job, "Downloading the player finder"))) return;
    if (calib === mine) await findPlayers();
  } catch (error) {
    if (calib !== mine) return;
    mine.job = null;
    mine.message = `The download failed: ${error.message}`;
    renderCalibration();
  }
}

// Insert the board (one undo step): tokens for the players found, or empty.
// Two team colours are the same teams when each is nearer its partner than to the other one.
const colourGap = (a, b) => {
  const [x, y] = [a, b].map((hex) => { const n = parseInt(String(hex).slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; });
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
};

// The players found here are where the tokens of an earlier board glide to.
function moveBoardHere(target, result) {
  const colours = teamColours(target);
  // The finder lists the bigger team first in each frame, so the order can flip between frames.
  const swap = colourGap(colours.home, result.teams[1]) + colourGap(colours.away, result.teams[0])
    < colourGap(colours.home, result.teams[0]) + colourGap(colours.away, result.teams[1]);
  const players = playersOnPitch(result.players.map((player) => ({ ...player, team: swap && player.team < 2 ? 1 - player.team : player.team })), calibFit());
  let report;
  doc.commitDocument((value) => {
    report = moveBoard(value, timing, target, players, aspect(), colours);
    return report.value;
  });
  const from = calib.frame;
  closeCalibration();
  setTool("select");
  seekOutput(freezeStart(target, timing, doc.freezes));
  const parts = [`${report.matched} player${report.matched === 1 ? "" : "s"} glide to where they are on frame ${from + 1}`];
  if (report.added) parts.push(`${report.added} new appear${report.added === 1 ? "s" : ""}`);
  if (report.kept) parts.push(`${report.kept} not found there stay${report.kept === 1 ? "s" : ""} put`);
  trackStatus(`${parts.join("; ")}. The board is now 3 s longer; press Play to watch. Drag a token to correct it.`);
}

function makeBoard(result) {
  const target = $("[data-calib-target]").value;
  if (result && target !== "") return moveBoardHere(Number(target), result);
  const frame = boardFrame(doc.value, timing, calib.cut);
  if (frame === null) {
    calib.message = "There is no free frame after this one for a board.";
    return renderCalibration();
  }
  const background = { kind: "board", view: "full", theme: "grass", fromFrame: calib.frame };
  let tokens = () => [];
  let summary = "Empty board added. Place players with the Token tool (K).";
  if (result) {
    const colours = { ...DEFAULT_TEAM_COLOURS, home: result.teams[0], away: result.teams[1] };
    const found = tokensFromPlayers(result.players, calibFit(), aspect(), colours);
    Object.assign(background, { view: found.view, home: colours.home, away: colours.away });
    tokens = found.tokens;
    summary = found.placed
      ? `Board added with ${found.placed} player${found.placed === 1 ? "" : "s"}${found.skipped ? ` (${found.skipped} found off the pitch left out)` : ""}. Players hidden or cut off by the camera are missing. Click a token to fix its team or add the shirt number.`
      : "No players were found on the pitch in this frame, so the board is empty. Place players with the Token tool (K).";
  }
  doc.commitDocument((value) => addBoard(value, timing, frame, BOARD_SECONDS, background, tokens));
  closeCalibration();
  setTool("select");
  seekOutput(freezeStart(frame, timing, doc.freezes));
  trackStatus(summary);
}

// ---------------------------------------------------------------------------
// Picture inserts (section I): a picture from the project's library shown for a few seconds
// ---------------------------------------------------------------------------
const pictureOf = { get: (id) => pictureImages.get(id)?.image };
const pictureLoad = (picture) => {
  if (!pictureImages.has(picture.id)) {
    const image = new Image();
    const entry = { image, ready: null };
    entry.ready = new Promise((resolve) => {
      image.onload = () => { resolve(true); scheduleRender(); };
      image.onerror = () => resolve(false);
    });
    image.src = picture.url;
    pictureImages.set(picture.id, entry);
  }
  return pictureImages.get(picture.id).ready;
};
// Wait for the pictures an export or screenshot draws; one that cannot be loaded stops it with a plain message.
const picturesReady = async (ids) => {
  const loaded = await Promise.all([...new Set(ids)].map((id) => {
    const picture = pictureList.find((item) => item.id === id);
    return picture ? pictureLoad(picture) : false;
  }));
  if (loaded.includes(false)) throw new Error("A picture in this clip could not be loaded. Remove its insert or add the picture again.");
};
const setPictures = (list) => {
  pictureList = list;
  list.forEach(pictureLoad);
  renderPictureLibrary();
  if (doc) { renderFreezes(); scheduleRender(); }
};
const picturePath = (tail = "") => `/api/projects/${encodeURIComponent(projectId)}/pictures${tail}`;
const pictureStatus = (text, bad = false) => {
  const line = $("[data-picture-status]");
  line.textContent = text;
  line.classList.toggle("is-error", bad);
};

function renderPictureLibrary() {
  const grid = $("[data-picture-list]");
  grid.replaceChildren(...pictureList.map((picture) => {
    const card = document.createElement("li");
    const insert = Object.assign(document.createElement("button"), { type: "button", title: `Insert ${picture.name} at the playhead` });
    const thumb = Object.assign(document.createElement("img"), { src: picture.url, alt: "", loading: "lazy" });
    insert.append(thumb, Object.assign(document.createElement("span"), { textContent: picture.name }));
    insert.onclick = () => insertPicture(picture);
    const remove = Object.assign(document.createElement("button"), { type: "button", className: "annotate-remove", title: `Delete ${picture.name} from the project`,
      innerHTML: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>' });
    remove.setAttribute("aria-label", `Delete ${picture.name} from the project`);
    remove.onclick = () => deletePicture(picture);
    card.append(insert, remove);
    return card;
  }));
  $("[data-picture-empty]").hidden = pictureList.length > 0;
}

async function uploadPicture(file) {
  if (!file) return;
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { pictureStatus("Choose a PNG, JPEG or WebP picture.", true); return; }
  if (file.size > 20_000_000) { pictureStatus("A picture must be under 20 MB.", true); return; }
  pictureStatus("Adding the picture...");
  try {
    const response = await fetch(picturePath(), { method: "POST", body: file,
      headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name) } });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
    setPictures(payload.pictures);
    await pictureLoad(payload.picture);
    pictureStatus(`${payload.picture.name} added. Click it to insert it at the playhead.`);
  } catch (error) {
    pictureStatus(error.message, true);
  }
}

async function deletePicture(picture) {
  try {
    const { pictures } = await projectRequest(picturePath("/delete"), { id: picture.id });
    pictureImages.delete(picture.id);
    setPictures(pictures);
    pictureStatus(`${picture.name} deleted from the project.`);
  } catch (error) {
    pictureStatus(error.message, true); // refused while an insert shows it
  }
}

function insertPicture(picture) {
  if (!doc || !clip) return;
  const frame = boardFrame(doc.value, timing, cutFrameNow());
  if (frame === null) { pictureStatus("There is no free frame after this one for an insert.", true); return; }
  doc.commitDocument((value) => addBoard(value, timing, frame, BOARD_SECONDS, pictureInsert(picture.id)));
  setTool("select");
  seekOutput(freezeStart(frame, timing, doc.freezes));
  closePicturePanel();
  trackStatus(`${picture.name} inserted for ${BOARD_SECONDS} s. Draw on it; change how it fits in the Freezes list.`);
}

function openPicturePanel() {
  $("[data-picture-panel]").hidden = false;
  $("[data-picture]").setAttribute("aria-expanded", "true");
  pictureStatus("");
}
function closePicturePanel() {
  $("[data-picture-panel]").hidden = true;
  $("[data-picture]").setAttribute("aria-expanded", "false");
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------
const openText = (point, item = null) => {
  const style = item ? styleOf(item) : toolStyle.text;
  textEdit = { id: item?.id || null, point };
  const rect = stage.getBoundingClientRect();
  const scale = rect.height / 1080;
  Object.assign(textInput.style, {
    left: `${point[0] * 100}%`, top: `${point[1] * 100}%`,
    font: textFont({ kind: "text", style }, scale),
    color: style.color, background: style.background || "rgba(23, 24, 23, 0.35)",
  });
  textInput.value = item?.text || "";
  textInput.hidden = false;
  textInput.focus();
  scheduleRender();
};

function finishText(cancel = false) {
  if (!textEdit) return;
  const { id, point } = textEdit;
  textEdit = null;
  const text = textInput.value.replace(/\s+$/, "").slice(0, 300);
  textInput.hidden = true;
  textInput.value = "";
  if (cancel) return scheduleRender();
  const existing = id ? doc.find(id) : null;
  if (existing) {
    if (!text.trim()) doc.remove(id);
    else doc.replace({ ...existing, text });
  } else if (text.trim()) {
    const link = linkToPlayerAt(point);
    const item = placeNew(newItem("text", [link || point], { from: currentTime(), to: total(), style: toolStyle.text, text }));
    doc.add(item);
    select(item.id);
    if (link) trackStatus(`The text follows ${playerName(trackById(link.track))}. Drag it to change where it sits beside them.`);
  }
  canvas.focus();
}

textInput.addEventListener("keydown", (event) => {
  event.stopPropagation();
  if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); finishText(); }
  if (event.key === "Escape") { event.preventDefault(); finishText(true); }
});
textInput.addEventListener("input", () => { textInput.style.width = "auto"; textInput.style.width = `${textInput.scrollWidth + 4}px`; });
textInput.addEventListener("blur", () => finishText());

// ---------------------------------------------------------------------------
// Pointer gestures
// ---------------------------------------------------------------------------
const aspect = () => clip.width / clip.height;
// The followed player's box the selected drawing is linked to (when exactly one), if it is on this frame.
const selectedTrackBox = () => {
  const item = doc.find(selectedId);
  const ids = item && !boardNow() ? [...linkedTracks(item)] : [];
  const track = ids.length === 1 ? trackById(ids[0]) : null;
  const at = track && boxAt(track, frameNow());
  return at ? { trackId: track.id, box: at.box } : null;
};
// The nearest corner of that box within reach of `at`: {trackId, box, corner, distance} (pixels).
const nearBoxCorner = (at) => {
  const found = selectedTrackBox();
  if (!found) return null;
  const [x, y] = toPixels(at);
  const near = boxCorners(found.box).map(([cx, cy, corner]) => {
    const [px, py] = toPixels([cx, cy]);
    return { ...found, corner, distance: Math.hypot(px - x, py - y) };
  }).filter((entry) => entry.distance <= handleRadius() * 1.6);
  return near.sort((a, b) => a.distance - b.distance)[0] || null;
};

const nearHandle = (item, at) => {
  const [x, y] = toPixels(at);
  return handlesFor(item, aspect()).find(({ point }) => {
    const [hx, hy] = toPixels(point);
    return Math.hypot(hx - x, hy - y) <= handleRadius() * 1.6;
  });
};

// Two corners count as one when they are the same player, or a few pixels apart (a double-click's second click).
const sameCorner = (a, b) => {
  if (isLinked(a) && isLinked(b)) return a.track === b.track;
  const [ax, ay] = toPixels(resolvePoint(a, tracks(), frameNow()));
  const [bx, by] = toPixels(resolvePoint(b, tracks(), frameNow()));
  return Math.hypot(ax - bx, ay - by) <= handleRadius();
};
// The corners without repeats: one next to its neighbour, or a last corner back on the first.
const zoneCorners = (points) => {
  const kept = [];
  points.forEach((point) => { if (!kept.length || !sameCorner(kept[kept.length - 1], point)) kept.push(point); });
  while (kept.length > 1 && sameCorner(kept[0], kept[kept.length - 1])) kept.pop();
  return kept;
};
const finishZone = () => {
  const corners = zoneDraft ? zoneCorners(zoneDraft) : [];
  if (zoneDraft && corners.length < 3) {
    trackStatus("A zone needs at least 3 different corners.", true);
  } else if (zoneDraft) {
    const item = placeNew(newItem("zone", corners, { from: currentTime(), to: total(), style: toolStyle.zone }));
    doc.add(item);
    select(item.id);
  }
  zoneDraft = null;
  scheduleRender();
};

canvas.addEventListener("pointerdown", (event) => {
  if (!clip || event.button !== 0) return;
  if (textEdit) { finishText(); return; }
  canvas.focus();
  if (playing) pause();
  const at = toFraction(event);
  if (calib) { calibrationDown(event, at); return; }
  const [x, y] = toPixels(at);
  const { w, h } = size();
  const from = currentTime();
  if (tool === "select") {
    const selected = shownItem(selectedId);
    const handle = selected && nearHandle(selected, at);
    const corner = nearBoxCorner(at);
    const handleDistance = handle ? Math.hypot(...toPixels(handle.point).map((value, i) => value - toPixels(at)[i])) : Infinity;
    if (corner && corner.distance <= handleDistance) {
      gesture = { type: "resize", trackId: corner.trackId, corner: corner.corner, base: corner.box, box: corner.box.slice() };
    } else if (handle && !addsToSelection(event)) {
      gesture = { type: "handle", id: selected.id, index: handle.index, start: at, moved: false, base: selected, preview: selected };
    } else {
      const hit = itemAt(shown(), x, y, w, h, from, measure);
      const chosen = selectedIds.length ? selectedIds : [];
      if (addsToSelection(event) && hit) {
        toggleSelected(hit.id);
      } else if (hit && chosen.length > 1 && chosen.includes(hit.id)) {
        // Drag one of several selected drawings: they all move together.
        gesture = { type: "group", start: at, moved: false, bases: chosen.map(shownItem).filter(Boolean), previews: {} };
      } else if (hit) {
        select(hit.id);
        gesture = { type: "move", id: hit.id, start: at, moved: false, base: hit, preview: hit, route: [hit.points[0]] };
      } else {
        // A drag on empty picture draws a selection box; Shift keeps what is already selected.
        if (!addsToSelection(event)) select(null);
        gesture = { type: "marquee", start: clampPoint(at), end: clampPoint(at), keep: addsToSelection(event) ? chosen.slice() : [] };
      }
    }
  } else if (tool === "player") {
    // Move player (O3): on a freeze of the video, click a followed player or drag a box round one.
    if (boardNow()) { trackStatus("Move player works on a freeze of the video, not on a board.", true); return; }
    if (source().freeze === null) { trackStatus("Insert a freeze first (under Add at this frame); players are moved on a freeze.", true); return; }
    if (splitting && splitting.freeze !== source().freeze) splitting = null; // another freeze: a new player
    if (splitting) { gesture = { type: "divide", start: clampPoint(at), end: clampPoint(at) }; scheduleRender(); return; }
    const followed = playerAt(clampPoint(at));
    const there = followed && boxAt(followed, frameNow());
    if (there) { cutPlayer(there.box); return; }
    gesture = { type: "box", start: clampPoint(at), end: clampPoint(at), cut: true };
  } else if (tool === "follow") {
    if (boardNow()) { trackStatus("Follow players on the clip itself; a board has no video.", true); return; }
    gesture = { type: "box", start: clampPoint(at), end: clampPoint(at) };
  } else if (tool === "token") {
    const placed = placeNew(newToken(clampPoint(at), { team: tokenTeam, colours: teamColours(), from, to: total() }));
    const { fill, color, ...shape } = toolStyle.token; // the team decides the colour
    const item = { ...placed, style: { ...placed.style, ...shape } };
    doc.add(item);
    select(item.id);
    $('[data-token-field="label"]')?.focus(); // type the shirt number straight away
    return;
  } else if (tool === "zone") {
    // The first corner may follow a player: compare with where it is on this frame.
    // A click that lands on the same player as the first corner closes the zone too.
    const corner = snapPoint(clampPoint(at));
    if (zoneDraft && zoneCorners(zoneDraft).length >= 3) {
      const [fx, fy] = toPixels(resolvePoint(zoneDraft[0], tracks(), frameNow()));
      if (Math.hypot(fx - x, fy - y) <= handleRadius() * 1.6 || (isLinked(corner) && sameCorner(zoneDraft[0], corner))) { finishZone(); return; }
    }
    zoneDraft = [...(zoneDraft || []), corner];
    if (zoneCorners(zoneDraft).length >= 40) finishZone();
  } else if (tool === "text") {
    event.preventDefault();
    openText(clampPoint(at));
    return;
  } else if (tool === "minimap") {
    if (boardNow()) { trackStatus("The minimap goes on the video, not on a board.", true); return; }
    // The click is the map's top-left corner, kept far enough in that the whole map is in the picture.
    const base = newItem("minimap", [clampPoint(at)], { from, to: total(), style: toolStyle.minimap });
    const box = minimapBox(base, w, h);
    const corner = clampPoint([Math.min(at[0], 1 - box.width / w), Math.min(at[1], 1 - box.height / h)]);
    const item = placeNew(newItem("minimap", [corner], { from, to: total(), style: toolStyle.minimap }));
    doc.add(item);
    select(item.id);
    return;
  } else if (tool === "offside" || tool === "measure") {
    if (pitchToolBlocked()) return;
    if (tool === "offside") {
      // One click: the line is drawn through that spot, on this frame's pitch.
      const item = { ...placeNew(newItem("offside", [clampPoint(at)], { from, to: total(), style: toolStyle.offside })), at: frameNow() };
      doc.add(item);
      select(item.id);
      return;
    }
    gesture = { type: "draw", start: at, draft: newItem("measure", [at, at], { from, to: total(), style: toolStyle.measure }), moved: false };
  } else {
    const style = toolStyle[tool];
    const geometry = tool === "shape" ? { shape: shapeKind }
      : tool === "spotlight" ? { ...ringGeometry(0.03, aspect()), h: 0.3 }
        : tool === "magnifier" ? { ...roundGeometry(0.06, aspect()), ...(lensShape === "ellipse" ? {} : { shape: lensShape }) } : tool === "vignette" ? tallGeometry(0.1, aspect()) : ringGeometry(0.03, aspect());
    const points = OVAL_KINDS.has(tool) ? [at] : tool === "freehand" ? [at] : [at, at];
    gesture = { type: "draw", start: at, draft: newItem(tool, points, { from, to: total(), style, geometry }), moved: false };
  }
  canvas.setPointerCapture(event.pointerId);
  scheduleRender();
});

canvas.addEventListener("pointermove", (event) => {
  if (!clip) return;
  const at = toFraction(event);
  pointer = clampPoint(at);
  if (calib) { calibrationMove(at); return; }
  if (zoneDraft) scheduleRender();
  if (!gesture?.type) {
    if (tool === "select") canvas.style.cursor = cursorAt(at);
    return;
  }
  const item = gesture.base;
  if ((gesture.type === "move" || gesture.type === "handle" || gesture.type === "group") && !gesture.moved) {
    // A click is not an edit: only a real drag (a few pixels) moves a drawing.
    gesture.moved = Math.hypot((at[0] - gesture.start[0]) * canvas.width, (at[1] - gesture.start[1]) * canvas.height) > 3 * pixelRatio();
    if (!gesture.moved) return;
  }
  if (gesture.type === "resize") {
    // The dragged corner follows the pointer; the opposite corner stays where it is.
    const [fx, fy, bw, bh] = gesture.base;
    const point = clampPoint(at);
    const minW = 4 / canvas.width;
    const minH = 8 / canvas.height;
    let [x0, x1, y0, y1] = [fx - bw / 2, fx + bw / 2, fy - bh, fy];
    if (gesture.corner.includes("w")) x0 = Math.min(point[0], x1 - minW); else x1 = Math.max(point[0], x0 + minW);
    if (gesture.corner.includes("n")) y0 = Math.min(point[1], y1 - minH); else y1 = Math.max(point[1], y0 + minH);
    gesture.box = [(x0 + x1) / 2, y1, x1 - x0, y1 - y0];
  } else if (gesture.type === "marquee") {
    gesture.end = clampPoint(at);
  } else if (gesture.type === "group") {
    const [dx, dy] = [at[0] - gesture.start[0], at[1] - gesture.start[1]];
    gesture.previews = Object.fromEntries(gesture.bases.map((base) => [base.id, moveItem(base, dx, dy)]));
  } else if (gesture.type === "move" && item) {
    gesture.end = clampPoint(at); // where it was dropped: text dropped on a followed player follows them
    gesture.preview = moveItem(item, at[0] - gesture.start[0], at[1] - gesture.start[1]); // `item` is placed for this frame
    const original = doc.find(item.id);
    if (original?.route === "hand" && glides(original) && Array.isArray(gesture.preview.points[0])) {
      // Moving along the drag: the route so far is drawn as the marker's trail while dragging.
      const here = gesture.preview.points[0];
      const last = gesture.route[gesture.route.length - 1];
      if (Math.hypot((here[0] - last[0]) * canvas.width, (here[1] - last[1]) * canvas.height) >= 3 && gesture.route.length < 2000) {
        gesture.route.push(here);
      }
      gesture.preview = { ...gesture.preview, path: [...gesture.route, here] };
    }
  } else if (gesture.type === "handle" && item) {
    const calibration = pitchHere()?.calibration;
    gesture.preview = dragHandle(item, gesture.index, at, aspect(), calibration ? (turn, point) => flatAngle(turn, point, calibration) : null);
  } else if (gesture.type === "box" || gesture.type === "divide") {
    gesture.end = clampPoint(at);
  } else if (gesture.type === "draw") {
    const draft = gesture.draft;
    const dx = (at[0] - gesture.start[0]) * canvas.width;
    const dy = (at[1] - gesture.start[1]) * canvas.height;
    if (Math.hypot(dx, dy) > 4) gesture.moved = true;
    if (draft.kind === "magnifier" && draft.geometry.shape) {
      // Not the round lens: as wide and tall as the drag; Shift for equal sides.
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      const [reachX, reachY] = event.shiftKey ? [side, side] : [dx, dy];
      draft.geometry = { ...draft.geometry, ...boxGeometry(reachX / canvas.width, reachY / canvas.height) };
    } else if (OVAL_KINDS.has(draft.kind)) {
      const radius = Math.hypot(dx, dy) / canvas.width;
      const make = draft.kind === "magnifier" ? roundGeometry : draft.kind === "vignette" ? tallGeometry : ringGeometry;
      draft.geometry = { ...draft.geometry, ...make(Math.max(radius, draft.kind === "ring" || draft.kind === "spotlight" ? 0.01 : 0.03), aspect()) };
    } else if (draft.kind === "freehand") {
      const last = draft.points[draft.points.length - 1];
      if (Math.hypot((at[0] - last[0]) * canvas.width, (at[1] - last[1]) * canvas.height) >= 2 && draft.points.length < 4000) {
        draft.points.push(clampPoint(at));
      }
    } else if (draft.kind === "shape" && event.shiftKey) {
      // Equal sides on screen: a square, a circle, a regular polygon.
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      draft.points[1] = clampPoint([gesture.start[0] + (Math.sign(dx) || 1) * side / canvas.width,
        gesture.start[1] + (Math.sign(dy) || 1) * side / canvas.height]);
    } else {
      draft.points[1] = clampPoint(at);
    }
  }
  scheduleRender();
});

const endGesture = () => {
  const current = gesture;
  gesture = null;
  if (!current?.type) return;
  if (current.type === "draw") {
    const draft = current.draft;
    const tooSmall = !current.moved && ["arrow", "line", "freehand", "shape", "measure"].includes(draft.kind);
    if (!tooSmall) {
      if (draft.kind === "freehand") {
        draft.points = simplify(draft.points.map(clampPoint), 3 * pixelRatio(), canvas.width, canvas.height);
        if (draft.points.length < 2) return scheduleRender();
      }
      // Ring, spotlight, arrow and line ends dropped on a followed player's feet follow that player.
      // A measure's ends dropped on followed players' feet follow them, so its distance updates as they move.
      // A vignette or magnifier started on a followed player sits over their whole body and follows them.
      const onPlayer = BODY_KINDS.has(draft.kind) && playerAt(draft.points[0]);
      const points = onPlayer ? [bodyLink(onPlayer, frameNow())]
        : ["freehand", "shape"].includes(draft.kind) ? draft.points : draft.points.map((point) => snapPoint(point, ON_BODY_ENDS.has(draft.kind)));
      const item = placeNew(newItem(draft.kind, points, { from: draft.show.from, to: draft.show.to, style: draft.style, geometry: draft.geometry }));
      if (isFlat(item)) item.at = frameNow();
      doc.add(item);
      select(item.id);
    }
  } else if (current.type === "marquee") {
    const [ax, ay] = toPixels(current.start);
    const [bx, by] = toPixels(current.end);
    const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
    if (x1 - x0 < 3 && y1 - y0 < 3) return scheduleRender(); // a plain click on empty picture: nothing selected
    // Every drawing on screen the box touches.
    const caught = shown().filter((item) => visibleAt(item, currentTime())).filter((item) => {
      const [l, t, r, b] = itemBounds(item);
      return r >= x0 && l <= x1 && b >= y0 && t <= y1;
    }).map((item) => item.id);
    selectMany([...new Set([...current.keep, ...caught])]);
  } else if (current.type === "group") {
    if (current.moved) moveGroup(current);
  } else if (current.type === "divide") {
    const length = Math.hypot((current.end[0] - current.start[0]) * canvas.width, (current.end[1] - current.start[1]) * canvas.height);
    if (!splitting) return;
    if (length < 6) trackStatus("Drag a line across where the two players meet.", true);
    else cutPlayer(splitting.box, [...splitting.dividers, [current.start, current.end]]);
  } else if (current.type === "box") {
    if (current.cut) cutFromBox(current.start, current.end);
    else followFromBox(current.start, current.end);
  } else if (current.type === "resize") {
    const same = current.box.every((value, i) => Math.abs(value - current.base[i]) < 1e-4);
    if (!same) {
      keyTrack(current.trackId, current.box.map((v) => Math.round(v * 1e5) / 1e5))
        .then(() => trackStatus("Box fitted to the player on this frame; the rest of the clip is tracked again from it."));
    }
  } else if (current.preview && (current.moved || (current.type !== "move" && current.type !== "handle"))) {
    applyEdit(current); // a plain click on a drawing only selects it: no edit, and no new keyframe on a followed player
  }
  scheduleRender();
};
// Several drawings dragged together, as one undo step. Points linked to a player stay with the player;
// a board token's drag sets its move at this moment, as when it is dragged alone.
function moveGroup({ bases, previews }) {
  const changed = new Map(bases.map((base) => [base.id, previews[base.id]]).filter(([, preview]) => preview));
  let skipped = 0;
  doc.commit((items) => items.map((original) => {
    const preview = changed.get(original.id);
    if (!preview) return original;
    if (original.points.some(isLinked)) { skipped += 1; return original; }
    if (isFlat(original)) return { ...rebased(original), points: preview.points };
    if (glides(original)) return glideTo(original, preview.points[0]);
    return { ...original, points: preview.points };
  }));
  if (skipped) trackStatus(`${skipped} drawing${skipped === 1 ? " follows a player, so it stayed" : "s follow players, so they stayed"} with ${skipped === 1 ? "them" : "their players"}.`);
}

// The pointer for what is under it, as in a design tool: a two-headed arrow on a size handle or a box corner,
// the four-headed move arrow on a drawing or a point that moves it whole.
const CORNER_CURSORS = { nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize" };
function cursorAt(at) {
  const selected = selectedId ? shownItem(selectedId) : null;
  const handle = selected && nearHandle(selected, at);
  const corner = nearBoxCorner(at);
  if (corner && (!handle || corner.distance <= Math.hypot(...toPixels(handle.point).map((v, i) => v - toPixels(at)[i])))) return CORNER_CURSORS[corner.corner];
  if (handle) {
    if (handle.index === "rot" || handle.index === "bend") return "grab";
    if (handle.index === "r") return "ew-resize";
    if (handle.index === "h" || handle.index === "ry") return "ns-resize";
    // The centre of a ring, spotlight or text moves it whole; an end or a corner of a line or zone is a point to place.
    return [...OVAL_KINDS, "text"].includes(selected.kind) ? "move" : "crosshair";
  }
  const [x, y] = toPixels(at);
  return itemAt(shown(), x, y, canvas.width, canvas.height, currentTime(), measure) ? "move" : "";
}

// A linked point moved by (dx, dy) beside its player, kept within reach of them.
const shifted = (point, dx, dy) => {
  const keep = (v) => Math.round(Math.min(1, Math.max(-1, v)) * 1e5) / 1e5;
  return { ...point, dx: keep(point.dx + dx), dy: keep(point.dy + dy) };
};

// A drag on a drawing: plain points move; a point linked to a player corrects
// that player on this frame (a keyframe), and a fixed point dropped on a
// followed player's feet starts following them.
function applyEdit({ type, id, index, base, preview, end: pointerAt, route }) {
  const original = rebased(doc.find(id));
  if (!original) return;
  if (original.kind === "text" && type === "handle" && index === "rot") { // the turn handle: only the angle changes
    doc.replace({ ...original, style: { ...original.style, angle: preview.style.angle } });
    return;
  }
  if (original.kind === "text" && glides(original)) {
    doc.replace(glideTo(original, preview.points[0], route && [...route, preview.points[0]]));
    glideStatus(original);
    return;
  }
  if (original.kind === "text") { // its one handle moves it too
    // Text that follows a player keeps following: a drag changes where it sits next to them (the player's
    // box is not touched). Unlinked text dropped on a followed player starts following them.
    const [dx, dy] = [preview.points[0][0] - base.points[0][0], preview.points[0][1] - base.points[0][1]];
    const point = original.points[0];
    const next = isLinked(point)
      ? { ...point, dx: Math.round((point.dx + dx) * 1e5) / 1e5, dy: Math.round((point.dy + dy) * 1e5) / 1e5 }
      : linkToPlayerAt(preview.points[0], pointerAt || preview.points[0]) || preview.points[0];
    doc.replace({ ...original, points: [next] });
    if (!isLinked(point) && isLinked(next)) trackStatus(`The text now follows ${playerName(trackById(next.track))}. Drag it to change where it sits; Stop following keeps it where it is.`);
    return;
  }
  if (type === "handle" && index === "bend") { // a line's or arrow's bend: only the curve changes, its ends stay as they are
    const next = { ...original };
    if (preview.geometry) next.geometry = preview.geometry;
    else delete next.geometry;
    doc.replace(next);
    return;
  }
  // A vignette or magnifier on a player's body is drawn larger as the player grows: its stored size and offset are
  // for the player's height when it was linked, so a change made on this frame is divided back to that.
  const grown = BODY_KINDS.has(original.kind) ? bodyScale(original.points[0], tracks(), frameNow()) : 1;
  if (type === "handle" && (index === "r" || index === "ry" || index === "h" || index === "rot")) {
    const geometry = grown === 1 ? preview.geometry
      : { ...preview.geometry, rx: Math.round((preview.geometry.rx / grown) * 1e5) / 1e5, ry: Math.round((preview.geometry.ry / grown) * 1e5) / 1e5 };
    doc.replace({ ...original, geometry });
    return;
  }
  if (BODY_KINDS.has(original.kind)) {
    // A vignette or magnifier that follows a player keeps following: a drag moves it over them (the player's box
    // is not touched). One dropped on a followed player starts following them, where it was dropped.
    const [dx, dy] = [preview.points[0][0] - base.points[0][0], preview.points[0][1] - base.points[0][1]];
    const point = original.points[0];
    const dropped = !isLinked(point) && playerAt(pointerAt || preview.points[0]);
    const next = isLinked(point)
      ? { ...point, dx: Math.round((point.dx + dx / grown) * 1e5) / 1e5, dy: Math.round((point.dy + dy / grown) * 1e5) / 1e5 }
      : dropped ? linkTo(dropped, preview.points[0], frameNow(), "body") : preview.points[0];
    doc.replace({ ...original, points: [next] });
    if (dropped) trackStatus(`It now follows ${playerName(dropped)}. Drag it to change where it sits on them; Stop following keeps it where it is.`);
    return;
  }
  if (type === "handle") {
    const point = original.points[index];
    const [dx, dy] = [preview.points[index][0] - base.points[index][0], preview.points[index][1] - base.points[index][1]];
    if (isLinked(point)) { // an end on a player: it moves beside them (the box corrects the player)
      doc.replace({ ...original, points: original.points.map((each, i) => (i === index ? shifted(each, dx, dy) : each)) });
      return;
    }
    if (index === 0 && glides(original) && original.points.length === 1) { // a marker's centre: it glides there
      doc.replace(glideTo(original, preview.points[0]));
      glideStatus(original);
      return;
    }
    const snapped = PITCH_KINDS.has(original.kind) ? preview.points[index] : snapPoint(preview.points[index], ON_BODY_ENDS.has(original.kind)); // on the grass, never on a player
    doc.replace({ ...original, points: original.points.map((each, i) => (i === index ? snapped : each)) });
    return;
  }
  const linked = [...linkedTracks(original)];
  if (!linked.length && glides(original)) {
    doc.replace(glideTo(original, preview.points[0], route && [...route, preview.points[0]]));
    glideStatus(original);
  } else if (!linked.length) {
    doc.replace({ ...original, points: preview.points });
  } else if (linked.length === 1 && original.points.every(isLinked)) {
    const [dx, dy] = [preview.points[0][0] - base.points[0][0], preview.points[0][1] - base.points[0][1]];
    // The tracking box moves the player on this frame; a drawing that follows them moves beside them instead.
    if (original.kind === "follow") correctTrack(linked[0], dx, dy);
    else doc.replace({ ...original, points: original.points.map((point) => shifted(point, dx, dy)) });
  } else {
    trackStatus("This drawing's corners follow players. Drag one corner to correct that player on this frame.");
  }
}

canvas.addEventListener("pointerup", () => {
  if (!calib) return endGesture();
  calib.drag = null;
  return renderCalibration();
});
canvas.addEventListener("pointercancel", () => { gesture = null; if (calib) calib.drag = null; scheduleRender(); });
canvas.addEventListener("pointerleave", () => { if (calib) { pointer = null; scheduleRender(); } });
canvas.addEventListener("dblclick", (event) => {
  if (tool === "zone") { finishZone(); return; } // the double-click's second corner is a repeat, dropped there
  if (tool !== "select") return;
  const [x, y] = toPixels(toFraction(event));
  const hit = itemAt(shown(), x, y, canvas.width, canvas.height, currentTime(), measure);
  if (hit?.kind === "text") openText(hit.points[0], hit);
});

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------
const TOOL_KEYS = { v: "select", r: "ring", s: "spotlight", i: "vignette", e: "magnifier", a: "arrow", l: "line", f: "freehand", t: "text", z: "zone", p: "follow", k: "token", u: "player", g: "shape", o: "offside", m: "measure", n: "minimap" };
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") setMenu(false);
  if (!clip) return;
  const typing = event.target.closest?.("input, textarea, select, [contenteditable]");
  if (typing) return;
  const command = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (calib) {
    if (event.key === "Escape") closeCalibration();
    else if ((event.key === "Delete" || event.key === "Backspace") && calibPair(calib.selected)) { event.preventDefault(); removeCalibrationPoint(); }
    return;
  }
  if (command && key === "z") { event.preventDefault(); event.shiftKey ? doc.redo() : doc.undo(); return; }
  if (command && key === "y") { event.preventDefault(); doc.redo(); return; }
  if (command || event.altKey) return;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    step(event.key === "ArrowLeft" ? -1 : 1, event.shiftKey);
  } else if (event.key === " " && !event.target.closest("button")) {
    event.preventDefault();
    togglePlay();
  } else if ((event.key === "Delete" || event.key === "Backspace") && (selectedId || selectedIds.length || selectedFreeze !== null)) {
    event.preventDefault();
    removeSelected();
  } else if ((event.key === "Delete" || event.key === "Backspace") && selectedPart !== null) {
    event.preventDefault();
    removePart(selectedPart);
  } else if (key === "x" && !event.shiftKey) {
    event.preventDefault();
    splitHere();
  } else if (event.key === "Enter" && zoneDraft) {
    event.preventDefault();
    finishZone();
  } else if (event.key === "Escape") {
    if (splitting) { splitting = null; trackStatus("Gave up splitting them."); }
    else if (zoneDraft) zoneDraft = null;
    else if (selectedPart !== null) selectPart(null);
    else if (selectedFreeze !== null) { selectedFreeze = null; renderFreezes(); renderInspector(); }
    else select(null);
    scheduleRender();
  } else if (TOOL_KEYS[key] && !event.shiftKey) {
    setTool(TOOL_KEYS[key]);
  }
});

// ---------------------------------------------------------------------------
// Screenshot: the frame at full size with its drawings
// ---------------------------------------------------------------------------
const screenshot = async (button) => {
  if (playing) pause();
  const format = $("[data-shot-format]").value;
  const shot = document.createElement("canvas");
  [shot.width, shot.height] = frameSize();
  if (!shot.width || !shot.height) [shot.width, shot.height] = [clip.width, clip.height];
  const context = shot.getContext("2d");
  const board = boardNow();
  if (board?.background.kind === "picture") await picturesReady([board.background.id]);
  if (board) drawBoard(context, shot.width, shot.height, board.background, pictureOf);
  else context.drawImage(frameSource(), 0, 0, shot.width, shot.height);
  await cutoutsReady(shown());
  drawItems(context, projectItems(shown(), board ? null : pitchHere()?.calibration), shot.width, shot.height, currentTime(), board ? null : frameSource());
  const type = format === "jpeg" ? "image/jpeg" : "image/png";
  const blob = await new Promise((resolve) => shot.toBlob(resolve, type, 0.92));
  const extension = format === "jpeg" ? "jpg" : "png";
  const name = isPicture() ? `${clip.name} annotated.${extension}` : `${clip.name} frame ${frameNow() + 1}.${extension}`;
  button.disabled = true;
  try { await saveImage(blob, name); } finally { button.disabled = false; }
};

// ---------------------------------------------------------------------------
// Export video (M4). The page draws each overlay with the same code as the
// preview, at the clip's own size, and sends the drawn pixels wherever the
// drawings change (raw, cropped: picture encoding stalls in a hidden window); the engine lays them over the frames, holds the freezes (silent)
// and encodes the clip into the user's VizorPlay folder.
// ---------------------------------------------------------------------------
let exporting = null; // {session | sessions, job, cancelled}
let sequence = null; // the sequence strip's controller (annotate/sequence.js)
let pictureSession = null; // the session of the open picture, when it can export as one video
const exportPanel = $("[data-export-panel]");
const exportStatus = (text, share) => {
  exportPanel.hidden = false;
  $("[data-export-text]").textContent = text;
  $("[data-export-progress]").value = Math.max(0, Math.min(1, share));
};
const endExport = (text) => {
  exporting = null;
  $("[data-export]").disabled = false;
  $("[data-export-session]").disabled = false;
  $("[data-export-cancel]").disabled = false;
  if (text) {
    exportStatus(text, 0);
    setTimeout(() => { if (!exporting) exportPanel.hidden = true; }, 4000);
  } else {
    exportPanel.hidden = true;
  }
};
const DRAWING_SHARE = 0.35; // of the progress bar: drawing overlays, then rendering

/** What the overlay looks like on output frame `n`: a key that changes only when the picture does. */
const overlayKey = (value, n, pitch = null, record = clip) => {
  const t = n / record.fps;
  const cut = cutClip(record, value.parts);
  const frame = cutToSource(outputToSource(t, cut, value.freezes).frame, value.parts, record.frames);
  const board = boardAt(value, cut, t);
  const shown = [];
  itemsAt(value, cut, t).forEach((item) => {
    const state = animation(item, t);
    let placed = state && resolveItem(placeFlat(placedAt(value, cut, item, t), pitch, frame), value.tracks || [], frame);
    if (placed?.kind === "minimap") placed = withMinimap(placed, value.tracks || [], pitch?.at(frame)?.calibration || null, frame);
    if (placed && !placed.offPitch) shown.push(placed, state);
  });
  const key = JSON.stringify([board ? [board.atFrame, board.background] : null, ...shown.map((entry) => (entry.points ? [entry.id, entry.points, entry.projected?.players, entry.box] : entry))]);
  return { t, board, shown, key, frame };
};

// Overlays go in batches: every request is a new connection to the engine, and
// thousands of them in a few seconds can run Windows out of local ports.
const BATCH_BYTES = 8_000_000;
const BATCH_FRAMES = 150;
const sendBatch = async (sessionId, entries) => {
  // `lenses`: the magnifiers from this frame on, which the engine draws (it holds the video).
  // A patch lists the tiles that changed over the overlay before it; a crop is a whole new overlay.
  const header = new TextEncoder().encode(JSON.stringify(entries.map(({ frame, crop, tiles, lenses }) => ({
    frame, lenses, ...(tiles ? { tiles: tiles.map((tile) => [tile.x, tile.y, tile.w, tile.h]) } : { box: crop ? [crop.x, crop.y, crop.w, crop.h] : null }),
  }))));
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, header.length);
  const body = new Blob([size, header, ...entries.flatMap((entry) => (entry.tiles ? entry.tiles.map((tile) => tile.pixels) : entry.crop ? [entry.crop.pixels] : []))]);
  const response = await fetch(`/api/editor-exports/${sessionId}/overlays`, {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
};

const exportVideo = async () => {
  if (exporting) return;
  if (isPicture()) { // a picture exports as a picture, at its own size, in the format chosen beside the button
    finishText();
    return screenshot($("[data-export]"));
  }
  const session = sequence?.session();
  if (session && session.items.length > 1) return exportSequence(session); // the timeline is the whole sequence
  if (playing) pause();
  finishText();
  await save();
  if (dirty) {
    showSaveError("Save the drawings first; the export uses the saved version.", "Video");
    return;
  }
  const run = { session: null, job: null, cancelled: false };
  exporting = run;
  $("[data-export]").disabled = true;
  exportStatus("Starting export...", 0);
  try {
    const value = doc.value; // the saved document; edits made during the export are not in it
    ({ export: run.session } = await projectRequest(`${editorPath()}/export`, {}));
    if (!(await drawOverlays(clip, value, run.session, run, (done) => exportStatus(`Drawing overlays: frame ${done} of ${run.session.frames}`, (done / run.session.frames) * DRAWING_SHARE)))) return;
    ({ job: run.job } = await projectRequest(`/api/editor-exports/${run.session.id}/render`, { name: `${clip.name} annotated` }));
    await followExport(run);
  } catch (error) {
    if (!run.cancelled) {
      showSaveError(error.message, "Video");
      if (run.session && !run.job) fetch(`/api/editor-exports/${run.session.id}/cancel`, { method: "POST" }).catch(() => {});
      endExport();
    }
  }
};

/**
 * Draw the overlays of `value` (the saved drawings of clip `record`) frame by frame, as the preview does, and send
 * them to export `session`. `report(frame)` shows progress. False when the run was cancelled on the way.
 */
const drawOverlays = async (record, value, session, run, report) => {
    const { id, frames, width, height } = session;
    await picturesReady((value.freezes || []).flatMap((freeze) => (freeze.background?.kind === "picture" ? [freeze.background.id] : [])));
    await cutoutsReady(value.items);
    const exportPitch = clipPitchTrack(value, record.width / record.height); // flat drawings, as on screen
    const sheet = document.createElement("canvas");
    sheet.width = width;
    sheet.height = height;
    const context = sheet.getContext("2d", { willReadFrequently: true });
    let previous = null;
    let previousLens = "[]";
    let held = null; // the whole overlay the engine holds now (RGBA), for patches; null when clear
    let batch = [];
    let batchBytes = 0;
    let sending = Promise.resolve();
    const flush = async () => {
      if (!batch.length) return;
      const entries = batch;
      batch = [];
      batchBytes = 0;
      await sending; // one upload at a time, in order; the next batch is drawn meanwhile
      sending = sendBatch(id, entries);
    };
    for (let n = 0; n < frames; n += 1) {
      if (run.cancelled) return false;
      const { board, shown, key, frame } = overlayKey(value, n, exportPitch, record);
      const calibration = board ? null : exportPitch?.at(frame)?.calibration;
      const drawn = shown.map((entry, index) => (index % 2 ? entry : projectItems([entry], calibration)[0])); // [drawing, its state, ...]
      const lenses = board ? [] : lensSpecs(drawn, width, height); // a board covers the video: there is none to enlarge
      const lensKey = JSON.stringify(lenses);
      if (key !== previous) {
        previous = key;
        let entry = { frame: n, crop: null };
        if (shown.length || board) {
          context.clearRect(0, 0, width, height);
          if (board) drawBoard(context, width, height, board.background, pictureOf); // covers the frozen frame
          for (let index = 0; index < drawn.length; index += 2) drawItem(context, drawn[index], width, height, drawn[index + 1]);
          const pixels = context.getImageData(0, 0, width, height).data;
          // Moving tokens change a few places: send those tiles over the overlay already held (M8).
          const tiles = held ? changedTiles(held, pixels, width, height) : null;
          if (tiles) entry = tiles.length ? { frame: n, tiles } : null;
          else entry = { frame: n, crop: cropDrawn(pixels, width, height) };
          held = entry?.crop === null ? null : pixels;
        } else {
          held = null;
        }
        if (!entry && lensKey !== previousLens) entry = { frame: n, tiles: [{ x: 0, y: 0, w: 1, h: 1, pixels: held.slice(0, 4) }] }; // the lens moved but no pixel did: patch one pixel with its own value
        if (entry) {
          entry.lenses = lenses;
          previousLens = lensKey;
          batch.push(entry);
          batchBytes += entry.tiles ? entry.tiles.reduce((sum, tile) => sum + tile.pixels.length, 0) : entry.crop ? entry.crop.pixels.length : 0;
        }
        if (batchBytes >= BATCH_BYTES || batch.length >= BATCH_FRAMES) await flush();
      }
      if (n % 10 === 0) report(n + 1);
    }
    await flush();
    await sending;
    return !run.cancelled;
};

/** Poll the render job of `run` until it ends, showing its progress. */
const followExport = async (run) => {
    for (;;) {
      const { job } = await projectRequest(`/api/editor-jobs/${run.job.id}`);
      if (job.status === "running") {
        const share = DRAWING_SHARE + job.progress * (1 - DRAWING_SHARE);
        exportStatus(run.stopping ? "Cancelling..." : `Rendering video: ${Math.round(job.progress * 100)}%`, share);
        await new Promise((resolve) => setTimeout(resolve, 400));
        continue;
      }
      if (job.status === "done") {
        showSaved(job.result.saved, "Video");
        endExport();
      } else if (job.status === "cancelled") {
        endExport("Export cancelled.");
      } else {
        showSaveError(job.error || "The export stopped.", "Video");
        endExport();
      }
      return;
    }
};

// The whole sequence (T2): every clip of the session, in its order, drawn and sent like one clip, then rendered
// and joined by the engine into one video.
const exportSequence = async (session) => {
  if (exporting) return;
  if (playing) pause();
  finishText();
  await save();
  if (dirty) {
    showSaveError("Save the drawings first; the export uses the saved version.", "Video");
    return;
  }
  const run = { sessions: [], job: null, cancelled: false };
  exporting = run;
  $("[data-export]").disabled = true;
  $("[data-export-session]").disabled = true;
  exportStatus("Starting sequence export...", 0);
  const videos = session.clips.filter((each) => each.media !== "picture");
  const count = videos.length;
  const items = []; // what the engine joins, in play order
  let done = 0;
  try {
    for (const entry of session.items) {
      if (entry.media === "picture") {
        // A picture is drawn here with its drawings, at its own size, and held for its seconds (fitted to the
        // first video's frame, on black, by the engine).
        exportStatus(`Drawing ${entry.name}...`, (done / Math.max(1, count)) * DRAWING_SHARE);
        // The open picture is drawn as it is now; the others as saved.
        const canvas = entry.id === clipId && isPicture()
          ? await drawStill({ clip, annotations: doc.value, url: still.src }) : await stillOf(entry.id);
        const png = await new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The picture could not be drawn."))), "image/png"));
        const response = await fetch("/api/editor-sequences/cards", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: png });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
        items.push({ card: payload.card, seconds: entry.seconds });
        if (run.cancelled) return;
        continue;
      }
      if (entry.kind === "card") {
        if (entry.type === "picture") {
          items.push({ picture: entry.picture_id, seconds: entry.seconds });
        } else {
          // A text card is drawn here, at the first video's size, and sent as a picture.
          const first = videos[0] || clip;
          const png = await drawTextCard(entry.text, first.width || clip.width, first.height || clip.height);
          const response = await fetch("/api/editor-sequences/cards", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: png });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
          items.push({ card: payload.card, seconds: entry.seconds });
        }
        if (run.cancelled) return;
        continue;
      }
      const index = done;
      done += 1;
      const path = `/api/editor/${encodeURIComponent(projectId)}/${encodeURIComponent(entry.id)}`;
      const opened = entry.id === clipId ? { clip, annotations: doc.value } : await projectRequest(path);
      if (run.cancelled) return;
      const { export: exportSession } = await projectRequest(`${path}/export`, {});
      run.sessions.push(exportSession);
      items.push({ export: exportSession.id });
      const label = `Clip ${index + 1} of ${count}: drawing overlays`;
      const drawn = await drawOverlays(opened.clip, opened.annotations, exportSession, run,
        (frame) => exportStatus(`${label}, frame ${frame} of ${exportSession.frames}`, ((index + frame / exportSession.frames) / count) * DRAWING_SHARE));
      if (!drawn) return;
    }
    ({ job: run.job } = await projectRequest("/api/editor-sequences/render", { items, name: session.name }));
    await followExport(run);
  } catch (error) {
    if (!run.cancelled) {
      showSaveError(error.message, "Video");
      if (!run.job) run.sessions.forEach((each) => fetch(`/api/editor-exports/${each.id}/cancel`, { method: "POST" }).catch(() => {}));
      endExport();
    }
  }
};

const cancelExport = async () => {
  const run = exporting;
  if (!run) return;
  $("[data-export-cancel]").disabled = true;
  run.stopping = true;
  exportStatus("Cancelling...", $("[data-export-progress]").value);
  if (run.job) {
    // The render notices within a frame; the poll above then reports it.
    await projectRequest(`/api/editor-jobs/${run.job.id}/cancel`, {}).catch(() => {});
    return;
  }
  run.cancelled = true;
  if (run.session) await projectRequest(`/api/editor-exports/${run.session.id}/cancel`, {}).catch(() => {});
  await Promise.all((run.sessions || []).map((each) => projectRequest(`/api/editor-exports/${each.id}/cancel`, {}).catch(() => {})));
  endExport("Export cancelled.");
};

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
const wire = () => {
  document.querySelectorAll("[data-tool]").forEach((button) => { button.onclick = () => setTool(button.dataset.tool); });
  wireShapeMenu();
  document.querySelectorAll("[data-step]").forEach((button) => { button.onclick = () => step(Number(button.dataset.step)); });
  $("[data-freeze]").onclick = freezeHere;
  $("[data-split]").onclick = splitHere;
  $("[data-board]").onclick = () => openCalibration("board");
  $("[data-picture]").onclick = () => ($("[data-picture-panel]").hidden ? openPicturePanel() : closePicturePanel());
  $("[data-picture-close]").onclick = closePicturePanel;
  $("[data-speed-save]").onclick = (event) => speedPicture(false, event.currentTarget);
  $("[data-speed-send]").onclick = (event) => speedPicture(true, event.currentTarget);
  $("[data-picture-file]").onchange = (event) => { uploadPicture(event.target.files[0]); event.target.value = ""; };
  $("[data-pitch]").onclick = () => openCalibration("pitch");
  $("[data-calib-save]").onclick = savePitch;
  $("[data-calib-forget]").onclick = forgetPitch;
  $("[data-pitch-lines]").onclick = () => {
    pitchLines = !pitchLines;
    renderPitchSaved();
    if (pitchLines && !pitchHere()) goToPitchFrame();
    scheduleRender();
  };
  $("[data-pitch-go]").onclick = goToPitchFrame;
  $("[data-pitch-follow]").onclick = followCamera;
  $("[data-pitch-stop]").onclick = stopCamera;
  $("[data-pitch-next]").onclick = goToPitchCheck;
  $("[data-calib-find]").onclick = findPlayers;
  $("[data-calib-empty]").onclick = () => makeBoard(null);
  $("[data-calib-remove]").onclick = removeCalibrationPoint;
  $("[data-calib-close]").onclick = closeCalibration;
  $("[data-calib-stop]").onclick = stopCalibrationJob;
  $("[data-calib-download]").onclick = downloadModel;
  $("[data-calib-target]").onchange = renderCalibration;
  $("[data-anim-in]").onchange = (event) => setAnimation({ animate: event.target.value });
  $("[data-anim-out]").onchange = (event) => setAnimation({ animateOut: event.target.value });
  $("[data-anim-seconds]").onchange = (event) => {
    const value = Number(event.target.value);
    if (Number.isFinite(value) && value >= 0.05 && value <= 5) setAnimation({ animSeconds: value });
    else renderInspector();
  };
  $("[data-ease]").onchange = (event) => setAnimation({ ease: event.target.value });
  $("[data-pulse]").onchange = (event) => setAnimation({ pulse: event.target.checked });
  document.querySelectorAll("[data-effect]").forEach((button) => { button.onclick = () => applyEffect(button.dataset.effect); });
  $("[data-effect-clear]").onclick = clearEffects;
  $("[data-loop-seconds]").onchange = (event) => setLoopSeconds(Number(event.target.value));
  $("[data-animations-open]").onclick = openAnimations;
  $("[data-play]").onclick = togglePlay;
  const scrub = $("[data-scrub]");
  scrub.oninput = () => seekSequence(Number(scrub.value));
  $("[data-undo]").onclick = () => doc.undo();
  $("[data-redo]").onclick = () => doc.redo();
  $("[data-screenshot]").onclick = (event) => screenshot(event.currentTarget);
  $("[data-export]").onclick = exportVideo;
  $("[data-export-session]").onclick = () => { if (pictureSession) exportSequence(pictureSession); };
  $("[data-export-cancel]").onclick = cancelExport;
  $("[data-from]").onchange = (event) => setTiming("from", Number(event.target.value));
  $("[data-to]").onchange = (event) => setTiming("to", Number(event.target.value));
  $("[data-from-here]").onclick = () => setTiming("from", currentTime());
  $("[data-to-here]").onclick = () => setTiming("to", currentTime());
  $("[data-delete]").onclick = removeSelected;
  $("[data-follow-start]").onclick = () => followSelected("start");
  $("[data-follow-choose]").onchange = (event) => {
    const item = doc.find(selectedId);
    const track = trackById(event.target.value);
    if (!item || !track) return;
    if (item.style?.flat) { trackStatus("A drawing flat on the pitch stays on the grass; turn Flat off first.", true); return; }
    const frame = frameNow();
    const still = stillHere(item);
    doc.replace(attachTo(still, resolveItem(still, tracks(), frame), track, frame));
    trackStatus(`It now follows ${playerName(track)}, keeping its place beside them. Drag it to change where it sits.`);
  };
  $("[data-follow-confirm]").onclick = () => followSelected("confirm");
  $("[data-follow-next]").onclick = () => followSelected("next");
  $("[data-follow-retrack]").onclick = () => followSelected("retrack");
  $("[data-follow-fit]").onclick = () => followSelected("fit");
  $("[data-follow-stop]").onclick = () => followSelected("stop");
  $("[data-follow-label]").onchange = (event) => {
    const item = doc.find(selectedId);
    const ids = item ? [...linkedTracks(item)] : [];
    if (ids.length !== 1) return;
    const label = event.target.value.trim().slice(0, 40);
    updateTrack(ids[0], (track) => { const next = { ...track }; if (label) next.label = label; else delete next.label; return next; });
  };
  for (const element of [video, standby]) for (const name of ["seeked", "loadeddata"]) element.addEventListener(name, () => { if (element === video) scheduleRender(); });
  new ResizeObserver(fitCanvas).observe(stage);
  window.addEventListener("resize", fitCanvas);
  doc.onChange(docChanged);
};

function docChanged() {
  {
    refreshTiming();
    renderPitchSaved();
    if (selectedId && !doc.find(selectedId)) selectedId = null;
    selectedIds = selectedIds.filter((id) => doc.find(id));
    if (selectedFreeze !== null && !doc.freezes.some((f) => f.atFrame === selectedFreeze)) selectedFreeze = null;
    if (playing) pause();
    outTime = clampTime(outTime);
    showFrame(); // the parts may have changed what the playhead shows
    renderParts();
    renderFreezes();
    renderPlayers();
    $("[data-undo]").disabled = !doc.canUndo;
    $("[data-redo]").disabled = !doc.canRedo;
    renderInspector();
    scheduleRender();
    queueSave();
  }
}

// ---------------------------------------------------------------------------
// The sequence (T2): every clip and card of the session on one timeline, one playhead through them all. The open
// clip is the one under the playhead: its tracks sit in its slot and the other clips' blocks show beside them.
// Times here are seconds from the start of the sequence. Each clip's drawings still save with that clip.
// ---------------------------------------------------------------------------
let seqItems = null; // the session's items in play order ({kind: "clip" | "card", id, ...}); null: this clip alone
const clipCache = new Map(); // clip id -> the engine's answer for it ({clip, annotations, url, seconds})
let card = null; // the card under the playhead: {id, elapsed}
let cardRun = null; // while a card plays: {wall, from}
let layoutKey = "";
// A picture in the session is held for its seconds, as a card is; a video plays for its parts and freezes.
const heldStill = (item) => item.kind === "card" || item.media === "picture";
const lengthOf = (item) => {
  if (item.kind !== "clip" || item.media === "picture") return clipSeconds(item);
  if (item.id === clipId) return total();
  return clipCache.get(item.id)?.seconds ?? clipSeconds(item);
};
/** [{...item, start, length}] in play order; the open clip's length is live. */
const seqLayout = () => {
  let at = 0;
  return (seqItems || [{ kind: "clip", id: clipId }]).map((item) => {
    const entry = { ...item, start: at, length: lengthOf(item) };
    at += entry.length;
    return entry;
  });
};
const seqTotal = () => seqLayout().reduce((sum, entry) => sum + entry.length, 0) || total();
const clipEntry = () => seqLayout().find((entry) => entry.kind === "clip" && entry.id === clipId);
const cardEntry = () => (card ? seqLayout().find((entry) => entry.id === card.id) : null);
const seqTime = () => {
  const shown = cardEntry();
  return shown ? shown.start + card.elapsed : (clipEntry()?.start || 0) + outTime;
};

// Put the open clip's tracks in its slot and the other clips' blocks around them; the Clips track follows.
function layoutSequence() {
  const layout = seqLayout();
  const all = layout.reduce((sum, entry) => sum + entry.length, 0) || 1;
  const here = layout.find((entry) => entry.kind === "clip" && entry.id === clipId);
  const body = $("[data-tl-body]");
  body.style.setProperty("--clip-start", String((here?.start || 0) / all));
  body.style.setProperty("--clip-span", String((here?.length ?? all) / all));
  const key = `${clipId}|${layout.map((entry) => `${entry.id}:${entry.length.toFixed(3)}`).join(",")}|${[...clipCache.keys()].join(",")}|${pictureList.length}`;
  if (key === layoutKey) return;
  layoutKey = key;
  renderGhosts(layout, all);
  sequence?.setLayout(layout);
}

function renderGhosts(layout, all) {
  const rows = { parts: [], inserts: [], drawings: [] };
  const block = (className, start, length, label = "") => {
    const mark = document.createElement("span");
    mark.className = className;
    mark.style.left = `${(start / all) * 100}%`;
    mark.style.width = `${(Math.max(0, length) / all) * 100}%`;
    if (label) {
      mark.title = label;
      mark.append(Object.assign(document.createElement("span"), { className: "annotate-block-label", textContent: label }));
    }
    return mark;
  };
  for (const entry of layout) {
    if (heldStill(entry)) {
      rows.parts.push(block("annotate-ghost is-card", entry.start, entry.length, entry.kind === "card" ? cardName(entry, pictureList) : entry.name));
      continue;
    }
    if (entry.id === clipId) continue;
    const opened = clipCache.get(entry.id);
    if (!opened) {
      rows.parts.push(block("annotate-ghost", entry.start, entry.length, entry.name));
      continue;
    }
    const value = opened.annotations;
    partSpans(value, opened.clip).forEach((span, index) => rows.parts.push(block("annotate-ghost", entry.start + span.outStart, span.outEnd - span.outStart, index ? "" : opened.clip.name)));
    const cut = cutClip(opened.clip, value.parts);
    (value.freezes || []).forEach((freeze) => rows.inserts.push(block(`annotate-ghost is-insert${freeze.background ? " is-board" : ""}`,
      entry.start + freezeStart(freeze.atFrame, cut, value.freezes), freeze.seconds, insertName(freeze))));
    (value.items || []).forEach((item) => {
      const to = Number.isFinite(item.show?.to) ? Math.min(item.show.to, entry.length) : entry.length;
      const from = Number.isFinite(item.show?.from) ? item.show.from : 0;
      rows.drawings.push(block("annotate-ghost is-drawing", entry.start + from, Math.max(0.05, to - from)));
    });
  }
  document.querySelectorAll("[data-ghosts]").forEach((box) => box.replaceChildren(...rows[box.dataset.ghosts]));
}

// Move the playhead to sequence time `t`: into a card, a place in the open clip, or another clip (opened in place).
async function seekSequence(t, andPlay = false) {
  const layout = seqLayout();
  const end = layout.reduce((sum, entry) => sum + entry.length, 0);
  const entry = entryAt(layout, Math.min(end, Math.max(0, t)));
  if (!entry) return;
  const at = Math.min(entry.length, Math.max(0, t - entry.start));
  if (heldStill(entry)) { enterCard(entry, at, andPlay); return; }
  if (entry.id === clipId) {
    seekOutput(at);
    if (andPlay) play();
    return;
  }
  await openClip(entry.id, { at, play: andPlay });
}

// Play from the playhead to the end of the sequence; from the start again when it is at the end.
const playSequence = () => {
  if (isPicture()) return; // a picture has no time to play
  if (seqTime() >= seqTotal() - 1e-3) { seekSequence(0, true); return; }
  if (card) { startCard(); return; }
  if (outTime >= total() - 1e-3) { advanceFrom(clipEntry()); return; }
  play();
};
// `entry` has played to its end: the next one plays, or playback stops at the end of the sequence.
function advanceFrom(entry) {
  const layout = seqLayout();
  const index = entry ? layout.findIndex((each) => each.id === entry.id) : -1;
  const next = index >= 0 ? layout[index + 1] : null;
  if (!next) { pause(); showTime(); return; }
  seekSequence(next.start, true);
}
// Load the next clip after the playhead into the standby video, so the cut to it is instant.
const preloadNext = () => {
  const now = seqTime();
  const next = seqLayout().find((entry) => entry.kind === "clip" && entry.media !== "picture" && entry.id !== clipId && entry.start >= now - 1e-6);
  if (next) preloadClip(next.id);
};

// A picture of the session, drawn once at its own size with its drawings finished, as the sequence shows and
// exports it (its drawings are edited with the picture open). Resolves a canvas.
const STILL_STATE = { alpha: 1, draw: 1, scale: 1, offsetY: 0, pulse: null };
const stills = new Map(); // picture clip id -> Promise<canvas>
const loadImage = (url) => new Promise((resolve, reject) => {
  const image = new Image();
  image.onload = () => resolve(image);
  image.onerror = () => reject(new Error("A picture in this session could not be shown. It may have been moved out of the project."));
  image.src = url;
});
const drawStill = async (opened) => {
  const image = await loadImage(opened.url);
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth || opened.clip.width;
  canvas.height = image.naturalHeight || opened.clip.height;
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const value = opened.annotations || { items: [] };
  await cutoutsReady(value.items || []);
  const pitch = clipPitchTrack(value, opened.clip.width / opened.clip.height); // flat drawings lie on it, as with the picture open
  const { shown, frame } = overlayKey(value, 0, pitch, opened.clip);
  for (let index = 0; index < shown.length; index += 2) drawItem(context, projectItems([shown[index]], pitch?.at(frame)?.calibration || null)[0], canvas.width, canvas.height, STILL_STATE, image);
  return canvas;
};
const stillOf = (id) => {
  if (!stills.has(id)) {
    const drawn = fetchClip(id).then(drawStill);
    stills.set(id, drawn);
    drawn.catch(() => stills.delete(id));
  }
  return stills.get(id);
};

// A card or a picture under the playhead fills the stage, as it will in the export.
const showCardOn = (entry) => {
  stage.classList.add("is-card");
  const still = entry.media === "picture";
  const key = still ? `${entry.id}|still` : `${entry.id}|${entry.type}|${entry.text || ""}|${entry.picture_id || ""}`;
  let shown = stage.querySelector(".annotate-card-show");
  if (shown?.dataset.card === key) return;
  shown?.remove();
  shown = Object.assign(document.createElement("div"), { className: `annotate-card-show${still ? " is-still" : ""}` });
  shown.dataset.card = key;
  if (still) {
    const holder = shown;
    stillOf(entry.id).then((canvas) => {
      const copy = Object.assign(document.createElement("canvas"), { width: canvas.width, height: canvas.height });
      copy.getContext("2d").drawImage(canvas, 0, 0);
      copy.setAttribute("aria-label", entry.name);
      holder.replaceChildren(copy);
    }).catch((error) => holder.replaceChildren(Object.assign(document.createElement("p"), { textContent: error.message })));
  } else if (entry.type === "picture") {
    const picture = pictureList.find((each) => each.id === entry.picture_id);
    shown.append(picture ? Object.assign(document.createElement("img"), { src: picture.url, alt: "" })
      : Object.assign(document.createElement("p"), { textContent: "This card's picture is not in the project any more." }));
  } else {
    shown.append(Object.assign(document.createElement("p"), { textContent: entry.text }));
  }
  stage.append(shown);
};
function hideCard() {
  card = null;
  cardRun = null;
  stage.classList.remove("is-card");
  stage.querySelector(".annotate-card-show")?.remove();
}
function enterCard(entry, elapsed, andPlay = false) {
  if (playing) pause();
  finishText();
  selectedId = null;
  selectedIds = [];
  renderInspector();
  card = { id: entry.id, elapsed: Math.min(entry.length, Math.max(0, elapsed)) };
  showCardOn(entry);
  if (andPlay) startCard();
  scheduleRender();
}
function startCard() {
  const entry = cardEntry();
  if (!entry) return;
  if (card.elapsed >= entry.length - 1e-3) { advanceFrom(entry); return; }
  playing = true;
  cardRun = { wall: performance.now(), from: card.elapsed };
  preloadNext();
  showTime();
  requestAnimationFrame(cardTick);
}
function cardTick(now) {
  if (!cardRun || !card) return;
  const entry = cardEntry();
  if (!entry) { pause(); hideCard(); scheduleRender(); return; }
  card.elapsed = Math.min(entry.length, cardRun.from + (now - cardRun.wall) / 1000);
  showTime();
  if (card.elapsed >= entry.length) { cardRun = null; advanceFrom(entry); return; }
  requestAnimationFrame(cardTick);
}

// ---------------------------------------------------------------------------
// Another clip of the session, opened in place (T2): no page load, so a sequence plays from clip to clip
// without a gap. The next clip of a play-through is loaded into the standby video while this one plays.
// ---------------------------------------------------------------------------
let preloaded = null; // {id, element, promise -> opened clip, its first picture ready in the standby video}
let switching = false;
const cacheClip = (id, opened) => {
  // How long the clip plays: its parts and freezes, the same sum the timeline uses for the open clip.
  const seconds = totalSeconds(cutClip(opened.clip, opened.annotations.parts), opened.annotations.freezes || []);
  clipCache.set(id, { ...opened, seconds });
  return clipCache.get(id);
};
const fetchClip = async (id) => clipCache.get(id) || cacheClip(id, await projectRequest(`/api/editor/${encodeURIComponent(projectId)}/${encodeURIComponent(id)}`));
const loadInto = (element, url) => new Promise((resolve, reject) => {
  if (element.src === new URL(url, location.href).href && element.readyState >= 2) { resolve(); return; }
  const done = () => { element.removeEventListener("error", failed); resolve(); };
  const failed = () => { element.removeEventListener("loadeddata", done); reject(new Error("The next clip's video could not be played.")); };
  element.addEventListener("loadeddata", done, { once: true });
  element.addEventListener("error", failed, { once: true });
  element.src = url;
});
const seekInto = (element, seconds) => new Promise((resolve) => {
  if (Math.abs(element.currentTime - seconds) < 1e-3) { resolve(); return; }
  element.addEventListener("seeked", resolve, { once: true });
  element.currentTime = seconds;
});
// The first picture a clip shows: the middle of the first frame of its first part.
const firstSeconds = (opened) => ((spansOf(opened.annotations.parts, opened.clip.frames)[0]?.[0] ?? 0) + 0.5) / opened.clip.fps;
const preloadClip = (id) => {
  if (!id || id === clipId || preloaded?.id === id) return;
  const element = standby;
  const promise = fetchClip(id).then(async (opened) => {
    await loadInto(element, opened.url);
    await seekInto(element, firstSeconds(opened));
    return opened;
  });
  preloaded = { id, element, promise };
  promise.catch(() => { if (preloaded?.promise === promise) preloaded = null; });
};
// Why this clip cannot be left in place right now, or "".
const busyReason = () => {
  if (exporting) return "Wait for the export to finish, or cancel it, before opening another clip.";
  if (jobs.size || cameraJob) return "A player or the camera is still being followed in this clip. Wait for it to finish or stop it first.";
  return "";
};

async function openClip(id, { at = 0, play: andPlay = false } = {}) {
  if (!id || id === clipId || switching) return;
  const busy = busyReason();
  if (busy) { showSaveError(busy, "Sequence"); if (playing) pause(); return; }
  switching = true;
  try {
    finishText();
    closeCalibration();
    await save();
    if (dirty) throw new Error("This clip's drawings could not be saved, so it stays open.");
    const ready = preloaded?.id === id && preloaded.element === standby ? preloaded : null;
    preloaded = null;
    let opened;
    if (ready) opened = await ready.promise;
    else {
      opened = await fetchClip(id);
      await loadInto(standby, opened.url);
      await seekInto(standby, firstSeconds(opened));
    }
    const keep = playing && andPlay; // playing on: no pause between the clips
    playing = false;
    run = null;
    cardRun = null;
    cacheClip(clipId, { ...clipCache.get(clipId), clip, annotations: doc.value }); // its blocks show the latest edits
    showClip(id, opened);
    if (at > 0) { outTime = clampTime(at); showFrame(); }
    if (andPlay || keep) play();
    else scheduleRender();
  } catch (error) {
    showSaveError(error.message, "Sequence");
    if (playing) pause();
  } finally {
    switching = false;
  }
}

// Put `opened` (the engine's answer for clip `id`, its video ready in the standby element) on the page.
function showClip(id, opened) {
  hideCard();
  const old = video;
  video = standby;
  standby = old;
  video.muted = old.muted;
  video.volume = old.volume;
  old.pause();
  old.removeAttribute("data-video");
  old.setAttribute("data-video-standby", "");
  old.classList.add("is-standby");
  video.removeAttribute("data-video-standby");
  video.setAttribute("data-video", "");
  video.classList.remove("is-standby");
  clipId = id;
  clip = opened.clip;
  doc = createDocument(withFollowItems(opened.annotations, newId));
  doc.onChange(docChanged);
  selectedId = null;
  selectedIds = [];
  selectedFreeze = null;
  selectedPart = null;
  gesture = null;
  zoneDraft = null;
  pointer = null;
  textEdit = null;
  followTarget = null;
  speedTrack = null;
  dirty = false;
  outTime = 0;
  run = null;
  refreshTiming();
  freezesShown = doc.freezes.length;
  partsShown = spansOf(doc.value.parts, clip.frames).length;
  renderPitchSaved();
  history.replaceState(null, "", editorUrl(projectId, id));
  document.title = `VizorPlay - Annotate ${clip.name}`;
  $("[data-annotate-title]").textContent = clip.name;
  $("[data-annotate-changed]").hidden = !opened.changed;
  $("[data-annotate-workspace]").style.setProperty("--clip-ratio", String(clip.width / clip.height));
  status.textContent = `${clip.width}×${clip.height} · ${clip.fps} fps`;
  fitCanvas();
  renderParts();
  renderFreezes();
  renderPlayers();
  renderInspector();
  layoutTimeline(); // the zoom stays; the open clip's tracks move to its slot
  $("[data-undo]").disabled = true;
  $("[data-redo]").disabled = true;
  showFrame();
  sequence?.setCurrent(id);
  setSaveStatus("Saved locally");
  scheduleRender();
}

// A clip the player froze or stalled on although it looked playable: the engine converts it (HLS) from now on
// (ui/playback-guard.js), and it carries on from the same moment. Both video elements are watched because they swap.
const playerNote = new Map([video, standby].map((element) => [element, showProgress(element, stage, () => element === video)]));
const convertStalled = async (element, url) => {
  if (element !== video) return; // the standby video is not on show
  const wasPlaying = playing;
  const at = element.currentTime;
  if (wasPlaying) pause();
  const message = playerNote.get(element);
  message.say("Refreshing playback", "The clip stalled in the player, so VizorPlay is recovering it.");
  try {
    const { file, changed, action } = await projectRequest("/api/files/convert", { url });
    if (!changed) { // already in the safest form or recently reloaded: keep waiting
      message.clear();
      if (wasPlaying) play();
      return;
    }
    if (action !== "reload" && file.playback !== "hls") throw new Error("This clip froze in the player and cannot be converted on this computer.");
    for (const [id, opened] of clipCache) if (opened.url === url) clipCache.set(id, { ...opened, url: file.url });
    await loadInto(element, file.url);
    await seekInto(element, at);
    message.clear();
    if (wasPlaying && element === video) play();
    else scheduleRender();
  } catch (error) {
    message.clear();
    showSaveError(error.message, "Clip");
  }
};
[video, standby].forEach((element) => watchStalls(element, (url) => convertStalled(element, url)));

const start = async () => {
  try {
    if (!projectId) throw new Error("Open a saved project first, then come back to Annotate.");
    if (!clipId) return await startLibrary();
    if (!/^[a-f0-9]{32}$/.test(clipId)) throw new Error("This clip link is not valid. Open the clip from Annotate.");
    const { project } = await projectRequest(`/api/projects/${encodeURIComponent(projectId)}`);
    rememberProject(project);
    const opened = await projectRequest(`/api/editor/${encodeURIComponent(projectId)}/${encodeURIComponent(clipId)}`);
    clip = opened.clip;
    doc = createDocument(withFollowItems(opened.annotations, newId));
    cacheClip(clipId, opened);
    projectRequest(picturePath()).then(({ pictures }) => setPictures(pictures)).catch(() => pictureStatus("The picture library could not be read.", true));
    refreshTiming();
    renderPitchSaved();
    document.title = `VizorPlay - Annotate ${clip.name}`;
    $("[data-annotate-title]").textContent = clip.name;
    $("[data-annotate-changed]").hidden = !opened.changed;
    $("[data-annotate-workspace]").style.setProperty("--clip-ratio", String(clip.width / clip.height));
    if (isPicture()) await showPicture(opened);
    else await new Promise((resolve, reject) => {
      video.addEventListener("loadeddata", resolve, { once: true });
      video.addEventListener("error", () => reject(new Error("The clip's video could not be played.")), { once: true });
      video.src = opened.url;
    });
    $("[data-annotate-workspace]").hidden = false;
    wire();
    fitCanvas();
    setTool("select");
    renderParts();
    renderFreezes();
    renderPlayers();
    seekOutput(0);
    document.querySelectorAll("[data-ghosts]").forEach((box) => box.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const rect = box.getBoundingClientRect();
      seekSequence(((event.clientX - rect.left) / Math.max(1, rect.width)) * seqTotal());
    }));
    if (!isPicture()) showSequence($(".annotate-timeline"), projectId, clipId, {
      onItems: (items) => {
        seqItems = items;
        // The other clips' parts, inserts and drawings, for their blocks and a quick open.
        items.filter((item) => item.kind === "clip" && !clipCache.has(item.id))
          .forEach((item) => fetchClip(item.id).then(() => { layoutKey = ""; movePlayhead(); }).catch(() => {}));
        layoutKey = "";
        movePlayhead();
        showTime(); // a card's or picture's new seconds change the sequence's length
      },
      onSeek: (id) => {
        const entry = seqLayout().find((each) => each.id === id);
        if (entry) seekSequence(entry.start);
      },
      onError: (message) => showSaveError(message, "Sequence"),
    }).then((found) => { sequence = found; layoutKey = ""; movePlayhead(); });
    status.textContent = isPicture() ? `Picture · ${clip.width}×${clip.height}` : `${clip.width}×${clip.height} · ${clip.fps} fps`;
    setSaveStatus("Saved locally");
  } catch (error) {
    status.textContent = "Clip needs attention";
    const output = $("[data-annotate-error]");
    output.textContent = error.message;
    output.hidden = false;
  }
};

// A picture: one frame, shown in an image. The video, the timeline and the tools that work through time are hidden
// (annotate.css, .annotate-picture-mode), and Export saves a picture. The session it is in, and its place there, show
// under the title with links to the pictures either side.
async function showPicture(opened) {
  document.body.classList.add("annotate-picture-mode");
  video.removeAttribute("src");
  await new Promise((resolve, reject) => {
    still.onload = resolve;
    still.onerror = () => reject(new Error("The picture could not be shown. It may have been moved out of the project."));
    still.src = opened.url;
  });
  still.hidden = false;
  const exportButton = $("[data-export]");
  exportButton.title = "Save the picture with its drawings, as PNG or JPEG (chosen beside it), in your VizorPlay folder";
  exportButton.lastElementChild.textContent = " picture";
  $("[data-shot-format]").title = "Format of the exported picture";
  try {
    const sessions = await loadSessions(projectId);
    const session = sessions.find((each) => each.clips.some((each) => each.id === clipId));
    if (!session) return;
    // A session with a video exports as one video from here too; this picture alone still exports as a picture.
    if (session.items.length > 1 && session.clips.some((each) => each.media !== "picture")) {
      pictureSession = session;
      $("[data-export-session]").hidden = false;
      exportButton.classList.replace("annotate-export-button", "annotate-shot");
    }
    const place = session.clips.findIndex((each) => each.id === clipId);
    const note = $("[data-picture-session]");
    const link = (text, label, clipIndex) => {
      const target = session.clips[clipIndex];
      if (!target) return null;
      return Object.assign(document.createElement("a"), { href: editorUrl(projectId, target.id), textContent: text, title: `${label}: ${target.name}`, ariaLabel: `${label}: ${target.name}` });
    };
    note.replaceChildren(`In session “${session.name}”${session.clips.length > 1 ? ` · ${place + 1} of ${session.clips.length}` : ""}`,
      ...[link("‹ Previous", "Previous in the session", place - 1), link("Next ›", "Next in the session", place + 1)].filter(Boolean));
    note.hidden = false;
  } catch {
    // The note only says where the picture is; the picture itself is open.
  }
}

// No clip chosen: the Annotate tab lists the project's sessions.
async function startLibrary() {
  const { project } = await projectRequest(`/api/projects/${encodeURIComponent(projectId)}`);
  rememberProject(project);
  document.body.classList.add("annotate-library-mode");
  document.title = "VizorPlay - Annotate";
  $("[data-annotate-title]").textContent = "Annotate";
  await showLibrary($("[data-library]"), projectId, (text) => { status.textContent = text; });
}
start();
