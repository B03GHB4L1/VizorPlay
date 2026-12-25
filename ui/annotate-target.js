// Where an Annotate button sends its clip or frame: a new session, or any session the project already has (a session
// holds videos, pictures or both). Used by every Annotate button outside the Annotate tab (save-clip.js, filters.js,
// picture-to-annotate.js). With no session to join there is nothing to ask, so it goes straight to a new session.

const enc = encodeURIComponent;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** "3 clips", "2 pictures" or "2 clips, 1 picture": what a session holds. */
export const sessionContents = (clips) => {
  const pictures = clips.filter((clip) => clip?.media === "picture").length;
  const videos = clips.length - pictures;
  return [videos ? plural(videos, "clip") : "", pictures ? plural(pictures, "picture") : ""].filter(Boolean).join(", ");
};

/** The sessions a clip or picture can join: every session with something in it, newest first as the engine lists them. */
export const sessionChoices = (sessions) => (Array.isArray(sessions) ? sessions : [])
  .filter((session) => session && Array.isArray(session.clips) && session.clips.length)
  .map((session) => ({ id: session.id, name: String(session.name || "Session"), detail: sessionContents(session.clips) }));

const loadChoices = async (projectId) => {
  const response = await fetch(`/api/editor-sessions/${enc(projectId)}`);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Could not read the project's annotate sessions.");
  return sessionChoices(result.sessions);
};

let open = null; // the menu on show, so a second press closes it rather than stacking another
let asking = false; // the sessions are being read, for a menu about to show

/**
 * Ask where `count` clip(s) go, in a menu under `anchor`. Resolves to {sessionId: null} for a new session,
 * {sessionId, name} for an existing one, or null when the analyst closes the menu (Esc, a click elsewhere, Tab).
 * When nothing was asked the answer is {sessionId: null, unasked: true}, so a caller can keep its own default.
 * When the project has no session yet it resolves to a new session without asking. If the sessions cannot be
 * read the clip still goes to a new session (what every Annotate button did before sessions could be joined).
 */
export async function chooseSession(projectId, anchor, { count = 1 } = {}) {
  if (open) {
    open.close(null);
    return null;
  }
  if (asking) return null; // a second press before the menu shows: the first one is being answered
  let choices;
  asking = true;
  try {
    choices = await loadChoices(projectId);
  } catch {
    return { sessionId: null, unasked: true };
  } finally {
    asking = false;
  }
  if (!choices.length) return { sessionId: null, unasked: true };
  return new Promise((resolve) => {
    const host = document.fullscreenElement || document.body; // a full-screen player shows only its own subtree
    const menu = document.createElement("div");
    menu.className = "annotate-target";
    menu.setAttribute("role", "menu");
    const title = count > 1 ? `Annotate ${count} clips in` : "Annotate in";
    menu.setAttribute("aria-label", title);
    const heading = document.createElement("p");
    heading.className = "annotate-target-title";
    heading.textContent = title;
    heading.setAttribute("aria-hidden", "true");
    menu.append(heading);
    const item = (label, detail, value) => {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.className = "annotate-target-item";
      const name = document.createElement("span");
      name.className = "annotate-target-name";
      name.textContent = label;
      button.append(name);
      if (detail) {
        const meta = document.createElement("span");
        meta.className = "annotate-target-meta";
        meta.textContent = detail;
        button.append(meta);
      }
      button.addEventListener("click", () => close(value));
      return button;
    };
    const items = [
      item("New session", "", { sessionId: null }),
      ...choices.map((choice) => item(choice.name, choice.detail, { sessionId: choice.id, name: choice.name })),
    ];
    const list = document.createElement("div");
    list.className = "annotate-target-list";
    list.append(...items.slice(1));
    menu.append(items[0], list);
    host.append(menu);

    const place = () => {
      const rect = anchor?.getBoundingClientRect?.() || { left: 16, right: 16, top: 16, bottom: 16 };
      const width = menu.offsetWidth;
      const height = menu.offsetHeight;
      // The page's own width and height, without its scroll bars, so the menu never sits under one.
      const viewWidth = document.documentElement?.clientWidth || window.innerWidth;
      const viewHeight = document.documentElement?.clientHeight || window.innerHeight;
      const left = Math.min(Math.max(8, rect.left), viewWidth - width - 8);
      const below = rect.bottom + 6;
      const top = below + height <= viewHeight - 8 ? below : Math.max(8, rect.top - height - 6);
      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
    };
    place();

    const onKey = (event) => {
      const index = items.indexOf(document.activeElement);
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation(); // the page's own Esc (leave full screen, clear a selection) does not run as well
        close(null);
      } else if (event.key === "Tab") {
        close(null);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        items[(index + step + items.length) % items.length].focus();
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        items[event.key === "Home" ? 0 : items.length - 1].focus();
      }
    };
    const onPointer = (event) => {
      if (!menu.contains(event.target) && !anchor?.contains?.(event.target)) close(null);
    };
    const onAway = () => close(null);
    function close(value) {
      if (open !== handle) return;
      open = null;
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("resize", onAway);
      document.removeEventListener("fullscreenchange", onAway);
      menu.remove();
      if (value === null && anchor?.isConnected) anchor.focus?.();
      resolve(value);
    }
    const handle = { close };
    open = handle;
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("resize", onAway);
    document.addEventListener("fullscreenchange", onAway);
    items[0].focus();
  });
}
