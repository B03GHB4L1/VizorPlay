"""Regression tests for High-severity security, data-loss, and reliability fixes."""
from __future__ import annotations

import json
import socket
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import pandas as pd

from packaging.clipmaker_api_server import (
    MatchStore,
    clean_client_project,
    validate_output_dir,
)
import clipmaker_core as core
from app.analysis_core.common import fmt_time, safe_bool, safe_int
from app.analysis_core.frames import build_analyst_frames
from app.analysis_core import tactical_page
from app.browser_capture import WebSocket
from app.coding.to_events import _period_rank


class ApiPathSecurityTests(unittest.TestCase):
    def test_clean_client_project_rejects_unapproved_external_video(self):
        with tempfile.TemporaryDirectory() as data_tmp, tempfile.TemporaryDirectory() as external_tmp:
            data_dir = Path(data_tmp)
            external_video = Path(external_tmp) / "secret.ts"
            external_video.write_bytes(b"export const secret = 1;")

            with self.assertRaises(ValueError):
                clean_client_project(
                    {"video_path": str(external_video)},
                    {},
                    approved_videos=set(),
                    data_dir=data_dir,
                )

            # Once picked via the native picker, it is allowed.
            cleaned = clean_client_project(
                {"video_path": str(external_video)},
                {},
                approved_videos={external_video.resolve()},
                data_dir=data_dir,
            )
            self.assertEqual(cleaned["video_path"], str(external_video))

    def test_validate_output_dir_rejects_unapproved_external_folder(self):
        with tempfile.TemporaryDirectory() as data_tmp, tempfile.TemporaryDirectory() as external_tmp:
            data_dir = Path(data_tmp)
            external = Path(external_tmp) / "outside"
            with self.assertRaises(ValueError):
                validate_output_dir(
                    str(external),
                    approved_output_dirs=set(),
                    data_dir=data_dir,
                )
            # Approved folder passes.
            self.assertEqual(
                validate_output_dir(
                    str(external),
                    approved_output_dirs={external.resolve()},
                    data_dir=data_dir,
                ),
                external.resolve(),
            )
            # Subfolder inside data_dir passes.
            inside = data_dir / "exports"
            self.assertEqual(
                validate_output_dir(str(inside), approved_output_dirs=set(), data_dir=data_dir),
                inside.resolve(),
            )


