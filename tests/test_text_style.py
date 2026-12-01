"""Text can be turned, curved and set in another font: the server keeps those settings and refuses bad ones."""
import unittest

from app.telestration import annotations


def document(style):
    return {"version": 1, "items": [{"id": "t1", "kind": "text", "points": [[0.2, 0.3]], "text": "Hello",
                                     "style": style, "show": {"from": 0, "to": 1}}], "freezes": []}


class TextStyleTests(unittest.TestCase):
    def clean(self, style):
        return annotations.clean_document(document(style), duration=2, frames=50)["items"][0]["style"]

    def test_font_angle_and_curve_are_kept(self):
        style = self.clean({"font": "editorial", "angle": -35.5, "curve": 60})
        self.assertEqual((style["font"], style["angle"], style["curve"]), ("editorial", -35.5, 60))

    def test_every_font_the_editor_offers_is_accepted(self):
        import re
        from pathlib import Path

        source = (Path(__file__).resolve().parents[1] / "ui" / "annotate" / "shapes.js").read_text(encoding="utf-8")
        block = source[source.index("export const TEXT_FONTS"):source.index("};", source.index("export const TEXT_FONTS"))]
        names = re.findall(r"^\s{2}(\w+): \{ label:", block, re.M)
        self.assertGreaterEqual(len(names), 7)
        for name in names:
            self.assertEqual(self.clean({"font": name})["font"], name)

    def test_unknown_fonts_and_out_of_range_turns_are_refused(self):
        for style in ({"font": "comic-sans-forever"}, {"angle": 400}, {"angle": "left"}, {"curve": 101}, {"curve": -101}, {"curve": None}):
            with self.assertRaises(ValueError, msg=str(style)):
                self.clean(style)


if __name__ == "__main__":
    unittest.main()
