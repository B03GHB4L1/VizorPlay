"""Fitting a followed player's box by hand: drag a corner of the dashed box (2026-11-18).

A loose box makes the tracker lose the player, so the analyst can tighten it: the dragged corner follows the
pointer, the opposite one stays, and on release the box becomes this frame's keyframe and the clip is tracked again.
"""
import unittest
from pathlib import Path

UI = Path(__file__).resolve().parent.parent / "ui"


class FollowBoxUiTests(unittest.TestCase):
    def setUp(self):
        self.script = (UI / "annotate.js").read_text(encoding="utf-8")
        self.html = (UI / "annotate.html").read_text(encoding="utf-8")

    def test_the_box_has_corner_handles_and_a_corner_can_be_dragged(self):
        self.assertIn("const boxCorners = ", self.script)
        for corner in ('"nw"', '"ne"', '"sw"', '"se"'):
            self.assertIn(corner, self.script)
        self.assertIn('gesture = { type: "resize"', self.script)
        self.assertIn('gesture.type === "resize"', self.script)
        self.assertIn('current.type === "resize"', self.script)

    def test_a_resized_box_becomes_a_keyframe_and_tracks_again_like_a_moved_foot(self):
        # Both edits go through one step, so they re-track the same way.
        self.assertIn("const keyTrack = (trackId, box) => {", self.script)
        self.assertIn("keyTrack(trackId, [at.box[0] + dx, at.box[1] + dy, at.box[2], at.box[3]]);", self.script)
        self.assertIn("keyTrack(current.trackId,", self.script)

    def test_a_corner_only_wins_over_the_foot_handle_when_it_is_nearer(self):
        # On a small player the corners and the foot handle overlap.
        self.assertIn("corner.distance <= handleDistance", self.script)

    def test_a_plain_click_only_selects_and_a_real_drag_edits(self):
        # A click used to count as "moved by 0": on a followed ring it made this frame a keyframe, which
        # locked in whatever box the tracker had there (even a swollen one) and tracked the clip again.
        self.assertIn("moved: false", self.script)
        self.assertIn("> 3 * (window.devicePixelRatio || 1)", self.script)
        self.assertIn('(current.moved || (current.type !== "move" && current.type !== "handle"))', self.script)

    def test_boxes_are_fitted_automatically_on_new_follows_and_on_a_button(self):
        self.assertIn('import { fitBox, pitchHues } from "./annotate/fit.js";', self.script)
        # Sun and shade: the grass colours come from the whole frame, not the small piece round the box.
        self.assertIn("bottom: ey === vh }, {}, frameHues());", self.script)
        self.assertIn("bottom: ey === vh }, frameHues(), lines);", self.script)
        self.assertIn("const box = fitPlayerBox(drawn) || drawn;", self.script)  # the analyst's box is kept when no outline is found
        self.assertIn('action === "fit"', self.script)
        self.assertIn("data-follow-fit", self.html)
        self.assertIn("Fit box to player", self.html)

    def test_the_panel_says_how_to_fit_the_box(self):
        self.assertIn("Drag a corner of the dashed box to fit it tightly to the player", self.html)


if __name__ == "__main__":
    unittest.main()


class SplitByHandUiTests(unittest.TestCase):
    """Move player: drag a divider where two players meet, and the cut is tried again (2026-12-02)."""

    @classmethod
    def setUpClass(cls):
        cls.script = (Path(__file__).resolve().parents[1] / "ui" / "annotate.js").read_text(encoding="utf-8")
        cls.html = (Path(__file__).resolve().parents[1] / "ui" / "annotate.html").read_text(encoding="utf-8")

    def test_a_refused_cut_offers_dividers_and_retries_with_them(self):
        self.assertIn("const SPLITTABLE", self.script)
        self.assertIn("frameHues(), lines);", self.script)
        self.assertIn('gesture = { type: "divide"', self.script)
        self.assertIn("cutPlayer(splitting.box, [...splitting.dividers, [current.start, current.end]])", self.script)

    def test_escape_and_changing_tool_give_up_splitting(self):
        self.assertIn('if (splitting) { splitting = null; trackStatus("Gave up splitting them."); }', self.script)
        self.assertIn("  splitting = null;\n  tool = next;", self.script)

    def test_the_tool_explains_dividers(self):
        self.assertIn("drag a line across where the two meet", self.script)
        self.assertIn("draw a line where they meet", self.html)
