"""Scope narrowing on the Filters page reaches qualifier groups and ticked choices."""

import unittest
from pathlib import Path

UI = Path(__file__).resolve().parents[1] / "ui"


class FilterCascadeTests(unittest.TestCase):
    def setUp(self):
        self.js = (UI / "filters.js").read_text(encoding="utf-8")
        self.css = (UI / "compact.css").read_text(encoding="utf-8")
        self.html = (UI / "filters.html").read_text(encoding="utf-8")

    def test_group_headings_show_in_scope_counts(self):
        self.assertIn('badge.textContent = `${live} of ${inputs.length}`', self.js)
        self.assertIn('group.classList.toggle("is-empty"', self.js)
        self.assertIn(".qualifier-group.is-empty > summary", self.css)

    def test_ticked_choice_emptied_by_scope_is_flagged(self):
        self.assertIn("data-scope-stale", self.html)
        self.assertIn("[data-scope-stale]", self.js)
        self.assertIn("No events left for", self.js)
        self.assertIn("label.is-empty:has(input:checked)", self.css)

    def test_scope_players_still_narrow_qualifier_counts(self):
        # Player selection feeds the same in-scope row mask the qualifier counts use.
        self.assertIn("if (players.size && !players.has(index.player[row])) continue;", self.js)
        self.assertIn("inScope[row] = 1", self.js)


if __name__ == "__main__":
    unittest.main()
