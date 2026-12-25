//! What the app's own player draws on the picture itself, because it draws above the page and page
//! content over the video would be hidden: the match's cover boxes (blur or black, as the export makes
//! them) and two short texts, the clip's title and the "Freeze frame" badge (ui/filters.js).
//!
//! Cover boxes become a GPU shader (mpv's `glsl-shaders`): two passes, across then down, over the
//! decoded picture before it is scaled, so a box stays on the same part of the footage at any size and
//! costs nothing when there are none. Texts are mpv OSD overlays (libass) in the OSD's opaque-box style.
//! Both are kept out of captured frames (src/player.rs `frame`): Frame to Annotate paints the covers
//! itself, as the export does, and the still picture shown while boxes are edited must not have them.

use serde_json::Value;

/// The most boxes a match keeps (app/cover_boxes.py MAX_BOXES, ui/cover-boxes.js).
pub const MAX_BOXES: usize = 12;
const MIN_SIDE: f64 = 0.01;

/// A box as a fraction of the picture, blurred or filled black.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CoverBox {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub blur: bool,
}

/// The page's boxes ({x, y, w, h, style}), checked as the engine checks them: inside the picture, at
/// least 1% each way, "blur" or "black", at most MAX_BOXES. Anything else is refused, not repaired.
pub fn parse_boxes(value: &Value) -> Result<Vec<CoverBox>, String> {
    let items = match value {
        Value::Null => return Ok(Vec::new()),
        Value::Array(items) => items,
        _ => return Err("Cover boxes must be a list.".to_string()),
    };
    if items.len() > MAX_BOXES {
        return Err(format!("A match has at most {MAX_BOXES} cover boxes."));
    }
    items
        .iter()
        .map(|item| {
            let number = |key: &str| {
                item.get(key)
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
                    .ok_or_else(|| format!("A cover box's {key} must be a fraction of the picture."))
            };
            let (x, y, w, h) = (number("x")?, number("y")?, number("w")?, number("h")?);
            if w < MIN_SIDE || h < MIN_SIDE || x + w > 1.0 + 1e-6 || y + h > 1.0 + 1e-6 {
                return Err("A cover box must lie inside the picture.".to_string());
            }
            let blur = match item.get("style").and_then(Value::as_str) {
                Some("blur") => true,
                Some("black") => false,
                _ => return Err("A cover box is blur or black.".to_string()),
            };
            Ok(CoverBox { x, y, w, h, blur })
        })
        .collect()
}

/// Which of `boxes` holds the point `p`: the first one that does, as the page draws them.
fn box_test(boxes: &[CoverBox]) -> String {
    let mut out = String::from("int coverBox(vec2 p, out vec4 b) {\n");
    for c in boxes {
        out.push_str(&format!(
            "    if (p.x >= {x:.6} && p.x <= {r:.6} && p.y >= {y:.6} && p.y <= {d:.6}) {{ b = vec4({x:.6}, {y:.6}, {r:.6}, {d:.6}); return {kind}; }}\n",
            x = c.x,
            y = c.y,
            r = (c.x + c.w).min(1.0),
            d = (c.y + c.h).min(1.0),
            kind = if c.blur { 1 } else { 2 },
        ));
    }
    out.push_str("    b = vec4(0.0);\n    return 0;\n}\n");
    out
}

// The export blurs each box on its own with two Gaussian passes of sigma height/40 (at least 6 pixels),
// which together are one Gaussian of sigma x sqrt(2) (app/cover_boxes.py cover_filter). A blur that wide
// keeps nothing finer than a few dozen pixels, so the shader works on a copy of the picture SMALL pixels
// high: each small pixel averages its block of the picture, the copy is blurred across and then down with
// samples kept inside the box (as the export's crop does), and the box shows it scaled back up. Blurring
// the full picture instead would take hundreds of samples a pixel at 4K, or leave its noise in streaks.
const SMALL: u32 = 90;
const SIGMA: &str = "float coverSigma(float height) { return max(6.0, floor(height / 40.0 + 0.5)) * 1.41421356; }\n";

