// Clip timeline rules shared by the Filter page editor. No DOM here, so the
// browser test can check them directly.

export const MIN_CLIP = 1; // seconds
export const MAX_CLIP = 600; // the engine refuses longer preview renders

export const round1 = (value) => Math.round(value * 10) / 10;

// What a clip can add in the export (app/reel_effects.py checks the same).
export const SPEEDS = [1, 0.75, 0.5, 0.25];
export const MIN_HOLD = 0.5;
export const MAX_HOLD = 10;
export const MAX_TITLE = 160;

const cleanTitle = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);

// A clip's own name and effects, kept only when valid: a name, whether it is shown on the video, a slower
// speed, and a held frame (video time inside the clip, and seconds to hold it).
const clipEffects = (clip) => {
  const effects = {};
  const title = cleanTitle(clip.title);
  if (title) effects.title = title;
  if (clip.show_title === true) effects.show_title = true;
  const speed = Number(clip.speed);
  if (SPEEDS.includes(speed) && speed < 1) effects.speed = speed;
  const at = Number(clip.freeze_at);
  const hold = Number(clip.freeze_hold);
  if (clip.freeze_at != null && clip.freeze_at !== "" && Number.isFinite(at) && Number.isFinite(hold)
      && hold >= MIN_HOLD && hold <= MAX_HOLD) {
    effects.freeze_at = round1(at);
    effects.freeze_hold = round1(hold);
  }
  return effects;
};

// The name a clip shows: the one given to it, or the one it was found with.
export const clipName = (clip) => clip.title || clip.label;

// Give every saved clip a stable id and remember the engine's original window,
// so a trimmed clip can be reset. Older projects saved neither.
export const normaliseClips = (windows = []) => {
  const used = new Set();
  let next = Math.max(0, ...windows.map((clip) => Number(clip?.id) || 0)) + 1;
  return windows
    .filter((clip) => clip && Number.isFinite(Number(clip.start)) && Number.isFinite(Number(clip.end)))
    .map((clip) => {
      let id = Number(clip.id);
      if (!Number.isInteger(id) || id < 1 || used.has(id)) id = next++;
      used.add(id);
      const start = Number(clip.start);
      const end = Number(clip.end);
      return {
        id,
        start,
        end,
        label: String(clip.label || "Edited clip"),
        period: Number(clip.period) || 1,
        source_start: Number.isFinite(Number(clip.source_start)) ? Number(clip.source_start) : start,
        source_end: Number.isFinite(Number(clip.source_end)) ? Number(clip.source_end) : end,
        // A project can use several matches: the clip says which one it is from (and its name, for display).
        ...(clip.match_id ? { match_id: String(clip.match_id), match_title: String(clip.match_title || "") } : {}),
        ...clipEffects(clip),
      };
    });
};

// A clip with its name, caption, speed or freeze changed (null or "" clears one); invalid values are dropped.
export const withEffects = (clip, changes) => {
  const merged = { ...clip, ...changes };
  const plain = Object.fromEntries(Object.entries(merged).filter(([key]) =>
    !["title", "show_title", "speed", "freeze_at", "freeze_hold"].includes(key)));
  return { ...plain, ...clipEffects(merged) };
};

// A held frame counts only while it is inside the clip (a trim can leave it outside).
export const freezeInside = (clip) =>
  clip.freeze_at != null && clip.freeze_at >= clip.start - 1e-6 && clip.freeze_at <= clip.end + 1e-6;

// Move one edge of a clip, keeping it at least MIN_CLIP long, inside the
// footage (0 .. limit) and no longer than MAX_CLIP.
export const trimClip = (clip, edge, seconds, limit = Infinity) => {
  const ceiling = Number.isFinite(limit) && limit > 0 ? limit : Infinity;
  if (edge === "start") {
    const earliest = Math.max(0, clip.end - MAX_CLIP);
    const start = round1(Math.min(Math.max(seconds, earliest), clip.end - MIN_CLIP));
    return { ...clip, start: Math.max(0, start) };
  }
  const latest = Math.min(ceiling, clip.start + MAX_CLIP);
  return { ...clip, end: round1(Math.max(Math.min(seconds, latest), clip.start + MIN_CLIP)) };
};

