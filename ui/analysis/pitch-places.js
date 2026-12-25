/**
 * A pitch map is laid out for one height, with its title and note placed as fractions of it. The page draws the
 * map taller on a wide screen; this keeps the title and note the same number of pixels from the pitch, so the
 * title does not slide down onto the "ATTACK ->" label. `from` is the height it was laid out for. Returns the
 * parts of the layout to replace.
 */
export const keepPlaces = (layout, height, margin, from = layout.height || height) => {
  const plot = (total) => Math.max(1, total - (margin.t ?? 100) - (margin.b ?? 80));
  const places = {};
  if (Number.isFinite(layout.title?.y)) {
    places.title = { ...layout.title, y: 1 - (1 - layout.title.y) * (from / height) };
  }
  if (layout.annotations) {
    places.annotations = layout.annotations.map((note) => (note.yref === "paper" && note.y < 0
      ? { ...note, y: note.y * (plot(from) / plot(height)) } : note));
  }
  return places;
};