/// One blur pass over the small copy, across (`axis` "x") or down ("y"), from texture `from`.
fn blur_pass(test: &str, from: &str, to: &str, axis: &str, name: &str) -> String {
    format!(
        "//!HOOK MAIN\n//!BIND HOOKED\n//!BIND {from}\n//!SAVE {to}\n//!WIDTH {from}.w\n//!HEIGHT {from}.h\n//!DESC VizorPlay cover boxes, {name}\n\
{test}{SIGMA}\
vec4 hook() {{\n\
    vec2 p = {from}_pos;\n\
    vec4 b;\n\
    if (coverBox(p, b) != 1) return {from}_tex(p);\n\
    float sigma = coverSigma(HOOKED_size.y) * {from}_size.y / HOOKED_size.y;\n\
    float stride = sigma / 4.0 * {from}_pt.{axis};\n\
    vec2 low = vec2(b.x, b.y);\n\
    vec2 high = vec2(b.z, b.w);\n\
    vec4 sum = vec4(0.0);\n\
    float total = 0.0;\n\
    for (int k = -12; k <= 12; k++) {{\n\
        vec2 at = p;\n\
        at.{axis} = clamp(p.{axis} + float(k) * stride, low.{axis}, high.{axis});\n\
        float weight = exp(-float(k * k) / 32.0);\n\
        sum += {from}_tex(at) * weight;\n\
        total += weight;\n\
    }}\n\
    return sum / total;\n\
}}\n\n"
    )
}

/// The shader for `boxes`, or None when there are none (then the player loads no shader at all).
pub fn cover_shader(boxes: &[CoverBox]) -> Option<String> {
    if boxes.is_empty() {
        return None;
    }
    let test = box_test(boxes);
    let mut out = String::from(
        "// VizorPlay cover boxes (src-tauri/src/overlay.rs). Made for one match's boxes; replaced when they change.\n\n",
    );
    // The small copy: each of its pixels the average of 16 samples spread over its block of the picture.
    out.push_str(&format!(
        "//!HOOK MAIN\n//!BIND HOOKED\n//!SAVE VIZORSMALL\n//!WIDTH HOOKED.w HOOKED.h / {SMALL} *\n//!HEIGHT {SMALL}\n//!DESC VizorPlay cover boxes, small copy\n\
vec4 hook() {{\n\
    vec2 block = 1.0 / target_size;\n\
    vec4 sum = vec4(0.0);\n\
    for (int i = 0; i < 4; i++) {{\n\
        for (int j = 0; j < 4; j++) {{\n\
            sum += HOOKED_tex(HOOKED_pos + (vec2(float(i), float(j)) - 1.5) / 4.0 * block);\n\
        }}\n\
    }}\n\
    return sum / 16.0;\n\
}}\n\n"
    ));
    out.push_str(&blur_pass(&test, "VIZORSMALL", "VIZORACROSS", "x", "across"));
    out.push_str(&blur_pass(&test, "VIZORACROSS", "VIZORDOWN", "y", "down"));
    // The picture: blur boxes show the blurred copy, black boxes are filled, the rest is untouched.
    out.push_str(&format!(
        "//!HOOK MAIN\n//!BIND HOOKED\n//!BIND VIZORDOWN\n//!DESC VizorPlay cover boxes\n\
{test}\
vec4 hook() {{\n\
    vec2 p = HOOKED_pos;\n\
    vec4 b;\n\
    int kind = coverBox(p, b);\n\
    if (kind == 1) return VIZORDOWN_tex(p);\n\
    if (kind == 2) return vec4(0.0, 0.0, 0.0, 1.0);\n\
    return HOOKED_tex(p);\n\
}}\n"
    ));
    Some(out)
}

/// The two texts the player shows over the picture.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum TextKind {
    /// The clip's name, low in the middle (.viewer-caption in ui/editor.css).
    Caption,
    /// "Freeze frame · 2.0s", top left (.viewer-badge).
    Badge,
}

impl TextKind {
    /// mpv's overlay id for it (osd-overlay ids are per client; the app uses no others).
    pub fn id(self) -> &'static str {
        match self {
            TextKind::Caption => "1",
            TextKind::Badge => "2",
        }
    }
}

/// The longest text shown (a clip's name is short; this keeps a page from handing over a book).
const MAX_TEXT: usize = 200;