// Cut a clip in two at `seconds` (video time). Both halves must be at least MIN_CLIP long, or
// nothing is split (null). The second half gets `nextId`. Each half's reset window is its own
// span as cut, so resetting one half never makes it overlap the other.
export const splitClip = (clip, seconds, nextId) => {
  const at = round1(Number(seconds));
  if (!Number.isFinite(at) || at - clip.start < MIN_CLIP - 1e-6 || clip.end - at < MIN_CLIP - 1e-6) return null;
  return [
    { ...clip, end: at, source_start: clip.start, source_end: at },
    { ...clip, id: nextId, start: at, source_start: at, source_end: clip.end },
  ];
};

// An id one above the highest in use, so it is new.
export const nextClipId = (clips) => Math.max(0, ...clips.map((clip) => Number(clip.id) || 0)) + 1;

// Two clips cut from the same moment of the same match (as found, before any trim).
export const sameMoment = (a, b) => (a.match_id || "") === (b.match_id || "") && a.period === b.period
  && Math.abs(a.source_start - b.source_start) < 0.05 && Math.abs(a.source_end - b.source_end) < 0.05;

// Found clips added to the timeline with new ids: after its last clip, or at index `at` (after the clip in the
// player). A moment already on the timeline is added again (a reel may show it twice); `repeats` says how many were.
export const appendClips = (clips, windows, at = clips.length) => {
  let id = nextClipId(clips);
  const added = normaliseClips(windows).map((clip) => ({ ...clip, id: id++ }));
  const place = Math.max(0, Math.min(clips.length, Number.isInteger(at) ? at : clips.length));
  return {
    clips: [...clips.slice(0, place), ...added, ...clips.slice(place)],
    added,
    at: place,
    repeats: added.filter((clip) => clips.some((other) => sameMoment(other, clip))).length,
  };
};

// The clip at `from` moved to index `to` (in the list without it). The same list when nothing moves.
export const moveClip = (clips, from, to) => {
  if (!clips[from]) return clips;
  const target = Math.max(0, Math.min(clips.length - 1, to));
  if (target === from) return clips;
  const rest = clips.filter((_, index) => index !== from);
  return [...rest.slice(0, target), clips[from], ...rest.slice(target)];
};

// "Rice - Goal @ 34:12 (P1)" (a merged clip: "A + B"): the first event's player and action.
export const labelParts = (label) => {
  const first = String(label || "").split(" + ")[0].trim();
  const match = first.match(/^(?:(.*?) - )?(.+?) @ \d+:\d{2} \(P\d\)$/);
  return match ? { player: (match[1] || "").trim(), action: match[2].trim() } : { player: "", action: first };
};

// The timeline in a new order: "match" (each match as it first appears, then period, then time), "player" or
// "action" (A to Z, blanks last, then match time). Stable, and the clips themselves are unchanged.
export const sortClips = (clips, by = "match") => {
  const matchOrder = new Map();
  clips.forEach((clip) => { if (!matchOrder.has(clip.match_id || "")) matchOrder.set(clip.match_id || "", matchOrder.size); });
  const byTime = (a, b) => matchOrder.get(a.clip.match_id || "") - matchOrder.get(b.clip.match_id || "")
    || a.clip.period - b.clip.period || a.clip.start - b.clip.start || a.index - b.index;
  const text = (clip) => (by === "player" ? labelParts(clip.label).player : labelParts(clip.label).action).toLocaleLowerCase();
  return clips
    .map((clip, index) => ({ clip, index }))
    .sort((a, b) => {
      if (by === "player" || by === "action") {
        const left = text(a.clip);
        const right = text(b.clip);
        if (left !== right) return !left ? 1 : !right ? -1 : left.localeCompare(right);
      }
      return byTime(a, b);
    })
    .map(({ clip }) => clip);
};

