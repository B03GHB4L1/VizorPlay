"""
clipmaker_core.py  â€”  Shared backend logic for ClipMaker v1.3.0
Imported by ClipMaker.py (Home) and pages/1_Filtering.py
"""

import os
import threading
import time
import json
import re
import numpy as np
import pandas as pd

_FOOTBALL_GLOSSARY_CACHE = None

# =============================================================================
# PERIOD / TIMESTAMP HELPERS
# =============================================================================

PERIOD_MAP = {
    "FirstHalf": 1, "SecondHalf": 2,
    "FirstPeriodOfExtraTime": 3, "SecondPeriodOfExtraTime": 4,
    "ExtraTimeFirstHalf": 3, "ExtraTimeSecondHalf": 4,
    "PenaltyShootout": 5,
    1: 1, 2: 2, 3: 3, 4: 4, 5: 5,
}

DEFAULT_FOOTBALL_GLOSSARY = {
    "skip_words": [],
    "skip_phrases": [],
    "intent_aliases": {},
}

INTENT_FLAG_TO_BOOL_COL = {
    # Pass types
    "corners_only":                 "is_corner",
    "freekicks_only":               "is_freekick",
    "headers_only":                 "is_header",
    "crosses_only":                 "is_cross",
    "key_passes_only":              "is_key_pass",
    "through_balls_only":           "is_through_ball",
    "long_balls_only":              "is_long_ball",
    "switches_only":                "is_switch_of_play",
    "diagonals_only":               "is_diagonal_long_ball",
    "touch_in_box_only":            "is_touch_in_box",
    "box_entry_pass_only":          "is_box_entry_pass",
    "deep_completion_only":         "is_deep_completion",
    "box_entry_carry_only":         "is_box_entry_carry",
    "final_third_entry_pass_only":  "is_final_third_entry_pass",
    "final_third_entry_carry_only": "is_final_third_entry_carry",
    "throw_ins_only":               "is_throw_in",
    "goal_kicks_only":              "is_goal_kick",
    "keeper_throws_only":           "is_keeper_throw",
    "gk_hoofs_only":                "is_gk_hoof",
    "pull_backs_only":              "is_pull_back",
    "lay_offs_only":                "is_lay_off",
    "flick_ons_only":               "is_flick_on",
    "launches_only":                "is_launch",
    "assists_only":                 "is_assist",
    "attacking_passes_only":        "is_attacking_pass",
    # Shot subtypes
    "own_goals_only":               "is_own_goal",
    "gk_saves_only":                "is_gk_save",
    "penalties_only":               "is_penalty",
    "volleys_only":                 "is_volley",
    "chipped_only":                 "is_chipped",
    "direct_from_corner_only":      "is_direct_from_corner",
    # Foot
    "left_foot_only":               "is_left_foot",
    "right_foot_only":              "is_right_foot",
    # Assist subtypes
    "assist_throughball_only":      "is_assist_throughball",
    "assist_cross_only":            "is_assist_cross",
    "assist_corner_only":           "is_assist_corner",
    "assist_freekick_only":         "is_assist_freekick",
    "intentional_assists_only":     "is_intentional_assist",
    # Cards
    "yellow_cards_only":            "is_yellow_card",
    "red_cards_only":               "is_red_card",
    "second_yellow_only":           "is_second_yellow",
    # Dribble
    "nutmegs_only":                 "is_nutmeg",
    "success_in_box_only":          "is_success_in_box",
    # Shot context
    "big_chances_only":             "is_big_chance_shot",
    "headed_shots_only":            "is_header",
    "big_chances_created_only":     "is_big_chance",
    "fast_break_only":              "is_fast_break",
    "scrambles_only":               "is_scramble",
    "corner_situations_only":       "is_corner_situation",
    "shot_strong_only":             "is_shot_strong",
    "shot_weak_only":               "is_shot_weak",
    "individual_play_only":         "is_individual_play",
    "follows_dribble_only":         "is_follows_dribble",
    "one_on_one_only":              "is_1on1",
    "deflected_only":               "is_deflected",
    "woodwork_only":                "is_hit_woodwork",
    "back_heel_only":               "is_back_heel",
    # Defensive
    "last_line_only":               "is_last_line",
    "forced_out_only":              "is_forced_out",
    "blocked_cross_only":           "is_blocked_cross",
    # Errors
    "errors_to_shot_only":          "is_error_led_to_shot",
    "errors_to_goal_only":          "is_error_led_to_goal",
    # Shot situation, saves and duels (Opta qualifiers both scrapers read since 2026-11-22)
    "open_play_shots_only":          "is_regular_play",
    "set_piece_shots_only":          "is_set_piece_shot",
    "from_corner_shots_only":        "is_from_corner",
    "direct_freekick_shots_only":    "is_direct_freekick",
    "first_time_shots_only":         "is_first_time",
    "assisted_shots_only":           "is_assisted",
    "saved_off_line_only":           "is_saved_off_line",
    "diving_saves_only":             "is_diving_save",
    "hand_saves_only":               "is_save_hands",
    "feet_saves_only":               "is_save_feet",
    "parried_saves_only":            "is_parried",
    "caught_saves_only":             "is_caught",
    "attacking_duels_only":          "is_attacking_duel",
    "defending_duels_only":          "is_defending_duel",
    # Read from both feeds after a second live check (2026-11-22)
    "disallowed_goals_only":         "is_goal_disallowed",
    "six_yard_blocks_only":          "is_six_yard_block",
    "standing_saves_only":           "is_standing_save",
    "saves_in_box_only":             "is_keeper_save_in_box",
    "saves_six_yard_only":           "is_keeper_save_six_yard",
    "saves_outside_box_only":        "is_keeper_save_outside_box",
    "high_claims_only":              "is_high_claim",
    "overruns_only":                 "is_overrun",
}


# Qualifiers that only apply to some event types (Headers to passes, Headed shots
# to shots): the clip filter narrows those types only, and Filter's counts use the
# same scopes (packaging/clipmaker_api_server.qualifier_mask).
SHOT_TYPES = {"SavedShot", "MissedShot", "MissedShots", "Goal", "ShotOnPost", "BlockedShot", "AttemptSaved", "Attempt"}
DUEL_TYPES = {"Aerial", "Tackle", "Challenge", "TakeOn", "Dispossessed"}
SCOPED_QUALIFIERS = [
    ("key_passes_only",              "is_key_pass",                "Key passes",              {"Pass"}),
    ("crosses_only",                 "is_cross",                   "Crosses",                 {"Pass"}),
    ("long_balls_only",              "is_long_ball",               "Long balls",              {"Pass"}),
    ("switches_only",                "is_switch_of_play",          "Switches of play",        {"Pass"}),
    ("diagonals_only",               "is_diagonal_long_ball",      "Diagonals",               {"Pass"}),
    ("through_balls_only",           "is_through_ball",            "Through balls",           {"Pass"}),
    ("corners_only",                 "is_corner",                  "Corners",                 {"Pass"}),
    ("freekicks_only",               "is_freekick",                "Freekicks",               {"Pass"}),
    ("headers_only",                 "is_header",                  "Headers",                 {"Pass"}),
    ("big_chances_created_only",     "is_big_chance",              "Big chances created",     {"Pass"}),
    ("assist_throughball_only",      "is_assist_throughball",      "Assist (through ball)",   {"Pass"}),
    ("assist_cross_only",            "is_assist_cross",            "Assist (cross)",          {"Pass"}),
    ("assist_corner_only",           "is_assist_corner",           "Assist (corner)",         {"Pass"}),
    ("assist_freekick_only",         "is_assist_freekick",         "Assist (free kick)",      {"Pass"}),
    ("intentional_assists_only",     "is_intentional_assist",      "Intentional assists",     {"Pass"}),
    ("box_entry_pass_only",          "is_box_entry_pass",          "Box entry (pass)",        {"Pass"}),
    ("deep_completion_only",         "is_deep_completion",         "Deep completion",         {"Pass"}),
    ("final_third_entry_pass_only",  "is_final_third_entry_pass",  "Final third entry (pass)", {"Pass"}),
    ("throw_ins_only",               "is_throw_in",                "Throw ins",               {"Pass"}),
    ("goal_kicks_only",              "is_goal_kick",               "Goal kicks",              {"Pass"}),
    ("keeper_throws_only",           "is_keeper_throw",            "Keeper throws",           {"Pass"}),
    ("gk_hoofs_only",                "is_gk_hoof",                 "GK hoofs",                {"Pass"}),
    ("pull_backs_only",              "is_pull_back",               "Pull backs",              {"Pass"}),
    ("lay_offs_only",                "is_lay_off",                 "Lay offs",                {"Pass"}),
    ("flick_ons_only",               "is_flick_on",                "Flick ons",               {"Pass"}),
    ("launches_only",                "is_launch",                  "Launches",                {"Pass"}),
    ("assists_only",                 "is_assist",                  "Assists",                 {"Pass"}),
    ("attacking_passes_only",        "is_attacking_pass",          "Attacking passes",        {"Pass"}),
    ("big_chances_only",             "is_big_chance_shot",         "Big chances",             SHOT_TYPES),
    ("headed_shots_only",            "is_header",                  "Headed shots",            SHOT_TYPES),
    ("own_goals_only",               "is_own_goal",                "Own goal",                {"Goal"}),
    ("penalties_only",               "is_penalty",                 "Penalties",               SHOT_TYPES),
    ("volleys_only",                 "is_volley",                  "Volleys",                 SHOT_TYPES),
    ("chipped_only",                 "is_chipped",                 "Chipped shots",           SHOT_TYPES),
    ("direct_from_corner_only",      "is_direct_from_corner",      "Direct from corner",      SHOT_TYPES),
    ("left_foot_only",               "is_left_foot",               "Left foot",               SHOT_TYPES),
    ("right_foot_only",              "is_right_foot",              "Right foot",              SHOT_TYPES),
    ("gk_saves_only",                "is_gk_save",                 "GK save",                 {"Save"}),
    ("yellow_cards_only",            "is_yellow_card",             "Yellow card",             {"Card"}),
    ("red_cards_only",               "is_red_card",                "Red card",                {"Card"}),
    ("second_yellow_only",           "is_second_yellow",           "Second yellow",           {"Card"}),
    ("nutmegs_only",                 "is_nutmeg",                  "Nutmeg",                  {"TakeOn"}),
    ("success_in_box_only",          "is_success_in_box",          "Success in box",          {"TakeOn"}),
    ("box_entry_carry_only",         "is_box_entry_carry",         "Box entry (carry)",       {"Carry"}),
    ("final_third_entry_carry_only", "is_final_third_entry_carry", "Final third entry (carry)", {"Carry"}),
    ("open_play_shots_only",           "is_regular_play",             "Open-play shots",          SHOT_TYPES),
    ("set_piece_shots_only",           "is_set_piece_shot",           "Set-piece shots",          SHOT_TYPES),
    ("from_corner_shots_only",         "is_from_corner",              "Shots from corners",       SHOT_TYPES),
    ("direct_freekick_shots_only",     "is_direct_freekick",          "Direct free kicks",        SHOT_TYPES),
    ("first_time_shots_only",          "is_first_time",               "First-time shots",         SHOT_TYPES),
    ("assisted_shots_only",            "is_assisted",                 "Assisted shots",           SHOT_TYPES),
    ("saved_off_line_only",            "is_saved_off_line",           "Cleared off the line",     SHOT_TYPES),
    ("diving_saves_only",              "is_diving_save",              "Diving saves",             {"Save"}),
    ("hand_saves_only",                "is_save_hands",               "Saves with hands",         {"Save"}),
    ("feet_saves_only",                "is_save_feet",                "Saves with feet",          {"Save"}),
    ("parried_saves_only",             "is_parried",                  "Parried saves",            {"Save"}),
    ("caught_saves_only",              "is_caught",                   "Caught or collected",      {"Save"}),
    ("attacking_duels_only",           "is_attacking_duel",           "Attacking duels",          DUEL_TYPES),
    ("defending_duels_only",           "is_defending_duel",           "Defending duels",          DUEL_TYPES),
    # Disallowed goals stay unscoped: WhoScored puts the qualifier on the offside pass.
    ("six_yard_blocks_only",           "is_six_yard_block",           "Blocked in the six-yard box", SHOT_TYPES),
    ("standing_saves_only",            "is_standing_save",            "Standing saves",           {"Save"}),
    ("saves_in_box_only",              "is_keeper_save_in_box",       "Saves from shots in the box", {"Save"}),
    ("saves_six_yard_only",            "is_keeper_save_six_yard",     "Saves from six-yard shots", {"Save"}),
    ("saves_outside_box_only",         "is_keeper_save_outside_box",  "Saves from outside the box", {"Save"}),
    ("high_claims_only",               "is_high_claim",               "High claims",              {"Claim"}),
    ("overruns_only",                  "is_overrun",                  "Overruns",                 {"TakeOn"}),
]


