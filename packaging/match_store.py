"""Local project and match library storage for VizorPlay."""

from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

def atomic_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary_name = tempfile.mkstemp(dir=path.parent, prefix="saving-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as temporary:
            json.dump(value, temporary, indent=2, allow_nan=False)
            temporary.flush()
            os.fsync(temporary.fileno())
        os.replace(temporary_name, path)
    finally:
        if os.path.exists(temporary_name):
            os.unlink(temporary_name)


ANALYSIS_STATE_LIMIT = 20_000
_STATE_KEY = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
# Control keys mirror classic widget keys, some of which contain spaces
# (e.g. "vl_selected_moment_Defensive Transition").
_CONTROL_KEY = re.compile(r"^[A-Za-z0-9_. -]{1,64}$")



def _clean_control_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value[:200]
    if isinstance(value, list):
        return [_clean_control_value(item) for item in value[:50] if not isinstance(item, (list, dict))]
    raise ValueError("Analysis controls must be text, numbers, booleans or short lists.")


def clean_analysis_state(state: Any) -> dict[str, Any]:
    """Validate the native workspace's saved tab and control state per view."""
    if not state:
        return {}
    if not isinstance(state, dict):
        raise ValueError("Analysis state must be an object.")
    clean: dict[str, Any] = {}
    for view, entry in state.items():
        if view not in {"analyst", "tactical"} or not isinstance(entry, dict):
            raise ValueError("Unknown analytical view in saved state.")
        tab = str(entry.get("tab") or "")
        if tab and not _STATE_KEY.match(tab):
            raise ValueError("Invalid analytical tab in saved state.")
        controls = entry.get("controls") or {}
        if not isinstance(controls, dict):
            raise ValueError("Analysis controls must be an object.")
        tabs = {}
        for tab_name, values in controls.items():
            if not _STATE_KEY.match(str(tab_name)) or not isinstance(values, dict):
                raise ValueError("Invalid analysis controls in saved state.")
            tabs[str(tab_name)] = {str(key): _clean_control_value(value) for key, value in values.items()
                                   if _CONTROL_KEY.match(str(key))}
        clean[view] = {"tab": tab, "controls": tabs}
    if len(json.dumps(clean)) > ANALYSIS_STATE_LIMIT:
        raise ValueError("Saved analysis state is too large.")
    return clean


def clamp_buffer(value: Any) -> int:
    """Clip buffers use the classic Watch panel's 0-60 second range."""
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        raise ValueError("Clip buffers must be whole seconds between 0 and 60.") from None
    if not 0 <= number <= 60:
        raise ValueError("Clip buffers must be whole seconds between 0 and 60.")
    return number


VIDEO_SUFFIXES = {".mp4", ".mkv", ".mov", ".avi", ".webm", ".m4v", ".ts"}
PERIOD_KEYS = {"1H", "2H", "ET1", "ET2", "PEN"}



def _clean_cover(value: Any) -> list[dict[str, Any]]:
    try:
        from cover_boxes import clean_boxes
    except ImportError:  # run on its own: the app folder beside this one
        import sys
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))
        from cover_boxes import clean_boxes
    return clean_boxes(value, strict=False)


STORE_ID = re.compile(r"[a-zA-Z0-9_-]{1,160}")

# A saved match (the library): its events, kick-offs and where its videos are.
MATCH_KEYS = ("home_team", "away_team", "source_url", "scraped_url", "source", "event_count", "home_score", "away_score",
              "score_status", "video_name", "video_path", "csv_path", "feed_csv_path", "feed_source", "markers",
              "period_videos", "had_extra_time", "had_penalties", "live_gaps", "cover_boxes")
# Changing these changes which moments of which video a clip window covers.
ALIGNMENT_KEYS = ("markers", "csv_path", "video_path", "period_videos")
# Files of a match that older versions kept inside the project folder.
MATCH_FILES = ("match-data", "imports", "coded_events.json")
# Set by the store only, never by a request or a plain upsert.
LINK_KEYS = ("match_id", "match_ids", "active_match_id")


def _same_or_under(path: str, folder: Path) -> str | None:
    """The part of `path` below `folder` ("" for the folder itself), or None when it is elsewhere."""
    if not path:
        return None
    try:
        return Path(os.path.normcase(os.path.abspath(path))).relative_to(
            Path(os.path.normcase(os.path.abspath(folder)))).as_posix()
    except ValueError:
        return None


