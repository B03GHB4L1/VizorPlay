import assert from "node:assert/strict";
import { test } from "node:test";
import { pixelRatio } from "../ui/pixel-ratio.js";

const view = (devicePixelRatio, outerWidth, innerWidth, userAgent) => ({ devicePixelRatio, outerWidth, innerWidth, navigator: { userAgent } });
const WEBKIT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const WEBVIEW2 = `${WEBKIT} Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0`;

test("canvases are as sharp as the display where the page is shown larger", () => {
  assert.equal(pixelRatio(view(1, 2560, 1600, WEBKIT)), 1.6); // the web view leaves the page's zoom out
  assert.equal(pixelRatio(view(2, 1440, 1440, WEBKIT)), 2);
  assert.equal(pixelRatio(view(1, 1456, 1440, WEBKIT)), 1); // a window border is no zoom
  assert.equal(pixelRatio(view(1, 0, 1440, WEBKIT)), 1);
  assert.equal(pixelRatio(view(1.6, 2576, 1600, WEBVIEW2)), 1.6); // Windows has it in already
  assert.equal(pixelRatio(view(undefined, 1440, 1440, undefined)), 1);
});
