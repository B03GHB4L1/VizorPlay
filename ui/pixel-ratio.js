/**
 * How many of the display's pixels one CSS pixel is, for canvases that are to be sharp.
 * The app shows its pages larger in a large window (fit_page in src-tauri/src/lib.rs). On Windows
 * `devicePixelRatio` has that in it. The web views of macOS and Linux leave it out, so there it is read from
 * the window's width, which is not in the page's enlarged pixels.
 */
export const pixelRatio = (view = window) => {
  const ratio = view.devicePixelRatio || 1;
  if (/Chrome\//.test(view.navigator?.userAgent || "")) return ratio;
  const zoom = view.outerWidth / view.innerWidth;
  return zoom > 1.05 && zoom <= 2.6 ? ratio * Math.round(zoom * 10) / 10 : ratio;
};
