import { saveProject, flushProject, newProject, rememberProject } from "./projects.js";
import { annotateClip, revealFolder, saveClip, showSaved, showSaveError } from "./save-clip.js";
import { chooseSession } from "./annotate-target.js";
import { watchStalls, showProgress } from "./playback-guard.js";
import { createPlayer } from "./player.js?v=7";
import { frameButton } from "./picture-to-annotate.js";
import { fullscreenButton } from "./fullscreen-player.js";
import {
  MAX_CLIP, MAX_HOLD, MIN_CLIP, MIN_HOLD, adjustClips, appendClips, clipName, clipsToCsv, duplicateClip, duration,
  exportWindows, formatClock, freezeInside, isTrimmed, moveClip, nextClipId, normaliseClips, parseClipCsv, parseClock,
  playedDuration, repeatIds, restoreSelection, sortClips, splitClip, totalDuration, trimClip, withEffects,
} from "./timeline.js";
import { formatBytes, formatSeconds, gifPlan, gifSettings } from "./gif-estimate.js";
import { coverButton, coverLayer, saveCover } from "./cover-boxes.js";

const form = document.querySelector("[data-filter-form]");
const toast = document.querySelector("[data-toast]");
const engineState = document.querySelector("[data-engine-state]");
const matchSelect = document.querySelector("[data-match-select]");
const teamOptions = document.querySelector("[data-team-options]");
const playerOptions = document.querySelector("[data-player-options]");
const actionOptions = document.querySelector("[data-action-options]");
const qualifierGroups = document.querySelector("[data-qualifier-groups]");
const exportButton = document.querySelector("[data-export-button]");
const annotateButton = document.querySelector("[data-annotate-focused]");
const planOutput = document.querySelector("[data-plan-output]");
const jobState = document.querySelector("[data-job-state]");
const jobLogs = document.querySelector("[data-job-logs]");
const jobProgress = document.querySelector("[data-job-progress]");
const cancelJobButton = document.querySelector("[data-cancel-job]");
const snapshotSelect = document.querySelector("[data-snapshot-select]");
const video = document.querySelector("[data-editor-video]");
// On Windows and macOS the app's own player (libmpv) plays the clips; elsewhere the web view's.
await createPlayer(video);
const nativePlayback = video.player.native;
// Frame to Annotate: the frame on show, as a picture to draw on in Annotate (ui/picture-to-annotate.js).
document.querySelector(".viewer .transport").insertBefore(frameButton(video, {
  // The clip's first moment ("Saka - Pass @ 34:10 (P1)"), not the whole list of moments it covers.
  name: () => document.querySelector("[data-trim-label]")?.textContent.split(" + ")[0].trim() || "Filter",
  className: "frame-to-annotate-transport",
  projectId: () => activeMatch?.id || "",
}), document.querySelector(".viewer .transport [data-clip-clock]"));
// Full screen: the video and its transport over the whole screen; the shortcuts keep working (F toggles).
const fullscreenToggle = fullscreenButton(document.querySelector(".viewer"), {
  fill: ".viewer-frame", keep: [".transport"], video, shortcut: "F", compact: true,
});
document.querySelector(".viewer .transport").append(fullscreenToggle);
// Cover boxes of the match the clip on show comes from: blurred or black in every clip cut from it.
const viewerFrame = document.querySelector(".viewer-frame");
let coverMatch = "";
const matchEntry = (id) => (activeMatch?.matches || []).find((match) => match.id === id);
const cover = coverLayer(viewerFrame, video, {
  onChange: (boxes) => {
    const matchId = coverMatch;
    saveCover(matchId, boxes)
      .then((saved) => { const entry = matchEntry(matchId); if (entry) entry.cover_boxes = saved; })
      .catch((error) => showToast(error.message));
  },
});
const showCoverFor = (clip) => {
  const matchId = clip?.match_id || activeMatch?.match_id || "";
  if (matchId === coverMatch) return;
  coverMatch = matchId;
  if (cover.editing) cover.edit(false);
  cover.setBoxes(matchEntry(matchId)?.cover_boxes || []);
};
document.querySelector(".viewer .transport").insertBefore(coverButton(cover, viewerFrame), fullscreenToggle);
const track = document.querySelector("[data-clip-list]");
const snapshotStorageKey = "clipmaker.filter-snapshots.v1";
const PERIOD_KEYS = { 1: "1H", 2: "2H", 3: "ET1", 4: "ET2", 5: "PEN" };
let snapshotLibrary = {};

let activeMatch;
let filterMetadata;
let activeJobId;
let activeJobIds = []; // an export of one reel per match runs one job per match
let toastTimer;
let corrections = [];
let previewRevision = 0;
let filterRevision = 0;
let previewBusy = false;
let shotsAndKeyPasses = false;
let restoringProject = false;

// Timeline editor state.
let clips = [];
let selected = new Set();
let focusIndex = 0;
let lastRemoved;
let sources = new Map(); // period -> Promise<media url>
let sourceUrls = new Map(); // file path -> media url, so periods in one file share it
let fallbackMode = false; // the footage cannot play here, so clips are rendered
let playAllActive = false;
let draggingEdge = false;
let savedTimelines = []; // the project's saved timelines ("Rogers reel"), switched in the Timelines dialog
const ADD_POSITION_KEY = "vizorplay.filter-add-position";
let addPosition = localStorage.getItem(ADD_POSITION_KEY) === "after" ? "after" : "end";

const field = (name) => document.querySelector(`[data-${name}]`);

const persistFilters = () => {
  if (!activeMatch?.id || restoringProject) return Promise.resolve();
  const saving = saveProject(activeMatch.id, {
    project_name: document.querySelector("[data-project-name]").value.trim() || "Untitled project",
    filter_settings: collectOptions(true),
    preview_windows: structuredClone(clips),
    preview_range: { selected: [...selected] },
  });
  saving.catch((error) => showToast(error.message));
  return saving;
};
let persistTimer;
const persistSoon = () => {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistFilters, 350);
};

const setExportBusy = (busy) => {
  document
    .querySelectorAll(".filter-rail, .trim-panel, .clip-options, .trim-strip, .clip-timeline, .export-bar fieldset, .export-settings")
    .forEach((element) => (element.inert = busy));
  matchSelect.disabled = busy;
};

const apiRequest = async (path, options = {}) => {
  // A video opened before the engine knows what the player decodes could be served in a form it cannot play.
  if (path.startsWith("/api/files/")) await window.vizorCodecsReady;
  const request = () => fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  // A read whose connection fails before it reaches the engine (a dropped local connection, not an error reply)
  // is tried again after a moment, so one hiccup does not leave the page without its engine. Writes are not
  // repeated: they might have arrived.
  const reading = !options.method || options.method.toUpperCase() === "GET";
  let response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await request();
      break;
    } catch (error) {
      if (!reading || attempt >= 2 || error?.name === "AbortError") throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || `Request failed (${response.status})`);
  }
  return payload;
};

const showToast = (message) => {
  toast.textContent = message;
  toast.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 3200);
};

const setEngineState = (label, connected) => {
  engineState.querySelector("span").textContent = label;
  engineState.classList.toggle("is-offline", !connected);
};

const humanize = (value) =>
  String(value)
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());

const makeChoice = ({ name, value, label, count, checked = false }) => {
  const wrapper = document.createElement("label");
  const input = document.createElement("input");
  input.type = "checkbox";
  input.name = name;
  input.value = value;
  input.checked = checked;
  const text = document.createElement("span");
  text.textContent = label;
  wrapper.append(input, text);
  if (count !== undefined) {
    const badge = document.createElement("small");
    badge.textContent = Number(count).toLocaleString();
    wrapper.appendChild(badge);
  }
  return wrapper;
};

const selectedValues = (selector) =>
  Array.from(
    form.querySelectorAll(`${selector}:checked`),
    (input) => input.value,
  );

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

const currentTeam = () =>
  form.querySelector('input[name="team"]:checked')?.value || "";

const playerPool = () => {
  const map = filterMetadata?.team_players || {};
  const team = currentTeam();
  if (team) return map[team] || [];
  return [...new Set(Object.values(map).flat())].sort((a, b) =>
    a.localeCompare(b),
  );
};

const renderPlayers = (chosen = []) => {
  const validSelection = new Set(chosen);
  playerOptions.replaceChildren();
  playerPool().forEach((player) => {
    playerOptions.appendChild(
      makeChoice({
        name: "player",
        value: player,
        label: player,
        checked: validSelection.has(player),
      }),
    );
  });
};

const renderTeams = () => {
  teamOptions.replaceChildren();
  const teams = Object.keys(filterMetadata.team_players || {});
  [["", "Both teams"], ...teams.map((team) => [team, team])].forEach(
    ([value, label], index) => {
      const wrapper = document.createElement("label");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "team";
      input.value = value;
      input.checked = index === 0;
      const text = document.createElement("span");
      text.textContent = label;
      wrapper.append(input, text);
      teamOptions.appendChild(wrapper);
    },
  );
  renderPlayers();
};

const renderActions = () => {
  actionOptions.replaceChildren();
  (filterMetadata.action_types || []).forEach((type) => {
    actionOptions.appendChild(
      makeChoice({ name: "action", value: type, label: humanize(type) }),
    );
  });
};

const renderQualifiers = () => {
  qualifierGroups.replaceChildren();
  const available = filterMetadata.qualifiers.filter(
    (qualifier) => qualifier.available,
  );
  const grouped = new Map();
  available.forEach((qualifier) => {
    if (!grouped.has(qualifier.group)) grouped.set(qualifier.group, []);
    grouped.get(qualifier.group).push(qualifier);
  });
  grouped.forEach((qualifiers, groupName) => {
    const group = document.createElement("details");
    group.open = false;
    group.className = "qualifier-group";
    const heading = document.createElement("summary");
    heading.textContent = groupName;
    const choices = document.createElement("div");
    qualifiers.forEach((qualifier) => {
      choices.appendChild(
        makeChoice({
          name: "qualifier",
          value: qualifier.flag,
          label: qualifier.label,
          count: qualifier.count,
        }),
      );
    });
    group.append(heading, choices);
    qualifierGroups.appendChild(group);
  });
  document.querySelector("[data-qualifier-availability]").textContent =
    `${available.length} of ${filterMetadata.qualifiers.length} available`;
};

const HALF_PERIODS = { "1st half only": 1, "2nd half only": 2 };

const COMBINED_PITCH_ZONES = {
  "Entire Left Side": ["Left Wing", "Left Half Space"],
  "Entire Right Side": ["Right Wing", "Right Half Space"],
};

// Count what is left in the chosen scope (team, period, players, pitch area, xT):
// events per action type, and per qualifier within the scope and any chosen action types.
// Returns null when the engine sent no event index (older engine).
const scopeCounts = (index = filterMetadata?.events) => {
  if (!index || !Array.isArray(index.type)) return null;
  const team = currentTeam();
  const teamPosition = team ? index.teams.indexOf(team) : null;
  const players = new Set(
    selectedValues('input[name="player"]').map((name) => index.players.indexOf(name)),
  );
  const period =
    HALF_PERIODS[form.querySelector('input[name="half"]:checked')?.value] || 0;
  const actionTypes = filterMetadata.action_types || [];
  const chosenTypes = new Set(
    selectedValues('input[name="action"]').map((type) => actionTypes.indexOf(type)),
  );
  const pitchZone = field("pitch-zone")?.value || "";
  let allowedPitch = null;
  if (pitchZone && Array.isArray(index.pitch_zones) && Array.isArray(index.pitch_zone)) {
    const names = COMBINED_PITCH_ZONES[pitchZone] || [pitchZone];
    allowedPitch = new Set(names.map((name) => index.pitch_zones.indexOf(name)).filter((pos) => pos >= 0));
  }
  const depthZone = field("depth-zone")?.value || "";
  const depthPos =
    depthZone && Array.isArray(index.depth_zones) && Array.isArray(index.depth_zone)
      ? index.depth_zones.indexOf(depthZone)
      : null;
  const xtMin = Number(field("xt-min")?.value || 0);
  const filterXt = xtMin > 0 && Array.isArray(index.xt);
  const xtTypes = new Set(["Pass", "Carry"].map((name) => actionTypes.indexOf(name)).filter((pos) => pos >= 0));

  const inScope = new Uint8Array(index.type.length);
  const types = new Map();
  const scope = matchScope();
  const matchPositions = scope && index.matches ? new Set(scope.map((id) => index.matches.indexOf(id))) : null;
  for (let row = 0; row < index.type.length; row += 1) {
    if (matchPositions && !matchPositions.has(index.match?.[row])) continue;
    if (teamPosition !== null && index.team[row] !== teamPosition) continue;
    if (players.size && !players.has(index.player[row])) continue;
    if (period && index.period[row] !== period) continue;
    if (allowedPitch !== null && !allowedPitch.has(index.pitch_zone[row])) continue;
    if (depthPos !== null && index.depth_zone[row] !== depthPos) continue;
    const type = index.type[row];
    if (filterXt) {
      const xtValue = Number(index.xt[row] || 0);
      if (chosenTypes.size) {
        if (xtTypes.has(type) && xtValue < xtMin) continue;
      } else if (xtValue < xtMin) {
        continue;
      }
    }
    if (type >= 0) types.set(actionTypes[type], (types.get(actionTypes[type]) || 0) + 1);
    if (!chosenTypes.size || chosenTypes.has(type)) inScope[row] = 1;
  }
  const qualifiers = new Map();
  Object.entries(index.qualifiers || {}).forEach(([flag, rows]) => {
    qualifiers.set(flag, rows.reduce((total, row) => total + inScope[row], 0));
  });
  return { types, qualifiers };
};

const setChoiceCount = (input, count) => {
  const wrapper = input.closest("label");
  let badge = wrapper.querySelector("small");
  if (!badge) {
    badge = document.createElement("small");
    wrapper.appendChild(badge);
  }
  badge.textContent = Number(count).toLocaleString();
  wrapper.classList.toggle("is-empty", count === 0);
};

const refreshScopeCounts = () => {
  const counts = scopeCounts();
  if (!counts) return;
  form.querySelectorAll('input[name="action"]').forEach((input) => {
    setChoiceCount(input, counts.types.get(input.value) || 0);
  });
  let available = 0;
  form.querySelectorAll('input[name="qualifier"]').forEach((input) => {
    const count = counts.qualifiers.get(input.value) || 0;
    if (count) available += 1;
    setChoiceCount(input, count);
  });
  document.querySelector("[data-qualifier-availability]").textContent =
    `${available} of ${filterMetadata.qualifiers.length} available`;
  // Groups start collapsed, so the narrowing must show on the heading too.
  qualifierGroups.querySelectorAll(".qualifier-group").forEach((group) => {
    const inputs = [...group.querySelectorAll('input[name="qualifier"]')];
    const live = inputs.filter((input) => (counts.qualifiers.get(input.value) || 0) > 0).length;
    let badge = group.querySelector("summary small");
    if (!badge) {
      badge = document.createElement("small");
      group.querySelector("summary").appendChild(badge);
    }
    badge.textContent = `${live} of ${inputs.length}`;
    group.classList.toggle("is-empty", live === 0 && !inputs.some((input) => input.checked));
  });
  // A ticked action or qualifier the scope has emptied would match nothing.
  const stale = [...form.querySelectorAll('input[name="action"]:checked, input[name="qualifier"]:checked')]
    .filter((input) => input.closest("label").classList.contains("is-empty"))
    .map((input) => input.closest("label").querySelector("span")?.textContent || input.value);
  const checkedFlags = new Set(selectedValues('input[name="qualifier"]'));
  const warnings = [];
  if (stale.length) {
    warnings.push(
      `No events left for ${stale.join(", ")} with the current scope. Untick ${stale.length === 1 ? "it" : "them"} or widen the scope.`,
    );
  }
  if (checkedFlags.has("progressive_only") && checkedFlags.has("unsuccessful_only") && !checkedFlags.has("successful_only")) {
    warnings.push(
      "Progressive actions are completed (Successful) only, so combining them with Unsuccessful alone matches no passes or carries.",
    );
  }
  const note = document.querySelector("[data-scope-stale]");
  if (note) {
    note.hidden = !warnings.length;
    note.textContent = warnings.join(" ");
  }
};