// Clips that repeat an earlier one: the same cut of the same moment, or the same moment added again untrimmed.
// A copy trimmed differently is kept, as a deliberate second look.
export const repeatIds = (clips) => {
  const repeats = new Set();
  clips.forEach((clip, index) => {
    const earlier = clips.slice(0, index).filter((other) => !repeats.has(other.id));
    const sameCut = earlier.some((other) => (other.match_id || "") === (clip.match_id || "") && other.period === clip.period
      && Math.abs(other.start - clip.start) < 0.05 && Math.abs(other.end - clip.end) < 0.05);
    if (sameCut || (!isTrimmed(clip) && earlier.some((other) => sameMoment(other, clip)))) repeats.add(clip.id);
  });
  return repeats;
};

// Every clip in `ids` widened (or narrowed, with negative seconds) by `before` seconds at its start and `after`
// at its end, within the footage (`limitFor(clip)`) and the clip length rules. `changed` counts the clips moved.
export const adjustClips = (clips, ids, before, after, limitFor = () => Infinity) => {
  let changed = 0;
  const next = clips.map((clip) => {
    if (!ids.has(clip.id)) return clip;
    let moved = before ? trimClip(clip, "start", clip.start - before, limitFor(clip)) : clip;
    if (after) moved = trimClip(moved, "end", moved.end + after, limitFor(clip));
    if (moved.start !== clip.start || moved.end !== clip.end) changed += 1;
    return moved;
  });
  return { clips: next, changed };
};

// A copy of clip `index` with a new id, placed right after it.
export const duplicateClip = (clips, index) => {
  if (!clips[index]) return null;
  const copy = { ...clips[index], id: nextClipId(clips) };
  return { clips: [...clips.slice(0, index + 1), copy, ...clips.slice(index + 1)], copy };
};

export const isTrimmed = (clip) =>
  Math.abs(clip.start - clip.source_start) > 0.05 || Math.abs(clip.end - clip.source_end) > 0.05;

export const duration = (clip) => Math.max(0, clip.end - clip.start);

// How long a clip plays in the export: slowed, plus its held frame.
export const playedDuration = (clip) =>
  duration(clip) / (clip.speed || 1) + (freezeInside(clip) ? clip.freeze_hold || 0 : 0);

export const totalDuration = (clips) => clips.reduce((total, clip) => total + playedDuration(clip), 0);

// The windows sent to the export job. Each keeps its timeline number, so a
// selected set saved as separate files is named like the clips on screen.
export const exportWindows = (clips, scope = "all", selected = new Set()) =>
  clips
    .map((clip, index) => ({ clip, number: index + 1 }))
    .filter(({ clip }) => scope !== "selected" || selected.has(clip.id))
    .map(({ clip, number }) => ({
      start: clip.start,
      end: clip.end,
      label: clipName(clip), // names a separate file, and the clip in the export's log
      period: clip.period,
      number,
      ...(clip.match_id ? { match_id: clip.match_id } : {}),
      ...(clip.show_title ? { caption: clipName(clip) } : {}),
      ...(clip.speed && clip.speed < 1 ? { speed: clip.speed } : {}),
      ...(freezeInside(clip) ? { freeze_at: clip.freeze_at, freeze_hold: clip.freeze_hold } : {}),
    }));

// Older projects saved a first/last range instead of a set of clips.
export const restoreSelection = (saved = {}, clips = []) => {
  const ids = new Set(clips.map((clip) => clip.id));
  if (Array.isArray(saved.selected)) {
    return new Set(saved.selected.map(Number).filter((id) => ids.has(id)));
  }
  const first = Number(saved.first) || 1;
  const last = Number(saved.last) || clips.length;
  if (first <= 1 && last >= clips.length) return new Set();
  return new Set(clips.slice(Math.max(0, first - 1), last).map((clip) => clip.id));
};

