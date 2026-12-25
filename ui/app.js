import { saveProject, flushProject, newProject, rememberProject, projectRequest, beginProjectOperation, deleteButton } from "./projects.js";
import { watchStalls, showProgress } from "./playback-guard.js";
import { createPlayer } from "./player.js?v=8";
import { frameButton } from "./picture-to-annotate.js";
import { fullscreenButton } from "./fullscreen-player.js";
import { coverButton, coverLayer, saveCover } from "./cover-boxes.js";

const body = document.body;
const drawerButton = document.querySelector("[data-drawer-toggle]");
const drawer = document.querySelector("#nav-drawer");
const overlay = document.querySelector("[data-drawer-overlay]");
const toast = document.querySelector("[data-toast]");
const engineState = document.querySelector("[data-engine-state]");
const projectStatus = document.querySelector("[data-project-status]");
const STARTUP_REQUEST_TIMEOUT_MS = 30_000;
let toastTimer;
let cover = null; // the cover box layer over the player, made with the player below
let apiAvailable = false;
let activeMatch = {
  home_team: "", away_team: "", event_count: 0, markers: {},
};

// The source names open the sites in the user's browser (the desktop window
// cannot show other sites). The engine opens only these two fixed addresses.
document.addEventListener("click", async (event) => {
  const link = event.target.closest?.("[data-source-site]");
  if (!link) return;
  event.preventDefault();
  try {
    await window.__TAURI__?.core?.invoke("allow_foreground").catch(() => {});
    const response = await fetch("/api/open-site", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ site: link.dataset.sourceSite }),
    });
    if (!response.ok) throw new Error();
  } catch {
    window.open(link.href, "_blank", "noopener");
  }
});

const apiRequest = async (path, options = {}) => {
  // A video opened before the engine knows what the player decodes could be served in a form it cannot play.
  if (path.startsWith("/api/files/")) await window.vizorCodecsReady;
  const response = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || `Request failed (${response.status})`);
  }
  return payload;
};