MAX_SAVED_TIMELINES = 40
MAX_TIMELINE_CLIPS = 2000


def clean_saved_timelines(value: Any) -> list[dict[str, Any]]:
    """A project's saved timelines ("Rogers reel", "Set pieces"): a name, the clips in order and the ticked ones.
    Kept when kick-offs or videos change, as the user's own work; the clips are video times, as on the timeline."""
    if not isinstance(value, list):
        return []
    cleaned: list[dict[str, Any]] = []
    names: set[str] = set()
    for item in value[:MAX_SAVED_TIMELINES]:
        if not isinstance(item, dict):
            continue
        name = " ".join(str(item.get("name") or "").split())[:80]
        clips = item.get("clips")
        if not name or name.lower() in names or not isinstance(clips, list):
            continue
        names.add(name.lower())
        clips = [clip for clip in clips[:MAX_TIMELINE_CLIPS] if isinstance(clip, dict)]
        selected = item.get("selected") if isinstance(item.get("selected"), list) else []
        cleaned.append({
            "id": str(item.get("id") or uuid.uuid4().hex)[:40],
            "name": name,
            "clips": clips,
            "selected": [entry for entry in selected[:MAX_TIMELINE_CLIPS] if isinstance(entry, (int, str))],
            "saved_at": str(item.get("saved_at") or datetime.now(timezone.utc).isoformat())[:40],
        })
    return cleaned