def load_football_glossary():
    global _FOOTBALL_GLOSSARY_CACHE
    if _FOOTBALL_GLOSSARY_CACHE is not None:
        return _FOOTBALL_GLOSSARY_CACHE

    glossary = {
        "skip_words": list(DEFAULT_FOOTBALL_GLOSSARY["skip_words"]),
        "skip_phrases": list(DEFAULT_FOOTBALL_GLOSSARY["skip_phrases"]),
        "intent_aliases": dict(DEFAULT_FOOTBALL_GLOSSARY["intent_aliases"]),
    }

    glossary_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config", "football_glossary.json")
    try:
        with open(glossary_path, "r", encoding="utf-8") as f:
            loaded = json.load(f)
        glossary["skip_words"].extend(loaded.get("skip_words", []))
        glossary["skip_phrases"].extend(loaded.get("skip_phrases", []))
        for key, phrases in loaded.get("intent_aliases", {}).items():
            glossary["intent_aliases"].setdefault(key, [])
            glossary["intent_aliases"][key].extend(phrases or [])
    except Exception:
        pass

    glossary["skip_words"] = sorted({str(v).strip().lower() for v in glossary["skip_words"] if str(v).strip()})
    glossary["skip_phrases"] = sorted({str(v).strip().lower() for v in glossary["skip_phrases"] if str(v).strip()})
    normalized_aliases = {}
    for key, phrases in glossary["intent_aliases"].items():
        normalized_aliases[key] = sorted({str(v).strip().lower() for v in phrases if str(v).strip()})
    glossary["intent_aliases"] = normalized_aliases

    _FOOTBALL_GLOSSARY_CACHE = glossary
    return glossary


def glossary_skip_words():
    return set(load_football_glossary().get("skip_words", []))


def glossary_skip_phrases():
    return set(load_football_glossary().get("skip_phrases", []))


def query_has_intent_alias(query_text, intent_key):
    q = (query_text or "").lower()
    aliases = load_football_glossary().get("intent_aliases", {}).get(intent_key, [])
    for alias in aliases:
        if alias and alias in q:
            return True
    return False

def to_seconds(timestamp):
    parts = list(map(int, timestamp.strip().split(":")))
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    if len(parts) == 3:
        return parts[0] * 3600 + parts[1] * 60 + parts[2]
    raise ValueError(f"Invalid timestamp: '{timestamp}' â€” use MM:SS or HH:MM:SS")

def assign_periods(df, period_column, fallback_row):
    if period_column:
        if period_column not in df.columns:
            raise ValueError(f"Column '{period_column}' not found. Available: {list(df.columns)}")
        df["resolved_period"] = df[period_column].map(PERIOD_MAP)
        unknown = df["resolved_period"].isna()
        if unknown.any():
            bad = df[unknown][period_column].unique()
            df = df[~unknown].copy()
        if df.empty:
            raise ValueError(f"No events remaining after dropping unrecognised periods.")
        df["resolved_period"] = df["resolved_period"].astype(int)
        return df
    if fallback_row is not None:
        df = df.reset_index(drop=True)
        df["resolved_period"] = (df.index >= fallback_row).astype(int) + 1
        return df
    raise ValueError("No period column or fallback row set.")

def _clock_seconds_for_period(minute, second, period):
    return int(minute) * 60 + int(second)

def match_clock_to_video_time(minute, second, period, period_start, period_offset):
    if period not in period_start:
        raise ValueError(f"Period {period} not in PERIOD_START_IN_VIDEO.")
    offset_min, offset_sec = period_offset[period]
    elapsed = _clock_seconds_for_period(minute, second, period) - (offset_min * 60 + offset_sec)
    if elapsed < 0:
        raise ValueError(f"Negative elapsed at {minute}:{second:02d} P{period}.")
    return period_start[period] + elapsed

def parse_clock_seconds(value):
    if value is None:
        return None
    if isinstance(value, (int, float)) and not pd.isna(value):
        return int(round(float(value)))
    text = str(value).strip()
    if not text:
        return None
    try:
        parts = [int(float(p.strip())) for p in text.split(":")]
        if len(parts) == 1:
            return parts[0]
        if len(parts) == 2 and parts[0] >= 0 and 0 <= parts[1] <= 59:
            return parts[0] * 60 + parts[1]
        if len(parts) == 3 and parts[0] >= 0 and 0 <= parts[1] <= 59 and 0 <= parts[2] <= 59:
            return parts[0] * 3600 + parts[1] * 60 + parts[2]
    except Exception:
        return None
    return None

def format_clock_seconds(seconds):
    total = max(0, int(round(float(seconds or 0))))
    minutes, secs = divmod(total, 60)
    return f"{minutes}:{secs:02d}"

def normalise_timeline_corrections(config):
    corrections = []
    for item in config.get("timeline_corrections", []) or []:
        if not isinstance(item, dict):
            continue
        try:
            period = int(float(item.get("period", 0)))
        except Exception:
            continue
        if period not in PERIOD_MAP.values():
            continue
        at_seconds = parse_clock_seconds(item.get("clock", item.get("at_seconds")))
        if at_seconds is None:
            continue
        try:
            amount = float(item.get("seconds", item.get("amount_seconds", 0)) or 0)
        except Exception:
            continue
        if abs(amount) < 0.01:
            continue
        corrections.append({
            "period": period,
            "at_seconds": int(at_seconds),
            "amount_seconds": amount,
            "note": str(item.get("note", "") or "").strip(),
        })
    return sorted(corrections, key=lambda c: (c["period"], c["at_seconds"]))

def apply_timeline_corrections(video_timestamp, match_clock_seconds, period, corrections):
    corrected = float(video_timestamp)
    try:
        period = int(period)
        match_clock_seconds = int(match_clock_seconds)
    except Exception:
        return corrected
    for correction in corrections or []:
        if correction["period"] == period and match_clock_seconds >= correction["at_seconds"]:
            corrected += float(correction["amount_seconds"])
    return corrected

def describe_timeline_correction(correction):
    amount = float(correction.get("amount_seconds", 0) or 0)
    direction = "add" if amount > 0 else "subtract"
    return (
        f"P{correction.get('period')} from {format_clock_seconds(correction.get('at_seconds'))}: "
        f"{direction} {format_clock_seconds(abs(amount))}"
    )

def _row_match_seconds(row, period=None):
    minute = safe_clock_int(row.get("minute"))
    second = safe_clock_int(row.get("second"))
    if minute is None or second is None:
        return None
    if period is None:
        period = _row_period_int(row)
    return _clock_seconds_for_period(minute, second, period or 0)

def _row_period_int(row):
    period = safe_clock_int(row.get("resolved_period"))
    if period is not None:
        return period
    return PERIOD_MAP.get(row.get("period"))

_SHOOTOUT_KICK_TYPES = {"SavedShot", "MissedShot", "MissedShots", "Goal", "ShotOnPost", "AttemptSaved", "Attempt"}


def find_penalty_shootout_anchor_clock(df):
    """Return the match-clock second of the first real penalty kick in period 5."""
    if df is None or getattr(df, "empty", True):
        return None
    candidates = []
    fallback = []
    for order, (_, row) in enumerate(df.iterrows()):
        if _row_period_int(row) != 5:
            continue
        clock = _row_match_seconds(row, 5)
        if clock is None:
            continue
        event_type = str(row.get("type", "") or "").strip()
        if event_type.lower() == "start":
            continue
        item = (clock, order)
        fallback.append(item)
        # A kick is named as a penalty (Opta "PenaltyScored"), flagged as one
        # (WhoScored's is_penalty), or is a shot: a card or substitution logged
        # before the first kick must not become the anchor.
        flagged = str(row.get("is_penalty", "")).strip().lower() in {"true", "1", "yes"}
        if "penalty" in event_type.lower() or flagged or event_type in _SHOOTOUT_KICK_TYPES:
            candidates.append(item)
    pool = candidates or fallback
    if not pool:
        return None
    return min(pool)[0]

def resolve_period_starts_for_video(df, period_start, log=None):
    """
    Treat half5_time as the timestamp of the first penalty kick, then derive
    the underlying 120:00 period-start anchor used by the normal clock math.
    """
    resolved = dict(period_start)
    if 5 not in resolved:
        return resolved
    anchor_clock = find_penalty_shootout_anchor_clock(df)
    if anchor_clock is None:
        return resolved
    penalty_offset = max(0, anchor_clock - 120 * 60)
    original = resolved[5]
    resolved[5] = original - penalty_offset
    if log and penalty_offset:
        mins, secs = divmod(penalty_offset, 60)
        log(
            f"Penalty shootout anchored to first penalty kick "
            f"({120 + mins}:{secs:02d}); derived period-5 start is {resolved[5]:.1f}s."
        )
    return resolved

def _row_number(value, default):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return number if number == number and abs(number) != float("inf") else default


def coded_video_time(row):
    """A coded event (app/coding) knows its exact place in the video: use that, not the match clock.
    It is exact to the frame, unaffected by timeline corrections meant for a data feed's clock,
    and right for shootout codes whatever the first-kick marker says."""
    if str(row.get("source", "") or "") != "coded":
        return None
    return _row_number(row.get("video_time"), None)


def row_clip_window(row, timestamp, before, after):
    """(start, end) of an event's clip. A coded row brings its code's lead-in and lead-out
    (``before``/``after``) and, for an interval, its ``duration``; other rows use the buffers."""
    before = _row_number(row.get("before"), before)
    after = _row_number(row.get("after"), after)
    duration = max(0.0, _row_number(row.get("duration"), 0.0))
    return timestamp - before, timestamp + duration + after


def safe_clock_int(value):
    try:
        if pd.isna(value):
            return None
        text = str(value).strip()
        if not text:
            return None
        return int(float(text))
    except (TypeError, ValueError):
        return None

def monitor_file_progress(out_path, total_frames, fps, progress_queue, stop_event):
    for _ in range(20):
        if os.path.exists(out_path):
            break
        time.sleep(0.5)
    estimated_bytes = (total_frames / max(fps, 1)) * 250_000
    start_time = time.time()
    while not stop_event.is_set():
        try:
            current_bytes = os.path.getsize(out_path)
            frac = min(current_bytes / estimated_bytes, 0.99)
            current_frame = int(frac * total_frames)
            elapsed = time.time() - start_time
            progress_queue.put({
                "current": current_frame,
                "total": total_frames,
                "elapsed": elapsed,
                "phase": "assembly"
            })
        except Exception:
            pass
        time.sleep(0.5)

def merge_overlapping_windows(windows, min_gap):
    if not windows:
        return []
    merged = [list(windows[0])]
    for start, end, label, period in windows[1:]:
        prev = merged[-1]
        if start <= prev[1] + min_gap and period == prev[3]:
            prev[1] = max(prev[1], end)
            prev[2] = prev[2] + " + " + label
        else:
            merged.append([start, end, label, period])
    return [tuple(w) for w in merged]