/// The page's {id: "caption" | "badge", text: string | null}: null or "" takes the text away.
pub fn parse_text(value: &Value) -> Result<(TextKind, Option<String>), String> {
    let kind = match value.get("id").and_then(Value::as_str) {
        Some("caption") => TextKind::Caption,
        Some("badge") => TextKind::Badge,
        _ => return Err("The player shows only a caption or a badge.".to_string()),
    };
    let text = match value.get("text") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => {
            let line: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
            (!line.is_empty()).then(|| line.chars().take(MAX_TEXT).collect())
        }
        Some(_) => return Err("The player's text must be text.".to_string()),
    };
    Ok((kind, text))
}

/// `text` as plain ASS text: braces and backslashes would otherwise start libass's override codes. A backslash
/// has no escape of its own ("\N" is still a line break), so an invisible word joiner after it keeps it from
/// being read together with the next letter, as mpv does for its own texts.
pub fn ass_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\\' => out.push_str("\\\u{2060}"),
            '{' => out.push_str("\\{"),
            '}' => out.push_str("\\}"),
            c if c.is_control() => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

/// The OSD's height in its own units (mpv's default); the width follows the video box's shape.
pub const OSD_HEIGHT: f64 = 720.0;

/// What to hand mpv's `osd-overlay` for `kind`'s `text` on a video box `width` by `height` CSS pixels:
/// the ASS event and the overlay's width. Sizes follow ui/editor.css so the text looks as the page's did.
/// Colours are ASS's &HAABBGGRR&; in the opaque-box style the outline colour (\3c) fills the box.
pub fn ass_event(kind: TextKind, text: &str, width: f64, height: f64) -> (String, i64) {
    let (width, height) = (width.max(1.0), height.max(1.0));
    let unit = OSD_HEIGHT / height; // OSD units per CSS pixel
    let res_x = (OSD_HEIGHT * width / height).round().max(1.0);
    let text = ass_escape(text);
    let event = match kind {
        TextKind::Caption => {
            let size = (0.026 * width).clamp(11.0, 34.0) * unit;
            format!(
                "{{\\an2\\pos({x:.0},{y:.0})\\fs{size:.1}\\b0\\bord{pad:.1}\\shad0\\1c&HFFFFFF&\\3c&H000000&\\3a&H61&\\q2}}{text}",
                x = res_x / 2.0,
                y = OSD_HEIGHT * 0.92,
                pad = size * 0.4,
            )
        }
        TextKind::Badge => {
            let size = 11.0 * unit;
            format!(
                "{{\\an7\\pos({x:.0},{y:.0})\\fs{size:.1}\\b1\\bord{pad:.1}\\shad0\\1c&H171817&\\3c&H35F1C8&\\3a&H00&\\q2}}{text}",
                x = 14.0 * unit,
                y = 12.0 * unit,
                pad = 5.0 * unit,
            )
        }
    };
    (event, res_x as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn boxes_are_checked_as_the_engine_checks_them() {
        let boxes = parse_boxes(&json!([{"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.25, "style": "blur"},
                                        {"x": 0.7, "y": 0.0, "w": 0.3, "h": 0.1, "style": "black"}]))
            .unwrap();
        assert_eq!(boxes, vec![CoverBox { x: 0.1, y: 0.2, w: 0.3, h: 0.25, blur: true },
                               CoverBox { x: 0.7, y: 0.0, w: 0.3, h: 0.1, blur: false }]);
        assert_eq!(parse_boxes(&json!(null)).unwrap(), vec![]);
        assert!(parse_boxes(&json!({"x": 0.1})).is_err());
        assert!(parse_boxes(&json!([{"x": 0.9, "y": 0.0, "w": 0.3, "h": 0.1, "style": "blur"}])).is_err()); // past the edge
        assert!(parse_boxes(&json!([{"x": 0.1, "y": 0.0, "w": 0.001, "h": 0.1, "style": "blur"}])).is_err()); // too thin
        assert!(parse_boxes(&json!([{"x": 0.1, "y": 0.0, "w": 0.2, "h": 0.1, "style": "pixelate"}])).is_err());
        assert!(parse_boxes(&json!([{"x": "0.1", "y": 0.0, "w": 0.2, "h": 0.1, "style": "blur"}])).is_err());
        let thirteen: Vec<Value> = (0..13).map(|_| json!({"x": 0.1, "y": 0.1, "w": 0.1, "h": 0.1, "style": "black"})).collect();
        assert!(parse_boxes(&Value::Array(thirteen)).is_err());
    }

    #[test]
    fn no_boxes_load_no_shader() {
        assert_eq!(cover_shader(&[]), None);
    }

    #[test]
    fn the_shader_blurs_a_small_copy_inside_each_box_and_fills_black_boxes() {
        let shader = cover_shader(&[CoverBox { x: 0.1, y: 0.2, w: 0.3, h: 0.25, blur: true },
                                    CoverBox { x: 0.7, y: 0.0, w: 0.3, h: 0.1, blur: false }])
            .unwrap();
        // A small copy 90 pixels high, blurred across then down, then shown in the boxes.
        assert_eq!(shader.matches("//!HOOK MAIN").count(), 4);
        assert!(shader.contains("//!SAVE VIZORSMALL\n//!WIDTH HOOKED.w HOOKED.h / 90 *\n//!HEIGHT 90\n"));
        assert!(shader.contains("//!BIND VIZORSMALL\n//!SAVE VIZORACROSS\n"));
        assert!(shader.contains("//!BIND VIZORACROSS\n//!SAVE VIZORDOWN\n"));
        assert!(shader.contains("if (kind == 1) return VIZORDOWN_tex(p);"));
        assert!(shader.contains("if (kind == 2) return vec4(0.0, 0.0, 0.0, 1.0);"));
        // Each box's edges, as fractions; samples stay inside the box, at the export's strength.
        assert!(shader.contains("p.x >= 0.100000 && p.x <= 0.400000 && p.y >= 0.200000 && p.y <= 0.450000"));
        assert!(shader.contains("return 2;"));
        assert!(shader.contains("at.x = clamp(p.x + float(k) * stride, low.x, high.x);"));
        assert!(shader.contains("at.y = clamp(p.y + float(k) * stride, low.y, high.y);"));
        assert!(shader.contains("max(6.0, floor(height / 40.0 + 0.5)) * 1.41421356"));
        // mpv reads the header lines only at the start of a line.
        assert!(shader.lines().filter(|l| l.contains("//!")).all(|l| l.starts_with("//!")));
    }

    #[test]
    fn texts_are_a_caption_or_a_badge_on_one_line() {
        assert_eq!(parse_text(&json!({"id": "caption", "text": "Saka -  Pass\n@ 34:10"})).unwrap(),
                   (TextKind::Caption, Some("Saka - Pass @ 34:10".to_string())));
        assert_eq!(parse_text(&json!({"id": "badge", "text": null})).unwrap(), (TextKind::Badge, None));
        assert_eq!(parse_text(&json!({"id": "badge", "text": "  "})).unwrap(), (TextKind::Badge, None));
        assert!(parse_text(&json!({"id": "title", "text": "x"})).is_err());
        assert!(parse_text(&json!({"id": "caption", "text": 3})).is_err());
        let long = "a".repeat(500);
        assert_eq!(parse_text(&json!({"id": "caption", "text": long})).unwrap().1.unwrap().len(), 200);
    }

    #[test]
    fn text_cannot_carry_libass_codes() {
        assert_eq!(ass_escape(r"{\pos(0,0)}Hi\N"), "\\{\\\u{2060}pos(0,0)\\}Hi\\\u{2060}N");
        let (event, _) = ass_event(TextKind::Caption, "{\\c&H0000FF&}x", 800.0, 450.0);
        assert!(event.ends_with("\\{\\\u{2060}c&H0000FF&\\}x"));
        assert_eq!(event.matches('{').count() - event.matches("\\{").count(), 1); // only the style block
    }

    #[test]
    fn texts_sit_where_the_page_put_them() {
        let (caption, res_x) = ass_event(TextKind::Caption, "Saka", 1600.0, 900.0);
        assert_eq!(res_x, 1280);
        assert!(caption.starts_with("{\\an2\\pos(640,662)")); // centred, 8% up from the bottom
        assert!(caption.contains("\\fs27.2")); // 34px (the most) on a 900px-high box, in 720ths
        let (badge, _) = ass_event(TextKind::Badge, "Freeze frame · 2.0s", 1600.0, 900.0);
        assert!(badge.starts_with("{\\an7\\pos(11,10)"));
        assert!(badge.contains("\\3c&H35F1C8&")); // the page's lime, #c8f135
    }
}