const renderMatchContext = () => {
  const several = matchCount() > 1;
  document.querySelector("[data-match-name]").textContent = several
    ? `${matchCount()} matches`
    : activeMatch.home_team ? `${activeMatch.home_team} vs ${activeMatch.away_team}` : "No match yet";
  document.querySelector("[data-match-score]").textContent = several
    ? (activeMatch.matches || []).map((match) => match.title).join(" · ")
    : `${activeMatch.home_score || 0} - ${activeMatch.away_score || 0} ${activeMatch.score_status || "FT"}`;
  const scoreNode = document.querySelector("[data-match-score]");
  scoreNode.title = several ? scoreNode.textContent : "";
  document.querySelector("[data-match-events]").textContent = Number(
    filterMetadata.event_count || activeMatch.event_count || 0,
  ).toLocaleString();
  const withVideo = (activeMatch.matches || []).filter((match) => match.has_video).length;
  document.querySelector("[data-match-video]").textContent = several
    ? `${withVideo} of ${matchCount()} matches`
    : activeMatch.video_name || "Not selected";
  document.querySelector("[data-xt-min]").disabled = !filterMetadata.has_xt;
  document.querySelector("[data-top-n]").disabled = !filterMetadata.has_xt;
  const unlocated = Number(filterMetadata.unlocated || 0);
  const note = document.querySelector("[data-unlocated]");
  note.hidden = !unlocated;
  note.textContent = unlocated
    ? `${unlocated.toLocaleString()} coded ${unlocated === 1 ? "event has" : "events have"} no pitch location, so a lane or depth filter leaves ${unlocated === 1 ? "it" : "them"} out. Click the pitch on the Code screen to place ${unlocated === 1 ? "it" : "them"}.`
    : "";
};

const updateSummary = () => {
  const team = currentTeam();
  const players = selectedValues('input[name="player"]');
  const half = form.querySelector('input[name="half"]:checked')?.value;
  const actions = selectedValues('input[name="action"]');
  const qualifiers = selectedValues('input[name="qualifier"]');
  field("summary-team").textContent = team || "Both teams";
  field("summary-players").textContent = players.length
    ? players.length <= 2
      ? players.join(", ")
      : `${players.length} players`
    : "All players";
  field("summary-half").textContent = half;
  field("summary-actions").textContent = actions.length
    ? actions.length <= 2
      ? actions.map(humanize).join(", ")
      : `${actions.length} action types`
    : "All actions";
  field("summary-qualifiers").textContent =
    qualifiers.length ? `${qualifiers.length} active` : "None";
  field("action-count").textContent = actions.length ? `${actions.length} chosen` : "All";
  field("timing-summary").textContent =
    `${field("before-buffer").value || 0}s + ${field("after-buffer").value || 0}s`;
  refreshScopeCounts();
};

// Previews use the same encoding settings as the export.
const encodingSettings = () => ({
  video_crf: Number(field("video-crf").value),
  encoder_preset: field("encoder-preset").value,
  video_encoder: field("video-encoder").value,
  audio_bitrate: field("audio-bitrate").value,
});

const exportScope = () => document.querySelector('input[name="export-scope"]:checked')?.value || "all";
const exportingGif = () => field("output-format").value === ".gif";
// The GIF choices as sent to the engine (app/gif_export.py checks them again).
const gifChoice = () => ({
  quality: field("gif-quality").value,
  width: Number(field("gif-width").value),
  fps: Number(field("gif-fps").value),
  colors: Number(field("gif-colors").value),
  loop: field("gif-loop").value !== "once",
});
const exportAs = () => document.querySelector('input[name="export-as"]:checked')?.value || "reel";

// A title card of the reel, or null without a title.
const cardFrom = (which) => {
  const title = field(`${which}-title`).value.trim();
  return title ? { title, subtitle: field(`${which}-subtitle`).value.trim() } : null;
};

const collectOptions = (dryRun) => {
  const options = {
    dry_run: dryRun,
    filter_types: selectedValues('input[name="action"]'),
    team_filter: currentTeam(),
    player_filters: selectedValues('input[name="player"]'),
    half_filter: form.querySelector('input[name="half"]:checked').value,
    qualifier_logic: form.querySelector('input[name="qualifier-logic"]:checked')
      .value,
    before_buffer: Number(field("before-buffer").value),
    after_buffer: Number(field("after-buffer").value),
    min_gap: Number(field("min-gap").value),
    pitch_zone_filter: field("pitch-zone").value,
    depth_zone_filter: field("depth-zone").value,
    xt_min: Number(field("xt-min").value),
    top_n: Number(field("top-n").value) || null,
    output_filename: field("output-name").value.trim() || "Highlights.mp4",
    individual_clips: exportAs() === "files",
    export_mode: exportAs() === "per-match" ? "per_match" : "combined",
    export_scope: exportScope(),
    shots_and_key_passes_only: shotsAndKeyPasses,
    timeline_corrections: structuredClone(corrections),
    output_dir: field("output-dir").value.trim(),
    output_format: field("output-format").value,
    gif: gifChoice(),
    ...encodingSettings(),
    intro_card: cardFrom("intro"),
    outro_card: cardFrom("outro"),
    card_seconds: Number(field("card-seconds").value) || 3,
    fade_seconds: Number(field("fade-seconds").value) || 0,
  };
  selectedValues('input[name="qualifier"]').forEach((flag) => {
    options[flag] = true;
  });
  const scope = matchScope();
  if (scope) options.match_ids = scope; // the Matches filter, when not every match is ticked
  return options;
};

const setCheckedValues = (name, values = []) => {
  const chosen = new Set(values);
  form.querySelectorAll(`input[name="${name}"]`).forEach((input) => {
    input.checked = chosen.has(input.value);
  });
};

const setRadio = (name, value) => {
  const input = document.querySelector(`input[name="${name}"][value="${CSS.escape(value)}"]`);
  if (input) input.checked = true;
};

const resetFilters = () => {
  form.reset();
  shotsAndKeyPasses = false;
  corrections = [];
  renderCorrections();
  setCheckedValues("action");
  setCheckedValues("qualifier");
  const bothTeams = form.querySelector('input[name="team"][value=""]');
  if (bothTeams) bothTeams.checked = true;
  renderPlayers();
  filtersChanged();
};

const applyOptions = (options = {}) => {
  resetFilters();
  setMatchScope(options.match_ids);
  shotsAndKeyPasses = Boolean(options.shots_and_key_passes_only);
  setCheckedValues("action", options.filter_types || []);
  const team = form.querySelector(
    `input[name="team"][value="${CSS.escape(options.team_filter || "")}"]`,
  );
  if (team) team.checked = true;
  renderPlayers(options.player_filters || []);
  const half = Array.from(form.querySelectorAll('input[name="half"]')).find(
    (input) => input.value === options.half_filter,
  );
  if (half) half.checked = true;
  setRadio("qualifier-logic", options.qualifier_logic || "any");
  const qualifierFlags = Object.keys(options).filter(
    (key) => key.endsWith("_only") && options[key] === true,
  );
  setCheckedValues("qualifier", qualifierFlags);
  const values = {
    "[data-pitch-zone]": options.pitch_zone_filter || "",
    "[data-depth-zone]": options.depth_zone_filter || "",
    "[data-xt-min]": options.xt_min ?? 0,
    "[data-top-n]": options.top_n ?? 0,
    "[data-before-buffer]": options.before_buffer ?? 5,
    "[data-after-buffer]": options.after_buffer ?? 8,
    "[data-min-gap]": options.min_gap ?? 6,
    "[data-output-name]": options.output_filename || "Highlights.mp4",
    "[data-output-dir]": options.output_dir || "",
    "[data-output-format]": [".mp4", ".mov", ".mkv", ".gif"].includes(options.output_format) ? options.output_format : ".mp4",
    "[data-gif-quality]": ["small", "standard", "high", "custom"].includes(options.gif?.quality) ? options.gif.quality : "standard",
    "[data-gif-loop]": options.gif?.loop === false ? "once" : "loop",
    "[data-gif-width]": options.gif?.width ?? 480,
    "[data-gif-fps]": options.gif?.fps ?? 12,
    "[data-gif-colors]": options.gif?.colors ?? 128,
    "[data-video-crf]": options.video_crf ?? 20,
    "[data-encoder-preset]": options.encoder_preset || "veryfast",
    "[data-video-encoder]": options.video_encoder === "software" ? "software" : "auto",
    "[data-audio-bitrate]": options.audio_bitrate || "128k",
    "[data-intro-title]": options.intro_card?.title || "",
    "[data-intro-subtitle]": options.intro_card?.subtitle || "",
    "[data-outro-title]": options.outro_card?.title || "",
    "[data-outro-subtitle]": options.outro_card?.subtitle || "",
    "[data-card-seconds]": ["2", "3", "4", "5", "8"].includes(String(options.card_seconds)) ? String(options.card_seconds) : "3",
    "[data-fade-seconds]": ["0", "0.25", "0.5", "1"].includes(String(options.fade_seconds)) ? String(options.fade_seconds) : "0",
  };
  Object.entries(values).forEach(([selector, value]) => {
    document.querySelector(selector).value = value;
  });
  setRadio("export-as", options.individual_clips ? "files" : "reel");
  setRadio("export-scope", options.export_scope === "selected" ? "selected" : "all");
  corrections = structuredClone(options.timeline_corrections || []);
  renderCorrections();
  field("quality").value = "custom";
  updateSummary();
  refreshExportState();
};

const presets = {
  "set-pieces": {
    filter_types: ["Pass"],
    corners_only: true,
    freekicks_only: true,
  },
  progression: {
    filter_types: ["Pass", "Carry"],
    progressive_only: true,
  },
  attacking: {
    filter_types: [
      "Pass",
      "SavedShot",
      "MissedShot",
      "MissedShots",
      "Goal",
      "ShotOnPost",
      "BlockedShot",
      "AttemptSaved",
      "Attempt",
    ],
    shots_and_key_passes_only: true,
    key_passes_only: true,
    depth_zone_filter: "Attacking Third",
  },
  defensive: {
    filter_types: [
      "Tackle",
      "Interception",
      "Clearance",
      "BallRecovery",
      "BlockedPass",
      "Block",
      "Aerial",
      "OffsideProvoked",
    ],
    depth_zone_filter: "Defensive Third",
  },
};

const getSnapshots = () => structuredClone(snapshotLibrary);

const renderSnapshots = () => {
  const snapshots = getSnapshots();
  const names = Object.keys(snapshots).sort((a, b) => a.localeCompare(b));
  snapshotSelect.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = names.length
    ? "Choose a snapshot"
    : "No snapshots saved";
  snapshotSelect.appendChild(placeholder);
  names.forEach((name) => {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    snapshotSelect.appendChild(option);
  });
  field("load-snapshot").disabled = true;
  field("delete-snapshot").disabled = true;
};

