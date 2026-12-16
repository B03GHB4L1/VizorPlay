// Watch a player full screen (Filter, Intake, Code, Analyst and Tactical).
//
// The player's own block (its video and the controls named in `keep`) is laid over the whole page, and the
// window goes full screen too (window.vizorFullscreen, ui/theme.js: the app window in the desktop app, the page in a
// browser). An element's own fullscreen API is not used: in the desktop app's web views it fills only the window,
// and some of them do not offer it at all. The page's controls and shortcuts keep working because nothing moves.
// Esc, the button or `toggle()` leave it; the window is left as full screen as it was before.

const STYLE = `
html.has-player-fullscreen, html.has-player-fullscreen body { overflow: hidden !important; }
.is-player-fullscreen {
  position: fixed !important; inset: 0 !important; z-index: 2147483000 !important;
  margin: 0 !important; padding: 12px !important; max-width: none !important; max-height: none !important;
  width: 100vw !important; height: 100vh !important; border-radius: 0 !important; box-sizing: border-box;
  display: flex !important; flex-direction: column !important; gap: 8px !important;
  background: #000 !important;
}
video.is-player-fullscreen { padding: 0 !important; object-fit: contain; }
.is-player-fullscreen > .fs-hidden { display: none !important; }
.is-player-fullscreen > .fs-fill {
  flex: 1 1 auto !important; min-height: 0 !important; height: auto !important; max-height: none !important;
  width: 100% !important; aspect-ratio: auto !important; background: #000 !important; border-radius: 0 !important;
}
.is-player-fullscreen > .fs-fill video, .is-player-fullscreen video.fs-fill {
  width: 100% !important; height: 100% !important; max-height: none !important; object-fit: contain !important;
}
.is-player-fullscreen > .fs-keep {
  flex: 0 0 auto; width: 100% !important; min-width: 0 !important; max-width: none !important; margin: 0 !important;
  box-sizing: border-box; padding: 6px 8px; border-radius: 8px; transition: opacity .25s ease;
  /* The page's own colours behind its controls, so each page's buttons read as they do on it, in either theme. */
  background: var(--cm-paper, #f7f7f7); color: var(--cm-ink, #171817);
}
.is-player-fullscreen.is-idle > .fs-keep { opacity: 0; pointer-events: none; }
.is-player-fullscreen.is-idle { cursor: none; }
.fullscreen-player-button { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.fullscreen-player-button svg { flex: none; fill: none; }
@media (prefers-reduced-motion: reduce) { .is-player-fullscreen > .fs-keep { transition: none; } }
`;

const ENTER = '<svg viewBox="0 0 16 16" aria-hidden="true" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4"/></svg>';
const LEAVE = '<svg viewBox="0 0 16 16" aria-hidden="true" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2v4H2M14 6h-4V2M10 14v-4h4M2 10h4v4"/></svg>';
const IDLE_MS = 2500;

let active = null; // the player on show: { stage, button, windowWasFull, idleTimer, ... }

const addStyle = () => {
  if (document.querySelector("style[data-fullscreen-player]")) return;
  const style = document.createElement("style");
  style.dataset.fullscreenPlayer = "";
  style.textContent = STYLE;
  document.head.append(style);
};

const windowFull = () => window.vizorFullscreen?.get?.() ?? Boolean(document.fullscreenElement);
const setWindowFull = async (full) => {
  if (window.vizorFullscreen?.set) return window.vizorFullscreen.set(full);
  try {
    if (full && !document.fullscreenElement) await document.documentElement.requestFullscreen?.();
    else if (!full && document.fullscreenElement) await document.exitFullscreen?.();
  } catch { /* the window stays as it is */ }
  return Boolean(document.fullscreenElement);
};

const showButton = (player, on) => {
  const { button, label, compact } = player;
  if (!button) return;
  const text = on ? "Leave full screen" : label;
  // Compact: the icon alone (rows with no room for words); the name is then the button's accessible label.
  button.innerHTML = `${on ? LEAVE : ENTER}${compact && !on ? "" : `<span>${text}</span>`}`;
  if (compact) button.setAttribute("aria-label", text);
  button.setAttribute("aria-pressed", String(on));
  button.title = on ? "Leave full screen (Esc)" : `Watch this video full screen${player.shortcut ? ` (${player.shortcut})` : ""}`;
};

const wake = () => {
  if (!active) return;
  active.stage.classList.remove("is-idle");
  clearTimeout(active.idleTimer);
  const video = active.video();
  // Controls fade only while the video plays, so a paused frame can be studied with them in reach.
  if (video && !video.paused) active.idleTimer = setTimeout(() => active?.stage.classList.add("is-idle"), IDLE_MS);
};

