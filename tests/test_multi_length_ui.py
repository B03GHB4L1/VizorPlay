"""Several drawings selected on the Annotate timeline can be made longer or shorter together,
and the Filter screen's match bar and team toggle wrap instead of overlapping."""
import unittest
from pathlib import Path

UI = Path(__file__).resolve().parent.parent / "ui"


class MultiLengthUiTests(unittest.TestCase):
    def setUp(self):
        self.script = (UI / "annotate.js").read_text(encoding="utf-8")
        self.css = (UI / "annotate.css").read_text(encoding="utf-8")

    def test_every_selected_bar_gets_end_grips_and_dragging_one_resizes_them_all(self):
        self.assertIn("selectedIds.length > 1 && selectedIds.includes(item.id) && item.on === undefined", self.script)
        self.assertIn("drag = { edges: true", self.script)
        self.assertIn("resizeDrawings(current.ids, current.key, current.delta)", self.script)

    def test_the_inspector_offers_one_length_for_all_and_longer_shorter_steps(self):
        self.assertIn("Show each for (seconds)", self.script)
        self.assertIn("setDrawingLengths(selectedIds", self.script)
        self.assertIn("`${text} by 0.5 s`", self.script)
        self.assertIn(".annotate-length-edit", self.css)

    def test_a_change_is_one_undo_step_and_never_shortens_a_drawing_below_the_minimum(self):
        self.assertIn("const MIN_SHOW = 0.1;", self.script)
        self.assertIn("Undo puts them back.", self.script)
        resize = self.script.split("function resizeDrawings", 1)[1].split("\n}\n", 1)[0]
        self.assertEqual(resize.count("doc.commit("), 1)  # one commit = one undo step
        self.assertIn("edgeLimits(", resize)


class FilterLayoutTests(unittest.TestCase):
    def setUp(self):
        self.css = (UI / "editor.css").read_text(encoding="utf-8")
        self.script = (UI / "filters.js").read_text(encoding="utf-8")

    def test_a_long_list_of_match_titles_clamps_instead_of_overlapping_its_neighbours(self):
        score = self.css.split(".filter-page .context-score span {", 1)[1].split("}", 1)[0]
        self.assertIn("flex: 0 1 auto", score)  # shrinks (it used to be `flex: none`)
        self.assertIn("-webkit-line-clamp: 2", score)
        self.assertIn("scoreNode.title", self.script)  # the full list stays readable on hover

    def test_the_team_toggle_wraps_onto_rows_when_there_are_many_teams(self):
        rail = self.css.split(".filter-rail .segmented-control {", 1)[1].split("}", 1)[0]
        self.assertIn("repeat(auto-fit", rail)
        self.assertIn("grid-auto-flow: row", rail)


if __name__ == "__main__":
    unittest.main()
