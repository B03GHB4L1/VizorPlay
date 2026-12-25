// Pictures to annotate (Annotate: a picture is a clip of one frame). A picture chosen on this computer, or the frame
// on show in one of the app's players, goes to the engine as bytes (POST /api/editor-pictures/<project>): the page
// never names a path. The engine keeps PNG, JPEG and WebP; anything else the browser can show (GIF, BMP, AVIF...) is
// drawn here and sent as a PNG, and a picture over 4096 pixels on a side is made smaller first.

import { paintCover } from "./cover-boxes.js";
import { chooseSession } from "./annotate-target.js";

const MAX_SIDE = 4096; // app/telestration/pictures.py
const MAX_BYTES = 20_000_000;
const KEPT = new Set(["image/png", "image/jpeg", "image/webp"]);

const toBlob = (canvas, type = "image/png", quality = 0.92) =>
  new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("The picture could not be made."))), type, quality));

/** Draw `source` (a video, an image or a bitmap, `width` by `height`) at most MAX_SIDE a side; PNG, or JPEG when the PNG is too large.
 * `cover` is the match's cover boxes, painted on as the export does; a player's own come with it. */
export const encodeFrame = async (source, width, height, cover = source.coverBoxes) => {
  if (!width || !height) throw new Error("There is no picture on show yet. Wait for the video to load, then try again.");
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(width * scale), height: Math.round(height * scale) });
  const context = canvas.getContext("2d");
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  // A frame from a player keeps its match's cover boxes, as an exported clip does (ui/cover-boxes.js).
  if (cover?.length) paintCover(context, cover, canvas.width, canvas.height);
  const png = await toBlob(canvas);
  return png.size <= MAX_BYTES ? png : toBlob(canvas, "image/jpeg", 0.95);
};

/** A picture file the engine takes: the file itself when it can, otherwise a PNG drawn from it. */
export const pictureFor = async (file) => {
  if (!file) throw new Error("Choose a picture.");
  if (file.type && !file.type.startsWith("image/")) throw new Error("Choose a picture file (PNG, JPEG, WebP, GIF, BMP or AVIF).");
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`"${file.name}" could not be read as a picture. Try a PNG or JPEG.`);
  }
  try {
    if (KEPT.has(file.type) && file.size <= MAX_BYTES && Math.max(bitmap.width, bitmap.height) <= MAX_SIDE) return file;
    return await encodeFrame(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
};

/**
 * Keep `blob` in project `projectId` as a picture to annotate. `to`: "new" (a session of its own), "frames" (the
 * project's session for frames from the players) or a session's id (the end of that session). Answers
 * {clip, session: {id, name, count}}.
 */
export const sendPicture = async (projectId, blob, name, to = "new") => {
  if (!projectId) throw new Error("Open a saved project first; pictures are kept with a project.");
  const response = await fetch(`/api/editor-pictures/${encodeURIComponent(projectId)}?to=${encodeURIComponent(to)}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(name || "") },
    body: blob,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload;
};

export const annotateUrl = (projectId, clipId) => `/annotate.html?project=${encodeURIComponent(projectId)}&clip=${encodeURIComponent(clipId)}`;

// "12m04s" (or "1h02m04s"): where in the video the frame is, in a form that is safe in a file name.
export const clock = (seconds) => {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const rest = `${String(Math.floor((total % 3600) / 60)).padStart(hours ? 2 : 1, "0")}m${String(total % 60).padStart(2, "0")}s`;
  return hours ? `${hours}h${rest}` : rest;
};

const activeProjectId = () => new URLSearchParams(window.location.search).get("project")
  || sessionStorage.getItem("clipmaker.active-match") || "";

/**
 * Capture the frame on show in `video` and open it in Annotate. The "Annotate in" menu under `anchor` asks which
 * session it joins (a new one, or any the project has); with no session yet it goes to the project's frames session.
 * `name` says where it came from ("Filter: Saka 34'"); the video's time is added. `onStatus(text, failed)` reports;
 * the page then leaves for the editor, which says which session the picture is in.
 */
export const frameToAnnotate = async (video, name, { projectId = activeProjectId(), button = null, anchor = null, onStatus = () => {} } = {}) => {
  const label = button?.textContent;
  const busy = (text) => { if (button) { button.disabled = true; button.textContent = text; } };
  const idle = () => { if (button) { button.disabled = false; button.textContent = label; } };
  try {
    if (!projectId) throw new Error("Open a saved project first; pictures are kept with a project.");
    if (!video || video.readyState < 2) throw new Error("There is no picture on show yet. Wait for the video to load, then try again.");
    video.pause();
    // Asked first: the frame on show stays put while the menu is open, and nothing is sent if it is closed.
    const target = await chooseSession(projectId, anchor);
    if (!target) {
      idle();
      return null;
    }
    const to = target.sessionId || (target.unasked ? "frames" : "new");
    busy("Capturing...");
    let blob;
    try {
      if (video.player?.native && !video.player.web) {
        // The app's own player draws outside the page, so the page cannot read its picture: it hands over the frame.
        const frame = await video.player.grabFrame();
        blob = await encodeFrame(frame, frame.width, frame.height, video.coverBoxes);
        frame.close?.();
      } else {
        blob = await encodeFrame(video, video.videoWidth, video.videoHeight);
      }
    } catch (error) {
      if (error?.name === "SecurityError") throw new Error("This video's frames cannot be read in the page, so the frame could not be captured.");
      throw error;
    }
    const { clip, session } = await sendPicture(projectId, blob, `${name || "Frame"} ${clock(video.currentTime)}.png`, to);
    onStatus(`Frame added to the session “${session.name}” in Annotate. Opening it...`);
    busy("Opening...");
    const { flushProject } = await import("./projects.js");
    await flushProject().catch(() => {});
    window.location.href = annotateUrl(projectId, clip.id);
    return { clip, session };
  } catch (error) {
    idle();
    onStatus(error.message, true);
    return null;
  }
};

const FRAME_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3.5" width="12" height="9" rx="1.2"/><path d="M4.5 10.5l2.4-2.6 1.8 1.8 1.4-1.3 1.6 2.1"/><path d="M11.5 1v3M10 2.5h3"/></svg>';

/**
 * A "Frame to Annotate" button for `video`. `name()` names the frame's source when pressed; `onStatus(text, failed)`
 * shows what happened (the save-clip pop-up when not given).
 */
export const frameButton = (video, { name = () => "Frame", className = "native-button native-secondary", projectId, onStatus } = {}) => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `${className} frame-to-annotate`;
  button.innerHTML = `${FRAME_ICON}<span>Frame to Annotate</span>`;
  button.title = "Capture the frame on show and open it in Annotate as a picture to draw on, in a new session or one you already have.";
  const report = onStatus || (async (text, failed) => {
    if (!failed) return;
    const { showSaveError } = await import("./save-clip.js");
    showSaveError(text, "Frame");
  });
  button.addEventListener("click", () => {
    const label = button.querySelector("span");
    frameToAnnotate(typeof video === "function" ? video() : video, name(), {
      projectId: typeof projectId === "function" ? projectId() : projectId,
      anchor: button,
      button: label ? { set disabled(value) { button.disabled = value; }, get textContent() { return label.textContent; }, set textContent(text) { label.textContent = text; } } : button,
      onStatus: report,
    });
  });
  return button;
};