def _effective_pitch_zone_series(df):
    """Return a Series of pitch zones relative to the away team's attacking direction.
    WhoScored's absolute y=0 is the away team's right touchline, so all events
    (both teams) must be mirrored (100 - y) to label zones from the away team's
    attacking perspective — the consistent reference frame used throughout.
    Falls back to the stored pitch_zone column if coordinate columns are absent."""
    from whoscored_scraper import _pitch_zone as _pz
    if all(c in df.columns for c in ["y", "team"]):
        y_num = pd.to_numeric(df["y"], errors="coerce")
        if "homeTeam" in df.columns:
            flip_mask = df["homeTeam"].notna() & (df["homeTeam"] != "")
        else:
            # Assume first alphabetical team is home if homeTeam column missing
            teams = df["team"].dropna().unique()
            home_t = sorted(teams)[0] if len(teams) == 2 else (teams[0] if len(teams) else None)
            if home_t:
                flip_mask = df["team"].notna() & (df["team"] == home_t)
            else:
                flip_mask = pd.Series([False] * len(df), index=df.index)
        effective_y = y_num.where(~flip_mask, 100 - y_num)
        return effective_y.apply(lambda v: _pz(v) if pd.notna(v) else "")
    if "pitch_zone" in df.columns:
        return df["pitch_zone"]
    return pd.Series([""] * len(df), index=df.index)


def ensure_computed_event_flags(df):
    """Backfill computed event flags for older CSVs that predate new columns."""
    if df is None or len(df) == 0:
        return df

    if (
        "is_switch_of_play" not in df.columns
        and all(c in df.columns for c in ["y", "endY", "is_long_ball"])
    ):
        from whoscored_scraper import _is_switch_of_play as _switch_of_play

        long_mask = df["is_long_ball"].astype(str).str.lower().isin(["true", "1", "yes"])
        start_y = pd.to_numeric(df["y"], errors="coerce")
        end_y = pd.to_numeric(df["endY"], errors="coerce")
        home_team = df["homeTeam"] if "homeTeam" in df.columns else pd.Series([""] * len(df), index=df.index)

        df["is_switch_of_play"] = [
            bool(is_long and pd.notna(sy) and pd.notna(ey) and _switch_of_play(sy, ey, ht))
            for is_long, sy, ey, ht in zip(long_mask.tolist(), start_y.tolist(), end_y.tolist(), home_team.fillna("").tolist())
        ]

    if (
        "is_diagonal_long_ball" not in df.columns
        and all(c in df.columns for c in ["x", "y", "endX", "endY", "is_long_ball"])
    ):
        from whoscored_scraper import _is_diagonal_long_ball as _diagonal_long_ball

        long_mask = df["is_long_ball"].astype(str).str.lower().isin(["true", "1", "yes"])
        start_x = pd.to_numeric(df["x"], errors="coerce")
        start_y = pd.to_numeric(df["y"], errors="coerce")
        end_x = pd.to_numeric(df["endX"], errors="coerce")
        end_y = pd.to_numeric(df["endY"], errors="coerce")

        df["is_diagonal_long_ball"] = [
            bool(is_long and pd.notna(sx) and pd.notna(sy) and pd.notna(ex) and pd.notna(ey)
                 and _diagonal_long_ball(sx, sy, ex, ey))
            for is_long, sx, sy, ex, ey in zip(
                long_mask.tolist(), start_x.tolist(), start_y.tolist(), end_x.tolist(), end_y.tolist()
            )
        ]

    if (
        "is_box_entry_pass" not in df.columns
        and all(c in df.columns for c in ["type", "x", "y", "endX", "endY"])
    ):
        from whoscored_scraper import _is_box_entry_pass as _box_entry_pass
        is_pass = df["type"] == "Pass"
        x = pd.to_numeric(df["x"], errors="coerce")
        y = pd.to_numeric(df["y"], errors="coerce")
        end_x = pd.to_numeric(df["endX"], errors="coerce")
        end_y = pd.to_numeric(df["endY"], errors="coerce")
        is_corner  = df["is_corner"].astype(str).str.lower().isin(["true", "1", "yes"]) if "is_corner" in df.columns else pd.Series([False] * len(df), index=df.index)
        is_freekick = df["is_freekick"].astype(str).str.lower().isin(["true", "1", "yes"]) if "is_freekick" in df.columns else pd.Series([False] * len(df), index=df.index)
        df["is_box_entry_pass"] = [
            bool(ip and pd.notna(sx) and pd.notna(sy) and pd.notna(ex) and pd.notna(ey)
                 and _box_entry_pass(sx, sy, ex, ey, ic, ifk))
            for ip, sx, sy, ex, ey, ic, ifk in zip(
                is_pass.tolist(), x.tolist(), y.tolist(), end_x.tolist(), end_y.tolist(),
                is_corner.tolist(), is_freekick.tolist()
            )
        ]

    if (
        "is_deep_completion" not in df.columns
        and all(c in df.columns for c in ["type", "endX", "endY", "outcomeType"])
    ):
        from whoscored_scraper import _is_deep_completion as _deep_completion
        is_pass  = df["type"] == "Pass"
        end_x    = pd.to_numeric(df["endX"], errors="coerce")
        end_y    = pd.to_numeric(df["endY"], errors="coerce")
        is_cross   = df["is_cross"].astype(str).str.lower().isin(["true", "1", "yes"]) if "is_cross" in df.columns else pd.Series([False] * len(df), index=df.index)
        is_corner  = df["is_corner"].astype(str).str.lower().isin(["true", "1", "yes"]) if "is_corner" in df.columns else pd.Series([False] * len(df), index=df.index)
        is_freekick = df["is_freekick"].astype(str).str.lower().isin(["true", "1", "yes"]) if "is_freekick" in df.columns else pd.Series([False] * len(df), index=df.index)
        outcome  = df["outcomeType"].fillna("")
        df["is_deep_completion"] = [
            bool(ip and pd.notna(ex) and pd.notna(ey)
                 and _deep_completion(ex, ey, ic, ico, ifk, oc))
            for ip, ex, ey, ic, ico, ifk, oc in zip(
                is_pass.tolist(), end_x.tolist(), end_y.tolist(), is_cross.tolist(),
                is_corner.tolist(), is_freekick.tolist(), outcome.tolist()
            )
        ]

    if (
        "is_box_entry_carry" not in df.columns
        and all(c in df.columns for c in ["type", "x", "y", "endX", "endY"])
    ):
        from whoscored_scraper import _is_box_entry_carry as _box_entry_carry
        is_carry = df["type"] == "Carry"
        x     = pd.to_numeric(df["x"], errors="coerce")
        y     = pd.to_numeric(df["y"], errors="coerce")
        end_x = pd.to_numeric(df["endX"], errors="coerce")
        end_y = pd.to_numeric(df["endY"], errors="coerce")
        df["is_box_entry_carry"] = [
            bool(ic and pd.notna(sx) and pd.notna(sy) and pd.notna(ex) and pd.notna(ey)
                 and _box_entry_carry(sx, sy, ex, ey))
            for ic, sx, sy, ex, ey in zip(
                is_carry.tolist(), x.tolist(), y.tolist(), end_x.tolist(), end_y.tolist()
            )
        ]

    if (
        "is_final_third_entry_pass" not in df.columns
        and all(c in df.columns for c in ["type", "x", "endX"])
    ):
        from whoscored_scraper import _is_final_third_entry_pass as _ft_entry_pass
        is_pass  = df["type"] == "Pass"
        x        = pd.to_numeric(df["x"], errors="coerce")
        end_x    = pd.to_numeric(df["endX"], errors="coerce")
        is_corner  = df["is_corner"].astype(str).str.lower().isin(["true", "1", "yes"]) if "is_corner" in df.columns else pd.Series([False] * len(df), index=df.index)
        is_freekick = df["is_freekick"].astype(str).str.lower().isin(["true", "1", "yes"]) if "is_freekick" in df.columns else pd.Series([False] * len(df), index=df.index)
        df["is_final_third_entry_pass"] = [
            bool(ip and pd.notna(sx) and pd.notna(ex)
                 and _ft_entry_pass(sx, ex, ic, ifk))
            for ip, sx, ex, ic, ifk in zip(
                is_pass.tolist(), x.tolist(), end_x.tolist(),
                is_corner.tolist(), is_freekick.tolist()
            )
        ]

    if (
        "is_final_third_entry_carry" not in df.columns
        and all(c in df.columns for c in ["type", "x", "endX"])
    ):
        from whoscored_scraper import _is_final_third_entry_carry as _ft_entry_carry
        is_carry = df["type"] == "Carry"
        x        = pd.to_numeric(df["x"], errors="coerce")
        end_x    = pd.to_numeric(df["endX"], errors="coerce")
        df["is_final_third_entry_carry"] = [
            bool(ic and pd.notna(sx) and pd.notna(ex)
                 and _ft_entry_carry(sx, ex))
            for ic, sx, ex in zip(
                is_carry.tolist(), x.tolist(), end_x.tolist()
            )
        ]

    # ── Backfill new qualifier columns (scraper-level) that older CSVs lack ────
    # These columns are set during scrape from WhoScored qualifier data.
    # For older CSVs that were scraped before these columns existed, we default
    # them to False so filters don't silently pass through all events.
    _NEW_QUALIFIER_COLS = [
        "is_throw_in", "is_goal_kick", "is_keeper_throw", "is_gk_hoof",
        "is_gk_kick_from_hands", "is_pull_back", "is_lay_off", "is_flick_on",
        "is_launch", "is_assist", "is_attacking_pass",
        "is_scramble", "is_corner_situation", "is_throw_in_sp",
        "is_shot_strong", "is_shot_weak", "is_individual_play",
        "is_follows_dribble", "is_1on1", "is_deflected", "is_hit_woodwork",
        "is_back_heel", "is_1on1_chip", "is_def_block",
        "is_last_line", "is_forced_out", "is_blocked_cross",
        "is_error_led_to_shot", "is_error_led_to_goal",
    ]
    for col in _NEW_QUALIFIER_COLS:
        if col not in df.columns:
            df[col] = False
    # Also clean NaN values for all is_* columns (carry events may introduce them)
    _BOOL_MAP = {"TRUE": True, "FALSE": False, "1": True, "1.0": True, "0": False, "0.0": False, "YES": True, "NO": False}
    for col in df.columns:
        if col.startswith("is_"):
            if df[col].dtype == object or df[col].isna().any():
                result = df[col].astype(str).str.strip().str.upper().map(_BOOL_MAP)
                df[col] = result.where(result.notna(), other=False).astype(bool)

    return df


PROGRESSIVE_PASS_MIN_START_X = 100.0 / 3.0  # Opta: attacking two-thirds of the pitch
PROGRESSIVE_PASS_MIN_CLOSER_RATIO = 0.25    # Opta: at least 25% closer to opponent's goal
PROGRESSIVE_CARRY_MIN_UPFIELD_M = 5.0       # Opta: more than 5 metres upfield
_PASS_SET_PIECE_FLAGS = ("is_corner", "is_freekick", "is_throw_in", "is_goal_kick")


def _bool_flag_series(df, col):
    if col not in df.columns:
        return pd.Series(False, index=df.index, dtype=bool)
    series = df[col]
    if pd.api.types.is_bool_dtype(series):
        return series.fillna(False)
    return series.astype(str).str.strip().str.lower().isin({"true", "1", "1.0", "yes"})