const clockSeconds = (value) => {
  if (!/^\d+:\d{2}(?::\d{2})?$/.test(value.trim()))
    throw new Error("Use MM:SS or HH:MM:SS.");
  const parts = value.trim().split(":").map(Number);
  if (parts.slice(1).some((part) => part > 59))
    throw new Error("Seconds and minutes must be below 60.");
  return parts.reduce((total, part) => total * 60 + part, 0);
};
const renderCorrections = () => {
  field("correction-list").replaceChildren();
  field("correction-count").textContent = corrections.length ? `${corrections.length} active` : "None active";
  corrections.forEach((correction, index) => {
    const row = document.createElement("div");
    const label = document.createElement("span");
    const shift = Number(correction.seconds ?? correction.amount_seconds ?? 0);
    const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;
    const from = correction.clock || clock(Number(correction.at_seconds || 0));
    label.textContent = `P${correction.period} from ${from}: ${shift < 0 ? "missing footage" : "extra footage"}, ` +
      `events after that point move ${clock(Math.abs(shift))} ${shift < 0 ? "earlier" : "later"}${correction.note ? ` (${correction.note})` : ""}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.onclick = () => {
      corrections.splice(index, 1);
      renderCorrections();
      filtersChanged();
      persistFilters();
    };
    row.append(label, remove);
    field("correction-list").append(row);
  });
};

// ---------------------------------------------------------------------------
// Timeline editor
// ---------------------------------------------------------------------------

const hasFootage = () => Boolean(activeMatch?.video_path) || (activeMatch?.matches || []).some((match) => match.has_video);
const clipCount = (count) => `${count} clip${count === 1 ? "" : "s"}`;
const focused = () => clips[focusIndex];

const resetPreview = () => {
  previewRevision++;
  video.pause();
  clips = [];
  selected = new Set();
  focusIndex = 0;
  lastRemoved = undefined;
  field("preview-results").hidden = true;
  field("editor-empty").hidden = false;
  showRailActions();
  refreshExportState();
  field("summary-note").textContent = "Find clips to build the timeline.";
};

// The filters choose what the next search finds. The clips already on the timeline stay, with their edits, so
// "Add to timeline" can add another search to them.
const filtersChanged = () => {
  filterRevision++;
  field("summary-note").textContent = clips.length
    ? `${clipCount(clips.length)} on the timeline. Add to timeline keeps them; Find clips starts a new timeline.`
    : "Find clips to build the timeline.";
  updateSummary();
};

// Which footage a clip plays: its match's video for its period.
const sourceKey = (clip) => `${clip.match_id || ""}/${clip.period}`;
const sourceFor = (clip) => {
  const key = sourceKey(clip);
  if (!sources.has(key)) {
    const request = apiRequest("/api/files/reopen", {
      method: "POST",
      body: JSON.stringify({ match_id: activeMatch.id, period: PERIOD_KEYS[clip.period] || "1H",
        ...(clip.match_id ? { source_match_id: clip.match_id } : {}) }),
    }).then(({ file }) => {
      if (!sourceUrls.has(file.path)) sourceUrls.set(file.path, file.url);
      return sourceUrls.get(file.path);
    });
    request.catch(() => sources.delete(key));
    sources.set(key, request);
  }
  return sources.get(key);
};

// Resolves once the element shows `url` with its duration known.
const loadSource = (url) => {
  if (video.dataset.src === url && video.readyState >= 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => { video.removeEventListener("loadedmetadata", ok); video.removeEventListener("error", fail); };
    const ok = () => { done(); resolve(); };
    const fail = () => { done(); reject(new Error("This footage cannot be played in the app's player.")); };
    video.addEventListener("loadedmetadata", ok);
    video.addEventListener("error", fail);
    video.dataset.src = url;
    video.src = url;
  });
};

// A file that froze or stalled in the player: on Windows the engine reloads the original at the same spot;
// on Mac/Linux it converts it (HLS) from now on.
const progress = showProgress(video, video.parentElement);
// The app's own player opens every file directly, so it has no stalls to convert away.
if (!nativePlayback) watchStalls(video, async (url) => {
  const at = video.currentTime;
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
    sourceUrls.set(file.path, file.url);
    sources.clear();
    if (action !== "reload" && file.playback !== "hls") throw new Error("This video froze in the player and cannot be converted on this computer.");
    showToast(action === "reload"
      ? "The player stalled, so the video was reloaded at the same spot."
      : "This video froze in the player, so it is now converted in a safer way.");
    video.pause();
    delete video.dataset.src;
    progress.clear();
    await showClip(focusIndex, { play: true, at });
  } catch (error) { progress.clear(); showToast(error.message); }
});

const footageLimit = (clip) =>
  !fallbackMode && video.dataset.period === sourceKey(clip) && Number.isFinite(video.duration)
    ? video.duration : Infinity;

const enterFallback = (message) => {
  fallbackMode = true;
  video.pause();
  const notice = field("viewer-message");
  notice.textContent = `${message} Render a clip to watch it.`;
  notice.hidden = false;
  field("render-fallback").hidden = false;
  field("trim-playhead").hidden = true;
};

// The player plays a clip's effects as the export will: its speed, a held frame (paused, in silence, for the
// hold), and its name over the picture when it is shown on the video.
let holdTimer = 0;
let heldClip = null; // the clip whose freeze has played in this pass through it
const holdBadge = field("viewer-badge");
const cancelHold = () => {
  if (!holdTimer) return false;
  clearTimeout(holdTimer);
  holdTimer = 0;
  holdBadge.hidden = true;
  return true;
};
const startHold = (clip) => {
  heldClip = clip.id;
  video.pause();
  video.currentTime = clip.freeze_at;
  holdBadge.textContent = `Freeze frame · ${clip.freeze_hold.toFixed(1)}s`;
  holdBadge.hidden = false;
  holdTimer = setTimeout(() => {
    holdTimer = 0;
    holdBadge.hidden = true;
    if (focused()?.id === clip.id) video.play().catch(() => {});
  }, clip.freeze_hold * 1000);
};
const renderCaption = () => {
  const clip = focused();
  const caption = field("viewer-caption");
  caption.hidden = !clip?.show_title;
  caption.textContent = clip?.show_title ? clipName(clip) : "";
};
const applySpeed = () => {
  const clip = focused();
  if (clip && video.dataset.period === sourceKey(clip)) video.playbackRate = clip.speed || 1;
};

// Show clip `index` in the viewer; optionally start playing it.
const showClip = async (index, { play = false, at } = {}) => {
  if (!clips.length) return;
  cancelHold();
  focusIndex = Math.max(0, Math.min(index, clips.length - 1));
  renderFocus();
  const clip = focused();
  if (!(freezeInside(clip) && (at ?? clip.start) > clip.freeze_at + 0.05)) heldClip = null;
  if (fallbackMode || !hasFootage()) return;
  const generation = previewRevision;
  try {
    const url = await sourceFor(clip);
    if (generation !== previewRevision || clip !== focused()) return;
    await loadSource(url);
    // Another clip was chosen while this one's file was opening: what opened is that clip's.
    if (generation !== previewRevision || clip !== focused()) return;
    video.dataset.period = sourceKey(clip);
    showCoverFor(clip);
    if (!draggingEdge) renderTrimPanel(); // the footage length now bounds the trim bar
    video.currentTime = at ?? clip.start;
    video.playbackRate = clip.speed || 1;
    // The app's player stops by itself where the clip next needs to (see armStop and "pausepoint" below).
    if (play) await video.play();
  } catch (error) {
    if (error.name === "AbortError" || error.name === "NotAllowedError") return;
    if (generation !== previewRevision || clip !== focused()) return;
    enterFallback(error.message);
  }
};

const updatePlayhead = () => {
  const clip = focused();
  if (!clip) return;
  const now = fallbackMode ? 0 : video.currentTime;
  const inside = Math.min(Math.max(now - clip.start, 0), duration(clip));
  field("clip-clock").textContent = `${formatClock(inside)} / ${formatClock(duration(clip))}`;
  const { from, to } = trimContext(clip);
  const playhead = field("trim-playhead");
  playhead.style.left = `${((now - from) / (to - from)) * 100}%`;
  playhead.hidden = fallbackMode || now < from || now > to;
};

// Stop at the clip's end, or carry on into the next clip.
let playbackRaf = 0;
const watchPlayback = () => {
  playbackRaf = 0;
  if (video.paused) return;
  const clip = focused();
  if (clip && heldClip === clip.id && freezeInside(clip) && video.currentTime < clip.freeze_at - 0.2) heldClip = null;
  if (clip && !nativePlayback && !draggingEdge && !fallbackMode && freezeInside(clip) && heldClip !== clip.id
      && video.currentTime >= clip.freeze_at && video.currentTime < clip.freeze_at + 0.5) {
    startHold(clip);
    updatePlayhead();
    return;
  }
  if (clip && !nativePlayback && !draggingEdge && video.currentTime >= clip.end - 0.04) {
    if (playAllActive && focusIndex < clips.length - 1) {
      showClip(focusIndex + 1, { play: true });
    } else {
      video.pause();
      video.currentTime = clip.end;
    }
  }
  updatePlayhead();
  if (!video.paused && !playbackRaf) playbackRaf = requestAnimationFrame(watchPlayback);
};

const setPlayIcon = (playing) => {
  const button = field("play-clip");
  button.setAttribute("aria-label", playing ? "Pause clip" : "Play clip");
  document.querySelector("[data-play-icon]").setAttribute("d", playing ? "M4 3h3v10H4zM9 3h3v10H9z" : "M5 3l8 5-8 5z");
};

const togglePlay = async () => {
  const clip = focused();
  if (!clip) return;
  if (fallbackMode) {
    if (video.src) video.paused ? video.play() : video.pause();
    return;
  }
  if (cancelHold()) return; // Space during a freeze stops on the held frame; the next Space plays on
  if (!video.paused) {
    video.pause();
    return;
  }
  const inside = video.dataset.period === sourceKey(clip)
    && video.currentTime >= clip.start && video.currentTime < clip.end - 0.1;
  await showClip(focusIndex, { play: true, at: inside ? video.currentTime : clip.start });
};

// The trim bar shows the clip with some footage either side to extend into.
let trimFrame;
const trimContext = (clip) => {
  if (draggingEdge && trimFrame) return trimFrame;
  const pad = Math.max(8, duration(clip) * 0.5);
  const to = clip.end + pad;
  trimFrame = { from: Math.max(0, clip.start - pad), to: Number.isFinite(footageLimit(clip)) ? Math.min(footageLimit(clip), to) : to };
  return trimFrame;
};

const renderTrimPanel = () => {
  const clip = focused();
  if (!clip) return;
  field("trim-number").textContent = `Clip ${focusIndex + 1}`;
  field("trim-label").textContent = clipName(clip);
  const { from, to } = trimContext(clip);
  field("trim-from").textContent = formatClock(from, false);
  field("trim-to").textContent = formatClock(to, false);
  const position = (seconds) => ((seconds - from) / (to - from)) * 100;
  const region = field("trim-region");
  region.style.left = `${position(clip.start)}%`;
  region.style.width = `${position(clip.end) - position(clip.start)}%`;
  document.querySelector('[data-trim-handle="start"]').style.left = `${position(clip.start)}%`;
  document.querySelector('[data-trim-handle="end"]').style.left = `${position(clip.end)}%`;
  document.querySelector('[data-trim-handle="start"]').setAttribute("aria-valuetext", formatClock(clip.start));
  document.querySelector('[data-trim-handle="end"]').setAttribute("aria-valuetext", formatClock(clip.end));
  document.querySelectorAll("[data-edge-input]").forEach((input) => {
    if (document.activeElement !== input) input.value = formatClock(clip[input.dataset.edgeInput]);
    input.removeAttribute("aria-invalid");
  });
  field("clip-duration").textContent = `${duration(clip).toFixed(1)}s`;
  field("reset-clip").disabled = !isTrimmed(clip);
  field("prev-clip").disabled = focusIndex === 0;
  field("next-clip").disabled = focusIndex >= clips.length - 1;
  renderOptions();
  renderCaption();
  updatePlayhead();
};

const blockWidth = (clip) => `${Math.max(64, duration(clip) * Number(field("zoom").value))}px`;

// A clip's effects in a few words, for its timeline block: "0.5×", "freeze", "name on video".
const effectWords = (clip) => [
  clip.speed ? `${clip.speed}×` : "",
  freezeInside(clip) ? "freeze" : "",
  clip.show_title ? "name on video" : "",
].filter(Boolean);

const describeBlock = (item, clip, index) => {
  item.style.width = blockWidth(clip);
  item.querySelector(".clip-number").textContent = index + 1;
  item.querySelector(".clip-label").textContent = clip.match_title && matchCount() > 1
    ? `${clip.match_title} · ${clipName(clip)}` : clipName(clip);
  const effects = effectWords(clip);
  const length = item.querySelector(".clip-length");
  length.textContent = `${duration(clip).toFixed(1)}s`;
  if (effects.length) {
    const badge = document.createElement("span");
    badge.className = "clip-fx";
    badge.textContent = effects.join(" · ");
    length.append(" ", badge);
  }
  item.classList.toggle("has-effects", effects.length > 0);
  item.classList.toggle("is-trimmed", isTrimmed(clip));
  item.querySelector(".clip-body").setAttribute("aria-label",
    `Clip ${index + 1}: ${clipName(clip)}, ${duration(clip).toFixed(1)} seconds${isTrimmed(clip) ? ", trimmed" : ""}`
    + (effects.length ? `, ${effects.join(", ")}` : ""));
  item.querySelectorAll(".clip-handle").forEach((handle) => {
    handle.setAttribute("aria-valuemin", String(Math.round(clip.start)));
    handle.setAttribute("aria-valuemax", String(Math.round(clip.end)));
    handle.setAttribute("aria-valuenow", String(Math.round(handle.dataset.edge === "start" ? clip.start : clip.end)));
  });
};

const renderTimeline = () => {
  track.replaceChildren();
  clips.forEach((clip, index) => {
    const item = document.createElement("li");
    item.className = "clip-block";
    item.dataset.id = clip.id;
    const tick = document.createElement("input");
    tick.type = "checkbox";
    tick.className = "clip-tick";
    tick.checked = selected.has(clip.id);
    tick.setAttribute("aria-label", `Select clip ${index + 1}`);
    tick.onchange = () => {
      tick.checked ? selected.add(clip.id) : selected.delete(clip.id);
      if (tick.checked && selected.size === 1) setRadio("export-scope", "selected");
      if (!selected.size) setRadio("export-scope", "all");
      item.classList.toggle("is-selected", tick.checked);
      refreshExportState();
      persistFilters();
    };
    const body = document.createElement("button");
    body.type = "button";
    body.className = "clip-body";
    body.innerHTML = '<span class="clip-number"></span><span class="clip-label"></span><span class="clip-length"></span>';
    if (clip.match_id) item.dataset.matchIndex = String(Math.max(0, (activeMatch.matches || []).findIndex((match) => match.id === clip.match_id)) % 4);
    // Find the clip by its place on the timeline when clicked: a trim swaps in a new clip
    // object without redrawing, so a clip remembered here would be gone and clip 1 would play.
    const place = () => [...track.children].indexOf(item);
    body.onclick = () => {
      if (suppressClipClick) return; // the end of a drag to move the clip
      showClip(place());
    };
    body.ondblclick = () => showClip(place(), { play: true });
    const handles = ["start", "end"].map((edge) => {
      const handle = document.createElement("span");
      handle.className = `clip-handle clip-handle-${edge}`;
      handle.setAttribute("role", "slider");
      handle.tabIndex = 0;
      handle.setAttribute("aria-label", `Clip ${index + 1} ${edge}`);
      handle.setAttribute("aria-valuemin", String(Math.round(clip.start)));
      handle.setAttribute("aria-valuemax", String(Math.round(clip.end)));
      handle.setAttribute("aria-valuenow", String(Math.round(edge === "start" ? clip.start : clip.end)));
      handle.dataset.edge = edge;
      return handle;
    });
    item.classList.toggle("is-selected", selected.has(clip.id));
    item.append(handles[0], tick, body, handles[1]);
    describeBlock(item, clip, index);
    track.append(item);
  });
  field("preview-count").textContent = clips.length;
  field("preview-noun").textContent = clips.length === 1 ? "clip" : "clips";
  field("total-duration").textContent = clips.length ? `· ${formatClock(totalDuration(clips), false)}` : "";
  // "Undo" on screen, so the head stays one line; the name says what it undoes ("Undo remove repeats").
  const undo = field("undo-remove");
  undo.hidden = !lastRemoved;
  undo.textContent = "Undo";
  undo.setAttribute("aria-label", lastRemoved?.label || "Undo remove");
  undo.title = lastRemoved?.label || "Undo remove";
  showRailActions();
  renderFocus();
  refreshExportState();
};

const renderFocus = () => {
  track.querySelectorAll(".clip-block").forEach((item, index) => {
    const current = index === focusIndex;
    item.classList.toggle("is-focused", current);
    item.querySelector(".clip-body").setAttribute("aria-current", current ? "true" : "false");
  });
  // Scroll the timeline sideways only; moving the page would hide the viewer.
  const item = track.children[focusIndex];
  if (item) {
    const left = item.offsetLeft; // the track is the offset parent
    if (left < track.scrollLeft || left + item.offsetWidth > track.scrollLeft + track.clientWidth) {
      track.scrollTo({ left: Math.max(0, left - 24), behavior: "smooth" });
    }
  }
  renderTrimPanel();
  resetRenderedClip();
};

// Update one clip after a trim, without rebuilding the timeline.
const applyTrim = (index, clip, { seek = true } = {}) => {
  clips[index] = clip;
  const item = track.children[index];
  if (item) describeBlock(item, clip, index);
  field("total-duration").textContent = `· ${formatClock(totalDuration(clips), false)}`;
  if (index === focusIndex) {
    renderTrimPanel();
    resetRenderedClip();
  }
  persistSoon();
  return clip;
};

const trimEdge = (index, edge, seconds, options) => {
  const clip = clips[index];
  if (!clip) return;
  const next = applyTrim(index, trimClip(clip, edge, seconds, footageLimit(clip)), options);
  if (options?.seek !== false && index === focusIndex && !fallbackMode && video.dataset.period === sourceKey(next)) {
    video.pause();
    showEdge(next, edge);
  }
};

// Show the frame at a trimmed edge. While an edge is dragged the app's player jumps to the nearest
// keyframe, which keeps up with the pointer; the exact frame follows when the drag ends.
const edgeTime = (clip, edge) => (edge === "start" ? clip.start : Math.max(clip.start, clip.end - 0.05));
const showEdge = (clip, edge) => {
  if (nativePlayback && draggingEdge) video.fastSeek(edgeTime(clip, edge));
  else video.currentTime = edgeTime(clip, edge);
};

const removeClip = (index) => {
  const [clip] = clips.splice(index, 1);
  if (!clip) return;
  lastRemoved = { kind: "remove", clip, index, wasSelected: selected.delete(clip.id) };
  focusIndex = Math.min(index, clips.length - 1);
  if (!clips.length) {
    video.pause();
    field("summary-note").textContent = "Every clip was removed. Undo, or find clips again.";
  }
  renderTimeline();
  persistFilters();
  if (clips.length) showClip(focusIndex);
};

// Cut the clip in the player in two at the playhead. The halves keep its label, match and
// tick; the player stays on the second half, where the playhead is.
const splitAtPlayhead = () => {
  const clip = focused();
  if (!clip || fallbackMode || video.dataset.period !== sourceKey(clip)) return;
  const halves = splitClip(clip, video.currentTime, nextClipId(clips));
  if (!halves) {
    showToast(`Move the playhead at least ${MIN_CLIP} second inside the clip to split it.`);
    return;
  }
  const index = focusIndex;
  clips.splice(index, 1, ...halves);
  if (selected.has(clip.id)) selected.add(halves[1].id);
  lastRemoved = { kind: "split", clip, index, label: "Undo split" };
  focusIndex = index + 1;
  renderTimeline();
  persistFilters();
  showClip(focusIndex, { at: halves[1].start });
};

// A copy of the clip in the player, right after it: the same moment twice in a reel, or two cuts of it
// trimmed differently. A ticked clip's copy is ticked too.
const duplicateFocused = () => {
  const index = focusIndex;
  const result = duplicateClip(clips, index);
  if (!result) return;
  if (selected.has(clips[index].id)) selected.add(result.copy.id);
  clips = result.clips;
  lastRemoved = { kind: "add", ids: [result.copy.id], index: index + 1, label: "Undo duplicate" };
  focusIndex = index + 1;
  renderTimeline();
  persistFilters();
  if (hasFootage()) showClip(focusIndex);
};

// Where added clips go (Arrange menu): after the timeline's last clip, or after the clip in the player.
const addIndex = () => (addPosition === "after" && clips.length ? focusIndex + 1 : clips.length);

// Clips added to the timeline (found with the filters, a new clip, a saved timeline or a clip list) go where
// "Added clips go" says; the timeline's own clips, trims and order stay. With no timeline yet they start one.
const addFoundClips = (windows, { label = "Undo add", what = "" } = {}) => {
  if (!clips.length) {
    const fresh = normaliseClips(windows);
    if (!fresh.length) {
      field("summary-note").textContent = "No matching clips to add. Adjust the filters.";
      return;
    }
    showClips(fresh);
    persistFilters();
    field("summary-note").textContent = `${what || "Added"} ${clipCount(clips.length)}.`;
    return;
  }
  const { clips: next, added, repeats, at } = appendClips(clips, windows, addIndex());
  if (!added.length) {
    field("summary-note").textContent = "No matching clips to add. Adjust the filters.";
    return;
  }
  clips = next;
  lastRemoved = { kind: "add", ids: added.map((clip) => clip.id), index: at, label };
  focusIndex = at;
  renderTimeline();
  persistFilters();
  if (hasFootage()) showClip(at);
  field("summary-note").textContent = `${what || "Added"} ${clipCount(added.length)}${repeats ? ` (${repeats} already on the timeline)` : ""}`
    + `${at < clips.length - added.length ? ` after clip ${at}` : ""}. ${clipCount(clips.length)} on the timeline.`;
};

// The timeline as it is now, for one Undo: a move, a sort, removing repeats, changing many clips, opening a
// saved timeline or a clip list. Nothing to keep when the timeline is empty.
const remember = (label) => {
  lastRemoved = clips.length
    ? { kind: "replace", label, clips: clips.map((clip) => ({ ...clip })), selected: new Set(selected), focusIndex,
      scope: exportScope() }
    : undefined;
};

// After the clips changed place or were taken off: the clip in the player stays in the player when it is
// still on the timeline (so nothing reloads), and keyboard focus stays on the timeline.
const settleTimeline = (focusId, { note, keyboardAt } = {}) => {
  const typing = track.contains(document.activeElement);
  const kept = clips.findIndex((clip) => clip.id === focusId);
  focusIndex = kept >= 0 ? kept : Math.max(0, Math.min(focusIndex, clips.length - 1));
  renderTimeline();
  persistFilters();
  if (kept < 0 && clips.length && hasFootage()) showClip(focusIndex);
  if (typing) track.children[keyboardAt ?? focusIndex]?.querySelector(".clip-body")?.focus({ preventScroll: true });
  if (note) field("summary-note").textContent = note;
};

// "Add to timeline" shows once there is a timeline to add to; Find clips then starts a new one.
const showRailActions = () => {
  const built = clips.length > 0;
  field("add-clips").hidden = !built;
  form.querySelector("[type=submit]").title = built
    ? "Start a new timeline with the clips these filters find, in place of this one (Undo brings it back)"
    : "Put every clip these filters find on the timeline";
};

// How long each GIF of this export plays: one per clip, one reel, or one reel per match (with its cards).
const gifLengths = () => {
  const chosen = exportScope() === "selected" ? clips.filter((clip) => selected.has(clip.id)) : clips;
  if (exportAs() === "files") return chosen.map(playedDuration);
  const cards = ["intro", "outro"].filter((which) => field(`${which}-title`).value.trim()).length
    * (Number(field("card-seconds").value) || 3);
  if (exportAs() === "per-match") {
    const byMatch = new Map();
    chosen.forEach((clip) => byMatch.set(clip.match_id || "", [...(byMatch.get(clip.match_id || "") || []), clip]));
    return [...byMatch.values()].map((group) => totalDuration(group) + cards);
  }
  return chosen.length ? [totalDuration(chosen) + cards] : [];
};

// The GIF settings, estimate and warnings; null when exporting video.
const refreshGif = () => {
  const gif = exportingGif();
  field("gif-options").hidden = !gif;
  document.querySelectorAll("[data-gif-custom]").forEach((label) => { label.hidden = field("gif-quality").value !== "custom"; });
  const summary = field("gif-summary");
  if (!gif) {
    summary.hidden = true;
    return null;
  }
  const lengths = gifLengths();
  const settings = gifSettings(gifChoice());
  const plan = gifPlan(lengths, settings);
  // A custom number outside its range is refused here, as the engine would.
  if (field("gif-quality").value === "custom") {
    const wrong = [["gif-width", "width in pixels"], ["gif-fps", "number of frames a second"], ["gif-colors", "number of colours"]]
      .find(([name]) => field(name).value === "" || !field(name).checkValidity());
    if (wrong) {
      const input = field(wrong[0]);
      plan.level = "blocked";
      plan.warnings = [`Enter a GIF ${wrong[1]} from ${input.min} to ${input.max}.`];
    }
  }
  const what = plan.count === 1 ? "One GIF" : `${plan.count} GIFs`;
  const estimate = lengths.length
    ? `${what} · about ${formatBytes(plan.total.bytes)} in all · about ${formatSeconds(plan.total.makeSeconds)} to make after cutting.`
    : "Find clips to see how big the GIF will be.";
  field("gif-estimate").textContent = `${settings.width} px wide at most, ${settings.fps} frames a second, ${settings.colors} colours. ${estimate} A rough guide: busy footage makes bigger GIFs.`;
  field("gif-warnings").replaceChildren(...plan.warnings.map((text) => Object.assign(document.createElement("li"), { textContent: text })));
  summary.hidden = !lengths.length;
  summary.dataset.level = plan.level;
  summary.textContent = `GIF, no sound · ${plan.warnings[0] || `about ${formatBytes(plan.total.bytes)}`}`;
  return plan;
};

// A GIF that is very long, large or slow to make is only made after asking.
const gifDialog = field("gif-dialog");
const confirmHeavyGif = (plan) => new Promise((resolve) => {
  field("gif-dialog-what").textContent = plan.count === 1 ? "this GIF" : `these ${plan.count} GIFs`;
  field("gif-dialog-estimate").textContent = `About ${formatBytes(plan.total.bytes)} in all, and about ${formatSeconds(plan.total.makeSeconds)} to make after the clips are cut.`;
  field("gif-dialog-warnings").replaceChildren(...plan.warnings.map((text) => Object.assign(document.createElement("li"), { textContent: text })));
  gifDialog.returnValue = "";
  gifDialog.addEventListener("close", () => resolve(gifDialog.returnValue === "make"), { once: true });
  gifDialog.showModal();
});

const refreshExportState = () => {
  const scope = exportScope();
  const count = scope === "selected" ? selected.size : clips.length;
  const withCount = (node, label, count) => {
    const badge = document.createElement("b");
    badge.className = "seg-count";
    badge.textContent = count;
    node.replaceChildren(`${label} `, badge);
  };
  withCount(field("scope-all"), "All clips", clips.length);
  withCount(field("scope-selected"), "Selected", selected.size);
  // Nothing ticked: "Selected" has nothing to export, so it cannot be chosen.
  document.querySelector('input[name="export-scope"][value="selected"]').disabled = !selected.size;
  field("selection-count").textContent = `${selected.size} selected`;
  const files = exportAs() === "files";
  const gif = exportingGif();
  exportButton.textContent = files
    ? `Export ${count} ${gif ? "GIF" : "clip"}${count === 1 ? "" : "s"}`
    : `Export reel${scope === "selected" ? ` of ${count}` : ""}${gif ? " as GIF" : ""}`;
  const plan = refreshGif();
  exportButton.disabled = !clips.length || !count || Boolean(activeJobId) || !hasFootage() || plan?.level === "blocked";
  exportButton.title = !hasFootage() ? "Add match footage in Intake before exporting."
    : plan?.level === "blocked" ? plan.warnings[0] : "";
  annotateButton.disabled = !clips.length || !hasFootage();
  setAnnotateLabel();
};

// Annotate takes the clip in the player, or every ticked clip when more than one is ticked
// (they go into one session on the Annotate tab).
const MAX_ANNOTATE = 30;
const annotateTargets = () => (selected.size > 1 ? clips.filter((clip) => selected.has(clip.id)) : [focused()].filter(Boolean));
const setAnnotateLabel = () => {
  const count = selected.size > 1 ? selected.size : 1;
  const label = [...annotateButton.childNodes].find((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
  if (label) label.textContent = count > 1 ? `Annotate ${count} clips` : "Annotate clip";
  annotateButton.title = count > 1
    ? `Put the ${count} ticked clips into one annotate session and open the first`
    : "Draw on the clip in the player in the analyst editor";
};

const showClips = (windows, savedSelection) => {
  clips = normaliseClips(windows);
  selected = restoreSelection(savedSelection, clips);
  if (savedSelection && !Array.isArray(savedSelection.selected) && selected.size) {
    setRadio("export-scope", "selected");
  }
  focusIndex = 0;
  lastRemoved = undefined;
  fallbackMode = false;
  field("viewer-message").hidden = true;
  field("render-fallback").hidden = true;
  field("editor-empty").hidden = clips.length > 0;
  field("preview-results").hidden = clips.length === 0;
  renderTimeline();
  if (!hasFootage()) {
    const notice = field("viewer-message");
    notice.textContent = "Add the match footage in Intake to watch and export these clips.";
    notice.hidden = false;
  } else {
    showClip(0);
  }
};

// Rendered clips are the fallback for footage the app's player cannot decode.
let renderRevision = 0;
const resetRenderedClip = () => {
  renderRevision++;
  if (!fallbackMode) return;
  video.pause();
  video.removeAttribute("src");
  delete video.dataset.src;
  video.load();
  field("render-download").hidden = true;
  field("render-annotate").hidden = true;
  field("render-status").textContent = "";
};

const renderClip = async () => {
  const clip = focused();
  if (!clip) return;
  const version = ++renderRevision;
  const generation = previewRevision;
  const button = field("render-clip");
  button.disabled = true;
  field("render-status").textContent = "Rendering clip...";
  try {
    const result = await apiRequest("/api/previews/render", {
      method: "POST",
      body: JSON.stringify({ match_id: activeMatch.id, start: clip.start, end: clip.end, period: clip.period,
        ...(clip.match_id ? { source_match_id: clip.match_id } : {}), ...encodingSettings() }),
    });
    if (version !== renderRevision || generation !== previewRevision) return;
    video.dataset.src = result.file.url;
    video.src = result.file.url;
    const save = field("render-download");
    save.onclick = () => saveClip(result.file.url, clipName(clip) || `Clip ${focusIndex + 1}`, save);
    save.hidden = false;
    const annotate = field("render-annotate");
    annotate.onclick = () => annotateClip(result.file.url, clipName(clip) || `Clip ${focusIndex + 1}`, annotate, activeMatch.id);
    annotate.hidden = false;
    field("render-status").textContent = "Clip ready";
  } catch (error) {
    field("render-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

// ---------------------------------------------------------------------------
// Find clips and export
// ---------------------------------------------------------------------------

const formatDuration = (seconds) => {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};
const formatSize = (bytes) => {
  if (!bytes) return "";
  const units = ["B", "KB", "MB", "GB"];
  const power = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** power).toFixed(power > 1 ? 1 : 0)} ${units[power]}`;
};
// What the engine is doing right now, in words, from its progress report.
const exportStage = (progress) => {
  if (!progress) return "Getting the footage ready";
  const clipTotal = progress.clip_total;
  if (progress.phase === "clips" && clipTotal) return `Cut ${Math.min(progress.current, clipTotal)} of ${clipTotal} clip${clipTotal === 1 ? "" : "s"}`;
  if (progress.phase === "files" && progress.total) return `Saved ${progress.current} of ${progress.total} clip${progress.total === 1 ? "" : "s"}`;
  if (progress.phase === "gif" && progress.total) return progress.total === 1 ? "Making the GIF" : `Making GIF ${Math.min(progress.current + 1, progress.total)} of ${progress.total}`;
  if (progress.phase === "concat") return "Joining the clips into one reel";
  if (progress.phase === "assembly") return "Building the reel";
  if (progress.phase === "done") return "Finishing up";
  return progress.total ? `Step ${progress.current} of ${progress.total}` : "Working";
};

let finishedJobId;
const renderJob = (job) => {
  const labels = {
    queued: "Queued",
    running: "Exporting",
    complete: "Export complete",
    failed: "Export failed",
    cancelled: "Export cancelled",
  };
  const finished = ["complete", "failed", "cancelled"].includes(job.status);
  const logs = job.logs || [];
  planOutput.dataset.jobStatus = job.status;
  jobState.textContent = labels[job.status] || job.status;
  jobLogs.textContent = logs.join("\n") || "Preparing clips...";
  jobLogs.scrollTop = jobLogs.scrollHeight;
  const progress = job.progress;
  const ratio = job.status === "complete" ? 1 : progress?.total ? Math.min(1, progress.current / progress.total) : 0;
  const percent = Math.round(ratio * 100);
  jobProgress.style.width = `${Math.max(finished ? 0 : 3, percent)}%`;
  field("job-bar").setAttribute("aria-valuenow", String(percent));
  field("job-percent").textContent = finished ? "" : `${percent}%`;
  const elapsed = Number(progress?.elapsed || 0);
  const remaining = ratio > 0.05 && ratio < 1 ? elapsed / ratio - elapsed : null;
  field("job-meta").textContent = finished || !elapsed ? "" :
    `${formatDuration(elapsed)} elapsed${remaining === null ? "" : ` · about ${formatDuration(remaining)} left`}`;
  const files = job.files || [];
  field("job-detail").textContent =
    job.status === "complete" ? (files.length === 1 ? "1 file saved" : `${files.length} files saved`) :
    job.status === "failed" ? (logs[logs.length - 1] || "The engine stopped before finishing.") :
    job.status === "cancelled" ? "Stopped before it finished." :
    job.status === "queued" ? "Waiting for the engine" : exportStage(progress);
  if (job.status === "failed") field("job-log").open = true;
  cancelJobButton.hidden = finished;
  if (!finished) return;
  activeJobId = undefined;
  setExportBusy(false);
  refreshExportState();
  if (job.status !== "complete") return;
  finishedJobId = job.id;
  field("export-folder").textContent = job.output_dir || "";
  field("export-folder").title = job.output_dir || "";
  field("export-done").hidden = false;
  const list = field("export-files");
  list.replaceChildren();
  files.forEach((file) => {
    const row = document.createElement("div");
    row.className = "export-file";
    const link = document.createElement("a");
    link.href = file.url;
    link.download = file.name;
    link.textContent = file.name;
    const size = document.createElement("span");
    size.textContent = formatSize(file.size);
    row.append(link, size);
    list.append(row);
  });
  const previous = activeMatch.export_history || [];
  activeMatch.export_history = [...previous, { id: job.id, finished_at: job.finished_at, files: job.files || [] }].slice(-50);
  saveProject(activeMatch.id, { status: "complete", export_history: activeMatch.export_history }).catch((error) => showToast(error.message));
};

// ---------------------------------------------------------------------------
// The matches a project uses: the Matches filter, adding saved matches, taking one out
// ---------------------------------------------------------------------------

const matchCount = () => (activeMatch?.matches || []).length;
const matchBoxes = () => [...document.querySelectorAll("[data-pm-list] input[type=checkbox]")];

// The ticked matches, or null when all are ticked (nothing to narrow).
const matchScope = () => {
  const boxes = matchBoxes();
  if (boxes.length < 2 || boxes.every((box) => box.checked)) return null;
  return boxes.filter((box) => box.checked).map((box) => box.value);
};

const setMatchScope = (ids) => {
  const chosen = Array.isArray(ids) ? new Set(ids) : null;
  matchBoxes().forEach((box) => { box.checked = !chosen || chosen.has(box.value); });
};

const changeProjectMatches = async (action, matchId = "") => {
  if (!activeMatch?.id || activeJobId) return;
  try {
    await persistFilters();
    await flushProject();
    await apiRequest(`/api/projects/${encodeURIComponent(activeMatch.id)}/matches`, {
      method: "POST", body: JSON.stringify({ action, match_id: matchId }),
    });
    await loadMatch(activeMatch.id);
    persistFilters();
  } catch (error) { showToast(error.message); }
};

const renderMatchesPanel = async () => {
  const matches = activeMatch.matches || [];
  const list = document.querySelector("[data-pm-list]");
  const previous = matchScope();
  list.replaceChildren(...matches.map((match) => {
    const item = document.createElement("li");
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = match.id;
    box.checked = true;
    box.disabled = !match.has_events;
    box.addEventListener("change", () => { filtersChanged(); persistSoon(); });
    const name = document.createElement("span");
    name.textContent = match.title;
    const state = document.createElement("small");
    state.textContent = [match.has_events ? `${match.event_count.toLocaleString()} events` : "no events",
      match.has_video ? "video" : "no video", match.kickoffs_set ? "kick-offs set" : "kick-offs not set"].join(" · ");
    state.classList.toggle("is-incomplete", !match.has_events || !match.has_video || !match.kickoffs_set);
    label.append(box, name, state);
    item.append(label);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.title = "Take this match out of the project (it stays saved)";
    remove.setAttribute("aria-label", `Remove ${match.title} from this project`);
    remove.addEventListener("click", () => changeProjectMatches("remove", match.id));
    item.append(remove);
    return item;
  }));
  setMatchScope(previous);
  document.querySelector("[data-matches-note]").textContent = matches.some((match) => match.has_events)
    ? (matches.length > 1 ? "Filters search all ticked matches together." : "")
    : "Add a saved match below, or scrape one in Intake.";
  const menu = document.querySelector("[data-matches-panel]");
  document.querySelector("[data-matches-count]").textContent = matches.length > 1 ? `(${matches.length})` : "";
  if (!matches.some((match) => match.has_events)) {
    // Nothing to filter yet: the way in is right here. Opened on its own it sits in the page (a row of its own)
    // instead of floating, so it never covers the filters; opened by hand it is the usual menu.
    menu.open = true;
    menu.dataset.auto = "";
  }
  document.querySelector("[data-export-per-match]").hidden = matches.length < 2;
  if (matches.length < 2 && exportAs() === "per-match") setRadio("export-as", "reel");
  const select = document.querySelector("[data-pm-add]");
  try {
    const { matches: library = [] } = await apiRequest("/api/library");
    const used = new Set(matches.map((match) => match.id));
    const options = library.filter((match) => match.csv_path && !used.has(match.id)).map((match) =>
      new Option(`${match.home_team || "Home"} v ${match.away_team || "Away"} · ${Number(match.event_count || 0).toLocaleString()} events`, match.id));
    select.replaceChildren(new Option("Add a saved match…", ""), ...options);
    select.disabled = !options.length;
  } catch (error) { select.disabled = true; }
};
document.querySelector("[data-matches-panel]")?.addEventListener("toggle", (event) => {
  if (!event.currentTarget.open) delete event.currentTarget.dataset.auto;
});
document.addEventListener("click", (event) => {
  const menu = document.querySelector("[data-matches-panel]");
  if (menu?.open && !menu.contains(event.target)) menu.open = false;
});
document.addEventListener("keydown", (event) => {
  const menu = document.querySelector("[data-matches-panel]");
  if (event.key === "Escape" && menu?.open) { menu.open = false; menu.querySelector("summary").focus(); }
});
document.querySelector("[data-pm-add]").addEventListener("change", (event) => {
  const matchId = event.target.value;
  event.target.value = "";
  if (matchId) changeProjectMatches("add", matchId);
});

// One job per match when exporting a reel per match: show them as one export.
const finishedStates = ["complete", "failed", "cancelled"];
const mergeJobs = (jobs) => {
  if (jobs.length === 1) return jobs[0];
  const status = jobs.some((job) => job.status === "failed") ? "failed"
    : jobs.some((job) => job.status === "cancelled") ? "cancelled"
    : jobs.every((job) => job.status === "complete") ? "complete"
    : jobs.some((job) => job.status === "running") ? "running" : "queued";
  const current = jobs.reduce((total, job) => total + (job.status === "complete" ? 1 : Number(job.progress?.total ? job.progress.current / job.progress.total : 0)), 0);
  return {
    ...jobs[0], status, logs: jobs.flatMap((job) => job.logs || []), files: jobs.flatMap((job) => job.files || []),
    progress: { current, total: jobs.length, elapsed: Math.max(...jobs.map((job) => Number(job.progress?.elapsed || 0))) },
    finished_at: jobs.map((job) => job.finished_at).filter(Boolean).sort().pop(),
  };
};
const pollJobs = async (ids, failures = 0) => {
  try {
    const jobs = await Promise.all(ids.map((id) => apiRequest(`/api/jobs/${id}`).then((result) => result.job)));
    renderJob(mergeJobs(jobs));
    if (!jobs.every((job) => finishedStates.includes(job.status))) setTimeout(() => pollJobs(ids, 0), 300);
  } catch (error) {
    const missing = /not found|unknown job|404/i.test(String(error.message || ""));
    if (missing || failures >= 14) {
      activeJobId = null;
      activeJobIds = [];
      setExportBusy(false);
      cancelJobButton.hidden = true;
      exportButton.disabled = false;
      planOutput.dataset.jobStatus = "failed";
      jobState.textContent = "Export status lost";
      field("job-detail").textContent = "Could not reconnect to the export job. You can try exporting again.";
      jobLogs.textContent = error.message;
      return;
    }
    jobState.textContent = "Connection interrupted";
    field("job-detail").textContent = "Reconnecting to the engine...";
    jobLogs.textContent = error.message;
    setTimeout(() => pollJobs(ids, failures + 1), 2000);
  }
};

const startExport = async () => {
  if (activeJobId || previewBusy || !clips.length) return;
  if (!hasFootage()) {
    showToast("Add match footage in Intake before exporting");
    return;
  }
  const windows = exportWindows(clips, exportScope(), selected);
  if (!windows.length) {
    showToast("Tick the clips to export first.");
    return;
  }
  const gif = refreshGif();
  if (gif?.level === "blocked") {
    showToast(gif.warnings[0]);
    return;
  }
  if (gif?.level === "heavy" && !(await confirmHeavyGif(gif))) return;
  video.pause();
  planOutput.hidden = false;
  setExportBusy(true);
  cancelJobButton.hidden = false;
  exportButton.disabled = true;
  planOutput.dataset.jobStatus = "queued";
  jobState.textContent = "Starting export";
  field("job-detail").textContent = "Getting the footage ready";
  field("job-percent").textContent = "";
  field("job-meta").textContent = "";
  field("job-log").open = false;
  jobLogs.textContent = "Preparing clips...";
  jobProgress.style.width = "3%";
  field("export-done").hidden = true;
  field("export-files").replaceChildren();
  try {
    await persistFilters();
    await flushProject();
    const result = await apiRequest("/api/jobs", {
      method: "POST",
      body: JSON.stringify({
        match_id: activeMatch.id,
        options: { ...collectOptions(false), clip_windows: windows },
      }),
    });
    activeJobIds = (result.jobs || [result.job]).map((job) => job.id);
    activeJobId = activeJobIds[0];
    renderJob(mergeJobs(result.jobs || [result.job]));
    pollJobs(activeJobIds);
  } catch (error) {
    activeJobId = undefined;
    setExportBusy(false);
    cancelJobButton.hidden = true;
    planOutput.dataset.jobStatus = "failed";
    jobState.textContent = "Setup needs attention";
    field("job-detail").textContent = error.message;
    jobLogs.textContent = error.message;
    jobProgress.style.width = "0%";
    refreshExportState();
    showToast(error.message);
  }
};

const buildPreview = async ({ add = false } = {}) => {
  if (activeJobId || previewBusy) return;
  if (!activeMatch?.id) {
    showToast("Choose a match first.");
    return;
  }
  if (!(activeMatch.matches || []).some((match) => match.has_events) && !activeMatch.csv_path) {
    showToast("Add a saved match above, or scrape one in Intake, before finding clips.");
    return;
  }
  const adding = add && clips.length > 0;
  const generation = previewRevision;
  const asked = filterRevision;
  previewBusy = true;
  const button = form.querySelector("[type=submit]");
  const buttons = [button, field("add-clips")];
  buttons.forEach((item) => { item.disabled = true; });
  field("summary-note").textContent = adding ? "Finding clips to add..." : "Finding clips...";
  try {
    const result = await apiRequest("/api/previews", {
      method: "POST",
      body: JSON.stringify({
        match_id: activeMatch.id,
        options: collectOptions(true),
      }),
    });
    if (generation !== previewRevision) return;
    if (asked !== filterRevision) {
      field("summary-note").textContent = "The filters changed while the clips were being found. Find clips again.";
      return;
    }
    if (adding) {
      addFoundClips(result.windows);
      return;
    }
    if (clips.length && !result.windows?.length) {
      field("summary-note").textContent = "No matching clips. Adjust the filters. The timeline is as it was.";
      return;
    }
    remember("Undo new timeline"); // the timeline replaced here can be brought back, edits and all
    const undo = lastRemoved;
    previewRevision++;
    video.pause();
    setRadio("export-scope", "all");
    showClips(result.windows);
    if (undo) {
      lastRemoved = undo;
      renderTimeline();
    }
    await persistFilters();
    field("summary-note").textContent = clips.length
      ? `${clipCount(clips.length)} ready to review.`
      : "No matching clips. Adjust the filters.";
    if (clips.length && window.matchMedia("(max-width: 900px)").matches) {
      document.querySelector(".editor").scrollIntoView({ behavior: "smooth", block: "start" });
    }
  } catch (error) {
    showToast(error.message);
    field("summary-note").textContent = error.message;
  } finally {
    previewBusy = false;
    buttons.forEach((item) => { item.disabled = false; });
  }
};

const loadMatch = async (matchId) => {
  resetPreview();
  activeMatch = undefined;
  sources = new Map();
  sourceUrls = new Map();
  video.removeAttribute("src");
  delete video.dataset.src;
  delete video.dataset.period;
  const revision = previewRevision;
  const result = await apiRequest("/api/filter-options", {
    method: "POST",
    body: JSON.stringify({ match_id: matchId }),
  });
  if (revision !== previewRevision) return;
  activeMatch = result.match;
  coverMatch = ""; // the next clip on show reads its match's boxes afresh
  filterMetadata = result;
  savedTimelines = Array.isArray(activeMatch.saved_timelines) ? structuredClone(activeMatch.saved_timelines) : [];
  sessionStorage.setItem("clipmaker.active-match", activeMatch.id);
  rememberProject(activeMatch);
  const url = new URL(window.location.href);
  url.searchParams.set("match", activeMatch.id);
  history.replaceState({}, "", url);
  renderMatchContext();
  renderTeams();
  renderActions();
  renderQualifiers();
  await renderMatchesPanel();
  if (revision !== previewRevision) return;
  restoringProject = true;
  try {
    applyOptions(activeMatch.filter_settings || {});
    if (activeMatch.preview_windows?.length) {
      showClips(activeMatch.preview_windows, activeMatch.preview_range || {});
      field("summary-note").textContent = hasFootage()
        ? `${clipCount(clips.length)} ready to review.`
        : "Clips found. Add match footage in Intake before exporting.";
    }
  } finally {
    restoringProject = false;
  }
};

const connect = async () => {
  try {
    await apiRequest("/api/health");
    setEngineState("Engine ready", true);
    snapshotLibrary = (await apiRequest("/api/snapshots")).snapshots;
    try {
      const legacy = JSON.parse(localStorage.getItem(snapshotStorageKey) || "{}");
      for (const [name, options] of Object.entries(legacy)) {
        if (!(name in snapshotLibrary) && options && typeof options === "object") {
          snapshotLibrary = (await apiRequest("/api/snapshots", { method: "POST", body: JSON.stringify({ name, options }) })).snapshots;
        }
      }
      localStorage.removeItem(snapshotStorageKey);
    } catch (error) { showToast(error.message); }
    const historyResult = await apiRequest("/api/matches");
    const matches = historyResult.matches || [];
    if (!matches.length) {
      throw new Error("Start a project in Intake before filtering.");
    }
    matchSelect.replaceChildren();
    matches.forEach((match) => {
      const option = document.createElement("option");
      option.value = match.id;
      option.textContent = match.project_name || `${match.home_team} vs ${match.away_team}`;
      matchSelect.appendChild(option);
    });
    const requested = new URLSearchParams(window.location.search).get("match");
    const remembered = sessionStorage.getItem("clipmaker.active-match");
    const chosen = matches.find(
      (match) =>
        match.id === requested || (!requested && match.id === remembered),
    );
    matchSelect.value = chosen?.id || matches[0].id;
    await loadMatch(matchSelect.value);
    renderSnapshots();
  } catch (error) {
    setEngineState("Engine unavailable", false);
    showToast(error.message);
  }
};

// ---------------------------------------------------------------------------
// Events: filters
// ---------------------------------------------------------------------------

matchSelect.addEventListener("change", async () => {
  try {
    await persistFilters();
    await flushProject();
    await loadMatch(matchSelect.value);
  } catch (error) {
    showToast(error.message);
  }
});

teamOptions.addEventListener("change", () => {
  renderPlayers();
  filtersChanged();
});

form.addEventListener("input", (event) => {
  if (event.target.closest("#snapshots, #corrections")) return;
  if (event.target.name === "action" || event.target.name === "qualifier")
    shotsAndKeyPasses = false;
  filtersChanged();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  await buildPreview();
});

field("select-all-actions").addEventListener("click", () => {
  form.querySelectorAll('input[name="action"]').forEach((input) => {
    input.checked = true;
  });
  filtersChanged();
});

field("clear-actions").addEventListener("click", () => {
  setCheckedValues("action");
  filtersChanged();
});

field("select-all-players").addEventListener("click", () => {
  form.querySelectorAll('input[name="player"]').forEach((input) => {
    input.checked = true;
  });
  filtersChanged();
});

field("clear-players").addEventListener("click", () => {
  setCheckedValues("player");
  filtersChanged();
});

document.querySelectorAll("[data-preset]").forEach((button) => {
  button.addEventListener("click", () => {
    const current = collectOptions(true);
    applyOptions({
      ...presets[button.dataset.preset],
      team_filter: current.team_filter,
      player_filters: current.player_filters,
      timeline_corrections: current.timeline_corrections,
      output_dir: current.output_dir,
      output_format: current.output_format,
      output_filename: current.output_filename,
      individual_clips: current.individual_clips,
      video_crf: current.video_crf,
      encoder_preset: current.encoder_preset,
      video_encoder: current.video_encoder,
      audio_bitrate: current.audio_bitrate,
    });
    showToast(`${button.textContent.trim()} preset applied`);
  });
});

field("reset-filters").addEventListener("click", () => {
  resetFilters();
  showToast("All filters cleared");
});

field("save-snapshot").addEventListener("click", async () => {
  const name = field("snapshot-name").value.trim();
  if (!name) {
    showToast("Enter a snapshot name first");
    return;
  }
  try {
    const { player_filters: _ignoredPlayers, ...snapshotOptions } = collectOptions(true);
    snapshotLibrary = (await apiRequest("/api/snapshots", { method: "POST", body: JSON.stringify({ name, options: snapshotOptions }) })).snapshots;
    renderSnapshots();
    snapshotSelect.value = name;
    snapshotSelect.dispatchEvent(new Event("change"));
    showToast(`Saved snapshot: ${name}`);
  } catch (error) { showToast(error.message); }
});

snapshotSelect.addEventListener("change", () => {
  const enabled = Boolean(snapshotSelect.value);
  field("load-snapshot").disabled = !enabled;
  field("delete-snapshot").disabled = !enabled;
});

field("load-snapshot").addEventListener("click", () => {
  const name = snapshotSelect.value;
  const snapshot = getSnapshots()[name];
  if (!snapshot) return;
  const currentPlayers = selectedValues('input[name="player"]');
  const { player_filters: _ignoredPlayers, ...rest } = snapshot;
  applyOptions({ ...rest, player_filters: currentPlayers });
  // applyOptions resets the form, including this library selection.
  snapshotSelect.value = name;
  snapshotSelect.dispatchEvent(new Event("change"));
  showToast(`Loaded snapshot: ${name}`);
});

field("delete-snapshot").addEventListener("click", async () => {
  const name = snapshotSelect.value;
  try {
    snapshotLibrary = (await apiRequest("/api/snapshots/delete", { method: "POST", body: JSON.stringify({ name }) })).snapshots;
    renderSnapshots();
    showToast(`Deleted snapshot: ${name}`);
  } catch (error) { showToast(error.message); }
});

const correctionFields = ["correction-period", "correction-clock", "correction-direction", "correction-amount", "correction-note"];
field("add-correction").onclick = () => {
  try {
    // The form starts blank so no example value is mistaken for a real correction.
    if (!field("correction-period").value) throw new Error("Choose the period the recording problem is in.");
    if (!field("correction-clock").value.trim()) throw new Error("Enter the match clock where the problem starts, as MM:SS.");
    if (!field("correction-direction").value) throw new Error("Choose what happened to the recording.");
    if (!field("correction-amount").value.trim()) throw new Error("Enter how much footage is missing or extra, as MM:SS.");
    const at = clockSeconds(field("correction-clock").value);
    const amount = clockSeconds(field("correction-amount").value);
    if (!amount) throw new Error("Enter a non-zero correction.");
    corrections.push({
      period: Number(field("correction-period").value),
      at_seconds: at,
      seconds:
        amount * (field("correction-direction").value === "subtract" ? -1 : 1),
      note: field("correction-note").value.trim(),
    });
    correctionFields.forEach((name) => { field(name).value = ""; });
    renderCorrections();
    filtersChanged();
    persistFilters();
  } catch (error) {
    showToast(error.message);
  }
};

// ---------------------------------------------------------------------------
// Events: editor and export
// ---------------------------------------------------------------------------

field("clear-preview").onclick = () => {
  resetPreview();
  persistFilters();
};
field("undo-remove").onclick = () => {
  if (!lastRemoved) return;
  const { kind, clip, index, wasSelected } = lastRemoved;
  let focusAfter = index;
  if (kind === "add") {
    // Take the added clips (or the copy) off again; the player goes back to the clip before them.
    const ids = new Set(lastRemoved.ids);
    clips = clips.filter((item) => !ids.has(item.id));
    ids.forEach((id) => selected.delete(id));
    focusAfter = Math.max(0, Math.min(index - 1, clips.length - 1));
  } else if (kind === "replace") {
    clips = lastRemoved.clips;
    selected = lastRemoved.selected;
    setRadio("export-scope", lastRemoved.scope);
    focusAfter = Math.min(lastRemoved.focusIndex, clips.length - 1);
    field("summary-note").textContent = `Undone: ${clipCount(clips.length)} on the timeline.`;
  } else if (kind === "split") {
    // Put the whole clip back in place of its two halves (they are still side by side at `index`).
    const [, second] = clips.splice(index, 2, clip);
    if (second) selected.delete(second.id);
  } else {
    clips.splice(Math.min(index, clips.length), 0, clip);
    if (wasSelected) selected.add(clip.id);
  }
  lastRemoved = undefined;
  field("editor-empty").hidden = true;
  field("preview-results").hidden = false;
  focusIndex = focusAfter;
  renderTimeline();
  showClip(focusAfter);
  persistFilters();
};
field("play-clip").onclick = togglePlay;
field("prev-clip").onclick = () => showClip(focusIndex - 1);
field("next-clip").onclick = () => showClip(focusIndex + 1);
field("play-all").onchange = (event) => { playAllActive = event.target.checked; };
field("reset-clip").onclick = () => {
  const clip = focused();
  if (!clip) return;
  applyTrim(focusIndex, { ...clip, start: clip.source_start, end: clip.source_end });
  showClip(focusIndex);
};
field("remove-clip").onclick = () => removeClip(focusIndex);
field("split-clip").onclick = splitAtPlayhead;
field("duplicate-clip").onclick = duplicateFocused;
field("add-clips").onclick = () => buildPreview({ add: true });
field("render-clip").onclick = renderClip;
field("select-all-clips").onclick = () => {
  selected = new Set(clips.map((clip) => clip.id));
  renderTimeline();
  persistFilters();
};
field("select-no-clips").onclick = () => {
  selected = new Set();
  setRadio("export-scope", "all");
  renderTimeline();
  persistFilters();
};
field("zoom").addEventListener("input", () => {
  track.querySelectorAll(".clip-block").forEach((item, index) => describeBlock(item, clips[index], index));
});
document.querySelectorAll("[data-export-scope], [data-export-as]").forEach((input) =>
  input.addEventListener("change", () => { refreshExportState(); persistFilters(); }));

document.querySelectorAll("[data-nudge]").forEach((button) => {
  button.onclick = () => {
    const clip = focused();
    if (clip) trimEdge(focusIndex, button.dataset.nudge, clip[button.dataset.nudge] + Number(button.dataset.step));
  };
});
document.querySelectorAll("[data-set-edge]").forEach((button) => {
  button.onclick = () => {
    if (!focused() || fallbackMode) return;
    trimEdge(focusIndex, button.dataset.setEdge, video.currentTime, { seek: false });
  };
});
document.querySelectorAll("[data-edge-input]").forEach((input) => {
  input.addEventListener("change", () => {
    const seconds = parseClock(input.value);
    if (!Number.isFinite(seconds)) {
      input.setAttribute("aria-invalid", "true");
      showToast("Use minutes:seconds, like 54:31.5");
      return;
    }
    trimEdge(focusIndex, input.dataset.edgeInput, seconds);
    input.value = formatClock(focused()[input.dataset.edgeInput]);
  });
});

video.addEventListener("play", () => { setPlayIcon(true); requestAnimationFrame(watchPlayback); });
// The app's player stops on the exact frame by itself: at the clip's held frame while that is still to come in
// this pass, otherwise on its last frame. It is told again whenever playback starts or jumps.
const nextStop = (clip) => (freezeInside(clip) && heldClip !== clip.id && video.currentTime < clip.freeze_at - 0.02
  ? clip.freeze_at : clip.end);
const armStop = () => {
  const clip = focused();
  if (!nativePlayback || video.paused || !clip || fallbackMode || video.dataset.period !== sourceKey(clip)) return;
  if (heldClip === clip.id && freezeInside(clip) && video.currentTime < clip.freeze_at - 0.2) heldClip = null;
  video.player.pauseAt(nextStop(clip)).catch(() => {});
};
video.addEventListener("play", armStop);
video.addEventListener("seeked", armStop);
// The app's player stopped where it was told: hold the frame, or carry on into the next clip when playing them all.
video.addEventListener("pausepoint", () => {
  const clip = focused();
  if (clip && freezeInside(clip) && heldClip !== clip.id && Math.abs(video.currentTime - clip.freeze_at) < 0.5) {
    startHold(clip);
    updatePlayhead();
  } else if (playAllActive && focusIndex < clips.length - 1) showClip(focusIndex + 1, { play: true });
  else updatePlayhead();
});
// Page messages in the viewer show over the video, so the app's picture (drawn above the page) hides for them.
if (nativePlayback) {
  const notice = field("viewer-message");
  const coverForNotice = () => video.player.cover(!notice.hidden);
  new MutationObserver(coverForNotice).observe(notice, { attributes: true, attributeFilter: ["hidden"] });
  coverForNotice();
}
// The clip's title and the freeze badge are drawn by the app's player on the picture, from the page's own
// elements (which it would otherwise hide): whatever they show, it shows.
if (nativePlayback) {
  for (const [id, element] of [["caption", field("viewer-caption")], ["badge", holdBadge]]) {
    const mirror = () => video.player.setText(id, element.hidden ? null : element.textContent).catch(() => {});
    new MutationObserver(mirror).observe(element, {
      attributes: true, attributeFilter: ["hidden"], childList: true, characterData: true, subtree: true,
    });
    mirror();
  }
}
video.addEventListener("pause", () => { setPlayIcon(false); updatePlayhead(); });
video.addEventListener("seeked", updatePlayhead);

// Drag an edge: a timeline handle (seconds per pixel from the zoom) or a trim
// bar handle (seconds per pixel from the bar's span). Clicking the trim bar seeks.
const startDrag = (event, target, index, edge, secondsPerPixel) => {
  event.preventDefault();
  try { target.setPointerCapture(event.pointerId); } catch { /* pointer already gone */ }
  const origin = event.clientX;
  const initial = clips[index][edge];
  draggingEdge = true;
  if (index === focusIndex) trimContext(clips[index]);
  target.classList.add("is-dragging");
  const move = (moveEvent) => {
    trimEdge(index, edge, initial + (moveEvent.clientX - origin) * secondsPerPixel);
  };
  const end = () => {
    draggingEdge = false;
    if (nativePlayback && index === focusIndex && !fallbackMode && video.dataset.period === sourceKey(clips[index])) {
      showEdge(clips[index], edge); // the exact frame, after the keyframe jumps while dragging
    }
    target.classList.remove("is-dragging");
    target.removeEventListener("pointermove", move);
    target.removeEventListener("pointerup", end);
    target.removeEventListener("pointercancel", end);
    if (index === focusIndex) renderTrimPanel();
    persistFilters();
  };
  target.addEventListener("pointermove", move);
  target.addEventListener("pointerup", end);
  target.addEventListener("pointercancel", end);
};

track.addEventListener("pointerdown", (event) => {
  const handle = event.target.closest(".clip-handle");
  if (!handle) return;
  const index = [...track.children].indexOf(handle.closest(".clip-block"));
  if (index !== focusIndex) showClip(index);
  startDrag(event, handle, index, handle.dataset.edge, 1 / Number(field("zoom").value));
});

const nudgeKeys = { ArrowLeft: -0.5, ArrowRight: 0.5, ArrowDown: -0.5, ArrowUp: 0.5 };
track.addEventListener("keydown", (event) => {
  const handle = event.target.closest(".clip-handle");
  if (!handle || !(event.key in nudgeKeys)) return;
  event.preventDefault();
  event.stopPropagation();
  const index = [...track.children].indexOf(handle.closest(".clip-block"));
  const step = nudgeKeys[event.key] * (event.shiftKey ? 4 : 1);
  trimEdge(index, handle.dataset.edge, clips[index][handle.dataset.edge] + step);
});

const trimBar = field("trim-bar");
document.querySelectorAll("[data-trim-handle]").forEach((handle) => {
  handle.addEventListener("pointerdown", (event) => {
    const clip = focused();
    if (!clip) return;
    const { from, to } = trimContext(clip);
    startDrag(event, handle, focusIndex, handle.dataset.trimHandle, (to - from) / trimBar.getBoundingClientRect().width);
  });
  handle.addEventListener("keydown", (event) => {
    if (!(event.key in nudgeKeys)) return;
    event.preventDefault();
    event.stopPropagation();
    const edge = handle.dataset.trimHandle;
    trimEdge(focusIndex, edge, focused()[edge] + nudgeKeys[event.key] * (event.shiftKey ? 4 : 1));
  });
});
trimBar.addEventListener("pointerdown", (event) => {
  if (event.target.closest("[data-trim-handle]") || fallbackMode || !focused()) return;
  const { from, to } = trimContext(focused());
  const box = trimBar.getBoundingClientRect();
  const seconds = from + ((event.clientX - box.left) / box.width) * (to - from);
  showClip(focusIndex, { at: Math.max(0, seconds) });
});


// ---------------------------------------------------------------------------
// Customising the timeline: order, names and effects, new clips, saved timelines, clip lists
// ---------------------------------------------------------------------------

// Move a clip: drag its middle along the timeline, or Alt+Left/Right for the clip in the player.
let suppressClipClick = false;
let reorderDrag = null;
const reorder = (from, to) => {
  const next = moveClip(clips, from, to);
  if (next === clips) return;
  const moved = clips[from];
  const focusId = focused()?.id;
  remember("Undo move");
  clips = next;
  const at = clips.indexOf(moved);
  settleTimeline(focusId, { note: `Clip ${from + 1} is now clip ${at + 1}.`, keyboardAt: at });
};
const dropMarker = (to) => {
  const rest = [...track.children].filter((item) => item !== reorderDrag.item);
  track.querySelectorAll(".drop-before, .drop-after").forEach((item) => item.classList.remove("drop-before", "drop-after"));
  if (to < rest.length) rest[to].classList.add("drop-before");
  else rest.at(-1)?.classList.add("drop-after");
};
const dropIndex = (x) => {
  const rest = [...track.children].filter((item) => item !== reorderDrag.item);
  const index = rest.findIndex((item) => {
    const box = item.getBoundingClientRect();
    return x < box.left + box.width / 2;
  });
  return index < 0 ? rest.length : index;
};
const endReorder = (apply) => {
  if (!reorderDrag) return;
  const { item, from, to, moving } = reorderDrag;
  reorderDrag = null;
  item.classList.remove("is-dragging");
  track.classList.remove("is-reordering");
  track.querySelectorAll(".drop-before, .drop-after").forEach((node) => node.classList.remove("drop-before", "drop-after"));
  if (!moving) return;
  suppressClipClick = true; // the click that ends a drag does not open the clip
  setTimeout(() => { suppressClipClick = false; });
  if (apply && to !== undefined) reorder(from, to);
};
track.addEventListener("pointerdown", (event) => {
  const body = event.target.closest(".clip-body");
  if (!body || event.button !== 0 || clips.length < 2) return;
  const item = body.closest(".clip-block");
  reorderDrag = { item, from: [...track.children].indexOf(item), x: event.clientX, pointer: event.pointerId, moving: false };
});
track.addEventListener("pointermove", (event) => {
  if (!reorderDrag || event.pointerId !== reorderDrag.pointer) return;
  if (!reorderDrag.moving) {
    if (Math.abs(event.clientX - reorderDrag.x) < 6) return;
    reorderDrag.moving = true;
    reorderDrag.item.classList.add("is-dragging");
    track.classList.add("is-reordering");
    try { track.setPointerCapture(event.pointerId); } catch { /* the pointer already left */ }
  }
  const box = track.getBoundingClientRect();
  if (event.clientX < box.left + 40) track.scrollLeft -= 16;
  else if (event.clientX > box.right - 40) track.scrollLeft += 16;
  reorderDrag.to = dropIndex(event.clientX);
  dropMarker(reorderDrag.to);
});
track.addEventListener("pointerup", (event) => { if (reorderDrag?.pointer === event.pointerId) endReorder(true); });
track.addEventListener("pointercancel", () => endReorder(false));
track.addEventListener("lostpointercapture", () => endReorder(true));

// Arrange menu: a new clip, sorting, repeats, changing many clips, and where added clips go.
const arrangeToggle = field("arrange-toggle");
const arrangeMenu = field("arrange-menu");
const closeArrange = (refocus = false) => {
  if (arrangeMenu.hidden) return;
  arrangeMenu.hidden = true;
  arrangeToggle.setAttribute("aria-expanded", "false");
  if (refocus) arrangeToggle.focus();
};
arrangeToggle.onclick = () => {
  const open = arrangeMenu.hidden;
  arrangeMenu.hidden = !open;
  arrangeToggle.setAttribute("aria-expanded", String(open));
  if (open) arrangeMenu.querySelector("button")?.focus();
};
arrangeMenu.addEventListener("keydown", (event) => {
  if (event.key === "Escape") { event.stopPropagation(); closeArrange(true); }
});
document.addEventListener("click", (event) => {
  if (!event.target.closest("[data-arrange-menu], [data-arrange-toggle]")) closeArrange();
});
arrangeMenu.addEventListener("click", (event) => { if (event.target.closest("button")) closeArrange(); });

const SORT_NAMES = { match: "match time", player: "player", action: "action" };
document.querySelectorAll("[data-sort]").forEach((button) => {
  button.onclick = () => {
    const by = button.dataset.sort;
    const next = sortClips(clips, by);
    if (next.every((clip, index) => clip === clips[index])) {
      field("summary-note").textContent = `The timeline is already in ${SORT_NAMES[by]} order.`;
      return;
    }
    const focusId = focused()?.id;
    remember("Undo sort");
    clips = next;
    settleTimeline(focusId, { note: `Sorted by ${SORT_NAMES[by]}.` });
  };
});

field("remove-repeats").onclick = () => {
  const repeats = repeatIds(clips);
  if (!repeats.size) {
    field("summary-note").textContent = "No repeats on the timeline.";
    return;
  }
  const focusId = focused()?.id;
  remember("Undo remove repeats");
  clips = clips.filter((clip) => !repeats.has(clip.id));
  repeats.forEach((id) => selected.delete(id));
  if (!selected.size) setRadio("export-scope", "all");
  settleTimeline(focusId, { note: `Removed ${repeats.size === 1 ? "1 repeat" : `${repeats.size} repeats`}. ${clipCount(clips.length)} on the timeline.` });
};

document.querySelectorAll("[data-add-position]").forEach((input) => {
  input.checked = input.value === addPosition;
  input.onchange = () => {
    addPosition = input.value === "after" ? "after" : "end";
    localStorage.setItem(ADD_POSITION_KEY, addPosition);
  };
});

// Dialogs close with Cancel, Escape or a click outside them.
document.querySelectorAll(".editor-dialog").forEach((dialog) => {
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  dialog.querySelectorAll("[data-dialog-cancel]").forEach((button) => { button.onclick = () => dialog.close(); });
});

// Change ticked clips (or every clip, with none ticked) at once: more or less before and after each.
const adjustDialog = field("adjust-dialog");
const adjustTargets = () => (selected.size ? new Set(selected) : new Set(clips.map((clip) => clip.id)));
field("adjust-open").onclick = () => {
  if (!clips.length) return;
  field("adjust-scope").textContent = selected.size
    ? (selected.size === 1 ? "the ticked clip" : `the ${selected.size} ticked clips`)
    : (clips.length === 1 ? "the clip" : `all ${clips.length} clips`);
  adjustDialog.showModal();
  field("adjust-before").focus();
};
field("adjust-form").addEventListener("submit", (event) => {
  const before = Number(field("adjust-before").value);
  const after = Number(field("adjust-after").value);
  if (![before, after].every((value) => Number.isFinite(value) && Math.abs(value) <= 60) || (!before && !after)) {
    event.preventDefault();
    field("adjust-before").setCustomValidity("Give seconds between -60 and 60, not both 0.");
    field("adjust-before").reportValidity();
    return;
  }
  field("adjust-before").setCustomValidity("");
  const focusId = focused()?.id;
  const result = adjustClips(clips, adjustTargets(), before, after, footageLimit);
  if (!result.changed) {
    field("summary-note").textContent = "No clip could change: they are at the start or end of the footage, or as short as a clip can be.";
    return;
  }
  remember("Undo change");
  clips = result.clips;
  settleTimeline(focusId, { note: `Changed ${clipCount(result.changed)}.` });
  showClip(focusIndex);
});
field("adjust-before").addEventListener("input", () => field("adjust-before").setCustomValidity(""));

// Name and effects of the clip in the player: a panel over the clip details.
const optionsPanel = field("clip-options");
const optionsToggle = field("clip-options-open");
const setOptionsOpen = (open) => {
  optionsPanel.hidden = !open;
  optionsToggle.setAttribute("aria-expanded", String(open));
  if (open) {
    renderOptions();
    field("clip-title").focus();
  } else if (optionsPanel.contains(document.activeElement) || document.activeElement === document.body) {
    optionsToggle.focus();
  }
};
function renderOptions() {
  const clip = focused();
  if (!clip || optionsPanel.hidden) return;
  field("options-number").textContent = `Clip ${focusIndex + 1}`;
  const title = field("clip-title");
  if (document.activeElement !== title) title.value = clip.title || "";
  title.placeholder = clip.label;
  field("clip-show-title").checked = Boolean(clip.show_title);
  document.querySelectorAll("[data-clip-speed]").forEach((input) => { input.checked = Number(input.value) === (clip.speed || 1); });
  const frozen = freezeInside(clip);
  const hold = field("freeze-hold");
  if (frozen && document.activeElement !== hold) hold.value = clip.freeze_hold;
  field("freeze-clear").hidden = clip.freeze_at == null;
  field("freeze-set").disabled = fallbackMode;
  field("freeze-at").textContent = frozen
    ? `Holds ${clip.freeze_hold.toFixed(1)}s, ${formatClock(clip.freeze_at - clip.start)} into the clip.`
    : clip.freeze_at != null ? "The frozen frame is outside the clip now, so it is left out." : "";
}
const changeFocused = (changes) => {
  const clip = focused();
  if (!clip) return;
  applyTrim(focusIndex, withEffects(clip, changes), { seek: false });
  applySpeed();
  renderCaption();
};
optionsToggle.onclick = () => setOptionsOpen(optionsPanel.hidden);
field("clip-options-close").onclick = () => setOptionsOpen(false);
optionsPanel.addEventListener("keydown", (event) => {
  if (event.key === "Escape") { event.stopPropagation(); setOptionsOpen(false); }
});
field("clip-title").addEventListener("input", (event) => changeFocused({ title: event.target.value }));
field("clip-title").addEventListener("change", (event) => { event.target.value = focused()?.title || ""; });
field("clip-show-title").onchange = (event) => changeFocused({ show_title: event.target.checked });
document.querySelectorAll("[data-clip-speed]").forEach((input) => {
  input.onchange = () => changeFocused({ speed: Number(input.value) });
});
const holdSeconds = () => {
  const value = Number(field("freeze-hold").value);
  return Math.min(MAX_HOLD, Math.max(MIN_HOLD, Number.isFinite(value) && value > 0 ? value : 2));
};
field("freeze-set").onclick = () => {
  const clip = focused();
  if (!clip || fallbackMode) return;
  const at = video.currentTime;
  if (video.dataset.period !== sourceKey(clip) || at < clip.start || at > clip.end) {
    showToast("Move the playhead inside the clip to choose the frame to hold.");
    return;
  }
  heldClip = clip.id; // the frame is on show now: play on from here without holding it again
  changeFocused({ freeze_at: at, freeze_hold: holdSeconds() });
};
field("freeze-hold").addEventListener("change", () => {
  field("freeze-hold").value = holdSeconds();
  if (focused()?.freeze_at != null) changeFocused({ freeze_hold: holdSeconds() });
});
field("freeze-clear").onclick = () => changeFocused({ freeze_at: null, freeze_hold: null });

// New clip from a moment: a time on the match clock, or the playhead of the clip in the player.
const newClipDialog = field("new-clip-dialog");
const newClipError = field("new-clip-error");
const projectMatches = () => (activeMatch?.matches || []).filter((match) => match.has_video);
const openNewClip = () => {
  if (!activeMatch?.id) {
    showToast("Choose a match first.");
    return;
  }
  if (!hasFootage()) {
    showToast("Add the match footage in Intake first.");
    return;
  }
  const clip = focused();
  const matches = projectMatches();
  const select = field("new-clip-match");
  select.replaceChildren(...matches.map((match) => new Option(match.title, match.id)));
  field("new-clip-match-field").hidden = matches.length < 2;
  if (clip?.match_id && matches.some((match) => match.id === clip.match_id)) select.value = clip.match_id;
  field("new-clip-period").value = String(clip?.period || 1);
  field("new-clip-before").value = field("before-buffer").value || 5;
  field("new-clip-after").value = field("after-buffer").value || 8;
  field("new-clip-name").value = "";
  newClipError.textContent = "";
  field("new-clip-playhead").hidden = !(clip && !fallbackMode && video.dataset.period === sourceKey(clip));
  newClipDialog.showModal();
  field("new-clip-time").focus();
};
document.querySelectorAll("[data-new-clip-open]").forEach((button) => { button.onclick = openNewClip; });

const newClipSpan = () => {
  const before = Number(field("new-clip-before").value);
  const after = Number(field("new-clip-after").value);
  if (!(before >= 0 && after >= 0 && before <= 60 && after <= 120)) throw new Error("Give 0 to 60 seconds before and 0 to 120 after.");
  if (before + after < MIN_CLIP) throw new Error(`A clip is at least ${MIN_CLIP} second long.`);
  if (before + after > MAX_CLIP) throw new Error("A clip is at most 10 minutes long.");
  return { before, after };
};
const addNewClip = (window) => {
  const name = field("new-clip-name").value;
  newClipDialog.close();
  addFoundClips([{ ...window, title: name, source_start: window.start, source_end: window.end }],
    { label: "Undo new clip", what: "Added" });
};
field("new-clip-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  newClipError.textContent = "";
  const text = field("new-clip-time").value.trim();
  const parts = text.match(/^(\d{1,3})(?:[:.'](\d{1,2}))?$/);
  if (!parts || Number(parts[2] || 0) > 59) {
    newClipError.textContent = "Give the match time as minutes and seconds, such as 67:30.";
    field("new-clip-time").focus();
    return;
  }
  const minute = Number(parts[1]);
  const second = Number(parts[2] || 0);
  const period = Number(field("new-clip-period").value);
  const matchId = field("new-clip-match-field").hidden ? "" : field("new-clip-match").value;
  const button = field("new-clip-add");
  button.disabled = true;
  try {
    const { before, after } = newClipSpan();
    const result = await apiRequest("/api/clip-at", {
      method: "POST",
      body: JSON.stringify({ match_id: activeMatch.id, ...(matchId ? { source_match_id: matchId } : {}), period, minute, second,
        timeline_corrections: structuredClone(corrections) }),
    });
    const several = matchCount() > 1;
    addNewClip({
      start: Math.max(0, result.at - before), end: result.at + after, period,
      label: `Moment @ ${minute}:${String(second).padStart(2, "0")} (P${period})`,
      ...(several && result.match_id ? { match_id: result.match_id, match_title: result.match_title } : {}),
    });
  } catch (error) {
    newClipError.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
field("new-clip-playhead").onclick = () => {
  const clip = focused();
  newClipError.textContent = "";
  if (!clip || video.dataset.period !== sourceKey(clip) || !(video.readyState >= 1)) {
    newClipError.textContent = "Open a clip in the player first, then move its playhead to the moment.";
    return;
  }
  try {
    const { before, after } = newClipSpan();
    const at = video.currentTime;
    addNewClip({
      start: Math.max(0, at - before), end: Math.min(footageLimit(clip), at + after), period: clip.period,
      label: `Moment at ${formatClock(at, false)} in the video`,
      ...(clip.match_id ? { match_id: clip.match_id, match_title: clip.match_title } : {}),
    });
  } catch (error) {
    newClipError.textContent = error.message;
  }
};

// Saved timelines and clip lists. They are saved on their own, only when they change, so every other save of
// the page stays small; the engine takes at most 1 MB a request, so a full set refuses another timeline.
const TIMELINES_LIMIT = 800_000;
const persistTimelines = () => {
  if (!activeMatch?.id) return Promise.resolve();
  const saving = saveProject(activeMatch.id, { saved_timelines: structuredClone(savedTimelines) });
  saving.catch((error) => showToast(error.message));
  return saving;
};
const timelinesFit = (list) => new Blob([JSON.stringify({ saved_timelines: list })]).size <= TIMELINES_LIMIT;
const CLIP_LIST_LIMIT = 900_000;
const timelinesDialog = field("timelines-dialog");
const timelinesStatus = field("timelines-status");
let csvMode = "replace";
const openTimeline = (clipsToShow, ticked, note) => {
  const undo = clips.length ? (remember("Undo open"), lastRemoved) : undefined;
  setRadio("export-scope", ticked.length ? "selected" : "all");
  showClips(clipsToShow, { selected: ticked });
  lastRemoved = undo;
  renderTimeline();
  persistFilters();
  field("summary-note").textContent = note;
};
const renderSavedTimelines = () => {
  const list = field("saved-timelines");
  list.replaceChildren(...savedTimelines.map((saved, index) => {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.className = "saved-timeline-name";
    name.textContent = saved.name;
    const count = document.createElement("span");
    count.className = "saved-timeline-count";
    count.textContent = `${clipCount(saved.clips.length)} · ${formatClock(totalDuration(normaliseClips(saved.clips)), false)}`;
    const actions = [
      ["Open", `Show ${saved.name} in place of the timeline (Undo brings it back)`, () => {
        timelinesDialog.close();
        openTimeline(saved.clips, saved.selected || [], `Opened ${saved.name}: ${clipCount(saved.clips.length)}.`);
      }],
      ["Add", `Add the clips of ${saved.name} to the timeline`, () => {
        timelinesDialog.close();
        addFoundClips(saved.clips, { label: "Undo add", what: `Added ${saved.name}:` });
      }],
      ["Delete", `Delete ${saved.name}`, () => {
        const [removed] = savedTimelines.splice(index, 1);
        persistTimelines();
        renderSavedTimelines();
        timelinesStatus.replaceChildren(`Deleted ${removed.name}. `);
        const undo = document.createElement("button");
        undo.type = "button";
        undo.className = "text-button";
        undo.textContent = "Undo";
        undo.onclick = () => {
          savedTimelines.splice(Math.min(index, savedTimelines.length), 0, removed);
          persistTimelines();
          renderSavedTimelines();
          timelinesStatus.textContent = `${removed.name} is back.`;
        };
        timelinesStatus.append(undo);
      }],
    ].map(([label, title, action]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = label === "Delete" ? "text-button danger" : "text-button";
      button.textContent = label;
      button.title = title;
      button.setAttribute("aria-label", `${label} ${saved.name}`);
      button.onclick = action;
      return button;
    });
    item.append(name, count, ...actions);
    return item;
  }));
  field("saved-empty").hidden = savedTimelines.length > 0;
  const nameInput = field("timeline-name");
  const existing = savedTimelines.some((saved) => saved.name.toLowerCase() === nameInput.value.trim().toLowerCase());
  field("timeline-save").textContent = existing ? "Replace" : "Save";
  field("csv-save").disabled = !clips.length;
};
document.querySelectorAll("[data-timelines-open]").forEach((button) => {
  button.onclick = () => {
    if (!activeMatch?.id) {
      showToast("Choose a match first.");
      return;
    }
    timelinesStatus.textContent = "";
    field("timeline-name").value = "";
    renderSavedTimelines();
    timelinesDialog.showModal();
  };
});
field("timeline-name").addEventListener("input", renderSavedTimelines);
field("timeline-save-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = field("timeline-name").value.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) return;
  if (!clips.length) {
    timelinesStatus.textContent = "The timeline is empty: find or add clips first.";
    return;
  }
  const entry = { id: crypto.randomUUID?.() || String(Date.now()), name, clips: structuredClone(clips),
    selected: [...selected], saved_at: new Date().toISOString() };
  const existing = savedTimelines.findIndex((saved) => saved.name.toLowerCase() === name.toLowerCase());
  if (existing < 0 && savedTimelines.length >= 40) {
    timelinesStatus.textContent = "A project keeps up to 40 timelines. Delete one first.";
    return;
  }
  const next = [...savedTimelines];
  if (existing >= 0) next[existing] = { ...entry, id: savedTimelines[existing].id };
  else next.push(entry);
  if (!timelinesFit(next)) {
    timelinesStatus.textContent = "There is no room for this timeline: the saved ones are too big together. "
      + "Delete one, or save the timeline as a clip list instead.";
    return;
  }
  savedTimelines = next;
  persistTimelines();
  field("timeline-name").value = "";
  renderSavedTimelines();
  timelinesStatus.textContent = `${existing >= 0 ? "Replaced" : "Saved"} ${name}: ${clipCount(clips.length)}.`;
});
field("csv-save").onclick = async () => {
  if (!clips.length) return;
  const name = `${document.querySelector("[data-project-name]").value.trim() || "VizorPlay"} clips`;
  try {
    const text = clipsToCsv(clips, selected);
    if (new Blob([text]).size > CLIP_LIST_LIMIT) throw new Error("This timeline is too long for one clip list.");
    const result = await apiRequest("/api/timelines/csv", { method: "POST", body: JSON.stringify({ name, text }) });
    timelinesStatus.textContent = `Saved ${result.saved.name}.`;
    showSaved(result.saved, "Clip list");
  } catch (error) {
    timelinesStatus.textContent = error.message;
    showSaveError(error.message, "Clip list");
  }
};
document.querySelectorAll("[data-csv-load]").forEach((button) => {
  button.onclick = () => {
    csvMode = button.dataset.csvLoad;
    field("csv-file").click();
  };
});
field("csv-file").addEventListener("change", async (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file) return;
  try {
    if (file.size > 2_000_000) throw new Error("A clip list must be under 2 MB.");
    const parsed = parseClipCsv(await file.text(), new Set((activeMatch?.matches || []).map((match) => match.id)));
    const left = parsed.skipped ? ` ${parsed.skipped} row${parsed.skipped === 1 ? " was" : "s were"} not a clip and left out.` : "";
    if (!parsed.clips.length) throw new Error(`There are no clips in ${file.name}.${left}`);
    timelinesDialog.close();
    if (csvMode === "add") {
      addFoundClips(parsed.clips, { label: "Undo add", what: `Added from ${file.name}:` });
      if (left) field("summary-note").textContent += left;
      return;
    }
    const fresh = normaliseClips(parsed.clips.map(({ id, ...clip }) => clip));
    openTimeline(fresh, parsed.selected.map((index) => fresh[index].id), `Opened ${file.name}: ${clipCount(fresh.length)}.${left}`);
  } catch (error) {
    timelinesStatus.textContent = error.message;
    if (!timelinesDialog.open) showToast(error.message);
  }
});

// Title cards: the teams and score of the match (or the project's name, for several matches).
field("cards-from-match").onclick = () => {
  const one = matchCount() < 2;
  const home = activeMatch?.home_team || "";
  const away = activeMatch?.away_team || "";
  const scored = one && activeMatch?.home_score != null && activeMatch?.away_score != null
    && `${activeMatch.home_score}` !== "" && `${activeMatch.away_score}` !== "";
  const projectName = document.querySelector("[data-project-name]").value.trim();
  const title = one && home && away
    ? (scored ? `${home} ${activeMatch.home_score}-${activeMatch.away_score} ${away}` : `${home} v ${away}`)
    : projectName || "Highlights";
  field("intro-title").value = title.slice(0, 80);
  // The project's name as the second line, unless it only names the match again ("Chelsea v Liverpool").
  const sameMatch = (name) => name.toLowerCase().replace(/\s+(v|vs|vs\.|-)\s+/g, " v ") === `${home} v ${away}`.toLowerCase();
  field("intro-subtitle").value = (one && projectName && projectName !== title && !sameMatch(projectName) ? projectName : "").slice(0, 120);
  persistFilters();
};

// Editor shortcuts, ignored while typing in a field.
document.querySelector(".editor").addEventListener("keydown", (event) => {
  if (clips.length && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && (event.key === "ArrowLeft" || event.key === "ArrowRight")
      && !event.target.closest("input, select, textarea, dialog, .clip-handle, [data-trim-handle]")) {
    event.preventDefault(); // also keeps the window from going back a page
    // The clip with keyboard focus on the timeline, or else the clip in the player.
    const block = event.target.closest(".clip-block");
    const from = block ? [...track.children].indexOf(block) : focusIndex;
    reorder(from, from + (event.key === "ArrowLeft" ? -1 : 1));
    return;
  }
  if (!clips.length || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target.closest("dialog")) return;
  if (event.target.closest("input, select, textarea, summary, .clip-handle, [data-trim-handle]")) return;
  const key = event.key.toLowerCase();
  const clip = focused();
  if (key === " " && !event.target.closest("button, a")) {
    event.preventDefault();
    togglePlay();
  } else if (key === "i" && !fallbackMode) {
    trimEdge(focusIndex, "start", video.currentTime, { seek: false });
  } else if (key === "o" && !fallbackMode) {
    trimEdge(focusIndex, "end", video.currentTime, { seek: false });
  } else if (key === "f") {
    event.preventDefault();
    fullscreenToggle.toggle();
  } else if (key === "d") {
    event.preventDefault();
    duplicateFocused();
  } else if (key === "s" && !fallbackMode) {
    event.preventDefault();
    splitAtPlayhead();
  } else if ((key === "arrowleft" || key === "arrowright") && !fallbackMode && clip) {
    event.preventDefault();
    const step = (key === "arrowleft" ? -1 : 1) * (event.shiftKey ? 5 : 1);
    showClip(focusIndex, { at: Math.max(0, video.currentTime + step), play: !video.paused });
  } else if (key === "arrowup" || key === "arrowdown") {
    event.preventDefault();
    showClip(focusIndex + (key === "arrowup" ? -1 : 1));
  }
});

exportButton.addEventListener("click", startExport);

// Annotate (export line): ask which session it joins (a new one, or one the project has), cut the clip in the
// player, then open it in the analyst editor.
annotateButton.addEventListener("click", async () => {
  const targets = annotateTargets();
  if (targets.length > 1) return annotateMany(targets);
  const clip = targets[0];
  if (!clip || !activeMatch) return;
  const target = await chooseSession(activeMatch.id, annotateButton);
  if (!target) return; // the menu was closed: nothing changes
  const content = [...annotateButton.childNodes]; // icon and label, put back after the busy text
  annotateButton.disabled = true;
  annotateButton.textContent = "Preparing clip...";
  try {
    const result = await apiRequest("/api/previews/render", {
      method: "POST",
      body: JSON.stringify({ match_id: activeMatch.id, start: clip.start, end: clip.end, period: clip.period,
        ...(clip.match_id ? { source_match_id: clip.match_id } : {}), ...encodingSettings() }),
    });
    // annotateClip reports its own errors and leaves the page only once the clip is in the project.
    const opened = await annotateClip(result.file.url, clipName(clip) || `Clip ${focusIndex + 1}`, annotateButton, activeMatch.id, target);
    if (!opened) annotateButton.replaceChildren(...content);
  } catch (error) {
    field("summary-note").textContent = `Could not prepare the clip for annotating: ${error.message}`;
    annotateButton.replaceChildren(...content);
    annotateButton.disabled = false;
  }
});

// Several ticked clips: cut each, copy it into the project under one shared session (a new one, or one the analyst
// picks), then open the first.
async function annotateMany(targets) {
  if (!activeMatch) return;
  const note = field("summary-note");
  if (targets.length > MAX_ANNOTATE) {
    note.textContent = `Tick at most ${MAX_ANNOTATE} clips to annotate together (${targets.length} are ticked).`;
    return;
  }
  const target = await chooseSession(activeMatch.id, annotateButton, { count: targets.length });
  if (!target) return; // the menu was closed: nothing changes
  const content = [...annotateButton.childNodes];
  annotateButton.disabled = true;
  const sessionName = `${activeMatch.home_team} vs ${activeMatch.away_team}: ${targets.length} clips`;
  let session = target.sessionId ? { id: target.sessionId, name: target.name } : null;
  let first = null;
  let done = 0;
  try {
    for (const [index, clip] of targets.entries()) {
      annotateButton.textContent = `Preparing ${index + 1} of ${targets.length}...`;
      const result = await apiRequest("/api/previews/render", {
        method: "POST",
        body: JSON.stringify({ match_id: activeMatch.id, start: clip.start, end: clip.end, period: clip.period,
        ...(clip.match_id ? { source_match_id: clip.match_id } : {}), ...encodingSettings() }),
      });
      const added = await apiRequest("/api/editor/clips", {
        method: "POST",
        body: JSON.stringify({
          project_id: activeMatch.id, media: String(result.file.url).split("/").pop(),
          name: clipName(clip) || `Clip ${clips.indexOf(clip) + 1}`,
          ...(session ? { session_id: session.id } : { session_name: sessionName }),
        }),
      });
      session = added.session;
      first = first || added.clip;
      done += 1;
    }
    clearTimeout(persistTimer);
    await persistFilters();
    window.location.href = `/annotate.html?project=${encodeURIComponent(activeMatch.id)}&clip=${encodeURIComponent(first.id)}`;
  } catch (error) {
    note.textContent = first
      ? `Annotated ${done} of ${targets.length} clips, then stopped: ${error.message.replace(/\.?$/, ".")} The ones done are in the session "${session.name}" on the Annotate tab.`
      : `Could not prepare the clips for annotating: ${error.message}`;
    annotateButton.replaceChildren(...content);
    annotateButton.disabled = false;
  }
}

cancelJobButton.addEventListener("click", async () => {
  if (!activeJobId) return;
  try {
    for (const id of activeJobIds.length ? activeJobIds : [activeJobId]) {
      await apiRequest(`/api/jobs/${id}/cancel`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    }
    jobState.textContent = "Cancelling";
  } catch (error) {
    showToast(error.message);
  }
});

field("reveal-export").onclick = async () => {
  if (!finishedJobId) return;
  try {
    await revealFolder(`/api/jobs/${finishedJobId}/reveal`);
  } catch (error) {
    showToast(error.message);
  }
};
// Exports go to Videos/VizorPlay (Movies/VizorPlay on macOS) unless a folder is chosen.
apiRequest("/api/folders/output/default")
  .then((result) => { if (result.path) field("output-dir").placeholder = result.path; })
  .catch(() => {});
field("browse-output").onclick = async () => {
  try {
    const result = await apiRequest("/api/folders/output", {
      method: "POST",
      body: JSON.stringify({ initial_dir: field("output-dir").value || field("output-dir").placeholder }),
    });
    if (!result.cancelled) field("output-dir").value = result.path;
    persistFilters();
  } catch (error) {
    showToast(error.message);
  }
};
field("quality").onchange = () => {
  const values = {
    balanced: [20, "veryfast", "128k"],
    small: [24, "veryfast", "96k"],
    high: [18, "slow", "160k"],
  }[field("quality").value];
  if (values)
    ["video-crf", "encoder-preset", "audio-bitrate"].forEach(
      (key, index) => (field(key).value = values[index]),
    );
  persistFilters();
};
["video-crf", "encoder-preset", "audio-bitrate"].forEach((key) =>
  field(key).addEventListener("change", () => (field("quality").value = "custom")),
);
document.querySelector(".export-settings").addEventListener("change", persistFilters);
["input", "change"].forEach((type) => document.querySelector(".export-settings").addEventListener(type, refreshExportState));
// The reel name follows the chosen format: Highlights.mp4 becomes Highlights.gif.
field("output-format").addEventListener("change", () => {
  const name = field("output-name");
  name.value = name.value.replace(/\.(mp4|mov|mkv|gif)$/i, "") + field("output-format").value;
});

form.addEventListener("change", persistFilters);
form.addEventListener("input", persistSoon);
document.querySelector("[data-project-name]").addEventListener("change", persistFilters);
document.querySelectorAll("[data-preset], [data-reset-filters], [data-load-snapshot], [data-select-all-actions], [data-clear-actions], [data-select-all-players], [data-clear-players]").forEach((button) => button.addEventListener("click", persistFilters));
const menuButton = document.querySelector("[data-filter-menu]");
const menu = document.querySelector("#filter-menu");
const closeMenu = () => {
  if (menu.contains(document.activeElement)) menuButton.focus();
  menu.hidden = true;
  menuButton.setAttribute("aria-expanded", "false");
};
menuButton.onclick = () => {
  if (!menu.hidden) { closeMenu(); return; }
  menu.hidden = false;
  menuButton.setAttribute("aria-expanded", "true");
  menu.querySelector("a, button")?.focus();
};
document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeMenu(); });
document.addEventListener("click", (event) => { if (!event.target.closest("#filter-menu, [data-filter-menu]")) closeMenu(); });
document.querySelector("[data-new-project]").onclick = async (event) => {
  event.currentTarget.disabled = true;
  try {
    await persistFilters();
    const project = await newProject();
    location.href = `/?project=${encodeURIComponent(project.id)}`;
  } catch (error) { event.currentTarget.disabled = false; showToast(error.message); }
};
document.querySelectorAll('.filter-topbar a, .context-edit').forEach((link) => link.setAttribute("data-project-navigation", ""));

connect();