class MatchStore:
    """Saved matches and projects, each in its own folder under the data directory.

    matches/<id>/match.json is a saved match: its event table, kick-off times and the
    paths of its videos (never copies). It lives on when a project that used it is deleted.
    projects/<id>/project.json is a project: its name, the matches it uses, and its
    filter, preview and export settings.

    get() and list() give each project as one flat dict, the project's fields over those
    of its active match, which is what the rest of the engine reads. upsert() splits such
    a dict again: match fields go to the active match (making one when the project has
    none), the rest to the project."""

    SCHEMA = 2

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.path = data_dir / "matches.json"  # history of the oldest versions, read once to migrate
        self._lock = threading.RLock()
        self._migrated = False
        self.damaged: dict[str, str] = {}  # saved files that could not be read: path -> "project" or "match"

    # -- paths ---------------------------------------------------------------------------

    def project_path(self, project_id: str) -> Path:
        if not STORE_ID.fullmatch(project_id or ""):
            raise ValueError("Invalid project id")
        return self.data_dir / "projects" / project_id / "project.json"

    def match_path(self, match_id: str) -> Path:
        if not STORE_ID.fullmatch(match_id or ""):
            raise ValueError("Invalid match id")
        return self.data_dir / "matches" / match_id / "match.json"

    def match_dir(self, project_id: str, create: bool = False) -> Path | None:
        """The folder of the project's active match (its event tables, imported CSVs and codes).
        With create, a project without a match is given an empty one."""
        with self._lock:
            project = self._project(project_id)
            if project is None:
                raise ValueError("Project not found")
            match_id = project.get("active_match_id")
            if not match_id:
                if not create:
                    return None
                match_id = self.start_new_match(project_id)
            return self.match_path(match_id).parent

    # -- reading -------------------------------------------------------------------------

    @staticmethod
    def _read(path: Path, what: str) -> dict[str, Any] | None:
        if not path.is_file():
            return None
        value = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value, dict) or value.get("id") != path.parent.name:
            raise ValueError(f"Invalid saved {what}: {path.parent.name}")
        return value

    def _project(self, project_id: str) -> dict[str, Any] | None:
        self._ensure_migrated()
        return self._read(self.project_path(project_id), "project")

    def get_match(self, match_id: str) -> dict[str, Any] | None:
        with self._lock:
            self._ensure_migrated()
            return self._read(self.match_path(match_id), "match")

    def matches(self) -> list[dict[str, Any]]:
        """Every saved match, newest first."""
        with self._lock:
            self._ensure_migrated()
            found = self._read_all((self.data_dir / "matches").glob("*/match.json"), "match")
            return sorted(found, key=lambda item: item.get("updated_at", ""), reverse=True)

    def _projects(self) -> list[dict[str, Any]]:
        return self._read_all((self.data_dir / "projects").glob("*/project.json"), "project")

    def _read_all(self, paths: Any, what: str) -> list[dict[str, Any]]:
        """Every readable saved file. One that is damaged (cut off, hand-edited, wrong id) is left exactly as it
        is on disk and listed in `self.damaged`, rather than making every other project unreachable."""
        found: list[dict[str, Any]] = []
        for path in paths:
            try:
                value = self._read(path, what)
            except (ValueError, OSError):
                self.damaged[str(path)] = what
                continue
            self.damaged.pop(str(path), None)
            if value is not None:
                found.append(value)
        return found

    def _view(self, project: dict[str, Any]) -> dict[str, Any]:
        match_id = project.get("active_match_id") or ""
        match = (self._read(self.match_path(match_id), "match") if match_id else None) or {}
        view = self._clean_match({})
        view.update({key: match[key] for key in MATCH_KEYS if key in match})
        view.update(project)
        view["match_id"] = match.get("id", "")
        view["matches"] = [self._summary(item) for item in project.get("match_ids", [])]
        if not view.get("project_name"):
            view["project_name"] = (f"{view['home_team']} vs {view['away_team']}" if view["home_team"]
                                    else "Untitled project")
        return view

    def _summary(self, match_id: str) -> dict[str, Any]:
        """What Intake and the Filter page show of one of a project's matches."""
        match = self._read(self.match_path(match_id), "match") or {"id": match_id}
        teams = [match.get("home_team") or "", match.get("away_team") or ""]
        markers = match.get("markers") or {}
        return {"id": match_id, "title": " v ".join(team for team in teams if team) or "Untitled match",
                "home_team": teams[0], "away_team": teams[1], "event_count": int(match.get("event_count") or 0),
                "has_events": bool(match.get("csv_path")),
                "has_video": bool(match.get("video_path") or any((match.get("period_videos") or {}).values())),
                "kickoffs_set": bool(markers.get("1H")) and bool(markers.get("2H")),
                "source_url": match.get("source_url") or "", "cover_boxes": match.get("cover_boxes") or []}

    def match_views(self, project_id: str) -> list[dict[str, Any]]:
        """The project as one flat dict per match it uses (what the clip engine reads for a single match)."""
        with self._lock:
            project = self._project(project_id)
            if project is None:
                raise ValueError("Project not found")
            return [self._view({**project, "active_match_id": match_id}) for match_id in project.get("match_ids", [])]

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            self._ensure_migrated()
            views = [self._view(project) for project in self._projects()]
            return sorted(views, key=lambda item: item.get("updated_at", ""), reverse=True)

    def get(self, project_id: str) -> dict[str, Any] | None:
        with self._lock:
            try:
                project = self._project(str(project_id or ""))
            except ValueError as error:
                if str(error) == "Invalid project id":
                    return None
                raise
            return self._view(project) if project else None

    def projects_using(self, match_id: str) -> list[dict[str, Any]]:
        with self._lock:
            self._ensure_migrated()
            return [project for project in self._projects() if match_id in project.get("match_ids", [])]

    def find_match(self, source_url: str) -> dict[str, Any] | None:
        """The saved match scraped from this address, if it still has its event table. Only `scraped_url`
        counts: `source_url` is also what the Intake box autosaves while typing, and trusting it made a new
        link return another match's data, in any project."""
        source_url = source_url.strip()
        if not source_url:
            return None
        return next((match for match in self.matches() if match.get("scraped_url") == source_url
                     and match.get("csv_path") and Path(match["csv_path"]).is_file()), None)

    # -- snapshots (unchanged) -----------------------------------------------------------

    def snapshots(self) -> dict:
        with self._lock:
            path = self.data_dir / "filter-snapshots.json"
            if path.exists():
                value = json.loads(path.read_text(encoding="utf-8"))
                if not isinstance(value, dict):
                    raise ValueError("Invalid snapshot library; it has not been overwritten.")
                return value
            library = {}
            for project in reversed(self.list()):
                library.update(project.get("filter_snapshots") or {})
            return library

    def update_snapshot(self, name: str, options: dict | None) -> dict:
        name = name.strip()
        if not name or len(name) > 100:
            raise ValueError("Use a snapshot name between 1 and 100 characters.")
        with self._lock:
            library = self.snapshots()
            if options is None:
                if name not in library:
                    raise ValueError("Snapshot not found")
                atomic_json(self.data_dir / "snapshot-trash" / f"{uuid.uuid4().hex}.json", {name: library.pop(name)})
            else:
                if name not in library and len(library) >= 100:
                    raise ValueError("The snapshot library is full (100 snapshots).")
                library[name] = {key: value for key, value in options.items() if key != "player_filters"}
            atomic_json(self.data_dir / "filter-snapshots.json", library)
            return library

    # -- cleaning ------------------------------------------------------------------------

    @staticmethod
    def _clean_match(match: dict[str, Any]) -> dict[str, Any]:
        markers = match.get("markers") if isinstance(match.get("markers"), dict) else {}
        for period, clock in markers.items():
            if period not in PERIOD_KEYS or not re.fullmatch(r"\d{1,3}:[0-5]\d:[0-5]\d", str(clock)):
                raise ValueError("Kickoff markers must use HH:MM:SS with minutes and seconds below 60.")
        return {
            "home_team": str(match.get("home_team") or "").strip(),
            "away_team": str(match.get("away_team") or "").strip(),
            "source_url": str(match.get("source_url") or "").strip(),
            "scraped_url": str(match.get("scraped_url") or "").strip(),
            "source": str(match.get("source") or "").strip(),
            "event_count": int(match.get("event_count") or 0),
            "home_score": int(match.get("home_score") or 0),
            "away_score": int(match.get("away_score") or 0),
            "score_status": str(match.get("score_status") or "FT").strip(),
            "video_name": str(match.get("video_name") or "").strip(),
            "video_path": str(match.get("video_path") or "").strip(),
            "csv_path": str(match.get("csv_path") or "").strip(),
            # Source "both" (C4): csv_path is the feed's table with coded rows merged in;
            # these keep the feed itself, which the Analyst Room and Tactical Lab read.
            "feed_csv_path": str(match.get("feed_csv_path") or "").strip(),
            "feed_source": str(match.get("feed_source") or "").strip(),
            "markers": markers,
            "period_videos": match.get("period_videos") if isinstance(match.get("period_videos"), dict) else {},
            # Parts of the picture hidden in every clip cut from this match (app/cover_boxes.py).
            "cover_boxes": _clean_cover(match.get("cover_boxes")),
            "had_extra_time": bool(match.get("had_extra_time") or markers.get("ET1") or markers.get("ET2")),
            "had_penalties": bool(match.get("had_penalties") or markers.get("PEN")),
            # Breaks in a live recording (L1): at = seconds into the joined video, length = seconds lost.
            "live_gaps": [{"at": float(gap["at"]), "length": float(gap["length"])} for gap in (match.get("live_gaps") or [])
                          if isinstance(gap, dict) and isinstance(gap.get("at"), (int, float)) and isinstance(gap.get("length"), (int, float))],
        }

    @staticmethod
    def _clean_project(project: dict[str, Any]) -> dict[str, Any]:
        match_ids = [str(item) for item in (project.get("match_ids") or []) if STORE_ID.fullmatch(str(item))]
        match_ids = list(dict.fromkeys(match_ids))
        active = str(project.get("active_match_id") or "")
        return {
            "id": str(project.get("id") or "").strip(),
            "schema_version": MatchStore.SCHEMA,
            "project_name": str(project.get("project_name") or "").strip()[:120],
            "status": str(project.get("status") or "in_progress"),
            "match_ids": match_ids,
            "active_match_id": active if active in match_ids else (match_ids[0] if match_ids else ""),
            "created_at": str(project.get("created_at") or datetime.now(timezone.utc).isoformat()),
            "filter_settings": project.get("filter_settings") if isinstance(project.get("filter_settings"), dict) else {},
            "preview_windows": project.get("preview_windows") if isinstance(project.get("preview_windows"), list) else [],
            "preview_range": project.get("preview_range") if isinstance(project.get("preview_range"), dict) else {},
            "saved_timelines": clean_saved_timelines(project.get("saved_timelines")),
            "filter_snapshots": project.get("filter_snapshots") if isinstance(project.get("filter_snapshots"), dict) else {},
            "export_history": project.get("export_history") if isinstance(project.get("export_history"), list) else [],
            "analysis_state": clean_analysis_state(project.get("analysis_state")),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }

    def _write_match(self, match_id: str, fields: dict[str, Any], created_at: str = "") -> dict[str, Any]:
        existing = self._read(self.match_path(match_id), "match") or {}
        clean = {"id": match_id, **self._clean_match({**existing, **fields}),
                 "created_at": existing.get("created_at") or created_at or datetime.now(timezone.utc).isoformat(),
                 "updated_at": datetime.now(timezone.utc).isoformat()}
        atomic_json(self.match_path(match_id), clean)
        return clean

    def _write_project(self, project: dict[str, Any]) -> dict[str, Any]:
        clean = self._clean_project(project)
        if not clean["id"]:
            raise ValueError("A project id is required")
        atomic_json(self.project_path(clean["id"]), clean)
        return clean

    def _clear_windows(self, match_id: str, skip: str = "") -> None:
        """Edited clip windows belong to the source and alignment that built them."""
        for project in self._projects():
            if project["id"] != skip and match_id in project.get("match_ids", []) and (
                    project.get("preview_windows") or project.get("preview_range")):
                self._write_project({**project, "preview_windows": [], "preview_range": {},
                                     "updated_at": project.get("updated_at")})

    # -- writing -------------------------------------------------------------------------

    def create(self, name: str = "Untitled project") -> dict[str, Any]:
        return self.upsert({"id": uuid.uuid4().hex, "project_name": name, "status": "draft"})

    def upsert(self, data: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._ensure_migrated()
            data = {key: value for key, value in data.items() if key not in LINK_KEYS}
            project_id = str(data.get("id") or "").strip()
            if not project_id:
                parts = [str(data.get("home_team") or "").strip(), str(data.get("away_team") or "").strip()]
                project_id = "-vs-".join(part.lower().replace(" ", "-") for part in parts if part)
            if not project_id:
                raise ValueError("A match id or team names are required")
            self.project_path(project_id)  # checks the id
            project = self._read(self.project_path(project_id), "project") or {"id": project_id}
            match_fields = {key: data[key] for key in MATCH_KEYS if key in data}
            project_fields = {key: value for key, value in data.items() if key not in MATCH_KEYS}
            if match_fields:
                match_id = project.get("active_match_id") or uuid.uuid4().hex
                existing = self._read(self.match_path(match_id), "match") or {}
                if existing.get("csv_path") and "csv_path" not in match_fields:
                    # The address a match's events came from only changes when events are loaded. The Intake
                    # screen autosaves whatever is typed in the address box; keeping that here made a new
                    # link look like the loaded match's own, so scraping it returned the first match again.
                    match_fields.pop("source_url", None)
                if existing and any(key in match_fields and match_fields[key] != existing.get(key)
                                    for key in ALIGNMENT_KEYS):
                    project_fields.update(preview_windows=[], preview_range={})
                    self._clear_windows(match_id, skip=project_id)
                self._write_match(match_id, match_fields, created_at=str(project.get("created_at") or ""))
                if match_id not in project.get("match_ids", []):
                    project["match_ids"] = [*project.get("match_ids", []), match_id]
                project["active_match_id"] = match_id
            self._write_project({**project, **project_fields, "id": project_id})
            return self.get(project_id)

    def _replace_active(self, project: dict[str, Any], match_id: str) -> None:
        """Put the match in the place of the project's current one (the others stay), and forget the
        clip windows built on the old one. A current match that is empty and used nowhere else is dropped."""
        ids = list(project.get("match_ids", []))
        old = project.get("active_match_id") or ""
        if old in ids:
            ids[ids.index(old)] = match_id
        else:
            ids.append(match_id)
        self._write_project({**project, "match_ids": list(dict.fromkeys(ids)), "active_match_id": match_id,
                             "preview_windows": [], "preview_range": {}})
        if old and old != match_id:
            self._drop_if_empty(old)

    def _drop_if_empty(self, match_id: str) -> None:
        """Delete a match nobody filled in: no events, videos or kick-offs, and no project using it."""
        match = self._read(self.match_path(match_id), "match")
        folder = self.match_path(match_id).parent
        if (match is None or match.get("csv_path") or match.get("video_path") or match.get("period_videos")
                or match.get("markers") or match.get("source_url")
                or any(item.name != "match.json" for item in folder.iterdir())
                or any(match_id in other.get("match_ids", []) for other in self._projects())):
            return
        shutil.rmtree(folder, ignore_errors=True)

    def start_new_match(self, project_id: str) -> str:
        """Give the project a new, empty match in place of its current one, which stays in the library."""
        with self._lock:
            project = self._project(project_id)
            if project is None:
                raise ValueError("Project not found")
            match_id = uuid.uuid4().hex
            self._write_match(match_id, {})
            self._replace_active(project, match_id)
            return match_id

    def set_cover(self, match_id: str, boxes: list[dict[str, Any]]) -> dict[str, Any]:
        """Save a match's cover boxes (already checked); nothing else of the match changes."""
        with self._lock:
            self._ensure_migrated()
            if self._read(self.match_path(match_id), "match") is None:
                raise ValueError("That match is no longer saved.")
            return self._write_match(match_id, {"cover_boxes": boxes})

    def use_match(self, project_id: str, match_id: str) -> dict[str, Any]:
        """Use a saved match in place of the project's current one; its other matches stay."""
        with self._lock:
            project = self._project(project_id)
            if project is None:
                raise ValueError("Project not found")
            if self.get_match(match_id) is None:
                raise ValueError("That saved match is no longer available.")
            if project.get("active_match_id") != match_id:
                self._replace_active(project, match_id)
            return self.get(project_id)

    def add_match(self, project_id: str, match_id: str | None = None) -> dict[str, Any]:
        """Add a saved match (or, without one, a new empty match) to the project and make it the one
        being edited. An empty match already waiting in the project is reused instead of adding another."""
        with self._lock:
            project = self._project(project_id)
            if project is None:
                raise ValueError("Project not found")
            ids = list(project.get("match_ids", []))
            if match_id is None:
                waiting = next((item for item in ids
                                if not (self._summary(item)["has_events"] or self._summary(item)["has_video"])), None)
                if waiting is not None:
                    match_id = waiting
                else:
                    match_id = uuid.uuid4().hex
                    self._write_match(match_id, {})
            elif self.get_match(match_id) is None:
                raise ValueError("That saved match is no longer available.")
            if match_id not in ids:
                ids.append(match_id)
            self._write_project({**project, "match_ids": ids, "active_match_id": match_id,
                                 "preview_windows": [], "preview_range": {}})
            return self.get(project_id)

    def remove_match(self, project_id: str, match_id: str) -> dict[str, Any]:
        """Take a match out of the project. It stays in the library."""
        with self._lock:
            project = self._project(project_id)
            if project is None:
                raise ValueError("Project not found")
            if match_id not in project.get("match_ids", []):
                raise ValueError("That match is not in this project.")
            ids = [item for item in project["match_ids"] if item != match_id]
            active = project.get("active_match_id")
            self._write_project({**project, "match_ids": ids,
                                 "active_match_id": ids[0] if active == match_id and ids else active,
                                 "preview_windows": [], "preview_range": {}})
            self._drop_if_empty(match_id)
            return self.get(project_id)

    def set_active_match(self, project_id: str, match_id: str) -> dict[str, Any]:
        """Choose which of the project's matches Intake is editing."""
        with self._lock:
            project = self._project(project_id)
            if project is None:
                raise ValueError("Project not found")
            if match_id not in project.get("match_ids", []):
                raise ValueError("That match is not in this project.")
            if project.get("active_match_id") != match_id:
                self._write_project({**project, "active_match_id": match_id})
            return self.get(project_id)

    def delete(self, project_id: str) -> None:
        """Delete a project for good. The matches it used stay in the library, and video
        files are never touched (projects only hold their paths)."""
        with self._lock:
            self._ensure_migrated()
            folder = self.project_path(project_id).parent
            if not folder.is_dir():
                raise ValueError("Project not found")
            try:
                shutil.rmtree(folder)
            except OSError:
                raise ValueError("A file of this project is still open (an annotated clip?). "
                                 "Close it and delete the project again.") from None

    def delete_match(self, match_id: str) -> None:
        """Delete a saved match for good: its events, kick-offs and codes. Projects that used it
        keep their other matches; video files are never touched."""
        with self._lock:
            self._ensure_migrated()
            folder = self.match_path(match_id).parent
            if not folder.is_dir():
                raise ValueError("That saved match is no longer available.")
            for project in self._projects():
                if match_id in project.get("match_ids", []):
                    self._write_project({**project, "match_ids": [item for item in project["match_ids"] if item != match_id],
                                         "active_match_id": "" if project.get("active_match_id") == match_id
                                         else project.get("active_match_id"),
                                         "preview_windows": [], "preview_range": {}})
            try:
                shutil.rmtree(folder)
            except OSError:
                raise ValueError("A file of this match is still open. Close it and delete the match again.") from None

    # -- moving older data into the library ----------------------------------------------

    def _ensure_migrated(self) -> None:
        """Once per start: turn projects of earlier versions (schema 1, each holding one match
        in its own folder) into a project that uses a saved match. Safe to run again after a
        crash: files are moved only when they are still in the old place, and paths are
        rewritten the same way each time."""
        if self._migrated:
            return
        with self._lock:
            if self._migrated:
                return
            for path in sorted((self.data_dir / "projects").glob("*/project.json")):
                try:
                    value = self._read(path, "project")
                except (ValueError, OSError):
                    continue
                if int(value.get("schema_version") or 1) < self.SCHEMA:
                    self._migrate_one(value, path.parent, keep_project=True)
            if self.path.exists():
                legacy = json.loads(self.path.read_text(encoding="utf-8"))
                if not isinstance(legacy, list):
                    raise ValueError("Saved match history is invalid; it has not been overwritten.")
                for item in legacy:
                    if (isinstance(item, dict) and STORE_ID.fullmatch(str(item.get("id") or ""))
                            and not self.project_path(item["id"]).exists()):
                        self._migrate_one(item, None, keep_project=True)
                os.replace(self.path, self.data_dir / "matches.json.before-library")
            # Projects earlier versions moved to the trash: keep their matches, then delete them for good.
            trash = self.data_dir / "project-trash"
            if trash.is_dir():
                for path in sorted(trash.glob("*/project.json")):
                    try:
                        value = json.loads(path.read_text(encoding="utf-8"))
                    except (OSError, ValueError):
                        continue
                    if isinstance(value, dict) and STORE_ID.fullmatch(path.parent.name):
                        # Its paths still name the folder it had before it was trashed.
                        before = self.data_dir / "projects" / str(value.get("id") or "")
                        self._migrate_one({**value, "id": path.parent.name}, path.parent, keep_project=False,
                                          moved_from=before)
                shutil.rmtree(trash, ignore_errors=True)
            self._migrated = True

    def _migrate_one(self, value: dict[str, Any], folder: Path | None, keep_project: bool,
                     moved_from: Path | None = None) -> None:
        project_id = str(value["id"])
        match_id = project_id  # the same id each run, so a second run finds what the first moved
        target = self.match_path(match_id).parent
        has_files = folder is not None and any((folder / name).exists() for name in MATCH_FILES)
        has_match = has_files or any(value.get(key) for key in (
            "csv_path", "video_path", "source_url", "home_team", "away_team", "markers", "period_videos"))
        if has_match:
            target.mkdir(parents=True, exist_ok=True)
            if folder is not None:
                for name in MATCH_FILES:
                    if (folder / name).exists() and not (target / name).exists():
                        os.replace(folder / name, target / name)
            fields = {key: value.get(key) for key in MATCH_KEYS if key in value}
            if folder is not None:
                names = {folder.name, *([moved_from.name] if moved_from is not None else [])}

                def moved(path: Any) -> Any:
                    for old in (folder, moved_from):
                        below = _same_or_under(str(path or ""), old) if old is not None else None
                        if below is not None:
                            return str(target / below)
                    # A data folder copied from elsewhere (another computer, a backup): the path still
                    # names the old place, so find the same file by its projects/<id>/... tail.
                    from pathlib import PureWindowsPath
                    text = str(path or "")
                    parts = (PureWindowsPath(text) if "\\" in text else Path(text)).parts
                    for index in range(len(parts) - 2):
                        if parts[index] == "projects" and parts[index + 1] in names and parts[index + 2] in MATCH_FILES:
                            candidate = target.joinpath(*parts[index + 2:])
                            if candidate.exists():
                                return str(candidate)
                    return path
                for key in ("csv_path", "feed_csv_path", "video_path"):
                    fields[key] = moved(fields.get(key))
                fields["period_videos"] = {period: moved(video) for period, video in
                                           (fields.get("period_videos") or {}).items()}
            self._write_match(match_id, fields, created_at=str(value.get("created_at") or ""))
        if keep_project:
            project = {key: item for key, item in value.items() if key not in MATCH_KEYS}
            project.update(match_ids=[match_id] if has_match else [], active_match_id=match_id if has_match else "",
                           project_name=value.get("project_name") or "")
            clean = self._clean_project(project)
            clean["updated_at"] = str(value.get("updated_at") or clean["updated_at"])  # keep the list's order
            atomic_json(self.project_path(project_id), clean)