def progressive_action_mask(df):
    """Return a boolean Series marking Opta-defined Progressive Passes and Progressive Carries.

    Opta Analyst definitions:
    - Progressive Pass: completed open-play pass in the attacking two-thirds
      (x >= 100/3) that moves the ball at least 25% closer to the opponent's goal.
    - Progressive Carry: completed ball carry moving the ball more than 5 metres
      upfield ((endX - x) * 1.05 > 5.0).

    When coordinates are absent (legacy or minimal synthetic tables), falls back
    to positive numeric prog_pass / prog_carry values.
    """
    if df is None or len(df) == 0:
        return pd.Series(False, index=df.index if df is not None else None, dtype=bool)

    type_series = df["type"].astype(str) if "type" in df.columns else pd.Series("", index=df.index)
    if "outcomeType" in df.columns:
        outcome_ok = df["outcomeType"].astype(str).str.strip() == "Successful"
    else:
        outcome_ok = pd.Series(True, index=df.index, dtype=bool)

    x = pd.to_numeric(df["x"], errors="coerce") if "x" in df.columns else pd.Series(np.nan, index=df.index)
    y = pd.to_numeric(df["y"], errors="coerce") if "y" in df.columns else pd.Series(np.nan, index=df.index)
    end_x = pd.to_numeric(df["endX"], errors="coerce") if "endX" in df.columns else pd.Series(np.nan, index=df.index)
    end_y = pd.to_numeric(df["endY"], errors="coerce") if "endY" in df.columns else pd.Series(np.nan, index=df.index)

    has_pass_coords = x.notna() & y.notna() & end_x.notna() & end_y.notna()
    has_carry_coords = x.notna() & end_x.notna()

    not_set_piece = pd.Series(True, index=df.index, dtype=bool)
    for sp_col in _PASS_SET_PIECE_FLAGS:
        not_set_piece &= ~_bool_flag_series(df, sp_col)

    start_dist = np.sqrt((105.0 - x * 1.05) ** 2 + (34.0 - y * 0.68) ** 2)
    end_dist = np.sqrt((105.0 - end_x * 1.05) ** 2 + (34.0 - end_y * 0.68) ** 2)
    pass_geom = (
        (type_series == "Pass")
        & has_pass_coords
        & outcome_ok
        & not_set_piece
        & (x >= PROGRESSIVE_PASS_MIN_START_X)
        & (start_dist > 0)
        & ((start_dist - end_dist) >= PROGRESSIVE_PASS_MIN_CLOSER_RATIO * start_dist)
    )
    if "prog_pass" in df.columns:
        pass_fallback = (
            (type_series == "Pass")
            & (~has_pass_coords)
            & pd.to_numeric(df["prog_pass"], errors="coerce").fillna(0).gt(0)
        )
    else:
        pass_fallback = pd.Series(False, index=df.index, dtype=bool)

    carry_geom = (
        (type_series == "Carry")
        & has_carry_coords
        & outcome_ok
        & (((end_x - x) * 1.05) > PROGRESSIVE_CARRY_MIN_UPFIELD_M)
    )
    if "prog_carry" in df.columns:
        carry_fallback = (
            (type_series == "Carry")
            & (~has_carry_coords)
            & pd.to_numeric(df["prog_carry"], errors="coerce").fillna(0).gt(0)
        )
    else:
        carry_fallback = pd.Series(False, index=df.index, dtype=bool)

    return (pass_geom | pass_fallback | carry_geom | carry_fallback).fillna(False).astype(bool)


def forward_action_mask(df):
    """Return a boolean Series marking Forward Passes and Forward Carries (endX > x)."""
    if df is None or len(df) == 0:
        return pd.Series(False, index=df.index if df is not None else None, dtype=bool)

    type_series = df["type"].astype(str) if "type" in df.columns else pd.Series("", index=df.index)
    is_move = type_series.isin({"Pass", "Carry"})
    x = pd.to_numeric(df["x"], errors="coerce") if "x" in df.columns else pd.Series(np.nan, index=df.index)
    end_x = pd.to_numeric(df["endX"], errors="coerce") if "endX" in df.columns else pd.Series(np.nan, index=df.index)
    has_x = x.notna() & end_x.notna()
    return (is_move & has_x & (end_x > x)).fillna(False).astype(bool)


def apply_filters(df, config, log=None):
    df = ensure_computed_event_flags(df)
    original = len(df)

    if config.get("filter_types"):
        selected = config["filter_types"]
        if selected:
            before = len(df)
            available = df["type"].unique().tolist() if "type" in df.columns else []
            df = df[df["type"].isin(selected)]
            if log and len(df) == 0 and before > 0:
                log(f"  [WARN] filter_types={selected} matched 0/{before} events. Available types: {available[:15]}")

    # Dedicated OR logic: all shots + key passes only (used by Attacking Chaos preset)
    if config.get("shots_and_key_passes_only") and "type" in df.columns and "is_key_pass" in df.columns:
        _shot_type_set = {"SavedShot", "MissedShot", "MissedShots", "Goal", "ShotOnPost", "BlockedShot", "AttemptSaved", "Attempt"}
        _shot_mask = df["type"].isin(_shot_type_set)
        _kp_mask   = (df["type"] == "Pass") & df["is_key_pass"].astype(str).str.lower().isin(["true", "1", "yes"])
        df = df[_shot_mask | _kp_mask]

    qualifier_logic = str(config.get("qualifier_logic", "any") or "any").strip().lower()
    if qualifier_logic not in {"any", "all"}:
        qualifier_logic = "any"

    scoped_qualifiers = SCOPED_QUALIFIERS
    scoped_flag_names = {flag for flag, _col, _label, _scope in scoped_qualifiers}
    unscoped_qualifiers = [
        ("crosses_only",             "is_cross",                "Crosses"),
        ("long_balls_only",          "is_long_ball",            "Long balls"),
        ("switches_only",            "is_switch_of_play",       "Switches of play"),
        ("diagonals_only",           "is_diagonal_long_ball",   "Diagonals"),
        ("through_balls_only",       "is_through_ball",         "Through balls"),
        ("corners_only",             "is_corner",               "Corners"),
        ("freekicks_only",           "is_freekick",             "Freekicks"),
        ("headers_only",             "is_header",               "Headers"),
        ("big_chances_only",         "is_big_chance_shot",      "Big chances"),
        ("headed_shots_only",        "is_header",               "Headed shots"),
        ("big_chances_created_only", "is_big_chance",           "Big chances created"),
        ("own_goals_only",           "is_own_goal",             "Own goal"),
        ("gk_saves_only",            "is_gk_save",              "GK save"),
        ("penalties_only",           "is_penalty",              "Penalties"),
        ("volleys_only",             "is_volley",               "Volleys"),
        ("chipped_only",             "is_chipped",              "Chipped shots"),
        ("direct_from_corner_only",  "is_direct_from_corner",   "Direct from corner"),
        ("left_foot_only",           "is_left_foot",            "Left foot"),
        ("right_foot_only",          "is_right_foot",           "Right foot"),
        ("fast_break_only",          "is_fast_break",           "Fast break"),
        ("touch_in_box_only",        "is_touch_in_box",         "Touch in box"),
        ("assist_throughball_only",  "is_assist_throughball",   "Assist (through ball)"),
        ("assist_cross_only",        "is_assist_cross",         "Assist (cross)"),
        ("assist_corner_only",       "is_assist_corner",        "Assist (corner)"),
        ("assist_freekick_only",     "is_assist_freekick",      "Assist (free kick)"),
        ("intentional_assists_only", "is_intentional_assist",   "Intentional assists"),
        ("yellow_cards_only",        "is_yellow_card",          "Yellow card"),
        ("red_cards_only",           "is_red_card",             "Red card"),
        ("second_yellow_only",       "is_second_yellow",        "Second yellow"),
        ("nutmegs_only",             "is_nutmeg",               "Nutmeg"),
        ("success_in_box_only",      "is_success_in_box",       "Success in box"),
        ("box_entry_pass_only",          "is_box_entry_pass",          "Box entry (pass)"),
        ("deep_completion_only",         "is_deep_completion",         "Deep completion"),
        ("box_entry_carry_only",         "is_box_entry_carry",         "Box entry (carry)"),
        ("final_third_entry_pass_only",  "is_final_third_entry_pass",  "Final third entry (pass)"),
        ("final_third_entry_carry_only", "is_final_third_entry_carry", "Final third entry (carry)"),
        ("throw_ins_only",               "is_throw_in",               "Throw ins"),
        ("goal_kicks_only",              "is_goal_kick",              "Goal kicks"),
        ("keeper_throws_only",           "is_keeper_throw",           "Keeper throws"),
        ("gk_hoofs_only",                "is_gk_hoof",                "GK hoofs"),
        ("pull_backs_only",              "is_pull_back",              "Pull backs"),
        ("lay_offs_only",                "is_lay_off",                "Lay offs"),
        ("flick_ons_only",               "is_flick_on",               "Flick ons"),
        ("launches_only",                "is_launch",                 "Launches"),
        ("assists_only",                 "is_assist",                 "Assists"),
        ("attacking_passes_only",        "is_attacking_pass",         "Attacking passes"),
        ("scrambles_only",               "is_scramble",               "Scrambles"),
        ("corner_situations_only",       "is_corner_situation",       "Corner situations"),
        ("shot_strong_only",             "is_shot_strong",            "Strong shots"),
        ("shot_weak_only",               "is_shot_weak",              "Weak shots"),
        ("individual_play_only",         "is_individual_play",        "Individual play"),
        ("follows_dribble_only",         "is_follows_dribble",        "Follows dribble"),
        ("one_on_one_only",              "is_1on1",                   "One on one"),
        ("deflected_only",               "is_deflected",              "Deflected"),
        ("woodwork_only",                "is_hit_woodwork",           "Woodwork"),
        ("back_heel_only",               "is_back_heel",              "Back heel"),
        ("last_line_only",               "is_last_line",              "Last line"),
        ("forced_out_only",              "is_forced_out",             "Forced out"),
        ("blocked_cross_only",           "is_blocked_cross",          "Blocked cross"),
        ("errors_to_shot_only",          "is_error_led_to_shot",      "Error → shot"),
        ("errors_to_goal_only",          "is_error_led_to_goal",      "Error → goal"),
        ("disallowed_goals_only",        "is_goal_disallowed",        "Disallowed goals"),
    ]

    # Collect every active qualifier rule into one unified list so ALL qualifiers
    # (scoped, movement, and unscoped) obey qualifier_logic ("any" vs "all").
    active_rules = []
    if config.get("progressive_only"):
        if any(c in df.columns for c in ("prog_pass", "prog_carry", "x", "endX")):
            active_rules.append(("Progressive actions", progressive_action_mask(df), {"Pass", "Carry"}))
    if config.get("forward_only"):
        if {"x", "endX"} <= set(df.columns):
            active_rules.append(("Forward actions", forward_action_mask(df), {"Pass", "Carry"}))

    for flag, col, label, scope_types in scoped_qualifiers:
        if not config.get(flag) or (flag == "key_passes_only" and config.get("shots_and_key_passes_only")):
            continue
        if col in df.columns:
            active_rules.append((label, df[col].fillna(False).astype(bool), set(scope_types)))
        elif log:
            log(f"  [WARN] Qualifier '{label}' is active but column '{col}' not found in data — filter skipped")

    for flag, col, label in unscoped_qualifiers:
        if flag in scoped_flag_names or not config.get(flag):
            continue
        if col in df.columns:
            active_rules.append((label, df[col].fillna(False).astype(bool), None))
        elif log:
            log(f"  [WARN] Qualifier '{label}' is active but column '{col}' not found in data — filter skipped")

    if active_rules:
        before_q = len(df)
        has_type = "type" in df.columns
        type_series = df["type"].astype(str) if has_type else pd.Series("", index=df.index)
        selected_types = set(config.get("filter_types") or [])
        combined_mask = pd.Series(qualifier_logic == "all", index=df.index, dtype=bool)
        active_scope_types = set()
        has_unscoped = False

        for _label, rule_mask, scope_types in active_rules:
            if scope_types is None or not has_type:
                has_unscoped = True
                if qualifier_logic == "any":
                    combined_mask |= rule_mask
                else:
                    combined_mask &= rule_mask
            else:
                active_scope_types.update(scope_types)
                scope_mask = type_series.isin(scope_types)
                if qualifier_logic == "any":
                    combined_mask |= scope_mask & rule_mask
                else:
                    combined_mask &= ~scope_mask | rule_mask

        if has_type and not has_unscoped and active_scope_types:
            if selected_types:
                # In mixed selections, scoped qualifiers only narrow their own
                # action family (e.g. Key passes should not remove Tackles).
                combined_mask |= ~type_series.isin(active_scope_types)
            else:
                combined_mask &= type_series.isin(active_scope_types)

        if log and combined_mask.sum() == 0 and before_q > 0:
            labels = [label for label, _mask, _scope in active_rules]
            log(f"  [WARN] Qualifiers matched 0/{before_q} events: {', '.join(labels)}")
        df = df[combined_mask]

    want_successful = bool(config.get("successful_only"))
    want_unsuccessful = bool(config.get("unsuccessful_only"))
    if (want_successful or want_unsuccessful) and "outcomeType" in df.columns:
        before = len(df)
        allowed_outcomes = set()
        if want_successful:
            allowed_outcomes.add("Successful")
        if want_unsuccessful:
            allowed_outcomes.add("Unsuccessful")
        df = df[df["outcomeType"].isin(allowed_outcomes)]
        if log and len(df) == 0 and before > 0:
            label = " / ".join(sorted(allowed_outcomes))
            log(f"  [WARN] Qualifier '{label}' matched 0 events")


    if config.get("xt_min") is not None and "xT" in df.columns:
        xt_min = config["xt_min"]
        if xt_min > 0:
            xt_values = pd.to_numeric(df["xT"], errors="coerce").fillna(0)
            selected_types = set(config.get("filter_types") or [])
            if selected_types and "type" in df.columns:
                type_series = df["type"].astype(str)
                xt_type_mask = type_series.isin({"Pass", "Carry"})
                df = df[(xt_values >= xt_min) | ~xt_type_mask]
            else:
                df = df[xt_values >= xt_min]

    minute_min = config.get("minute_min")
    minute_max = config.get("minute_max")
    if minute_min is not None and minute_max is not None and minute_min > minute_max:
        minute_min, minute_max = minute_max, minute_min
        if log:
            log(f"  [WARN] Reversed minute range ({config.get('minute_min')}–{config.get('minute_max')}) swapped to {minute_min}–{minute_max}")
    if minute_min is not None and "minute" in df.columns:
        df = df[pd.to_numeric(df["minute"], errors="coerce").fillna(0) >= minute_min]
    if minute_max is not None and "minute" in df.columns:
        df = df[pd.to_numeric(df["minute"], errors="coerce").fillna(0) <= minute_max]

    if config.get("top_n") and "xT" in df.columns:
        n = config["top_n"]
        df = df.copy()
        df["_xt_num"] = pd.to_numeric(df["xT"], errors="coerce").fillna(0)
        selected_types = set(config.get("filter_types") or [])
        if selected_types and "type" in df.columns:
            xt_type_mask = df["type"].astype(str).isin({"Pass", "Carry"})
            top_xt = df[xt_type_mask].nlargest(n, "_xt_num")
            df = pd.concat([top_xt, df[~xt_type_mask]], ignore_index=False)
        else:
            df = df.nlargest(n, "_xt_num")
        df = df.drop(columns=["_xt_num"])

    if config.get("pitch_zone_filter"):
        zone_series = _effective_pitch_zone_series(df)
        zone_filter = config["pitch_zone_filter"]
        combined_pitch_zones = {
            "Entire Left Side": ["Left Wing", "Left Half Space"],
            "Entire Right Side": ["Right Wing", "Right Half Space"],
        }
        if zone_filter in combined_pitch_zones:
            df = df[zone_series.isin(combined_pitch_zones[zone_filter])]
        else:
            df = df[zone_series == zone_filter]

    if config.get("depth_zone_filter") and "depth_zone" in df.columns:
        df = df[df["depth_zone"] == config["depth_zone_filter"]]

    return df, original - len(df)