const startupRequest = async (label, request) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STARTUP_REQUEST_TIMEOUT_MS);
  try {
    return await request(controller.signal);
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`No response within ${STARTUP_REQUEST_TIMEOUT_MS / 1000} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
};

const setEngineState = (label, connected) => {
  engineState.querySelector("span").textContent = label;
  engineState.classList.toggle("is-offline", !connected);
};

// Every column of the event CSV (the API sends {columns, rows, periods}); the table
// scrolls sideways with the match clock pinned on the left.
// A full match is ~2,000 events by ~90 columns (about 170,000 cells) and every clock cell is
// sticky: building and painting them all took 1-3 s and was redone on each visit to Intake.
// So only the rows in view, plus a few either side, are in the page; empty rows above and below
// keep the scroll bar true. One invisible zero-height row holds the longest value of each column
// so the columns stay as wide as the full table and do not jump while scrolling.
const ROW_SPARE = 12;
const shownValue = (value) => (value === true ? "✓" : value === null || value === false || value === undefined ? "" : String(value));
class EventTable {
  constructor(body, head) {
    this.body = body;
    this.head = head;
    this.scroller = body.closest(".event-table-wrap");
    this.rowHeight = 38; // styles.css; corrected from a drawn row
    this.scroller.addEventListener("scroll", () => this.schedule(), { passive: true });
    new ResizeObserver(() => this.schedule()).observe(this.scroller);
    this.set(null);
  }

  set(table) {
    this.columns = Array.isArray(table?.columns) ? table.columns : [];
    this.rows = Array.isArray(table?.rows) ? table.rows : [];
    this.periods = Array.isArray(table?.periods) ? table.periods : [];
    this.minute = this.columns.indexOf("minute");
    this.second = this.columns.indexOf("second");
    this.type = this.columns.indexOf("type");
    this.texts = new Array(this.rows.length);
    this.shown = this.rows.map((_, index) => index);
    const headRow = document.createElement("tr");
    ["Time", ...this.columns].forEach((name) => {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = name;
      headRow.appendChild(cell);
    });
    this.head.replaceChildren(...(this.columns.length ? [headRow] : []));
    this.sizer = this.columns.length && this.rows.length ? this.sizerRow() : null;
    this.redraw(true);
  }

  values(index) {
    const values = this.rows[index] || [];
    const clock = (column) => String(Number(values[column] || 0)).padStart(2, "0");
    const time = this.minute >= 0 ? `${clock(this.minute)}:${this.second >= 0 ? clock(this.second) : "00"}` : "—";
    return [time, ...values];
  }

  // A row's cells as shown, kept apart so a search never matches across two cells.
  text(index) {
    if (this.texts[index] === undefined) this.texts[index] = this.values(index).map(shownValue).join("\u0001").toLowerCase();
    return this.texts[index];
  }

  // Returns how many rows match.
  filter(query, period) {
    const wanted = query.trim().toLowerCase();
    this.shown = [];
    for (let index = 0; index < this.rows.length; index += 1) {
      if ((period === "all" || String(this.periods[index] ?? "") === period) && (!wanted || this.text(index).includes(wanted))) {
        this.shown.push(index);
      }
    }
    this.redraw(true);
    return this.shown.length;
  }

  cell(value, column, tag) {
    const cell = document.createElement(tag);
    if (column - 1 === this.type && value) {
      const pill = document.createElement("span");
      pill.className = "event-pill";
      pill.textContent = String(value);
      cell.appendChild(pill);
    } else if (value === true) {
      cell.textContent = "✓";
      cell.className = "event-flag";
    } else {
      cell.textContent = shownValue(value);
    }
    return cell;
  }

  row(index) {
    const row = document.createElement("tr");
    row.dataset.period = String(this.periods[index] ?? "");
    this.values(index).forEach((value, column) => {
      const cell = this.cell(value, column, column === 0 ? "th" : "td");
      if (column === 0) cell.scope = "row";
      row.appendChild(cell);
    });
    return row;
  }

  sizerRow() {
    const widest = this.values(0).map(() => "");
    for (let index = 0; index < this.rows.length; index += 1) {
      this.values(index).forEach((value, column) => {
        const shown = shownValue(value);
        if (shown.length > widest[column].length) widest[column] = value === true ? true : shown;
      });
    }
    const row = document.createElement("tr");
    row.className = "event-sizer";
    row.setAttribute("aria-hidden", "true");
    widest.forEach((value, column) => row.appendChild(this.cell(value, column, "td")));
    return row;
  }

  spacer(height) {
    const row = document.createElement("tr");
    row.className = "event-spacer";
    row.setAttribute("aria-hidden", "true");
    const cell = document.createElement("td");
    cell.colSpan = this.columns.length + 1;
    cell.style.height = `${height}px`;
    row.appendChild(cell);
    return row;
  }

  schedule() {
    if (this.pending) return;
    this.pending = requestAnimationFrame(() => { this.pending = 0; this.draw(); });
  }

  redraw(toTop) {
    if (toTop) this.scroller.scrollTop = 0;
    this.drawn = null;
    this.draw();
  }

  draw() {
    const view = this.scroller.clientHeight;
    if (!this.shown.length || !view) {
      // Nothing matches, or the section is closed: no rows in the page.
      if (this.drawn !== "empty") this.body.replaceChildren();
      this.drawn = "empty";
      return;
    }
    const top = Math.max(0, this.scroller.scrollTop - this.head.offsetHeight);
    const first = Math.max(0, Math.floor(top / this.rowHeight) - ROW_SPARE);
    const last = Math.min(this.shown.length, Math.ceil((top + view) / this.rowHeight) + ROW_SPARE);
    if (this.drawn && this.drawn.first === first && this.drawn.last === last) return;
    const parts = [this.sizer];
    if (first > 0) parts.push(this.spacer(first * this.rowHeight));
    for (let position = first; position < last; position += 1) parts.push(this.row(this.shown[position]));
    if (last < this.shown.length) parts.push(this.spacer((this.shown.length - last) * this.rowHeight));
    this.body.replaceChildren(...parts);
    this.drawn = { first, last };
    const measured = parts[first > 0 ? 2 : 1].getBoundingClientRect().height;
    if (measured > 0 && Math.abs(measured - this.rowHeight) > 0.5) {
      this.rowHeight = measured;
      this.redraw(false);
    }
  }
}

const intakeTable = new EventTable(document.querySelector("[data-event-body]"), document.querySelector("[data-event-head]"));
const eventBrowser = document.querySelector(".event-browser");
const showEvents = (table) => {
  intakeTable.set(table);
  filterEvents();
};
eventBrowser.addEventListener("toggle", () => intakeTable.schedule());

const shortTeamName = (name = "") =>
  name
    .trim()
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 3)
    .toUpperCase() || "—";

// The matches this project uses: one tab each, the one being edited marked. Kick-offs and videos
// below belong to the marked match, so each match is set up in its own tab.
const renderMatchTabs = (project) => {
  const list = document.querySelector("[data-match-tabs]");
  const matches = project.matches || [];
  list.replaceChildren(...matches.map((match) => {
    const item = document.createElement("li");
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "match-tab";
    tab.dataset.matchId = match.id;
    const active = match.id === project.match_id;
    tab.setAttribute("aria-pressed", String(active));
    tab.setAttribute("aria-label", `${match.title}${active ? ", being edited" : ""}`);
    const title = document.createElement("strong");
    title.textContent = match.title;
    const state = document.createElement("small");
    const parts = [match.has_events ? `${match.event_count.toLocaleString()} events` : "no events yet",
      match.has_video ? "video" : "no video", match.kickoffs_set ? "kick-offs set" : "kick-offs not set"];
    state.textContent = parts.join(" · ");
    state.classList.toggle("is-incomplete", !match.has_events || !match.has_video || !match.kickoffs_set);
    tab.append(title, state);
    tab.addEventListener("click", () => { if (!active) changeMatches("activate", match.id); });
    item.append(tab);
    if (matches.length > 1) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "match-remove";
      remove.textContent = "×";
      remove.title = "Take this match out of the project (it stays saved)";
      remove.setAttribute("aria-label", `Remove ${match.title} from this project`);
      remove.addEventListener("click", () => changeMatches("remove", match.id));
      item.append(remove);
    }
    return item;
  }));
  refreshSavedMatches(project);
};

// Saved matches not yet in this project, to add without scraping them again.
const refreshSavedMatches = async (project) => {
  const select = document.querySelector("[data-add-saved]");
  try {
    const { matches = [] } = await apiRequest("/api/library");
    const used = new Set((project.matches || []).map((match) => match.id));
    const options = matches.filter((match) => match.csv_path && !used.has(match.id)).map((match) => {
      const option = document.createElement("option");
      option.value = match.id;
      option.textContent = `${match.home_team || "Home"} v ${match.away_team || "Away"} · ${Number(match.event_count || 0).toLocaleString()} events`;
      return option;
    });
    select.replaceChildren(new Option("Add a saved match…", ""), ...options);
    select.disabled = !options.length;
  } catch (error) { select.disabled = true; }
};

// Add, take out or switch to one of the project's matches, then show the result.
const changeMatches = async (action, matchId = "") => {
  if (!apiAvailable || !activeMatch.id) return;
  let finish;
  try {
    await persistIntake();
    await flushProject();
    finish = beginProjectOperation();
    const { project } = await projectRequest(`/api/projects/${encodeURIComponent(activeMatch.id)}/matches`, { action, match_id: matchId });
    await openProject(project);
    if (action === "add" && !matchId) showToast("New match added. Scrape it, import a CSV or choose its video below.");
  } catch (error) { showToast(error.message); }
  finally { finish?.(); }
};
document.querySelector("[data-add-match]").addEventListener("click", () => changeMatches("add"));
document.querySelector("[data-add-saved]").addEventListener("change", (event) => {
  const matchId = event.target.value;
  event.target.value = "";
  if (matchId) changeMatches("add", matchId);
});

const renderMatch = (match) => {
  activeMatch = { ...match };
  showCover(match.cover_boxes);
  if (match.id) rememberProject(match);
  if (match.matches) renderMatchTabs(match);
  document.querySelector("#match-url").value = match.source_url || "";
  document.querySelector("[data-home-team]").textContent =
    match.home_team || "Home";
  document.querySelector("[data-away-team]").textContent =
    match.away_team || "Away";
  const homeScore = Number(match.home_score || 0);
  const awayScore = Number(match.away_score || 0);
  document.querySelector("[data-home-score]").textContent = homeScore;
  document.querySelector("[data-away-score]").textContent = awayScore;
  document.querySelector("[data-score-status]").textContent =
    match.score_status || "FT";
  document.querySelector(".team-badge.arsenal").textContent = (
    match.home_team || "H"
  )
    .trim()
    .charAt(0)
    .toUpperCase();
  document.querySelector(".team-badge.newcastle").textContent = (
    match.away_team || "A"
  )
    .trim()
    .charAt(0)
    .toUpperCase();
  document.querySelector("[data-frame-home]").textContent = shortTeamName(
    match.home_team,
  );
  document.querySelector("[data-frame-away]").textContent = shortTeamName(
    match.away_team,
  );
  document.querySelector("[data-frame-score]").textContent =
    `${homeScore} - ${awayScore}`;
  const count = Number(match.event_count || 0).toLocaleString();
  document.querySelector("[data-event-count]").textContent =
    `${count} events found`;
  document.querySelector("[data-row-count]").textContent = `${count} rows`;
  document.querySelector(".ticket-foot span:last-child").textContent = match.csv_path ? "Data saved locally" : "No match loaded";
  document.querySelector(".event-footer span").textContent = match.csv_path ? `${count} saved rows` : "No event data";
  if (match.events) showEvents(match.events);
  if (match.markers) {
    document
      .querySelectorAll(".period-selector [data-period]")
      .forEach((button) => {
        const marker = match.markers[button.dataset.period];
        button.dataset.marker = marker || "00:00:00";
        button.dataset.markerSet = String(Boolean(marker));
      });
    const hasExtraTime = Boolean(match.had_extra_time || match.markers.ET1 || match.markers.ET2);
    document.querySelector("[data-extra-time]").checked = hasExtraTime;
    document.querySelector("[data-penalties]").checked = Boolean(
      match.had_penalties || match.markers.PEN,
    );
    setOptionalPeriods();
    const activePeriod = document.querySelector(".period-selector .is-active");
    if (activePeriod) updateMarkerTime(activePeriod.dataset.marker);
  }
};

const renderHistory = (matches) => {
  const list = document.querySelector("[data-recent-list]");
  list.replaceChildren();
  matches.forEach((match, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "recent-row";

    const number = document.createElement("span");
    number.className = "recent-index";
    number.textContent = String(index + 1).padStart(2, "0");

    const details = document.createElement("span");
    const title = document.createElement("strong");
    title.textContent = match.project_name || `${match.home_team || "Home"} vs ${match.away_team || "Away"}`;
    const subtitle = document.createElement("small");
    const updated = match.updated_at
      ? new Date(match.updated_at).toLocaleString([], {
          dateStyle: "medium",
          timeStyle: "short",
        })
      : "Saved locally";
    subtitle.textContent = `${Number(match.event_count || 0).toLocaleString()} events · ${updated}`;
    details.append(title, subtitle);

    const state = document.createElement("span");
    state.className = `recent-state${match.status === "complete" ? " done" : ""}`;
    state.textContent =
      match.status === "complete" ? "Complete" : "In progress";
    const arrow = document.createElement("i");
    arrow.textContent = "↗";
    button.append(number, details, state, arrow);
    button.addEventListener("click", async () => {
      try { await flushProject(); await openProject(match); }
      catch (error) { showToast(error.message); return; }
      document
        .querySelector(".workspace")
        .scrollIntoView({ behavior: "smooth", block: "start" });
    });
    const item = document.createElement("div");
    item.className = "recent-item";
    item.append(button, deleteButton(match));
    list.appendChild(item);
  });
};

document.addEventListener("vizorplay:project-deleted", async ({ detail }) => {
  try {
    const projects = detail.projects || [];
    if (detail.wasActive && !projects.length) {
      // The last project went; start a fresh one so Intake always has one open.
      const fresh = await newProject();
      projects.push(fresh);
    }
    renderHistory(projects);
    if (detail.wasActive) await openProject(projects[0]);
    showToast("Project deleted. Its matches stay saved.");
  } catch (error) { showToast(error.message); }
});

const connectApi = async () => {
  let stage = "Connecting to the engine";
  let engineConnected = false;
  try {
    projectStatus.textContent = stage;
    await startupRequest(stage, (signal) => apiRequest("/api/health", { signal }));
    engineConnected = true;
    apiAvailable = true;
    setEngineState("Engine ready — loading project...", true);
    stage = "Loading saved projects";
    projectStatus.textContent = stage;
    const result = await startupRequest(stage, (signal) => apiRequest("/api/projects", { signal }));
    renderHistory(result.projects || []);
    const requested = new URLSearchParams(location.search).get("project") || sessionStorage.getItem("clipmaker.active-match");
    let project = result.projects.find((item) => item.id === requested) || result.projects[0];
    if (!project) {
      stage = "Creating a new project";
      projectStatus.textContent = stage;
      project = await startupRequest(stage, (signal) => newProject(signal));
    }
    stage = "Opening the saved project";
    projectStatus.textContent = stage;
    await startupRequest(stage, (signal) => openProject(project, signal));
    setEngineState("Engine ready", true);
    projectStatus.textContent = "Saved locally";
    document.querySelector("[data-new-project]").disabled = false;
    document.querySelector("main").inert = false;
  } catch (error) {
    setEngineState(engineConnected ? "Engine ready — project retrying..." : "Engine unavailable — retrying...", engineConnected);
    projectStatus.textContent = `${stage}: ${error.message}`;
    showToast(`${stage}: ${error.message}`);
    if (!engineConnected) document.querySelector("main").inert = false;
    setTimeout(connectApi, 3000);
  }
};

const showToast = (message) => {
  toast.textContent = message;
  toast.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 2600);
};

const setDrawer = (open) => {
  body.classList.toggle("drawer-open", open);
  drawerButton.setAttribute("aria-expanded", String(open));
  drawer.setAttribute("aria-hidden", String(!open));
  drawer.inert = !open;
  if (open) drawer.querySelector("button, a")?.focus();
  else if (drawer.contains(document.activeElement)) drawerButton.focus();
};

drawerButton.addEventListener("click", () =>
  setDrawer(!body.classList.contains("drawer-open")),
);
overlay.addEventListener("click", () => setDrawer(false));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") setDrawer(false);
});
document
  .querySelectorAll(".drawer-link")
  .forEach((link) => link.addEventListener("click", () => setDrawer(false)));

// The VizorPlay screen stays up a moment after the page loads, then peels away
// (styles.css .page-wipe). The engine connects straight away underneath it.
const WIPE_HOLD_MS = 1200;
const startPage = () => {
  connectApi();
  setTimeout(() => requestAnimationFrame(() => body.classList.add("is-loaded")), WIPE_HOLD_MS);
};
// This script waits for the video player further down (a top-level await), so the page may have finished
// loading before it gets here: WebKitGTK on Linux does not hold the load event for it. Start now if so.
if (document.readyState === "complete") startPage();
else window.addEventListener("load", startPage, { once: true });

document
  .querySelector("[data-fetch]")
  .addEventListener("click", async (event) => {
    const button = event.currentTarget;
    let finish;
    button.textContent = "···";
    document.querySelector("[data-match-ticket]").style.opacity = ".35";
    try {
      if (!apiAvailable) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        showToast("Design preview: connect the local engine for live scraping");
      } else {
        const url = document.querySelector("#match-url").value.trim();
        await flushProject();
        finish = beginProjectOperation();
        const result = await apiRequest("/api/scrape", {
          method: "POST",
          body: JSON.stringify({ url, project_id: activeMatch.id }),
        });
        renderMatch(result.match);
        document.querySelector(".event-browser").open = true;
        showToast(
          `${Number(result.match.event_count).toLocaleString()} events loaded from Python`,
        );
      }
      button.textContent = "✓";
      document.querySelector("[data-match-ticket]").style.opacity = "1";
    } catch (error) {
      button.textContent = "↗";
      document.querySelector("[data-match-ticket]").style.opacity = "1";
      showToast(error.message);
    } finally { finish?.(); }
  });

document.querySelector("[data-batch-fetch]").addEventListener("click", async (event) => {
  const urls = document.querySelector("[data-batch-urls]").value.split(/\r?\n/).map((url) => url.trim()).filter(Boolean);
  if (!urls.length || urls.length > 20) { showToast("Enter between 1 and 20 match URLs."); return; }
  const button = event.currentTarget;
  const output = document.querySelector("[data-batch-status]");
  button.disabled = true;
  const completed = [];
  const errors = [];
  let finish;
  try {
    await persistIntake();
    await flushProject();
    finish = beginProjectOperation();
    // Every match goes into this project: its kick-offs and videos are set per match in the tabs.
    let current = { ...activeMatch };
    for (const [index, url] of urls.entries()) {
      output.textContent = `Scraping ${index + 1} of ${urls.length}...`;
      try {
        if ((current.matches || []).some((match) => match.source_url === url)) { errors.push(`${index + 1}: already in this project`); continue; }
        if (current.csv_path) current = (await projectRequest(`/api/projects/${encodeURIComponent(current.id)}/matches`, { action: "add" })).project;
        await saveProject(current.id, { source_url: url });
        const result = await apiRequest("/api/scrape", { method: "POST", body: JSON.stringify({ url, project_id: current.id }) });
        current = { ...result.match };
        completed.push(result.match);
      } catch (error) { errors.push(`${index + 1}: ${error.message}`); }
    }
    output.textContent = `${completed.length} ${completed.length === 1 ? "match" : "matches"} added to this project. ${errors.join("; ")}`.trim();
    const result = await projectRequest("/api/projects");
    renderHistory(result.projects);
    if (completed.length) {
      // Open the first of them so its kick-offs can be set; the others are one click away in the tabs.
      const first = await projectRequest(`/api/projects/${encodeURIComponent(current.id)}/matches`, { action: "activate", match_id: completed[0].match_id });
      await openProject(first.project);
    }
  } catch (error) { showToast(error.message); }
  finally { finish?.(); button.disabled = false; }
});
const matchVideo = document.querySelector("[data-match-video]");
// The app's own player on Windows and macOS (ui/player.js); the web view's player elsewhere.
await createPlayer(matchVideo);
const nativePlayback = matchVideo.player.native;
// Frame to Annotate: the frame on show, as a picture to draw on in Annotate (ui/picture-to-annotate.js).
{
  const button = frameButton(matchVideo, {
    name: () => `${activeMatch.home_team || "Home"} v ${activeMatch.away_team || "Away"}`,
    className: "",
    projectId: () => activeMatch.id,
    onStatus: (text, failed) => { if (failed) showToast(text); },
  });
  button.disabled = true; // until footage is loaded, like the other player controls
  document.querySelector("[data-player-controls]").append(button);
}
// Full screen: the footage with its controls and timeline over the whole screen (F toggles).
const intakeFullscreen = fullscreenButton(document.querySelector("[data-preview]"), {
  fill: ".match-frame", keep: [".preview-top", ".player-controls", ".timeline"], video: matchVideo, shortcut: "F", compact: true,
});
intakeFullscreen.disabled = true; // until footage is loaded, like the other player controls
document.querySelector("[data-player-controls]").append(intakeFullscreen);
const matchFrame = document.querySelector(".match-frame");
// Cover boxes: parts of the picture blurred or blacked out in every clip cut from this match (ui/cover-boxes.js).
cover = coverLayer(matchFrame, matchVideo, {
  onChange: (boxes) => {
    const matchId = activeMatch.match_id;
    saveCover(matchId, boxes)
      .then((saved) => { if (activeMatch.match_id === matchId) activeMatch.cover_boxes = saved; })
      .catch((error) => showToast(error.message));
  },
});
cover.setBoxes(activeMatch.cover_boxes || []);
{
  const button = coverButton(cover, matchFrame);
  button.disabled = true; // until footage is loaded, like the other player controls
  document.querySelector("[data-player-controls]").append(button);
}
const previewName = document.querySelector(".preview-top span:first-child");
const previewDuration = document.querySelector(".preview-top span:last-child");
let videoUrl;
// Where to put the playhead once a reloaded period video is ready.
let pendingSeek = null;

const showSelectedVideo = ({ name, size, url, path, needs_preparing: slow, can_repackage: repackage, playback, problem }, save = true) => {
  if (videoUrl?.startsWith("blob:")) URL.revokeObjectURL(videoUrl);
  videoUrl = url;
  matchVideo.src = videoUrl;
  matchFrame.classList.add("has-video");
  document.querySelector("[data-file-row]").hidden = false;
  document.querySelector("[data-file-count]").textContent = "1 file";
  document.querySelector(".file-info strong").textContent = name;
  document.querySelector(".file-info strong").title = name;
  document.querySelector(".file-info small").textContent =
    `${(size / 1073741824).toFixed(1)} GB · local file`;
  previewName.textContent = name;
  previewName.title = name;
  setPlayerEnabled(true);
  // The app's own player opens these files directly: nothing to prepare or repackage.
  showPrepareNote(nativePlayback ? "" : slow ? "prepare" : repackage ? "repackage" : "");
  if (save) {
    activeMatch.video_name = name;
    activeMatch.video_path = path || "";
  }
  if (save) persistIntake();
  // Formats the player cannot open are converted a few seconds at a time as they play; a codec it lacks
  // that cannot be converted for it is explained (app/playback.py, ui/codecs.js).
  showToast(problem || (playback === "hls"
    ? "Footage is used where it is and never leaves this device. This format is converted for this player as it plays."
    : "Footage is used where it is. It is not copied and never leaves this device."));
};

// A video saved from a web stream in thousands of pieces takes the player many seconds to
// open. The engine can rearrange it losslessly and swap it in under the same name.
const prepareNote = document.querySelector("[data-prepare-note]");
const prepareText = prepareNote.querySelector("[data-prepare-text]");
const prepareBar = prepareNote.querySelector("[data-prepare-progress]");
const prepareStart = prepareNote.querySelector("[data-prepare-start]");
const prepareStop = prepareNote.querySelector("[data-prepare-stop]");
const prepareIntro = prepareText.textContent;
const prepareStartLabel = prepareStart.textContent;
const repackageIntro = "This format plays by converting on the fly. Save an MP4 copy beside it for instant loading and scrubbing: the picture is copied as it is, and your original file is kept.";
let prepareMode = ""; // "" | "prepare" | "repackage"
let preparing = null; // { job, match, mode }

function showPrepareNote(mode) {
  if (preparing) return; // the running job owns the note until it ends
  prepareMode = mode === true ? "prepare" : (mode || "");
  prepareNote.hidden = !prepareMode;
  prepareText.textContent = prepareMode === "repackage" ? repackageIntro : prepareIntro;
  prepareStart.textContent = prepareMode === "repackage" ? "Save MP4 copy" : prepareStartLabel;
  prepareBar.hidden = true;
  prepareStart.hidden = false;
  prepareStart.disabled = false;
  prepareStop.hidden = true;
}

const reopenMainVideo = async (matchId, seconds) => {
  const result = await apiRequest("/api/files/reopen", { method: "POST", body: JSON.stringify({ match_id: matchId }) });
  if (activeMatch.id !== matchId) return;
  pendingSeek = seconds;
  showSelectedVideo(result.file, false);
};

prepareStart.addEventListener("click", async () => {
  const matchId = activeMatch.id;
  const mode = prepareMode || "prepare";
  if (!matchId || preparing) return;
  const seconds = matchVideo.currentTime || 0;
  prepareStart.disabled = true;
  try {
    await flushProject();
    // Let go of the file while preparing or repackaging.
    matchVideo.pause();
    matchVideo.removeAttribute("src");
    matchVideo.load();
    const { job } = await apiRequest("/api/files/prepare", { method: "POST", body: JSON.stringify({ match_id: matchId, mode }) });
    preparing = { job, match: matchId, mode };
    prepareStart.hidden = true;
    prepareStop.hidden = false;
    prepareStop.disabled = false;
    prepareBar.hidden = false;
    let current = job;
    while (current.status === "running") {
      const shown = Math.round((current.progress || 0) * 100);
      prepareBar.value = shown;
      prepareText.textContent = mode === "repackage"
        ? `Saving an MP4 copy of ${current.name}: ${shown}%. Your original file stays untouched.`
        : `Preparing ${current.name} for fast loading: ${shown}%. You can keep working; the player comes back when it is done.`;
      await new Promise((resolve) => setTimeout(resolve, 700));
      current = (await apiRequest(`/api/files/prepare/${current.id}`)).job;
    }
    preparing = null;
    if (current.status === "done") {
      if (mode === "repackage" && current.output_path) {
        activeMatch.video_path = current.output_path;
        activeMatch.video_name = current.output_name || activeMatch.video_name;
        showToast(`Saved ${current.output_name || "the MP4 copy"}: it now opens straight away.`);
      } else {
        showToast("Video prepared: it now opens straight away.");
      }
    } else {
      showToast(current.error || "Preparing stopped. The video is unchanged.");
    }
    if (activeMatch.id === matchId) await reopenMainVideo(matchId, seconds);
  } catch (error) {
    preparing = null;
    showToast(error.message);
    if (activeMatch.id === matchId) await reopenMainVideo(matchId, seconds).catch(() => {});
  }
});

prepareStop.addEventListener("click", async () => {
  if (!preparing) return;
  prepareStop.disabled = true;
  try { await apiRequest(`/api/files/prepare/${preparing.job.id}/cancel`, { method: "POST", body: "{}" }); }
  catch (error) { showToast(error.message); }
});

// The system's own file dialog (engine): VizorPlay keeps the video's path and never copies it.
const pickVideo = (period = "1H") => apiRequest("/api/files/video", { method: "POST", body: JSON.stringify({ period }) });

// A saved video that is not where it was (moved, renamed, drive unplugged): say so next to its name.
const showMissingVideo = (name, message) => {
  const row = document.querySelector("[data-file-row]");
  row.hidden = false;
  row.classList.add("is-missing");
  row.querySelector(".file-info strong").textContent = name || "Saved video";
  row.querySelector(".file-info strong").title = message;
  row.querySelector(".file-info small").textContent = "Not found · choose match footage to find it again";
  row.querySelector(".file-ready").textContent = "Missing";
  showToast(message);
};

document
  .querySelector("[data-dropzone]")
  .addEventListener("click", async () => {
    if (!apiAvailable) {
      showToast("Design preview: connect the local engine to choose footage");
      return;
    }
    let finish;
    try {
      await flushProject();
      finish = beginProjectOperation();
      const result = await pickVideo("1H");
      if (!result.cancelled) showSelectedVideo(result.file);
    } catch (error) {
      showToast(error.message);
    } finally { finish?.(); }
  });

const importFile = async (file) => {
  if (!activeMatch.id || !apiAvailable) throw new Error("The local engine must be connected before importing.");
  const response = await fetch(`/api/files/upload?project=${encodeURIComponent(activeMatch.id)}`, {
    method: "POST", headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name) }, body: file,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Could not import file.");
  return result;
};

document.querySelector("[data-csv-input]").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  let finish;
  try { await flushProject(); finish = beginProjectOperation(); renderMatch((await importFile(file)).match); showToast("Match data imported and saved locally"); }
  catch (error) { showToast(error.message); }
  finally { finish?.(); }
  event.target.value = "";
});
const showPeriodFile = (period, path, missing = "") => {
  const span = document.querySelector(`[data-period-file="${period}"]`);
  span.textContent = (path || "").split(/[\\/]/).pop() + (path && missing ? " · not found" : "");
  span.title = missing || path || "";
  span.classList.toggle("is-missing", Boolean(path && missing));
};
document.querySelectorAll("[data-period-video]").forEach((button) => button.addEventListener("click", async () => {
  if (!apiAvailable || !activeMatch.id) { showToast("The local engine must be connected before choosing a video."); return; }
  const period = button.dataset.periodVideo;
  let finish;
  try {
    await flushProject();
    finish = beginProjectOperation();
    const result = await pickVideo(period);
    if (result.cancelled) return;
    activeMatch.period_videos = { ...(activeMatch.period_videos || {}), [period]: result.file.path };
    showPeriodFile(period, result.file.path);
    await saveProject(activeMatch.id, { period_videos: activeMatch.period_videos });
    renderTimelineMarkers();
  } catch (error) { showToast(error.message); }
  finally { finish?.(); }
}));
document.querySelectorAll("[data-remove-period]").forEach((button) => button.addEventListener("click", async () => {
  const period = button.dataset.removePeriod;
  delete (activeMatch.period_videos || {})[period];
  showPeriodFile(period, "");
  renderTimelineMarkers();
  try { await saveProject(activeMatch.id, { period_videos: activeMatch.period_videos || {} }); }
  catch (error) { showToast(error.message); }
}));
matchVideo.addEventListener("loadedmetadata", () => {
  previewDuration.textContent = formatTime(matchVideo.duration);
  matchVideo.playbackRate = Number(playbackRate.value);
  renderTimelineMarkers();
  if (pendingSeek !== null) setScrubTime(pendingSeek);
  pendingSeek = null;
  syncPlaybackUi();
});
// A file that froze or stalled in the player: on Windows the engine reloads the original at the same spot;
// on Mac/Linux it converts it (HLS) from now on.
const progress = showProgress(matchVideo, matchFrame);
// The app's own player does not freeze on formats the web view's player cannot handle.
if (!nativePlayback) watchStalls(matchVideo, async (url) => {
  const at = matchVideo.currentTime;
  progress.say("Refreshing playback", "The video stalled in the player, so VizorPlay is recovering it.");
  try {
    const { file, changed, action } = await apiRequest("/api/files/convert", { method: "POST", body: JSON.stringify({ url }) });
    if (!changed) { // already in the safest form or recently reloaded: keep waiting
      progress.clear();
      showToast(file.playback === "hls"
        ? "This video is slow to respond. It is already being converted, so give it a moment."
        : "This video is slow to respond. Give it a moment or seek again.");
      return;
    }
    if (action !== "reload" && file.playback !== "hls") throw new Error("This video froze in the player and cannot be converted on this computer.");
    pendingSeek = at;
    showSelectedVideo(file, false);
    showToast(action === "reload"
      ? "The player stalled, so the video was reloaded at the same spot."
      : "This video froze in the player, so it is now converted in a safer way.");
    progress.clear();
  } catch (error) { progress.clear(); showToast(error.message); }
});
// Declared before the player (renderMatch can run first); the layer exists by the time a match opens.
function showCover(boxes) {
  if (!cover) return;
  if (cover.editing) cover.edit(false);
  cover.setBoxes(boxes || []);
}

const clearFootage = () => {
  showPrepareNote(false);
  document.querySelector("[data-file-row]").hidden = true;
  document.querySelector("[data-file-row]").classList.remove("is-missing");
  document.querySelector(".file-ready").textContent = "Ready";
  matchVideo.pause();
  matchVideo.removeAttribute("src");
  matchFrame.classList.remove("has-video");
  if (videoUrl?.startsWith("blob:")) URL.revokeObjectURL(videoUrl);
  videoUrl = undefined;
  activeMatch.video_name = "";
  activeMatch.video_path = "";
  document.querySelector("[data-file-count]").textContent = "No file";
  setPlayerEnabled(false);
  pendingSeek = null;
  previewName.textContent = "No footage selected";
  previewDuration.textContent = "--:--:--";
  previewSeconds = 0;
  renderTimeline();
};
document.querySelector(".remove-button").addEventListener("click", () => {
  clearFootage();
  persistIntake();
  showToast("Video removed from this project");
});
document
  .querySelector("[data-new-project]")
  .addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await persistIntake();
      await openProject(await newProject());
      const result = await projectRequest("/api/projects");
      renderHistory(result.projects);
      showToast("New local project created");
    } catch (error) { showToast(error.message); }
    finally { button.disabled = false; }
  });

const getActiveMarkers = () => {
  const markers = {};
  document
    .querySelectorAll(".period-selector [data-period]")
    .forEach((button) => {
      if (!button.disabled && button.dataset.markerSet === "true")
        markers[button.dataset.period] = button.dataset.marker;
    });
  return markers;
};

const persistIntake = () => {
  if (!apiAvailable || !activeMatch.id) return Promise.resolve();
  const period = document.querySelector(".period-selector .is-active");
  const clock = document.querySelector("[data-time]").value.trim();
  if (period && /^\d{1,3}:[0-5]\d:[0-5]\d$/.test(clock) && clock !== period.dataset.marker) {
    period.dataset.marker = clock;
    period.dataset.markerSet = "true";
  }
  const patch = {
    project_name: document.querySelector("[data-project-name]").value.trim() || "Untitled project",
    source_url: document.querySelector("#match-url").value.trim(),
    markers: getActiveMarkers(), video_path: activeMatch.video_path || "",
    video_name: activeMatch.video_name || "",
    had_extra_time: document.querySelector("[data-extra-time]").checked,
    had_penalties: document.querySelector("[data-penalties]").checked,
  };
  activeMatch = { ...activeMatch, ...patch };
  const saving = saveProject(activeMatch.id, patch);
  saving.catch((error) => showToast(error.message));
  return saving;
};

const openProject = async (project, signal) => {
  clearFootage();
  showEvents(null);
  document.querySelector("[data-event-search]").value = "";
  document.querySelector("[data-period-filter]").value = "all";
  document.querySelector(".event-footer span").textContent = "No event data";
  document.querySelector(".ticket-meta span:first-child").textContent = "Saved match";
  document.querySelector(".ticket-meta span:last-child").textContent = "";
  document.querySelector(".ticket-foot span:last-child").textContent = project.csv_path ? "Data saved locally" : "No match loaded";
  renderMatch(project);
  document.querySelectorAll("[data-period-file]").forEach((span) => showPeriodFile(span.dataset.periodFile, project.period_videos?.[span.dataset.periodFile]));
  const url = new URL(location.href);
  url.searchParams.set("project", project.id);
  history.replaceState({}, "", url);
  if (project.csv_path) {
    try {
      const result = await apiRequest("/api/events", { method: "POST", body: JSON.stringify({ csv_path: project.csv_path }), signal });
      if (activeMatch.id !== project.id) return;
      showEvents(result.events);
      document.querySelector(".event-footer span").textContent = `${result.event_count.toLocaleString()} saved rows`;
      if (Number.isInteger(result.home_score) && Number.isInteger(result.away_score)
          && (result.home_score !== Number(project.home_score || 0) || result.away_score !== Number(project.away_score || 0))) {
        activeMatch = { ...activeMatch, home_score: result.home_score, away_score: result.away_score };
        document.querySelector("[data-home-score]").textContent = result.home_score;
        document.querySelector("[data-away-score]").textContent = result.away_score;
        document.querySelector("[data-frame-score]").textContent = `${result.home_score} - ${result.away_score}`;
      }
    } catch (error) {
      if (error.name === "AbortError") throw error;
      if (activeMatch.id === project.id) showToast("Saved event data is unavailable. Import the CSV or scrape the match again.");
    }
  }
  if (project.video_path) {
    try {
      const result = await apiRequest("/api/files/reopen", { method: "POST", body: JSON.stringify({ match_id: project.id }), signal });
      if (activeMatch.id !== project.id) return;
      showSelectedVideo(result.file, false);
    } catch (error) {
      if (error.name === "AbortError") throw error;
      if (activeMatch.id === project.id) showMissingVideo(project.video_name || project.video_path.split(/[\\/]/).pop(), error.message);
    }
  }
  // Separate period videos: flag any that are no longer where they were.
  Object.entries(project.period_videos || {}).filter(([, path]) => path).forEach(([period, path]) => {
    apiRequest("/api/files/reopen", { method: "POST", body: JSON.stringify({ match_id: project.id, period }) })
      .catch((error) => { if (activeMatch.id === project.id) showPeriodFile(period, path, error.message); });
  });
};

let intakeSaveTimer;
const persistIntakeSoon = () => {
  clearTimeout(intakeSaveTimer);
  intakeSaveTimer = setTimeout(persistIntake, 350);
};
document.querySelector("[data-project-name]").addEventListener("change", () => { clearTimeout(intakeSaveTimer); persistIntake(); });
document.querySelector("#match-url").addEventListener("change", () => { clearTimeout(intakeSaveTimer); persistIntake(); });
document.querySelector("[data-project-name]").addEventListener("input", persistIntakeSoon);
document.querySelector("#match-url").addEventListener("input", persistIntakeSoon);

document
  .querySelector("[data-continue]")
  .addEventListener("click", async () => {
    if (!apiAvailable) {
      showToast("Design preview: timeline confirmation is ready to connect");
      return;
    }
    try {
      if (!activeMatch.csv_path && !(activeMatch.matches || []).some((match) => match.has_events)) throw new Error("Scrape or import event data before filtering.");
      await persistIntake();
      await flushProject();
      sessionStorage.setItem("clipmaker.active-match", activeMatch.id);
      window.location.href = `/filters.html?match=${encodeURIComponent(activeMatch.id)}`;
    } catch (error) {
      showToast(error.message);
    }
  });

const timeline = document.querySelector("[data-timeline]");
const playhead = document.querySelector("[data-playhead]");
const markerInput = document.querySelector("[data-time]");
const playbackTime = document.querySelector("[data-timeline-time]");
const timelineStart = document.querySelector("[data-timeline-start]");
const timelineEnd = document.querySelector("[data-timeline-end]");
const timelineMarkers = document.querySelector("[data-timeline-markers]");
const playerToggle = document.querySelector("[data-player-toggle]");
const playbackRate = document.querySelector("[data-playback-rate]");
const muteButton = document.querySelector("[data-mute]");
const setKickoffButton = document.querySelector("[data-set-marker]");
const periodLabels = {
  "1H": "First-half kick-off",
  "2H": "Second-half kick-off",
  ET1: "Extra-time first-half kick-off",
  ET2: "Extra-time second-half kick-off",
  PEN: "First penalty kick",
};
const updateMarkerTime = (value) => {
  markerInput.value = value;
};
const scrubCursor = document.querySelector(".scrub-cursor");
let scrubbing = false;
// Seconds shown when no footage is loaded (design preview), a zoomed view's
// width in seconds (0 = whole video) and where that view starts.
let previewSeconds = 0;
let zoomSpan = 0;
let viewStart = 0;
// One frame, measured from playback where the webview supports it.
const DEFAULT_FRAME_STEP = 1 / 25;
let measuredFrameStep = null;
const frameStep = () => measuredFrameStep || DEFAULT_FRAME_STEP;
const formatTime = (seconds) => {
  const safeSeconds = Number.isFinite(seconds)
    ? Math.max(0, Math.round(seconds))
    : 0;
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const secs = safeSeconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
};
// Playhead readout with tenths, so frame steps visibly move it.
const formatPreciseTime = (seconds) => {
  const tenths = Math.floor((Number.isFinite(seconds) ? Math.max(0, seconds) : 0) * 10);
  return `${formatTime(Math.floor(tenths / 10))}.${tenths % 10}`;
};
const parseClock = (value) =>
  String(value).split(":").reduce((total, part) => total * 60 + Number(part), 0);
const hasVideo = () => matchFrame.classList.contains("has-video");
const hasDuration = () =>
  hasVideo() && Number.isFinite(matchVideo.duration) && matchVideo.duration > 0;
const videoDuration = () => (hasDuration() ? matchVideo.duration : 600);
const currentSeconds = () =>
  hasVideo() && Number.isFinite(matchVideo.currentTime) ? matchVideo.currentTime : previewSeconds;
const activePeriodButton = () => document.querySelector(".period-selector .is-active");

// The part of the video the timeline shows. A zoomed view follows the
// playhead when it leaves the window (playback, steps, marker jumps).
const timelineView = (current = currentSeconds()) => {
  const duration = videoDuration();
  if (!zoomSpan || zoomSpan >= duration) {
    viewStart = 0;
    return { start: 0, span: duration };
  }
  if (current < viewStart || current > viewStart + zoomSpan) viewStart = current - zoomSpan / 2;
  viewStart = Math.max(0, Math.min(viewStart, duration - zoomSpan));
  return { start: viewStart, span: zoomSpan };
};
const viewPercent = (seconds, view) => ((seconds - view.start) / view.span) * 100;
const renderTimeline = () => {
  const current = currentSeconds();
  const view = timelineView(current);
  playhead.style.left = `${Math.max(0, Math.min(100, viewPercent(current, view)))}%`;
  playbackTime.textContent = formatPreciseTime(current);
  timelineStart.textContent = formatTime(view.start);
  timelineEnd.textContent = hasDuration() ? formatTime(view.start + view.span) : "--:--:--";
  timelineMarkers.querySelectorAll("[data-marker-seconds]").forEach((marker) => {
    const percent = viewPercent(Number(marker.dataset.markerSeconds), view);
    marker.hidden = percent < 0 || percent > 100;
    marker.style.left = `${percent}%`;
  });
};
// Periods whose kick-off lies in the loaded file: a period with its own video
// file shows only its own marker; otherwise every period sharing the main video.
const periodsInLoadedVideo = () => {
  const own = activeMatch.period_videos || {};
  const active = activePeriodButton()?.dataset.period;
  if (active && own[active]) return new Set([active]);
  return new Set(Object.keys(periodLabels).filter((period) => !own[period]));
};
const renderTimelineMarkers = () => {
  const periods = periodsInLoadedVideo();
  const active = activePeriodButton();
  timelineMarkers.replaceChildren();
  document.querySelectorAll(".period-selector [data-period]").forEach((button) => {
    const period = button.dataset.period;
    if (button.disabled || button.dataset.markerSet !== "true" || !periods.has(period)) return;
    const marker = document.createElement("button");
    marker.type = "button";
    marker.className = `timeline-marker${button === active ? " is-active" : ""}`;
    marker.dataset.markerSeconds = String(parseClock(button.dataset.marker));
    marker.dataset.markerPeriod = period;
    marker.title = `${periodLabels[period]} ${button.dataset.marker}`;
    marker.setAttribute(
      "aria-label",
      `Jump to ${periodLabels[period].toLowerCase()} at ${button.dataset.marker}`,
    );
    const label = document.createElement("span");
    label.textContent = period;
    marker.append(label);
    marker.addEventListener("pointerdown", (event) => event.stopPropagation());
    marker.addEventListener("click", () => setScrubTime(Number(marker.dataset.markerSeconds)));
    timelineMarkers.append(marker);
  });
  renderTimeline();
};
// Markers change from many places (typing, reset, loading a project), so the
// period buttons' own data is the single source the timeline redraws from.
new MutationObserver(renderTimelineMarkers).observe(
  document.querySelector(".period-selector"),
  { subtree: true, attributes: true, attributeFilter: ["data-marker", "data-marker-set", "disabled", "class"] },
);
const setPlayerEnabled = (enabled) => {
  document
    .querySelectorAll("[data-player-toggle], [data-step], [data-playback-rate], [data-mute], [data-set-marker], [data-player-controls] .frame-to-annotate, [data-player-controls] .fullscreen-player-button, [data-player-controls] .cover-toggle")
    .forEach((control) => {
      control.disabled = !enabled;
    });
};
const updateKickoffButton = () => {
  const period = activePeriodButton()?.dataset.period || "1H";
  setKickoffButton.textContent =
    period === "PEN" ? "Set first penalty here" : `Set ${period} kick-off here`;
};
const syncPlaybackUi = () => {
  document.querySelector(".frame-score time").textContent =
    formatTime(currentSeconds()).slice(3);
  renderTimeline();
};
const setScrubTime = (seconds, updateMarker = false) => {
  const safeSeconds = Math.max(0, Math.min(seconds, videoDuration()));
  if (hasVideo()) matchVideo.currentTime = safeSeconds;
  else previewSeconds = safeSeconds;
  syncPlaybackUi();
  if (updateMarker) {
    const value = formatTime(safeSeconds);
    updateMarkerTime(value);
    const activePeriod = activePeriodButton();
    if (activePeriod) { activePeriod.dataset.marker = value; activePeriod.dataset.markerSet = "true"; }
  }
};
const updateTimeline = (clientX) => {
  const bounds = timeline.getBoundingClientRect();
  const ratio = Math.max(
    0,
    Math.min(1, (clientX - bounds.left) / bounds.width),
  );
  const view = timelineView();
  setScrubTime(view.start + ratio * view.span);
};
timeline.addEventListener("pointerdown", (event) => {
  scrubbing = true;
  timeline.setPointerCapture(event.pointerId);
  updateTimeline(event.clientX);
});
// The badge shows where the pointer moves over the timeline. Scrolling can bring the timeline under a still
// pointer or take it away, with no move to say where the badge belongs, so it waits for the next one.
timeline.addEventListener("pointermove", (event) => {
  scrubCursor.style.left = `${event.clientX}px`;
  scrubCursor.style.top = `${event.clientY}px`;
  scrubCursor.classList.add("is-visible");
  if (scrubbing) updateTimeline(event.clientX);
});
timeline.addEventListener("pointerup", () => {
  scrubbing = false;
  persistIntake();
});
window.addEventListener("scroll", () => {
  if (!scrubbing) scrubCursor.classList.remove("is-visible");
}, { capture: true, passive: true });
timeline.addEventListener("pointerleave", () => {
  scrubbing = false;
  scrubCursor.classList.remove("is-visible");
});
document.querySelector(".text-button").addEventListener("click", () => {
  const activePeriod = activePeriodButton();
  const resetValue = "00:00:00";
  activePeriod.dataset.marker = resetValue;
  activePeriod.dataset.markerSet = "false";
  setScrubTime(parseClock(resetValue));
  updateMarkerTime(resetValue);
  persistIntake();
  showToast("Kick-off marker reset");
});
const togglePlayback = () => {
  if (!hasVideo()) return;
  if (matchVideo.paused) matchVideo.play();
  else matchVideo.pause();
};
// The time to seek to for a frame step: the middle of the neighbouring frame.
// Adding a frame length to currentTime can land a hair before a frame boundary
// (101.08 - 0.04 = 101.039999), which shows the wrong frame.
const frameStepTarget = (current, direction, length) =>
  (Math.floor(current / length + 1e-3) + direction + 0.5) * length;
// A step is a number of seconds, or one frame back/forward. Frame steps pause.
const stepPlayback = (step) => {
  if (!hasVideo()) return;
  if ((step === "frame-back" || step === "frame-forward") && nativePlayback) {
    // libmpv steps exactly one decoded frame, the fastest way on every system.
    matchVideo.player.step(step === "frame-forward").catch((error) => showToast(String(error))).finally(syncPlaybackUi);
  } else if (step === "frame-back" || step === "frame-forward") {
    matchVideo.pause();
    setScrubTime(frameStepTarget(matchVideo.currentTime, step === "frame-back" ? -1 : 1, frameStep()));
  } else {
    setScrubTime(matchVideo.currentTime + Number(step));
  }
};
playerToggle.addEventListener("click", togglePlayback);
document.querySelectorAll("[data-step]").forEach((button) =>
  button.addEventListener("click", () => stepPlayback(button.dataset.step)),
);
playbackRate.addEventListener("change", () => {
  matchVideo.defaultPlaybackRate = Number(playbackRate.value);
  matchVideo.playbackRate = Number(playbackRate.value);
});
muteButton.addEventListener("click", () => {
  matchVideo.muted = !matchVideo.muted;
  muteButton.setAttribute("aria-pressed", String(matchVideo.muted));
});
document.querySelectorAll("[data-zoom]").forEach((button) =>
  button.addEventListener("click", () => {
    zoomSpan = Number(button.dataset.zoom);
    document.querySelectorAll("[data-zoom]").forEach((item) =>
      item.setAttribute("aria-pressed", String(item === button)),
    );
    viewStart = currentSeconds() - zoomSpan / 2;
    renderTimeline();
  }),
);
matchVideo.addEventListener("timeupdate", syncPlaybackUi);
matchVideo.addEventListener("play", () => {
  playerToggle.textContent = "Ⅱ";
  playerToggle.setAttribute("aria-label", "Pause");
});
matchVideo.addEventListener("pause", () => {
  playerToggle.textContent = "▶";
  playerToggle.setAttribute("aria-label", "Play");
});
if ("requestVideoFrameCallback" in HTMLVideoElement.prototype) {
  // The smallest gap between presented frames is one frame: dropped frames
  // only lengthen gaps, and seeks or a new file reset the measurement.
  let lastMediaTime = null;
  const onFrame = (_now, metadata) => {
    if (lastMediaTime !== null) {
      const gap = metadata.mediaTime - lastMediaTime;
      if (gap > 0.008 && gap < 0.1) measuredFrameStep = Math.min(measuredFrameStep || gap, gap);
    }
    lastMediaTime = metadata.mediaTime;
    matchVideo.requestVideoFrameCallback(onFrame);
  };
  matchVideo.addEventListener("seeking", () => { lastMediaTime = null; });
  matchVideo.addEventListener("loadstart", () => { lastMediaTime = null; measuredFrameStep = null; });
  matchVideo.requestVideoFrameCallback(onFrame);
}

document.addEventListener("keydown", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const isEditing =
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement ||
    target.isContentEditable;
  const isControl = target.closest("button, a, summary, [role='tab'], dialog");
  // Step keys keep working while focus is on the player's own buttons.
  const inPlayer = target.closest("[data-player-controls], .marker-controls, [data-timeline]");
  if (isEditing || eventDialog.open || !hasVideo()) return;
  if (isControl && !inPlayer) return;
  if (event.code === "Space") {
    if (isControl) return; // Space presses the focused button instead.
    event.preventDefault();
    togglePlayback();
  } else if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
    event.preventDefault();
    const seconds = event.ctrlKey || event.metaKey ? 60 : event.shiftKey ? 10 : 1;
    stepPlayback((event.key === "ArrowLeft" ? -1 : 1) * seconds);
  } else if (event.key === "," || event.key === ".") {
    event.preventDefault();
    stepPlayback(event.key === "," ? "frame-back" : "frame-forward");
  } else if (event.key.toLowerCase() === "f" && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    intakeFullscreen.toggle();
  }
});

setKickoffButton.addEventListener("click", () => {
  if (!hasDuration()) {
    showToast("Load footage before setting a marker from playback.");
    return;
  }
  setScrubTime(matchVideo.currentTime, true);
  persistIntake();
  showToast(`${periodLabels[activePeriodButton().dataset.period]} set to ${formatTime(matchVideo.currentTime)}`);
});
const setOptionalPeriods = () => {
  const extraTime = document.querySelector("[data-extra-time]").checked;
  const penalties = document.querySelector("[data-penalties]").checked;
  document.querySelector('[data-period="ET1"]').disabled = !extraTime;
  document.querySelector('[data-period="ET2"]').disabled = !extraTime;
  document.querySelector('[data-period="PEN"]').disabled = !penalties;
  const active = document.querySelector(".period-selector .is-active");
  if (active?.disabled) document.querySelector('[data-period="1H"]').click();
};

document
  .querySelectorAll("[data-extra-time], [data-penalties]")
  .forEach((input) => input.addEventListener("change", () => { setOptionalPeriods(); persistIntake(); }));

document.querySelector("[data-time]").addEventListener("change", (event) => {
  const value = event.currentTarget.value.trim();
  if (!/^\d{1,3}:[0-5]\d:[0-5]\d$/.test(value)) {
    const active = document.querySelector(".period-selector .is-active");
    updateMarkerTime(active.dataset.marker);
    showToast("Use kickoff time format HH:MM:SS");
    return;
  }
  const active = document.querySelector(".period-selector .is-active");
  active.dataset.marker = value;
  active.dataset.markerSet = "true";
  updateMarkerTime(value);
  setScrubTime(parseClock(value), false);
  persistIntake();
});
document.querySelector("[data-time]").addEventListener("input", (event) => {
  const value = event.currentTarget.value.trim();
  if (!/^\d{1,3}:[0-5]\d:[0-5]\d$/.test(value)) return;
  const active = document.querySelector(".period-selector .is-active");
  active.dataset.marker = value;
  active.dataset.markerSet = "true";
  persistIntake();
});

document
  .querySelectorAll(".period-selector [data-period]")
  .forEach((button) => {
    button.dataset.defaultMarker = button.dataset.marker;
    button.addEventListener("click", () => {
      const previous = activePeriodButton();
      // Which file each period plays: its own, or the main match video.
      const sourceOf = (period) => activeMatch.period_videos?.[period] || activeMatch.video_path || "";
      const sameFile = previous && sourceOf(previous.dataset.period) === sourceOf(button.dataset.period);
      document
        .querySelectorAll(".period-selector [data-period]")
        .forEach((item) => {
          const selected = item === button;
          item.classList.toggle("is-active", selected);
          item.setAttribute("aria-selected", String(selected));
        });
      document.querySelector("[data-period-label]").textContent =
        periodLabels[button.dataset.period];
      updateKickoffButton();
      updateMarkerTime(button.dataset.marker);
      // A period with a kick-off set jumps to it. One not set yet keeps the
      // playhead where it is in the same video (00:00:00 is only a placeholder),
      // or starts a different file from the beginning.
      const markerSet = button.dataset.markerSet === "true";
      const seconds = markerSet ? parseClock(button.dataset.marker) : (sameFile ? currentSeconds() : 0);
      if (!sameFile && activeMatch.id && sourceOf(button.dataset.period)) {
        // A different file: reopen it and land on the period's kick-off once it is ready.
        const targetMatchId = activeMatch.id;
        const targetPeriod = button.dataset.period;
        apiRequest("/api/files/reopen", { method: "POST", body: JSON.stringify({ match_id: targetMatchId, period: targetPeriod }) })
          .then((result) => {
            if (activeMatch.id !== targetMatchId || activePeriod !== targetPeriod) return;
            pendingSeek = seconds;
            showSelectedVideo(result.file, false);
          })
          .catch((error) => { if (activeMatch.id === targetMatchId) showToast(error.message); });
      } else if (markerSet && Number.isFinite(matchVideo.duration)) {
        setScrubTime(seconds, false);
      }
    });
  });

const filterEvents = () => {
  intakeTable.filter(document.querySelector("[data-event-search]").value, document.querySelector("[data-period-filter]").value);
};
document
  .querySelector("[data-event-search]")
  .addEventListener("input", filterEvents);
document
  .querySelector("[data-period-filter]")
  .addEventListener("change", filterEvents);

const eventDialog = document.querySelector("[data-event-dialog]");
const fullTable = new EventTable(document.querySelector("[data-full-event-body]"), document.querySelector("[data-full-event-head]"));
const filterFullEvents = () => {
  const visible = fullTable.filter(document.querySelector("[data-full-event-search]").value,
    document.querySelector("[data-full-period-filter]").value);
  document.querySelector("[data-full-row-count]").textContent = `${visible.toLocaleString()} rows shown`;
};

document
  .querySelector("[data-open-table]")
  .addEventListener("click", async () => {
    if (!apiAvailable || !activeMatch.csv_path) {
      showToast("Scrape or reopen a saved match to view its full event table");
      return;
    }
    eventDialog.showModal();
    document.querySelector("[data-table-title]").textContent =
      `${activeMatch.home_team} vs ${activeMatch.away_team}`;
    document.querySelector("[data-full-row-count]").textContent =
      "Loading events…";
    fullTable.set(null);
    try {
      const result = await apiRequest("/api/events", {
        method: "POST",
        body: JSON.stringify({ csv_path: activeMatch.csv_path }),
      });
      fullTable.set(result.events);
      filterFullEvents();
      if (result.truncated) showToast("Showing the first 5,000 events");
    } catch (error) {
      eventDialog.close();
      showToast(error.message);
    }
  });

document
  .querySelectorAll("[data-close-table]")
  .forEach((button) =>
    button.addEventListener("click", () => eventDialog.close()),
  );
document
  .querySelector("[data-full-event-search]")
  .addEventListener("input", filterFullEvents);
document
  .querySelector("[data-full-period-filter]")
  .addEventListener("change", filterFullEvents);
eventDialog.addEventListener("click", (event) => {
  if (event.target === eventDialog) eventDialog.close();
});

const heroBall = document.querySelector("[data-hero-ball]");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
// Computers with weak graphics keep the supplied still picture of the ball until they have drawn the
// app smoothly for a while (ui/perf.js): the live 3D version made the interface lag on fanless
// MacBook Airs. That means an Apple GPU on a Mac, and on Windows or Linux anything that is not a
// dedicated NVIDIA or AMD card: Intel graphics, or software drawing (SwiftShader, llvmpipe,
// "Microsoft Basic Render"). A machine with a dedicated card shows it at once; the performance record
// still reduces effects on any computer that stutters.
const earnsLiveBall = () => {
  try {
    const platform = navigator.platform || "";
    const mac = /Mac/i.test(platform);
    const windows = /Win/i.test(platform);
    const linux = /Linux|X11/i.test(platform) && !/Android/i.test(navigator.userAgent);
    if (!mac && !windows && !linux) return false;
    const gl = document.createElement("canvas").getContext("webgl");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    const name = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "";
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    if (mac) return /Apple/i.test(name) && !/Intel|AMD|Radeon/i.test(name);
    if (/SwiftShader|llvmpipe|softpipe|Basic Render|Intel/i.test(name) || !name) return true;
    // Linux: only a dedicated NVIDIA card skips the wait (AMD there is often an integrated chip).
    // Windows: a dedicated NVIDIA or Radeon card skips it ("Radeon Graphics" alone is an integrated chip).
    return windows ? !/NVIDIA|GeForce|RTX|GTX|Quadro|Radeon (RX|Pro)/i.test(name) : !/NVIDIA|GeForce|Quadro|RTX/i.test(name);
  } catch {
    return false;
  }
};
const initializeBall = async () => {
  // The supplied still is also the low-cost, accessible reduced-motion view.
  if (reducedMotion.matches) return;
  await window.vizorEffects?.ready;
  const effects = window.vizorEffects;
  if (effects && effects.mode() === "reduced") return;
  if (earnsLiveBall() && !effects?.liveBall()) return;
  let renderer;
  let environment;
  try {
    // three.js (about 2 MB) loads only when the live ball is drawn, after the page is up.
    const [THREE, { GLTFLoader }, { RoomEnvironment }] = await Promise.all([
      import("./vendor/three.module.js"),
      import("./vendor/loaders/GLTFLoader.js"),
      import("./vendor/environments/RoomEnvironment.js"),
    ]);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
    camera.position.set(0, 0.04, 4.9);
    renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.85;
    const studio = new RoomEnvironment();
    const generator = new THREE.PMREMGenerator(renderer);
    environment = generator.fromScene(studio, 0.03);
    studio.dispose();
    generator.dispose();
    scene.environment = environment.texture;
    const model = await new GLTFLoader().loadAsync("./assets/vizorplay-football.glb");
    const ball = model.scene;
    ball.traverse(object => {
      if (!object.isMesh) return;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      materials.forEach(material => {
        material.envMapIntensity = 0.75;
        material.roughness = Math.max(material.roughness, 0.28);
      });
    });
    scene.add(ball);
    heroBall.appendChild(renderer.domElement);
    let stillRendered = false;
    const resize = () => {
      const width = heroBall.clientWidth;
      const height = heroBall.clientHeight;
      if (!width || !height) return;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
      stillRendered = false;
    };
    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(heroBall);
    let visible = true;
    const visibilityObserver = new IntersectionObserver(entries => visible = entries[0].isIntersecting);
    visibilityObserver.observe(heroBall);
    let lastFrame = -Infinity;
    renderer.setAnimationLoop(time => {
      if (!visible || document.hidden || time - lastFrame < 1000 / 30) return;
      if (reducedMotion.matches && stillRendered) return;
      lastFrame = time;
      ball.rotation.y = reducedMotion.matches ? 0 : Math.sin(time * 0.00018) * 0.22;
      ball.rotation.x = reducedMotion.matches ? 0 : Math.sin(time * 0.00012) * 0.025;
      renderer.render(scene, camera);
      stillRendered = reducedMotion.matches;
      heroBall.classList.add("model-ready");
    });
    renderer.domElement.addEventListener("webglcontextlost", () => {
      heroBall.classList.remove("model-ready");
      renderer.setAnimationLoop(null);
    });
    // Effects reduced while the page is open: back to the still picture.
    window.addEventListener("vizorplay-effects", (event) => {
      if (event.detail?.mode !== "reduced") return;
      resizeObserver.disconnect();
      visibilityObserver.disconnect();
      renderer.setAnimationLoop(null);
      heroBall.classList.remove("model-ready");
      renderer.domElement.remove();
      renderer.dispose();
      environment?.dispose();
    });
  } catch (error) {
    renderer?.dispose();
    environment?.dispose();
    console.warn("Chrome ball preview fallback:", error.message);
  }
};
renderMatch({ home_team: "", away_team: "", event_count: 0, markers: {} });
renderHistory([]);
showEvents(null);
document.querySelector(".event-footer span").textContent = "No event data";
document.querySelector(".ticket-meta span:first-child").textContent = "No match loaded";
document.querySelector(".ticket-meta span:last-child").textContent = "";
document.querySelector(".ticket-foot span:last-child").textContent = "Awaiting data";
document.querySelector("main").inert = true;
document.querySelector("[data-new-project]").disabled = true;
initializeBall();
