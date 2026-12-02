"""Regressions from the UI sweep: what was found on screen, kept from coming back."""
import unittest
from pathlib import Path

UI = Path(__file__).resolve().parents[1] / "ui"


def read(name):
    return (UI / name).read_text(encoding="utf-8")


def luminance(colour):
    channels = [int(colour[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    lin = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]


def contrast(a, b):
    hi, lo = sorted((luminance(a), luminance(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


class SweepTests(unittest.TestCase):
    def test_the_matches_panel_that_opens_by_itself_is_part_of_the_page_not_a_popover(self):
        script, css = read("filters.js"), read("filters.css")
        self.assertIn('menu.dataset.auto = ""', script)  # marked when nothing has events yet
        self.assertIn("delete event.currentTarget.dataset.auto", script)  # closing it returns it to a menu
        self.assertRegex(css, r"\.matches-menu\[data-auto\] \.matches-panel \{ position: static;")
        self.assertRegex(css, r"\.matches-menu\[data-auto\] \{ grid-column: 1 / -1;")

    def test_the_footer_keeps_the_version_on_one_line(self):
        self.assertIn(".app-footer > span { flex: none; white-space: nowrap; }", read("compact.css"))

    def test_small_buttons_are_at_least_24_pixels_tall(self):
        self.assertRegex(read("theme.css"), r"\.theme-switch \{[^}]*min-height: 24px")
        self.assertRegex(read("styles.css"), r"\.text-button \{\s*min-height: 24px")
        self.assertIn(".rail-head .text-button { min-height: 24px;", read("editor.css"))
        self.assertIn(".event-footer button { min-height: 24px; }", read("design.css"))

    def test_the_csv_picker_is_not_squeezed_on_a_phone(self):
        css = read("design.css")
        self.assertRegex(css, r"@media \(max-width: 480px\)[^{]*\{[^}]*\.csv-import \{ flex-direction: column")

    def test_the_analysis_page_has_a_heading_and_an_empty_match_points_to_intake(self):
        self.assertIn('<h1 class="sr-only">Analysis</h1>', read("analysis.html"))
        script = read("analysis/native.js")
        self.assertIn("Scrape or import a match", script)
        self.assertIn('text: "Go to Intake"', script)
        self.assertIn("/?project=${encodeURIComponent(projectId)}", script)

    def test_text_colours_set_by_hand_read_at_4_5_to_1_on_the_pale_surfaces(self):
        surfaces = ["#f4f4f0", "#f7f7f7", "#f7f8f6", "#f0f1ee", "#ffffff", "#f8f8f5"]
        for colour in ("#666966", "#4f6906"):
            for surface in surfaces:
                self.assertGreaterEqual(contrast(colour, surface), 4.5, f"{colour} on {surface}")
        for gone in ("#92958d", "#91948b", "#868b83", "#74776e", "#777a72", "#767970"):
            for name in ("styles.css", "filters.css", "design.css"):
                self.assertNotIn(f"color: {gone}", read(name), f"{gone} in {name}")


if __name__ == "__main__":
    unittest.main()