# =============================================================================
# MAIN CLIP-MAKER ENGINE
# =============================================================================

def run_clip_maker(config, log_queue, progress_queue, cancel_event=None):
    def log(msg):
        log_queue.put({"type": "log", "msg": msg})
    def prog(current, total, elapsed, phase=None):
        update = {"current": current, "total": total, "elapsed": elapsed}
        if phase:
            update["phase"] = phase
        progress_queue.put(update)
    def cancelled():
        return bool(cancel_event is not None and cancel_event.is_set())
    class ClipMakerCancelled(Exception):
        pass
    def raise_if_cancelled():
        if cancelled():
            raise ClipMakerCancelled("Run stopped by user.")

    effects_folder: list[str] = []  # the job's working folder for caption and card text, made when needed
    try:
        raise_if_cancelled()
        df = read_csv_safe(config["data_file"])
        for col in ["minute", "second", "type"]:
            if col not in df.columns:
                raise ValueError(f"CSV missing column: '{col}'")

        split_video = config.get("split_video", False)
        half_filter = config.get("half_filter", "Both halves")

        period_start = {}
        if str(config.get("half1_time", "")).strip():
            period_start[1] = to_seconds(config["half1_time"])
        if str(config.get("half2_time", "")).strip():
            period_start[2] = to_seconds(config["half2_time"])
        if config["half3_time"].strip():
            period_start[3] = to_seconds(config["half3_time"])
        if config["half4_time"].strip():
            period_start[4] = to_seconds(config["half4_time"])
        if config.get("half5_time", "").strip():
            period_start[5] = to_seconds(config["half5_time"])

        period_offset = {1: (0, 0), 2: (45, 0), 3: (90, 0), 4: (105, 0), 5: (120, 0)}

        fallback = config["fallback_row"]
        period_col = config["period_column"] or None
        df = assign_periods(df, period_col, fallback)
        anchor_frame = df
        if config.get("_timeline_data_file", config["data_file"]) != config["data_file"]:
            anchor_frame = assign_periods(read_csv_safe(config["_timeline_data_file"]), period_col, fallback)
        period_start = resolve_period_starts_for_video(anchor_frame, period_start, log=log)

        if half_filter == "1st half only":
            df = df[df["resolved_period"] == 1]
            log("Filtering to 1st half only.")
        elif half_filter == "2nd half only":
            df = df[df["resolved_period"] == 2]
            log("Filtering to 2nd half only.")

        # Log active filters for debugging
        active_filters = []
        if config.get("filter_types"):
            active_filters.append(f"types={config['filter_types']}")
        for flag in ["key_passes_only", "crosses_only", "through_balls_only",
                      "corners_only", "freekicks_only", "headers_only",
                      "big_chances_only", "headed_shots_only", "long_balls_only", "own_goals_only",
                      "successful_only", "unsuccessful_only", "progressive_only", "forward_only",
                      "penalties_only", "volleys_only", "chipped_only",
                      "direct_from_corner_only", "left_foot_only", "right_foot_only",
                      "fast_break_only", "touch_in_box_only",
                      "assist_throughball_only", "assist_cross_only",
                      "assist_corner_only", "assist_freekick_only",
                      "intentional_assists_only", "yellow_cards_only",
                      "red_cards_only", "second_yellow_only",
                       "nutmegs_only", "success_in_box_only",
                       "throw_ins_only", "open_play_shots_only", "set_piece_shots_only",
                       "from_corner_shots_only", "direct_freekick_shots_only", "first_time_shots_only",
                       "assisted_shots_only", "saved_off_line_only", "diving_saves_only", "hand_saves_only",
                       "feet_saves_only", "parried_saves_only", "caught_saves_only", "attacking_duels_only",
                       "defending_duels_only"]:
            if config.get(flag):
                active_filters.append(flag)
        if active_filters:
            log(f"Active filters: {', '.join(active_filters)}")

        df, filtered_count = apply_filters(df, config, log=log)
        if filtered_count > 0:
            log(f"Filters removed {filtered_count} events.")

        timeline_corrections = normalise_timeline_corrections(config)
        if timeline_corrections:
            log("Timeline corrections active:")
            for correction in timeline_corrections:
                note = f" ({correction['note']})" if correction.get("note") else ""
                log(f"  - {describe_timeline_correction(correction)}{note}")

        df = df.copy()
        df["_clip_order"] = range(len(df))
        timestamps = []
        for _, row in df.iterrows():
            minute = safe_clock_int(row.get("minute"))
            second = safe_clock_int(row.get("second"))
            period = safe_clock_int(row.get("resolved_period"))
            if minute is None or second is None or period is None:
                event_type = str(row.get("type", "")).strip() or "event"
                player = str(row.get("playerName", "")).strip()
                player = "" if player.lower() == "nan" else player
                suffix = f" for {player}" if player else ""
                log(f"  WARNING: Skipping {event_type}{suffix} with missing match clock.")
                timestamps.append(None)
                continue
            coded = coded_video_time(row)
            if coded is not None:
                timestamps.append(coded)
                continue
            try:
                ts = match_clock_to_video_time(
                    minute, second, period, period_start, period_offset
                )
                match_seconds = _clock_seconds_for_period(minute, second, period)
                ts = apply_timeline_corrections(ts, match_seconds, period, timeline_corrections)
                timestamps.append(ts)
            except (TypeError, ValueError) as e:
                log(f"  WARNING: {e}")
                timestamps.append(None)

        df["video_timestamp"] = timestamps
        df["_match_minute"] = pd.to_numeric(df["minute"], errors="coerce")
        df["_match_second"] = pd.to_numeric(df["second"], errors="coerce")
        df = (
            df.dropna(subset=["video_timestamp"])
            .sort_values(
                ["resolved_period", "_match_minute", "_match_second", "_clip_order"],
                kind="mergesort",
            )
            .drop(columns=["_match_minute", "_match_second", "_clip_order"], errors="ignore")
        )

        raw_windows = []
        for _, row in df.iterrows():
            ts = row["video_timestamp"]
            minute = safe_clock_int(row.get("minute"))
            second = safe_clock_int(row.get("second"))
            period = safe_clock_int(row.get("resolved_period"))
            if minute is None or second is None or period is None:
                continue
            player = str(row.get("playerName", "")).strip()
            player = "" if player.lower() == "nan" else player
            prefix = f"{player} - " if player else ""
            label = f"{prefix}{row['type']} @ {minute}:{second:02d} (P{period})"
            start, end = row_clip_window(row, ts, config["before_buffer"], config["after_buffer"])
            raw_windows.append((start, end, label, period))

        windows = merge_overlapping_windows(raw_windows, config["min_gap"])
        clip_numbers = list(range(1, len(windows) + 1))
        edited_windows = config.get("clip_windows") or []
        window_videos: list[str] = []  # per window, when a reel takes clips from several matches' videos
        window_effects: list[dict] = []  # per window: caption, speed, freeze_at, freeze_hold
        if edited_windows:
            # A chosen set keeps each clip's timeline number for its file name.
            clip_numbers = [int(window.get("number") or index) for index, window in enumerate(edited_windows, 1)]
            windows = [
                (
                    float(window["start"]),
                    float(window["end"]),
                    str(window.get("label") or "Edited clip"),
                    int(window.get("period") or 1),
                )
                for window in edited_windows
            ]
            window_videos = [str(window.get("video") or "").strip() for window in edited_windows]
            # Slow motion, a freeze frame and a caption, per clip (reel_effects; checked by the API).
            window_effects = [{key: window[key] for key in ("caption", "speed", "freeze_at", "freeze_hold") if key in window}
                              for window in edited_windows]
            log(f"Using {len(windows)} edited preview windows for export.")
        log(f"Found {len(df)} events -> {len(windows)} clips after merging.\n")

        if config["dry_run"]:
            for i, (s, e, lbl, p) in enumerate(windows, 1):
                log(f"  Clip {i:02d}: {s:.1f}s - {e:.1f}s  ({e-s:.0f}s)  |  {lbl}")
            log("\n[OK] DRY RUN complete.")
            log_queue.put({"type": "done"})
            return

        def get_ffmpeg_binary():
            return _video_encoder.find_ffmpeg()

        def get_video_duration(path, ffmpeg_bin):
            import subprocess, re
            r = subprocess.run(
                [ffmpeg_bin, "-i", path],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                stdin=subprocess.DEVNULL,
                timeout=60,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            output = (r.stdout or "") + (r.stderr or "")
            m = re.search(r"Duration:\s*(\d+):(\d+):([\d.]+)", output)
            if not m:
                raise ValueError(f"Could not determine duration of {path}")
            return int(m.group(1))*3600 + int(m.group(2))*60 + float(m.group(3))

        video_crf = str(config.get("video_crf", 20))
        encoder_preset = str(config.get("encoder_preset", "veryfast") or "veryfast")
        audio_bitrate = str(config.get("audio_bitrate", "128k") or "128k")
        import video_encoder as _video_encoder
        import reel_effects as _reel_effects
        encoder_state = {"name": _video_encoder.SOFTWARE}
        output_ext = str(config.get("output_format", ".mp4") or ".mp4").strip().lower()
        if not output_ext.startswith("."):
            output_ext = f".{output_ext}"
        if output_ext not in {".mp4", ".mov", ".mkv", ".gif"}:
            output_ext = ".mp4"
        # A GIF is made from a finished MP4 (gif_export), cut first into the job's working folder.
        import gif_export as _gif_export
        gif_options = (_gif_export.clean_gif_options(config.get("gif")) if output_ext == ".gif" else None)
        cut_ext = ".mp4" if gif_options else output_ext

        def run_ffmpeg_cancellable(cmd, error_label, cwd=None):
            import subprocess, tempfile
            with tempfile.TemporaryFile(mode="w+t", encoding="utf-8", errors="replace") as stderr_file:
                proc = subprocess.Popen(
                    cmd,
                    cwd=cwd,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=stderr_file,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                while proc.poll() is None:
                    if cancelled():
                        try:
                            proc.terminate()
                            proc.wait(timeout=2)
                        except Exception:
                            try:
                                proc.kill()
                            except Exception:
                                pass
                        raise ClipMakerCancelled("Run stopped by user.")
                    time.sleep(0.2)
                stderr_file.seek(0)
                stderr = stderr_file.read()
            if proc.returncode != 0:
                raise ValueError(f"{error_label}: {stderr[-500:]}")

        # Cover boxes of the match each video belongs to (cover_boxes), by video path.
        covers = {os.path.normcase(os.path.abspath(str(path))): boxes
                  for path, boxes in (config.get("cover_by_video") or {}).items()}

        def cover_for(src_path):
            return covers.get(os.path.normcase(os.path.abspath(str(src_path)))) or None

        def cut_clip_ffmpeg(ffmpeg_bin, src_path, start, end, out_path, encoder=None, target=None,
                            effects=None, fade=0.0, part=0):
            """`target`: the reel's picture (video_encoder.describe), so every part of one reel has one format.
            `effects` (reel_effects): slow motion, a freeze frame, a caption; `fade`: seconds to and from black;
            `part`: names the part's caption file in the job's working folder."""
            raise_if_cancelled()
            encoder = encoder or encoder_state["name"]
            # 8-bit 4:2:0, SDR, progressive, constant frame rate, 48 kHz stereo (video_encoder.cut_args)
            before_input, video_codec = _video_encoder.cut_args(encoder, ffmpeg_bin, int(video_crf), encoder_preset,
                                                                src_path, target, cover_for(src_path))
            duration = max(0.0, end - start)
            sound = _video_encoder.sound_map(ffmpeg_bin, src_path)
            effects = effects or {}
            if effects or fade > 0:
                video_codec = list(video_codec)
                picture = []
                if "-vf" in video_codec:
                    at = video_codec.index("-vf")
                    picture = [video_codec[at + 1]]
                    del video_codec[at:at + 2]
                if "-pix_fmt" in video_codec:  # the graph ends in yuv420p itself
                    at = video_codec.index("-pix_fmt")
                    del video_codec[at:at + 2]
                if "-hwaccel_output_format" in before_input:
                    before_input = ["-hwaccel", "cuda"]  # the filters need the frames on the processor
                rate = video_codec[video_codec.index("-r") + 1] if "-r" in video_codec else "0"
                picture_size = target if target and target.get("height") else _video_encoder.describe(ffmpeg_bin, src_path)
                caption_file = ""
                if effects.get("caption"):
                    caption_file = f"cap_{part:04d}.txt"
                    size = _reel_effects.caption_size(picture_size.get("height") or 1080)
                    with open(os.path.join(effects_dir(), caption_file), "w", encoding="utf-8") as handle:
                        handle.write(_reel_effects.wrap_caption(effects["caption"], picture_size.get("width") or 1920, size))
                graph, seconds = _reel_effects.part_graph(
                    picture, duration, rate, effects, start=start, caption_file=caption_file, fade=fade,
                    height=picture_size.get("height") or 1080, sound=bool(sound))
                cmd = [
                    ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
                    *before_input,
                    "-ss", str(start), "-t", str(duration),
                    "-i", os.path.abspath(src_path),  # ffmpeg runs in the working folder, for the caption file
                    "-filter_complex", graph,
                    "-map", "[v]", "-map", "[a]",
                    *video_codec,
                    "-c:a", "aac", "-b:a", audio_bitrate,
                    "-t", f"{seconds:.3f}",
                    os.path.abspath(out_path),
                ]
                try:
                    run_ffmpeg_cancellable(cmd, "FFmpeg error cutting clip", cwd=effects_dir())
                except ValueError as error:
                    if encoder != _video_encoder.SOFTWARE:
                        raise _video_encoder.HardwareEncodeError(str(error)) from error
                    raise
                return
            if sound:
                cmd = [
                    ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
                    *before_input,
                    "-ss", str(start),
                    "-i", src_path,
                    "-t", str(duration),
                    "-map", "0:v:0", *sound,
                    *video_codec,
                    # cut_args makes the sound stereo: a 5.1 track (a channel-layout block in its AAC header)
                    # played silent on a MacBook and in Windows Media Player.
                    "-c:a", "aac", "-b:a", audio_bitrate,
                    "-avoid_negative_ts", "make_zero",
                    out_path
                ]
            else:
                cmd = [
                    ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
                    *before_input,
                    "-ss", str(start),
                    "-t", str(duration),
                    "-i", src_path,
                    "-f", "lavfi",
                    "-t", str(duration),
                    "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
                    "-map", "0:v:0", "-map", "1:a:0",
                    *video_codec,
                    "-c:a", "aac", "-b:a", audio_bitrate,
                    "-shortest",
                    "-avoid_negative_ts", "make_zero",
                    out_path
                ]
            try:
                run_ffmpeg_cancellable(cmd, "FFmpeg error cutting clip")
            except ValueError as error:
                if encoder != _video_encoder.SOFTWARE:
                    raise _video_encoder.HardwareEncodeError(str(error)) from error
                raise

        def make_card(ffmpeg_bin, card, out_path, encoder, target, part):
            """A title card part: the reel's size, frame rate and encoder, so it joins the clips by stream copy."""
            raise_if_cancelled()
            width = int((target or {}).get("width") or 1920)
            height = int((target or {}).get("height") or 1080)
            rate = str((target or {}).get("play_rate") or "0")
            rate = rate if rate != "0" else "25"
            seconds = float(config.get("card_seconds") or 3.0)
            fade = float(config.get("fade_seconds") or 0.0)
            size = max(24, round(height * 0.075))
            title_file = f"card_{part:04d}_title.txt"
            with open(os.path.join(effects_dir(), title_file), "w", encoding="utf-8") as handle:
                handle.write(_reel_effects.wrap_caption(card["title"], width, size))
            subtitle_file = ""
            if card.get("subtitle"):
                subtitle_file = f"card_{part:04d}_subtitle.txt"
                with open(os.path.join(effects_dir(), subtitle_file), "w", encoding="utf-8") as handle:
                    handle.write(card["subtitle"])
            _before, video = _video_encoder.video_args(encoder, ffmpeg_bin, int(video_crf), encoder_preset)
            graph = _reel_effects.card_graph(card, seconds, width, height, fade, title_file, subtitle_file)
            cmd = [
                ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
                "-f", "lavfi", "-i", f"color=c={_reel_effects.CARD_INK}:s={width}x{height}:r={rate}:d={seconds:.3f}",
                "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
                "-filter_complex", graph,
                "-map", "[v]", "-map", "1:a",
                *video,
                *_video_encoder.constant_rate_args(ffmpeg_bin, rate),
                "-c:a", "aac", "-b:a", audio_bitrate, "-ac", "2", "-ar", "48000",
                "-t", f"{seconds:.3f}",
                os.path.abspath(out_path),
            ]
            try:
                run_ffmpeg_cancellable(cmd, "FFmpeg error making a title card", cwd=effects_dir())
            except ValueError as error:
                if encoder != _video_encoder.SOFTWARE:
                    raise _video_encoder.HardwareEncodeError(str(error)) from error
                raise

        def switch_to_software(error):
            if encoder_state["name"] != _video_encoder.SOFTWARE:
                encoder_state["name"] = _video_encoder.SOFTWARE
                log(f"  Graphics-card encoding failed ({str(error)[-160:].strip()}); "
                    "continuing with software encoding (x264).")

        def cut_and_concat_ffmpeg(ffmpeg_bin, clip_specs, out_path, progress_queue, start_time):
            import subprocess, tempfile
            tmp_dir = tempfile.mkdtemp()
            tmp_files = []
            total = len(clip_specs)
            total_steps = total + 1
            list_path = None

            try:
                from concurrent.futures import ThreadPoolExecutor
                tmp_files = [os.path.join(tmp_dir, f"part_{i:04d}.mp4") for i in range(1, total + 1)]
                encoder = encoder_state["name"]  # one encoder for every part of the reel
                # One picture size and frame rate for every part: the video most parts come from (the first
                # half and second half can be separate files recorded differently).
                sources = [spec[0] for spec in clip_specs if spec[0]]
                main = max(dict.fromkeys(sources), key=sources.count)
                target = _video_encoder.describe(ffmpeg_bin, main)
                done = [0]
                done_lock = threading.Lock()

                def cut_part(index):
                    src, start, end, extra = clip_specs[index]
                    raise_if_cancelled()
                    if extra.get("card"):
                        make_card(ffmpeg_bin, extra["card"], tmp_files[index], encoder, target, index + 1)
                    elif start is None and end is None:
                        import shutil as _shutil
                        _shutil.copy2(src, tmp_files[index])
                    else:
                        cut_clip_ffmpeg(ffmpeg_bin, src, start, end, tmp_files[index], encoder=encoder, target=target,
                                        effects=extra.get("effects"), fade=float(config.get("fade_seconds") or 0.0),
                                        part=index + 1)
                    with done_lock:
                        done[0] += 1
                        progress_queue.put({
                            "current": done[0],
                            "total": total_steps,
                            "clip_total": total,
                            "elapsed": time.time() - start_time,
                            "phase": "clips",
                        })

                with ThreadPoolExecutor(max_workers=_video_encoder.workers(encoder)) as executor:
                    futures = [executor.submit(cut_part, index) for index in range(total)]
                    try:
                        for future in futures:
                            future.result()
                    except BaseException:
                        for future in futures:
                            future.cancel()
                        raise

                list_path = os.path.join(tmp_dir, "concat.txt")
                with open(list_path, "w", encoding="utf-8") as f:
                    for p in tmp_files:
                        p_safe = p.replace(os.sep, "/").replace("'", "'\\''")  # ffmpeg's list needs a quote escaped
                        f.write(f"file '{p_safe}'\n")

                cmd = [
                    ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error", "-nostdin",
                    "-f", "concat", "-safe", "0",
                    "-i", list_path,
                    "-c", "copy",
                    out_path
                ]
                progress_queue.put({
                    "current": total,
                    "total": total_steps,
                    "clip_total": total,
                    "elapsed": time.time() - start_time,
                    "phase": "concat",
                })
                run_ffmpeg_cancellable(cmd, "FFmpeg concat error")
                progress_queue.put({
                    "current": total_steps,
                    "total": total_steps,
                    "clip_total": total,
                    "elapsed": time.time() - start_time,
                    "phase": "done",
                })
            finally:
                for p in tmp_files:
                    try: os.remove(p)
                    except: pass
                if list_path:
                    try: os.remove(list_path)
                    except Exception: pass
                try: os.rmdir(tmp_dir)
                except: pass

        log("Loading video...")
        raise_if_cancelled()
        ffmpeg_bin = get_ffmpeg_binary()
        encoder_state["name"] = _video_encoder.resolve(str(config.get("video_encoder") or "auto"), ffmpeg_bin)
        log(f"Encoding with {_video_encoder.label(encoder_state['name'])}.")
        needed_periods = {int(period) for _start, _end, _label, period in windows}
        period_video_sources = {}
        video1_path = str(config.get("video_file", "")).strip().strip("\"'")
        video1_duration = None
        video2_path_str = str(config.get("video2_file", "")).strip().strip("\"'")
        video2_duration = None

        if (not split_video) or (1 in needed_periods):
            if not video1_path:
                raise ValueError("Video file is required for the selected clips.")
            video1_duration = get_video_duration(video1_path, ffmpeg_bin)
            log(f"  Video 1 duration: {video1_duration:.2f}s")
            period_video_sources[1] = (video1_path, video1_duration)

        if split_video:
            needs_video2 = bool(needed_periods & {2, 3, 4, 5})
            if needs_video2 and not video2_path_str:
                raise ValueError("Split-video mode is enabled, but no 2nd half video file was provided.")
            if needs_video2:
                video2_duration = get_video_duration(video2_path_str, ffmpeg_bin)
                log(f"  Video 2 duration: {video2_duration:.2f}s")
                period_video_sources[2] = (video2_path_str, video2_duration)

            extra_period_labels = {
                3: "ET 1st half",
                4: "ET 2nd half",
                5: "Penalty shootout",
            }
            for period, label in extra_period_labels.items():
                if period not in needed_periods:
                    continue
                extra_path = str(config.get(f"video{period}_file", "")).strip().strip("\"'")
                if extra_path:
                    extra_duration = get_video_duration(extra_path, ffmpeg_bin)
                    period_video_sources[period] = (extra_path, extra_duration)
                    log(f"  Video {period} duration ({label}): {extra_duration:.2f}s")
                else:
                    period_video_sources[period] = (video2_path_str, video2_duration)
            log("  Split-video mode: each period uses its matching file when provided; ET/penalties fall back to the 2nd-half file.")
        else:
            video2_path_str = None
            video2_duration = None

        own_durations: dict[str, float] = {}

        def effects_dir():
            if not effects_folder:
                import tempfile
                effects_folder.append(tempfile.mkdtemp(prefix="vizorplay-reel-"))
            return effects_folder[0]

        def effects_of(number):
            return window_effects[number - 1] if number and number <= len(window_effects) else {}

        # Captions and title cards are drawn with the app's font from a working folder of the job's own.
        cards_wanted = not config["individual_clips"] and bool(config.get("intro_card") or config.get("outro_card"))
        if any(effects.get("caption") for effects in window_effects) or cards_wanted:
            text_ffmpeg = _video_encoder.find_text_ffmpeg(ffmpeg_bin)
            if not text_ffmpeg:
                raise ValueError(_video_encoder.no_text_ffmpeg_message())
            if text_ffmpeg != ffmpeg_bin:
                # Every part of the job comes from the one FFmpeg that can draw the text, with its own encoder.
                ffmpeg_bin = text_ffmpeg
                encoder_state["name"] = _video_encoder.resolve(str(config.get("video_encoder") or "auto"), ffmpeg_bin)
                log(f"Captions and title cards use the system FFmpeg; encoding with "
                    f"{_video_encoder.label(encoder_state['name'])}.")
            font = str(config.get("caption_font") or "")
            if not font or not os.path.isfile(font):
                raise ValueError("The caption font is missing, so captions and title cards cannot be made. Reinstall VizorPlay.")
            import shutil as _shutil
            _shutil.copy2(font, os.path.join(effects_dir(), _reel_effects.FONT_FILE))

        def get_src_and_duration(period, number=None):
            own = window_videos[number - 1] if number and number <= len(window_videos) else ""
            if own:
                if own not in own_durations:
                    own_durations[own] = get_video_duration(own, ffmpeg_bin)
                return own, own_durations[own]
            if split_video:
                if int(period) in period_video_sources:
                    return period_video_sources[int(period)]
                raise ValueError(f"No video source is available for period {period}.")
            return period_video_sources[1]

        out_dir = config["output_dir"]
        os.makedirs(out_dir, exist_ok=True)
        cut_dir = out_dir
        if gif_options:
            # Refuse a GIF that would run too long before any cutting starts.
            lengths = [_reel_effects.output_seconds(max(0.0, end - start), effects_of(i))
                       for i, (start, end, _label, _period) in enumerate(windows, 1)]
            if config["individual_clips"]:
                for number, seconds in enumerate(lengths, 1):
                    _gif_export.check_length(seconds, f"Clip {clip_numbers[number - 1]:02d}")
            else:
                cards = sum(1 for key in ("intro_card", "outro_card") if config.get(key))
                _gif_export.check_length(sum(lengths) + cards * float(config.get("card_seconds") or 3), "This reel")
            cut_dir = effects_dir()
            log(f"GIF: {gif_options['width']} px wide at most, {gif_options['fps']} frames a second, "
                f"{gif_options['colors']} colours, {'loops' if gif_options['loop'] else 'plays once'}; no sound.")

        def make_gifs(paths):
            """Turn the finished MP4s into GIFs in the export folder; returns the GIFs written."""
            made = []
            begun = time.time()
            for number, path in enumerate(paths, 1):
                raise_if_cancelled()
                final = os.path.join(out_dir, os.path.splitext(os.path.basename(path))[0] + ".gif")
                partial = final + ".part"
                prog(number - 1, len(paths), time.time() - begun, "gif")
                log(f"  Making GIF {number}/{len(paths)}: {os.path.basename(final)}")
                try:
                    run_ffmpeg_cancellable(_gif_export.gif_command(ffmpeg_bin, path, partial, gif_options),
                                           "FFmpeg error making a GIF")
                    os.replace(partial, final)
                finally:
                    if os.path.exists(partial):
                        os.remove(partial)
                made.append(final)
                prog(number, len(paths), time.time() - begun, "gif")
            return made

        total_clips = len(windows)
        start_time = time.time()
        if config["individual_clips"]:
            from concurrent.futures import ThreadPoolExecutor, as_completed

            # Build clip spec list first
            clip_specs_indiv = []
            for i, (start, end, label, period) in enumerate(windows, 1):
                src, src_dur = get_src_and_duration(period, i)
                s = max(0, start)
                e = min(src_dur, end)
                if e <= s:
                    log(f"  SKIPPED clip {i:02d}: outside video duration {src_dur:.1f}s")
                    continue
                actions = [pt.split(" @")[0].strip() for pt in label.split(" + ")]
                dominant = max(set(actions), key=actions.count).replace(" ", "_")
                dominant = re.sub(r'[<>:"/\\|?*]+', "_", dominant).strip(" .") or "Clip"
                filename = f"{clip_numbers[i - 1]:02d}_{dominant}{cut_ext}"
                filepath = os.path.join(cut_dir, filename)
                clip_specs_indiv.append((i, src, s, e, label, filepath, effects_of(i)))

            saved = []
            failed = []
            completed_count = [0]

            def _cut_one(spec):
                raise_if_cancelled()
                i, src, s, e, label, filepath, effects = spec
                try:
                    cut_clip_ffmpeg(ffmpeg_bin, src, s, e, filepath, effects=effects, part=i)
                except _video_encoder.HardwareEncodeError as error:
                    switch_to_software(error)
                    cut_clip_ffmpeg(ffmpeg_bin, src, s, e, filepath, encoder=_video_encoder.SOFTWARE,
                                    effects=effects, part=i)
                return spec

            total_individual = max(1, len(clip_specs_indiv))
            workers = _video_encoder.workers(encoder_state["name"])
            log(f"  Cutting {len(clip_specs_indiv)} clips ({workers} at a time)...")
            with ThreadPoolExecutor(max_workers=workers) as executor:
                futures = {executor.submit(_cut_one, spec): spec for spec in clip_specs_indiv}
                for fut in as_completed(futures):
                    if cancelled():
                        executor.shutdown(wait=False, cancel_futures=True)
                        raise ClipMakerCancelled("Run stopped by user.")
                    spec = futures[fut]
                    i, src, s, e, label, filepath, _effects = spec
                    try:
                        fut.result()
                    except ClipMakerCancelled:
                        raise
                    except Exception as ex:
                        log(f"  ERROR clip {i:02d}: {ex}")
                        failed.append(i)
                        continue

                    completed_count[0] += 1
                    log(f"  Rendered {i:02d}/{total_clips}: {os.path.basename(filepath)}")

                    saved.append(filepath)
                    prog(completed_count[0], total_individual, time.time() - start_time, "files")

            log(f"\n\u2713 {len(saved)} clips saved to: {os.path.abspath(out_dir)}/")
            if failed:
                # Never report a partial export as complete.
                numbers = ", ".join(f"{i:02d}" for i in sorted(failed))
                message = f"{len(failed)} of {len(clip_specs_indiv)} clips failed (clip {numbers}); see the log above."
                log(f"[ERR] {message}")
                progress_queue.put({"error": message})
                log_queue.put({"type": "error"})
                return
            written = make_gifs(sorted(saved)) if gif_options else sorted(saved)
            if gif_options:
                log(f"\n\u2713 {len(written)} GIFs saved to: {os.path.abspath(out_dir)}/")
        else:
            clip_specs = []
            for i, (start, end, label, period) in enumerate(windows, 1):
                src, src_dur = get_src_and_duration(period, i)
                s = max(0, start)
                e = min(src_dur, end)
                if e <= s:
                    log(f"  SKIPPED clip {i:02d}: outside video duration {src_dur:.1f}s")
                    continue
                clip_specs.append((src, s, e, {"effects": effects_of(i)}))

            if not clip_specs:
                log("\n[ERR] No matching events found â€” nothing to clip.")
                progress_queue.put({"error": "No matching events found. Try a different filter or check your CSV data."})
                return

            total_dur = sum(_reel_effects.output_seconds(e - s, extra["effects"]) for _, s, e, extra in clip_specs)
            log(f"Assembling {len(clip_specs)} clips ({total_dur:.1f}s)...")
            # Title cards go first and last: parts of their own, made at the reel's size and rate.
            if config.get("intro_card"):
                clip_specs.insert(0, (None, None, None, {"card": config["intro_card"]}))
                log("  With an opening title card.")
            if config.get("outro_card"):
                clip_specs.append((None, None, None, {"card": config["outro_card"]}))
                log("  With a closing title card.")
            output_filename = str(config.get("output_filename") or "Highlights.mp4").strip().strip("\"'")
            output_filename = output_filename.replace("\\", "/").split("/")[-1] or "Highlights.mp4"
            if not os.path.splitext(output_filename)[1]:
                output_filename = f"{output_filename}{output_ext}"
            if gif_options:
                output_filename = os.path.splitext(output_filename)[0] + cut_ext
            out_path = os.path.join(cut_dir, output_filename)

            assembly_start = time.time()
            try:
                cut_and_concat_ffmpeg(ffmpeg_bin, clip_specs, out_path, progress_queue, assembly_start)
            except _video_encoder.HardwareEncodeError as error:
                # Parts are joined by stream copy, so a reel never mixes encoders: redo all parts.
                switch_to_software(error)
                cut_and_concat_ffmpeg(ffmpeg_bin, clip_specs, out_path, progress_queue, assembly_start)
            written = make_gifs([out_path]) if gif_options else [out_path]
            log(f"\n\u2713 Saved to: {written[0]}")

        # Report exactly what this run wrote; the folder may hold older exports.
        log_queue.put({"type": "done", "files": written})

    except ClipMakerCancelled as e:
        log(f"\n[CANCELLED] {e}")
        log_queue.put({"type": "cancelled"})
    except Exception as e:
        log(f"\n[ERR] ERROR: {e}")
        log_queue.put({"type": "error"})
    finally:
        for folder in effects_folder:
            import shutil as _shutil
            _shutil.rmtree(folder, ignore_errors=True)



def read_csv_safe(path):
    # Cache by (path, modification time) so the cache busts if the file changes.
    # Always return a copy so callers cannot mutate the cached DataFrame.
    try:
        _mtime = os.path.getmtime(path)
    except OSError:
        _mtime = 0
    return _read_csv_cached(path, _mtime).copy()

def normalize_event_labels(df):
    df = df.copy()
    if {"type", "outcomeType"}.issubset(df.columns):
        foul_drawn = df["type"].astype(str).eq("Foul") & df["outcomeType"].astype(str).eq("Successful")
        df.loc[foul_drawn, "type"] = "Foul Drawn"
    return df

@__import__("functools").lru_cache(maxsize=16)
def _read_csv_cached(path, _mtime):
    try:
        df = pd.read_csv(path, encoding="utf-8")
    except UnicodeDecodeError:
        df = pd.read_csv(path, encoding="latin-1")

    df = normalize_event_labels(df)
    bool_map = {"TRUE": True, "FALSE": False, "1": True, "1.0": True, "0": False, "0.0": False, "YES": True, "NO": False}
    bool_cols = [c for c in df.columns if c.startswith("is_")]
    for col in bool_cols:
        if df[col].dtype == object:
            result = df[col].astype(str).str.strip().str.upper().map(bool_map)
            df[col] = result.where(result.notna(), other=False).astype(bool)
    for col in ("prog_pass", "prog_carry"):
        if col in df.columns and df[col].dtype == object:
            numeric = pd.to_numeric(df[col], errors="coerce")
            if numeric.notna().any():
                df[col] = numeric
            else:
                result = df[col].astype(str).str.strip().str.upper().map(bool_map)
                df[col] = result.where(result.notna(), other=False).astype(bool)
    df = ensure_computed_event_flags(df)
    return df



# =============================================================================
# C2 â€” FILTER SNAPSHOTS
# =============================================================================
from pathlib import Path as _Path

_SNAPSHOTS_DIR = _Path.home() / ".clipmaker_snapshots"


_SNAPSHOT_NAME_RE = re.compile(r"^[A-Za-z0-9 _.-]{1,120}$")


def _get_snapshots_dir():
    _SNAPSHOTS_DIR.mkdir(parents=True, exist_ok=True)
    return _SNAPSHOTS_DIR


def _snapshot_path(name):
    text = str(name or "").strip()
    if not text or text in {".", ".."} or not _SNAPSHOT_NAME_RE.fullmatch(text):
        raise ValueError("Invalid snapshot name.")
    directory = _get_snapshots_dir().resolve()
    target = (directory / f"{text}.json").resolve()
    if target.parent != directory:
        raise ValueError("Invalid snapshot name.")
    return target


def save_filter_snapshot(name, config):
    """Save a filter configuration dict to a named JSON snapshot atomically."""
    import tempfile
    snapshot_file = _snapshot_path(name)
    directory = snapshot_file.parent
    fd, tmp_name = tempfile.mkstemp(prefix=".snap-", suffix=".tmp", dir=str(directory))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(config, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, snapshot_file)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def load_filter_snapshot(name):
    """Load a filter configuration dict from a named snapshot."""
    snapshot_file = _snapshot_path(name)
    if snapshot_file.exists():
        with open(snapshot_file, "r", encoding="utf-8") as f:
            return json.load(f)
    return None


def list_snapshots():
    """Return sorted list of saved snapshot names."""
    d = _get_snapshots_dir()
    return sorted([f.stem for f in d.glob("*.json")])


def delete_snapshot(name):
    """Delete a saved snapshot by name."""
    snapshot_file = _snapshot_path(name)
    if snapshot_file.exists():
        snapshot_file.unlink()


# =============================================================================
# D2 â€” PROGRESSIVE ACTION CHAINS
# =============================================================================

def detect_progressive_chains(df_all, min_chain_length=3):
    """
    Detect sequences of consecutive progressive actions (prog_pass or prog_carry)
    by the same team.  Returns a list of chain dicts.

    Each chain includes:
      - starts_in_own_half: True if the first progressive action starts in x < 50
      - reaches_opp_half: True if the final progressive action ends in x > 50
      - start_x / end_x: start and terminal x coordinates for sequence filtering
    """
    if df_all is None or df_all.empty:
        return []

    if not any(col in df_all.columns for col in ("prog_pass", "prog_carry", "x", "endX")):
        return []

    prog_flags = progressive_action_mask(df_all).to_numpy()

    def _end_x(row):
        try:
            v = row.get("endX") if row.get("endX") is not None else row.get("x", 0)
            return float(v or 0)
        except (TypeError, ValueError):
            return 0.0

    def _start_x(row):
        try:
            return float(row.get("x", 0) or 0)
        except (TypeError, ValueError):
            return 0.0

    def _build_chain(chain_idxs, current_team):
        s  = df_all.loc[chain_idxs[0]]
        e  = df_all.loc[chain_idxs[-1]]
        sx = _start_x(s)
        ex = _end_x(e)
        start_seconds = int(s.get("minute", 0) or 0) * 60 + int(s.get("second", 0) or 0)
        end_seconds   = int(e.get("minute", 0) or 0) * 60 + int(e.get("second", 0) or 0)
        return {
            "start_idx":        chain_idxs[0],
            "end_idx":          chain_idxs[-1],
            "team":             current_team,
            "start_minute":     s.get("minute", 0),
            "start_second":     s.get("second", 0),
            "end_minute":       e.get("minute", 0),
            "end_second":       e.get("second", 0),
            "start_period":     s.get("period", "FirstHalf"),
            "end_period":       e.get("period", "FirstHalf"),
            "action_count":     len(chain_idxs),
            "start_x":          sx,
            "end_x":            ex,
            "starts_in_own_half": sx < 50,
            "reaches_opp_half": ex > 50,
            "duration_seconds": max(0, end_seconds - start_seconds),
        }

    chains     = []
    chain_idxs = []
    current_team = None
    current_period = None

    for pos, (idx, row) in enumerate(df_all.iterrows()):
        row_type = row.get("type", "")
        row_team = row.get("team", "")
        row_period = row.get("period", "")
        is_prog = bool(prog_flags[pos])

        same_period = current_period is None or row_period == current_period
        if is_prog and same_period and (current_team is None or row_team == current_team):
            chain_idxs.append(idx)
            current_team = row_team
            current_period = row_period
        else:
            if len(chain_idxs) >= min_chain_length:
                chains.append(_build_chain(chain_idxs, current_team))
            chain_idxs     = [idx] if is_prog else []
            current_team   = row_team if is_prog else None
            current_period = row_period if is_prog else None

    if len(chain_idxs) >= min_chain_length:
        chains.append(_build_chain(chain_idxs, current_team))

    return chains


def get_chain_actions(df_all, chain):
    """Return a DataFrame slice of all events belonging to a build-up chain."""
    mask = (df_all.index >= chain["start_idx"]) & (df_all.index <= chain["end_idx"])
    return df_all[mask].copy()


def detect_possession_carries(df_all):
    """
    Detect full possession sequences where a team starts with the ball in their
    own half (x < 50) and retains uninterrupted possession until they either:
      (a) lose the ball while in the opponent's half (x > 50 on last own event), or
      (b) take a shot (shot event terminates and is included in the sequence).

    "Uninterrupted possession" = consecutive events belong to the same team.
    Events with no team attribution (e.g. Out/ball-out-of-play markers) are
    treated as neutral and skipped — the next event determines possession.

    Returns a list of carry dicts with the same schema as detect_progressive_chains,
    plus a 'terminal_type' key indicating what ended the sequence.
    """
    if df_all is None or df_all.empty:
        return []

    _SHOT_TYPES = {"SavedShot", "MissedShot", "MissedShots", "Goal", "ShotOnPost",
                   "BlockedShot", "AttemptSaved", "Attempt"}

    def _fx(row, k="x"):
        try:
            v = row.get(k)
            return float(v) if v is not None and v != "" else 0.0
        except (TypeError, ValueError):
            return 0.0

    def _build(events, team):
        first_idx, first_row = events[0]
        last_idx,  last_row  = events[-1]
        sx = _fx(first_row, "x")
        # Use max(x, endX) for the last event so a pass that crosses halfway
        # is correctly classified as reaching the opponent's half.
        ex = max(_fx(last_row, "x"), _fx(last_row, "endX"))
        s0 = int(first_row.get("minute", 0) or 0) * 60 + int(first_row.get("second", 0) or 0)
        s1 = int(last_row.get("minute",  0) or 0) * 60 + int(last_row.get("second",  0) or 0)
        return {
            "start_idx":          first_idx,
            "end_idx":            last_idx,
            "team":               team,
            "start_minute":       int(first_row.get("minute", 0) or 0),
            "start_second":       int(first_row.get("second", 0) or 0),
            "end_minute":         int(last_row.get("minute",  0) or 0),
            "end_second":         int(last_row.get("second",  0) or 0),
            "start_period":       first_row.get("period", "FirstHalf"),
            "end_period":         last_row.get("period",  "FirstHalf"),
            "action_count":       len(events),
            "start_x":            sx,
            "end_x":              ex,
            "starts_in_own_half": sx < 50,
            "reaches_opp_half":   ex > 50,
            "duration_seconds":   max(0, s1 - s0),
            "terminal_type":      str(last_row.get("type", "")),
        }

    def _try_open(row_team, idx, row):
        """Start a new spell only if the event is in the team's own half."""
        if _fx(row, "x") < 50:
            return True, row_team, [(idx, row)]
        return False, None, []

    carries      = []
    in_spell     = False
    spell_team   = None
    spell_period = None
    spell_events = []

    for idx, row in df_all.iterrows():
        row_team = str(row.get("team", "") or "").strip()
        row_type = str(row.get("type", "") or "").strip()
        row_period = row.get("period", "")

        # Skip events with no team (Out/ball-out-of-play markers, neutral events).
        # The next attributed event will determine who retook possession.
        if not row_team:
            continue

        if not in_spell:
            in_spell, spell_team, spell_events = _try_open(row_team, idx, row)
            spell_period = row_period if in_spell else None

        else:
            if row_team == spell_team and row_period == spell_period:
                spell_events.append((idx, row))

                # A shot terminates the spell; include it then evaluate
                if row_type in _SHOT_TYPES:
                    carry = _build(spell_events, spell_team)
                    if carry["starts_in_own_half"] and carry["end_x"] > 50:
                        carries.append(carry)
                    in_spell, spell_team, spell_period, spell_events = False, None, None, []

            else:
                # Possession or period changed — evaluate the completed spell
                if spell_events:
                    carry = _build(spell_events, spell_team)
                    if carry["starts_in_own_half"] and carry["end_x"] > 50:
                        carries.append(carry)

                # Immediately try to open a new spell for the new team
                in_spell, spell_team, spell_events = _try_open(row_team, idx, row)
                spell_period = row_period if in_spell else None

    # Finalise any open spell at end of data
    if in_spell and spell_events:
        carry = _build(spell_events, spell_team)
        if carry["starts_in_own_half"] and carry["end_x"] > 50:
            carries.append(carry)

    return carries


def detect_press_wins(df_all, team):
    """
    Detect high-press wins: moments where the given team wins possession in the
    opponent's half (x > 50) via an active defensive action.

    Qualifying event types:
      - BallRecovery in opp half
      - Interception (Successful) in opp half
      - Tackle (Successful) in opp half

    Returns a list of dicts, each representing one press win, sorted by time.
    Each dict has: idx, team, playerName, minute, second, period, type, x, y,
    press_zone ("High" if x>66, "Mid" if 50<x<=66).
    """
    if df_all is None or df_all.empty:
        return []

    _PRESS_TYPES = {"BallRecovery", "Interception", "Tackle"}

    def _fx(row, k="x"):
        try:
            v = row.get(k)
            return float(v) if v is not None and v != "" else 0.0
        except (TypeError, ValueError):
            return 0.0

    wins = []
    for idx, row in df_all.iterrows():
        if str(row.get("team", "") or "") != team:
            continue
        row_type = str(row.get("type", "") or "")
        if row_type not in _PRESS_TYPES:
            continue
        row_x = _fx(row, "x")
        if row_x <= 50:
            continue
        # Tackles and interceptions must be successful; BallRecovery is always a win
        if row_type in ("Interception", "Tackle"):
            if str(row.get("outcomeType", "")) != "Successful":
                continue
        wins.append({
            "idx":        idx,
            "team":       team,
            "playerName": str(row.get("playerName", "") or ""),
            "minute":     int(row.get("minute", 0) or 0),
            "second":     int(row.get("second", 0) or 0),
            "period":     str(row.get("period", "FirstHalf") or "FirstHalf"),
            "type":       row_type,
            "x":          row_x,
            "y":          _fx(row, "y"),
            "press_zone": "High" if row_x > 66 else "Mid",
        })

    return wins
