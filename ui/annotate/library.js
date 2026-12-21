// The Annotate tab: the project's annotate sessions (groups of clips drawn on
// together). The open clip's session shows as a sequence on its timeline (sequence.js).
// Sessions live in the project (app/telestration/clips.py, sessions.json).
import { projectRequest } from "../projects.js";
import { pictureFor, sendPicture } from "../picture-to-annotate.js";

const enc = encodeURIComponent;
export const editorUrl = (projectId, clipId) => `/annotate.html?project=${enc(projectId)}&clip=${enc(clipId)}`;
const sessionsPath = (projectId) => `/api/editor-sessions/${enc(projectId)}`;

export const loadSessions = async (projectId) => (await projectRequest(sessionsPath(projectId))).sessions;

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const seconds = (value) => {
  const total = Math.max(0, Math.round(Number(value) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const day = (iso) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
};

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

const isPicture = (clip) => clip.media === "picture";
// How long a clip is, or "Picture" for a picture (a clip of one frame).
const clipLength = (clip) => (isPicture(clip) ? "Picture" : seconds(clip.duration));

/** "3 clips · 12 drawings · edited 2 Nov"; "2 pictures · ..." for a session of pictures. */
export const sessionSummary = (session) => {
  const drawings = session.clips.reduce((sum, clip) => sum + (clip.drawings || 0), 0);
  const single = session.clips.length === 1;
  const word = session.clips.every(isPicture) ? "picture" : "clip";
  const parts = [single ? clipLength(session.clips[0]) : plural(session.clips.length, word), plural(drawings, "drawing")];
  const edited = day(session.updated_at);
  if (edited) parts.push(`edited ${edited}`);
  return parts.join(" · ");
};

/** List the project's sessions in `root`, with open, rename, remove and delete. */
export async function showLibrary(root, projectId, onStatus = () => {}) {
  const list = root.querySelector("[data-library-list]");
  const empty = root.querySelector("[data-library-empty]");
  const error = root.querySelector("[data-library-error]");
  root.hidden = false;
  const fail = (message) => { error.textContent = message; error.hidden = !message; };

  const render = (sessions) => {
    list.replaceChildren(...sessions.map((session) => sessionCard(session)));
    empty.hidden = sessions.length > 0;
    onStatus(sessions.length ? plural(sessions.length, "session") : "No sessions yet");
  };

  const act = async (action, body, button) => {
    if (button) button.disabled = true;
    fail("");
    try {
      render((await projectRequest(`${sessionsPath(projectId)}/${action}`, body)).sessions);
    } catch (problem) {
      fail(problem.message);
      if (button) button.disabled = false;
    }
  };

  const sessionCard = (session) => {
    const card = el("li", "annotate-session");
    const head = el("div", "annotate-session-head");
    const title = el("h3", "annotate-session-name", session.name);
    const meta = el("p", "annotate-session-meta", sessionSummary(session));
    const open = el("a", "annotate-primary annotate-session-open", session.clips.length > 1 ? "Open session" : "Open");
    open.href = editorUrl(projectId, session.clips[0].id);
    const rename = el("button", "annotate-session-tool", "Rename");
    rename.type = "button";
    rename.onclick = () => renameInline(title, session, rename);
    const remove = el("button", "annotate-session-tool annotate-danger", "Delete");
    remove.type = "button";
    remove.title = "Delete this session and its clips";
    remove.onclick = () => {
      const what = session.clips.length > 1 ? `${session.clips.length} clips and their drawings` : "its clip and drawings";
      if (window.confirm(`Delete "${session.name}"? ${what[0].toUpperCase()}${what.slice(1)} move to the project's editor-trash folder.`)) {
        act("delete", { session_id: session.id }, remove);
      }
    };
    const titleBlock = el("div", "annotate-session-title");
    titleBlock.append(title, meta);
    const tools = el("div", "annotate-session-tools");
    tools.append(open);
    if (!session.pictures) tools.append(addTo(session, card));
    tools.append(rename, remove);
    head.append(titleBlock, tools);
    card.append(head);
    if (session.clips.length === 1) return card; // one clip: the header already says it all

    const clips = el("ol", "annotate-session-clips");
    for (const clip of session.clips) {
      const row = el("li", "annotate-session-clip");
      const link = el("a", "annotate-session-clip-link");
      link.href = editorUrl(projectId, clip.id);
      link.append(el("span", "annotate-session-clip-name", clip.name),
        el("span", "annotate-session-clip-meta", `${clipLength(clip)} · ${plural(clip.drawings || 0, "drawing")}`));
      const drop = el("button", "annotate-session-drop");
      drop.type = "button";
      drop.setAttribute("aria-label", `Remove ${clip.name} from the session`);
      if (isPicture(clip)) drop.title = "Remove this picture (it moves to the project's editor-trash folder)";
      drop.title = "Remove this clip (it moves to the project's editor-trash folder)";
      drop.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>';
      drop.onclick = () => {
        if (window.confirm(`Remove "${clip.name}" and its drawings from this session?`)) act("remove-clip", { clip_id: clip.id }, drop);
      };
      row.append(link, drop);
      clips.append(row);
    }
    card.append(clips);
    return card;
  };

  // "Add from this computer" on a saved session of videos: the chosen videos join the end of it, without opening it.
  // Its own status line, bar and Cancel sit on the card while the copy runs.
  const addTo = (session, card) => {
    const button = el("button", "annotate-session-tool", "Add from this computer");
    button.type = "button";
    button.dataset.sessionAdd = session.id;
    button.title = `Choose one or more videos from this computer to add to the end of "${session.name}" (hold Ctrl, Cmd or Shift to pick several)`;
    button.onclick = async () => {
      if (adding) return;
      adding = true;
      cardsBusy(true);
      add.disabled = true;
      fail("");
      const row = el("div", "annotate-session-adding");
      const status = el("span", "annotate-muted");
      status.setAttribute("role", "status");
      const bar = el("progress", "annotate-library-progress");
      bar.max = 1;
      bar.hidden = true;
      bar.setAttribute("aria-label", `Adding clips to ${session.name}`);
      const stop = el("button", "annotate-session-tool", "Cancel");
      stop.type = "button";
      stop.hidden = true;
      row.append(status, bar, stop);
      card.append(row);
      let result = null;
      try {
        result = await addLocalClips(projectId, session.id, { status, bar, stop });
      } catch (problem) {
        fail(problem.message);
      }
      adding = false;
      add.disabled = false;
      if (!result) {
        // Cancelled or refused: say so on the card for a moment, then leave the card as it was.
        cardsBusy(false);
        if (status.textContent) setTimeout(() => row.remove(), 4000);
        else row.remove();
        return;
      }
      const count = result.clips?.length || 1;
      try {
        render(await loadSessions(projectId));
      } catch (problem) {
        fail(problem.message);
      }
      addStatus.textContent = `Added ${count === 1 ? result.clip.name : `${count} clips`} to "${result.session.name}".`;
    };
    return button;
  };
  let adding = false;

  const renameInline = (title, session, button) => {
    const input = el("input", "annotate-session-rename");
    input.type = "text";
    input.maxLength = 120;
    input.value = session.name;
    input.setAttribute("aria-label", "Session name");
    title.replaceChildren(input);
    button.disabled = true;
    input.focus();
    input.select();
    let done = false;
    const finish = (keep) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      if (keep && name && name !== session.name) act("rename", { session_id: session.id, name });
      else { title.textContent = session.name; button.disabled = false; }
    };
    input.onkeydown = (event) => {
      if (event.key === "Enter") finish(true);
      if (event.key === "Escape") finish(false);
    };
    input.onblur = () => finish(true);
  };

  // Videos already on this computer: the engine opens the system file dialog (several may be chosen), copies them
  // into the project in the background and starts a session with them. The bar shows how far it has got; Cancel
  // stops it and keeps nothing.
  const add = root.querySelector("[data-library-add]");
  const addStatus = root.querySelector("[data-library-add-status]");
  const bar = root.querySelector("[data-library-add-progress]");
  const stop = root.querySelector("[data-library-add-cancel]");
  const idle = (text = "") => { add.disabled = false; addStatus.textContent = text; };

  const cardsBusy = (busy) => { for (const button of root.querySelectorAll("[data-session-add]")) button.disabled = busy; };
  add.onclick = async () => {
    if (adding) return;
    adding = true;
    add.disabled = true;
    cardsBusy(true);
    fail("");
    try {
      const result = await addLocalClips(projectId, null, { status: addStatus, bar, stop });
      if (!result) {
        adding = false;
        cardsBusy(false);
        return idle(addStatus.textContent);
      }
      addStatus.textContent = "Added. Opening it...";
      location.href = editorUrl(projectId, result.clip.id);
    } catch (problem) {
      adding = false;
      cardsBusy(false);
      idle();
      fail(problem.message);
    }
  };

  // A picture already on this computer: the browser reads the file the analyst picks (no path leaves the page),
  // and the engine keeps it in the project as a picture to draw on, in a session of its own.
  const pictureInput = root.querySelector("[data-library-picture]");
  pictureInput.onchange = async () => {
    const file = pictureInput.files[0];
    pictureInput.value = "";
    if (!file) return;
    const label = pictureInput.closest("label");
    label.classList.add("is-busy");
    add.disabled = true;
    fail("");
    addStatus.textContent = `Adding ${file.name}...`;
    try {
      const { clip, session } = await sendPicture(projectId, await pictureFor(file), file.name, "new");
      addStatus.textContent = `Added to the session “${session.name}”. Opening it...`;
      location.href = editorUrl(projectId, clip.id);
    } catch (problem) {
      label.classList.remove("is-busy");
      idle();
      fail(problem.message);
    }
  };

  onStatus("Loading sessions...");
  try {
    render(await loadSessions(projectId));
  } catch (problem) {
    onStatus("Sessions need attention");
    fail(problem.message);
  }
}

/**
 * Add videos from this computer: the engine opens the system file dialog (several may be chosen) and copies them in
 * the background, into session `sessionId` or together into a new one. `status` (text), `bar` (a <progress>) and
 * `stop` (a Cancel button) show how it goes. Resolves to the job's result ({clip, clips, session}), or null when
 * the dialog or the copy was cancelled (nothing is kept then); rejects with the engine's reason.
 */
export async function addLocalClips(projectId, sessionId, { status, bar, stop }) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const done = () => { bar.hidden = true; stop.hidden = true; };
  status.textContent = "Choose one or more videos in the window that opened...";
  try {
    const started = await projectRequest("/api/editor/clips/local",
      sessionId ? { project_id: projectId, session_id: sessionId } : { project_id: projectId });
    if (started.cancelled) {
      status.textContent = "";
      return null;
    }
    const jobId = started.job.id;
    bar.removeAttribute("value"); // no figure yet: the bar moves back and forth
    bar.hidden = false;
    stop.hidden = false;
    stop.disabled = false;
    stop.onclick = async () => {
      stop.disabled = true;
      status.textContent = "Cancelling...";
      try { await projectRequest(`/api/editor-jobs/${jobId}/cancel`, {}); } catch { /* it may have just finished */ }
    };
    for (let job = started.job; ; ) {
      if (job.status === "done") return job.result;
      if (job.status === "failed") throw new Error(job.error || "The clip could not be added.");
      if (job.status === "cancelled") {
        status.textContent = "Cancelled. Nothing was added.";
        return null;
      }
      if (job.progress > 0) bar.value = job.progress;
      if (!stop.disabled) status.textContent = job.progress > 0 ? `Adding ${started.file}... ${Math.round(job.progress * 100)}%` : `Adding ${started.file}...`;
      await sleep(300);
      job = (await projectRequest(`/api/editor-jobs/${jobId}`)).job;
    }
  } finally {
    done();
  }
}