const mark = (player, on) => {
  const { stage, keep, fill } = player;
  if (stage.tagName === "VIDEO") return;
  for (const child of stage.children) {
    const kept = keep.some((selector) => child.matches(selector));
    const filled = fill && child.matches(fill);
    child.classList.toggle("fs-hidden", on && !kept && !filled);
    child.classList.toggle("fs-keep", on && kept && !filled);
    child.classList.toggle("fs-fill", on && Boolean(filled));
  }
};

// The window leaving full screen after the player did: entering again waits for it (a quick Esc then F).
let leaving = Promise.resolve();

export const exitPlayerFullscreen = async ({ restoreWindow = true } = {}) => {
  if (!active) return;
  const player = active;
  active = null;
  clearTimeout(player.idleTimer);
  player.watcher?.disconnect();
  player.stage.classList.remove("is-player-fullscreen", "is-idle");
  document.documentElement.classList.remove("has-player-fullscreen");
  mark(player, false);
  showButton(player, false);
  if (restoreWindow && !player.windowWasFull) {
    leaving = setWindowFull(false).catch(() => {});
    await leaving;
  }
  player.button?.focus({ preventScroll: true });
};

export const enterPlayerFullscreen = async (player) => {
  if (active) await exitPlayerFullscreen();
  await leaving;
  addStyle();
  // Asked first: in a browser, filling the screen must start while the click still counts as the user's.
  const windowWasFull = windowFull();
  const filling = windowWasFull ? Promise.resolve() : setWindowFull(true);
  active = { ...player, windowWasFull, idleTimer: 0, entering: true };
  // A page that redraws the player (Analyst's "Clear preview") takes it away: leave, or the page stays locked.
  const stage = active.stage;
  active.watcher = new MutationObserver(() => { if (active?.stage === stage && !stage.isConnected) exitPlayerFullscreen(); });
  active.watcher.observe(document.body, { childList: true, subtree: true });
  mark(player, true);
  player.stage.classList.add("is-player-fullscreen");
  document.documentElement.classList.add("has-player-fullscreen");
  showButton(player, true);
  wake();
  const entered = active;
  try { await filling; } finally { entered.entering = false; }
};

// Listening starts with the first button, so pages (and tests) that only import this module are left alone.
let listening = false;
const listen = () => {
  if (listening) return;
  listening = true;
  addStyle();
  // Esc leaves (before the page's own Esc handling); moving the mouse or a key brings the controls back.
  document.addEventListener("keydown", (event) => {
    if (!active) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      exitPlayerFullscreen();
    } else {
      wake();
    }
  }, true);
  document.addEventListener("pointermove", wake, { passive: true });
  document.addEventListener("play", wake, true);
  document.addEventListener("pause", wake, true);
  // In a browser, Esc ends the page's full screen before any key event: leave the player's too, the window is back already.
  document.addEventListener("fullscreenchange", () => {
    if (active && !active.entering && !window.__TAURI__ && !document.fullscreenElement && !active.windowWasFull) exitPlayerFullscreen({ restoreWindow: false });
  });
};

/**
 * A "Watch full screen" button for one player. `stage`: the element laid over the page (the player's block, or the video
 * itself). `fill`: the child holding the video, which takes the spare height; `keep`: the children (selectors) that
 * stay, such as the play controls; every other child of `stage` is hidden while full screen. Answers the button,
 * with `toggle()` for a page's own shortcut. `stage` may be a function, for a player drawn later.
 */
export const fullscreenButton = (stage, { fill = "", keep = [], video, className = "", label = "Watch full screen", shortcut = "", compact = false } = {}) => {
  listen();
  const button = document.createElement("button");
  button.type = "button";
  button.className = `${className} fullscreen-player-button`.trim();
  const resolve = () => (typeof stage === "function" ? stage() : stage);
  const player = {
    get stage() { return resolve(); },
    keep, fill, label, shortcut, compact, button,
    video: () => video ? (typeof video === "function" ? video() : video) : (resolve()?.tagName === "VIDEO" ? resolve() : resolve()?.querySelector("video")),
  };
  showButton(player, false);
  const toggle = () => {
    if (active?.button === button) return exitPlayerFullscreen();
    if (!player.stage) return undefined;
    return enterPlayerFullscreen(player);
  };
  button.addEventListener("click", toggle);
  button.toggle = toggle;
  return button;
};

export const isPlayerFullscreen = () => Boolean(active);