export const formatClock = (seconds, tenths = true) => {
  const value = Math.max(0, Number(seconds) || 0);
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const rest = value % 60;
  const secs = tenths ? rest.toFixed(1).padStart(4, "0") : String(Math.floor(rest)).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}`
    : `${minutes}:${secs}`;
};

// Accepts 54:31.5, 1:02:03 or plain seconds.
export const parseClock = (text) => {
  const value = String(text).trim();
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  if (!/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(value)) return NaN;
  const parts = value.split(":").map(Number);
  if (parts.slice(1).some((part) => part >= 60)) return NaN;
  return parts.reduce((total, part) => total * 60 + part, 0);
};

// -- clip lists as CSV (save a timeline, load it again or into another project) --------------------------------

export const CSV_COLUMNS = ["number", "selected", "match_id", "match_title", "period", "start", "end", "label", "title",
  "show_title", "speed", "freeze_at", "freeze_hold", "source_start", "source_end"];
const TEXT_COLUMNS = new Set(["match_id", "match_title", "label", "title"]);

// A spreadsheet runs text that starts with = + - or @ as a formula: such text is saved with a leading '.
const csvCell = (value, text) => {
  let cell = value == null ? "" : String(value);
  if (text && /^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
};

export const clipsToCsv = (clips, selected = new Set()) => [
  CSV_COLUMNS.join(","),
  ...clips.map((clip, index) => CSV_COLUMNS.map((column) => {
    const value = {
      number: index + 1,
      selected: selected.has(clip.id) ? "yes" : "",
      show_title: clip.show_title ? "yes" : "",
      speed: clip.speed || 1,
      freeze_at: freezeInside(clip) ? clip.freeze_at : "",
      freeze_hold: freezeInside(clip) ? clip.freeze_hold : "",
    }[column] ?? clip[column] ?? "";
    return csvCell(value, TEXT_COLUMNS.has(column));
  }).join(",")),
].join("\r\n") + "\r\n";

// RFC 4180 rows: quoted cells may hold commas, quotes ("") and line breaks.
const csvRows = (text) => {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const source = String(text).replace(/^\ufeff/, "");
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && cell === "") quoted = true;
    else if (char === ",") { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += char;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((cells) => cells.some((value) => value.trim() !== ""));
};

// A saved clip list read back: {clips, selected (indexes), skipped}. Throws when it is not a clip list.
// Ids are given by the timeline it is loaded into; a match id that is not one of `matchIds` is dropped
// (the clip then plays from the project's own match).
export const parseClipCsv = (text, matchIds = null) => {
  const [header, ...rows] = csvRows(text);
  const columns = (header || []).map((name) => name.trim().toLowerCase());
  if (!["period", "start", "end"].every((name) => columns.includes(name))) {
    throw new Error("That file is not a VizorPlay clip list: it needs period, start and end columns.");
  }
  if (rows.length > 2000) throw new Error("A clip list can hold at most 2000 clips.");
  const clips = [];
  const selected = [];
  let skipped = 0;
  rows.forEach((cells) => {
    const get = (name) => {
      const value = (cells[columns.indexOf(name)] ?? "").trim();
      return TEXT_COLUMNS.has(name) && /^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value;
    };
    const start = Number(get("start"));
    const end = Number(get("end"));
    const period = Number(get("period") || 1);
    if (!(Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end - start >= MIN_CLIP && end - start <= MAX_CLIP)
        || ![1, 2, 3, 4, 5].includes(period)) {
      skipped += 1;
      return;
    }
    const matchId = get("match_id");
    const sourceStart = Number(get("source_start"));
    const sourceEnd = Number(get("source_end"));
    const keepMatch = /^[A-Za-z0-9_-]{1,80}$/.test(matchId) && (!matchIds || matchIds.has(matchId));
    const [clip] = normaliseClips([{
      start, end, period,
      label: get("label").slice(0, 300) || "Edited clip",
      source_start: get("source_start") !== "" && Number.isFinite(sourceStart) ? sourceStart : start,
      source_end: get("source_end") !== "" && Number.isFinite(sourceEnd) ? sourceEnd : end,
      ...(keepMatch ? { match_id: matchId, match_title: get("match_title") } : {}),
      title: get("title"),
      show_title: /^(yes|true|1)$/i.test(get("show_title")),
      speed: get("speed") === "" ? 1 : Number(get("speed")),
      freeze_at: get("freeze_at"),
      freeze_hold: get("freeze_hold"),
    }]);
    if (/^(yes|true|1)$/i.test(get("selected"))) selected.push(clips.length);
    clips.push(clip);
  });
  return { clips, selected, skipped };
};