class SnapshotSecurityTests(unittest.TestCase):
    def test_snapshot_rejects_traversal_and_writes_atomically(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(core, "_SNAPSHOTS_DIR", Path(tmp)):
                for bad in ("../escape", "sub/name", "..", ".", ""):
                    with self.assertRaises(ValueError):
                        core.save_filter_snapshot(bad, {"a": 1})
                    with self.assertRaises(ValueError):
                        core.load_filter_snapshot(bad)
                    with self.assertRaises(ValueError):
                        core.delete_snapshot(bad)

                core.save_filter_snapshot("my preset 1", {"team": "Home"})
                self.assertEqual(core.load_filter_snapshot("my preset 1"), {"team": "Home"})
                core.delete_snapshot("my preset 1")
                self.assertIsNone(core.load_filter_snapshot("my preset 1"))


class MigrationFaultIsolationTests(unittest.TestCase):
    def test_corrupt_project_json_does_not_break_other_projects(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = MatchStore(root)
            healthy = store.create("Healthy Match")
            # Plant a corrupted project.json in another folder and force re-migration.
            broken_dir = root / "projects" / "broken_proj"
            broken_dir.mkdir(parents=True, exist_ok=True)
            (broken_dir / "project.json").write_text("{truncated json", encoding="utf-8")

            fresh_store = MatchStore(root)
            projects = fresh_store.list()
            self.assertTrue(any(p["id"] == healthy["id"] for p in projects))


class DataCorrectnessTests(unittest.TestCase):
    def test_whoscored_extra_time_periods_are_mapped_and_ranked(self):
        self.assertEqual(core.PERIOD_MAP["ExtraTimeFirstHalf"], 3)
        self.assertEqual(core.PERIOD_MAP["ExtraTimeSecondHalf"], 4)
        self.assertEqual(_period_rank("ExtraTimeFirstHalf"), 3)
        self.assertEqual(_period_rank("ExtraTimeSecondHalf"), 4)
        self.assertLess(_period_rank("ExtraTimeSecondHalf"), _period_rank("PenaltyShootout"))

    def test_read_csv_safe_returns_copy_and_preserves_numeric_progressive_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "match.csv"
            csv_path.write_text(
                "minute,second,period,type,team,playerName,x,y,endX,endY,prog_pass,prog_carry,is_key_pass\n"
                "10,5,FirstHalf,Pass,Home,Alice,40,50,65,50,14.25,,1.0\n"
                "11,0,FirstHalf,Pass,Home,Bob,40,50,45,50,not_num,,\n",
                encoding="utf-8",
            )
            df1 = core.read_csv_safe(str(csv_path))
            self.assertAlmostEqual(float(df1.loc[0, "prog_pass"]), 14.25, places=2)
            # Mutating returned DataFrame must not poison the cache.
            df1.loc[0, "playerName"] = "MUTATED"
            df2 = core.read_csv_safe(str(csv_path))
            self.assertEqual(df2.loc[0, "playerName"], "Alice")

    def test_analysis_handles_nan_times_and_float_booleans(self):
        self.assertEqual(safe_int(float("nan")), 0)
        self.assertEqual(fmt_time(float("nan"), float("nan"), "FirstHalf"), "0'00\" 1H")
        self.assertTrue(safe_bool("1.0"))
        self.assertFalse(safe_bool(float("nan")))

        raw = pd.DataFrame([
            {"minute": np.nan, "second": np.nan, "period": "FirstHalf", "type": "Goal",
             "team": "Home", "homeTeam": "Home", "awayTeam": "Away",
             "playerName": "A", "x": 90, "y": 50, "is_own_goal": 1.0, "is_corner": 1.0},
            {"minute": 12, "second": 30, "period": "FirstHalf", "type": "Pass",
             "team": "Away", "homeTeam": "Home", "awayTeam": "Away",
             "playerName": "B", "x": 50, "y": 50, "is_own_goal": np.nan, "is_corner": np.nan},
        ])
        frames = build_analyst_frames(raw)
        # Own goal by Home with float 1.0 should be reattributed to Away.
        self.assertEqual(frames.shots_df.loc[0, "team"], "Away")
        self.assertEqual(int(frames.shots_df.loc[0, "minute"]), 0)
        self.assertEqual(int(tactical_page._bool_series(raw, "is_corner").sum()), 1)


class FakeSplitSocket:
    """Simulates a WebSocket frame split across a socket.timeout boundary."""
    def __init__(self, chunks):
        self._chunks = list(chunks)

    def settimeout(self, _timeout):
        pass

    def recv(self, _size):
        if not self._chunks:
            raise socket.timeout()
        item = self._chunks.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class WebSocketFramingTests(unittest.TestCase):
    def test_mid_frame_timeout_preserves_bytes_without_desync(self):
        payload = json.dumps({"id": 1, "result": {"ok": True}}).encode("utf-8")
        frame = bytes([0x81, len(payload)]) + payload
        # Split the frame right after the 2-byte header with a timeout in between.
        ws = object.__new__(WebSocket)
        ws.sock = FakeSplitSocket([frame[:2], socket.timeout(), frame[2:]])
        ws._buffer = b""

        first_try = ws.recv(0.05)
        self.assertIsNone(first_try)
        second_try = ws.recv(0.05)
        self.assertEqual(second_try, {"id": 1, "result": {"ok": True}})


class MediumPriorityRegressionTests(unittest.TestCase):
    def test_ppda_counts_opponent_passes_in_buildup_zone_x_le_60(self):
        # Opponent passes at x=20 and x=55 are in opponent build-up 60% (x <= 60);
        # opponent pass at x=85 is in opponent attacking third (NOT build-up).
        df = pd.DataFrame([
            {"match_id": "m1", "event_id": 1, "period_order": 1, "minute": 1, "second": 1, "event_seconds": 61, "team": "Away", "type": "Pass", "outcomeType": "Successful", "x": 20.0, "y": 50.0, "endX": 30.0, "endY": 50.0, "xT": 0.0, "depth_zone": "Defensive Third", "pitch_zone": "Centre"},
            {"match_id": "m1", "event_id": 2, "period_order": 1, "minute": 1, "second": 5, "event_seconds": 65, "team": "Away", "type": "Pass", "outcomeType": "Successful", "x": 55.0, "y": 50.0, "endX": 60.0, "endY": 50.0, "xT": 0.0, "depth_zone": "Middle Third", "pitch_zone": "Centre"},
            {"match_id": "m1", "event_id": 3, "period_order": 1, "minute": 1, "second": 10, "event_seconds": 70, "team": "Away", "type": "Pass", "outcomeType": "Successful", "x": 85.0, "y": 50.0, "endX": 90.0, "endY": 50.0, "xT": 0.0, "depth_zone": "Attacking Third", "pitch_zone": "Centre"},
            {"match_id": "m1", "event_id": 4, "period_order": 1, "minute": 1, "second": 15, "event_seconds": 75, "team": "Home", "type": "Tackle", "outcomeType": "Successful", "x": 65.0, "y": 50.0, "endX": 65.0, "endY": 50.0, "xT": 0.0, "depth_zone": "Attacking Third", "pitch_zone": "Centre"},
            {"match_id": "m1", "event_id": 5, "period_order": 1, "minute": 1, "second": 20, "event_seconds": 80, "team": "Home", "type": "Pass", "outcomeType": "Successful", "x": 50.0, "y": 50.0, "endX": 60.0, "endY": 50.0, "xT": 0.0, "depth_zone": "Middle Third", "pitch_zone": "Centre"},
        ])
        _dims, raw_metrics = tactical_page.compute_style_metrics(df, "Home")
        # 2 opponent build-up passes / 1 Home defensive action in x >= 40 => PPDA == 2.0
        self.assertAlmostEqual(raw_metrics["ppda"], 2.0, places=3)

    def test_progressive_pass_distance_is_symmetric_in_metres(self):
        from app.whoscored_scraper import _apply_xt_and_progressive
        # Two identical passes mirrored across the pitch centreline (y=20 vs y=80).
        df = pd.DataFrame([
            {"period": "FirstHalf", "minute": 1, "second": 1, "type": "Pass", "outcomeType": "Successful",
             "team": "Home", "homeTeam": "Home", "awayTeam": "Away", "playerName": "A",
             "x": 50.0, "y": 20.0, "endX": 70.0, "endY": 20.0},
            {"period": "FirstHalf", "minute": 1, "second": 2, "type": "Pass", "outcomeType": "Successful",
             "team": "Home", "homeTeam": "Home", "awayTeam": "Away", "playerName": "B",
             "x": 50.0, "y": 80.0, "endX": 70.0, "endY": 80.0},
        ])
        out = _apply_xt_and_progressive(df, str(Path(__file__).resolve().parents[1] / "app"), lambda _m: None)
        passes = out[out["type"] == "Pass"].reset_index(drop=True)
        self.assertEqual(len(passes), 2)
        self.assertAlmostEqual(float(passes.loc[0, "prog_pass"]), float(passes.loc[1, "prog_pass"]), places=4)

    def test_chart_tooltips_escape_html_and_empty_teams_do_not_crash(self):
        from app.analysis_core import build_up, comparison, pressing, shot_map
        raw = pd.DataFrame([
            {"minute": 10, "second": 5, "period": "FirstHalf", "type": "Goal",
             "team": "<b>Home</b>", "homeTeam": "<b>Home</b>", "awayTeam": "Away",
             "playerName": "<script>x</script>", "x": 90.0, "y": 50.0},
        ])
        frames = build_analyst_frames(raw)
        option = shot_map.xg_race_option(frames.shots_df, frames.home_team, frames.away_team)
        scatter_tips = [pt["tooltip"] for s in option["series"] if s.get("type") == "scatter" for pt in s.get("data", [])]
        self.assertTrue(any("&lt;script&gt;x&lt;/script&gt;" in tip for tip in scatter_tips))
        self.assertFalse(any("<script>" in tip for tip in scatter_tips))

        press_opt = pressing.pressing_option([
            {"idx": 0, "x": 75, "y": 50, "press_zone": "High", "type": "Tackle",
             "playerName": "<img src=x>", "minute": 5, "second": 0, "period": "FirstHalf"},
        ])
        press_tips = [pt["tooltip"] for s in press_opt["series"] for pt in s.get("data", []) if isinstance(pt, dict) and "tooltip" in pt]
        self.assertTrue(any("&lt;img src=x&gt;" in tip for tip in press_tips))

        # Coded-only match with no team names must not raise IndexError.
        no_team = pd.DataFrame([
            {"minute": 1, "second": 0, "period": "FirstHalf", "type": "Pass", "team": "", "playerName": "", "x": 50, "y": 50}
        ])
        no_team_frames = build_analyst_frames(no_team)
        self.assertIn("empty", pressing.build_view(no_team_frames, {}))
        self.assertIn("empty", build_up.build_view(no_team_frames, {}))
        self.assertIn("empty", comparison.build_view(no_team_frames, {}))

    def test_timeline_phase_clamped_and_xg_handles_duplicate_index_and_inf(self):
        from app.telestration.timeline import animation
        import xg_model
        item = {"kind": "ring", "show": {"from": 2.0, "to": 5.0, "pulse": True, "loopSeconds": 1.0}}
        state = animation(item, 1.9995)
        self.assertIsNotNone(state)
        self.assertAlmostEqual(state["pulse"], 0.0, places=6)

        df = pd.DataFrame([
            {"type": "Pass", "team": "Home", "x": 70.0, "y": 50.0, "is_key_pass": True, "is_through_ball": True},
            {"type": "Goal", "team": "Home", "x": float("inf"), "y": 50.0},
        ], index=[0, 0])
        feats = xg_model.shot_features(df)
        preds = xg_model.predict(feats)
        self.assertTrue(pd.isna(preds.iloc[0]))

    def test_live_recorder_parts_support_100_plus_in_numeric_order(self):
        from app.live.recorder import parts_of
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("part01", "part09", "part99", "part100", "part101"):
                (root / name).mkdir()
            self.assertEqual([p.name for p in parts_of(root)], ["part01", "part09", "part99", "part100", "part101"])

    def test_chains_and_possession_spells_break_at_halftime(self):
        df = pd.DataFrame([
            {"period": "FirstHalf", "minute": 44, "second": 50, "type": "Pass", "team": "Home", "x": 30, "endX": 45, "prog_pass": 10.0},
            {"period": "FirstHalf", "minute": 44, "second": 55, "type": "Pass", "team": "Home", "x": 45, "endX": 55, "prog_pass": 10.0},
            {"period": "SecondHalf", "minute": 45, "second": 1, "type": "Pass", "team": "Home", "x": 55, "endX": 70, "prog_pass": 10.0},
        ])
        # Across halftime, 2 passes in 1H + 1 pass in 2H must NOT form a 3-action chain.
        self.assertEqual(core.detect_progressive_chains(df, min_chain_length=3), [])
        spells = core.detect_possession_carries(df)
        self.assertTrue(all(s["start_period"] == s["end_period"] for s in spells))

    def test_scoresway_pairs_shot_and_save_across_minute_boundary(self):
        from app.scoresway_scraper import reclassify_shots_and_saves
        df = pd.DataFrame([
            {"period": "FirstHalf", "minute": 45, "second": 59, "type": "BlockedShot", "team": "Home",
             "playerName": "Striker", "is_gk_save": False, "is_def_block": False},
            {"period": "FirstHalf", "minute": 46, "second": 0, "type": "Save", "team": "Away",
             "playerName": "Keeper", "is_gk_save": True, "is_def_block": False},
        ])
        out = reclassify_shots_and_saves(df, {})
        self.assertEqual(out.loc[0, "type"], "SavedShot")

    def test_players_status_rejects_tampered_file_of_same_size(self):
        from app.telestration import players
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            fake = players.model_path(folder)
            fake.write_bytes(b"\x00" * players.MODEL_BYTES)
            self.assertFalse(players.status(folder)["installed"])


if __name__ == "__main__":
    unittest.main()
