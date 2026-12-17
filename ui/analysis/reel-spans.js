// Video Lab reel: picked moments whose clip windows overlap in the same match
// period play once, as one clip (the server cuts them the same way).

// rows: moment rows with {pick, part, at}; returns clips in play order, each
// {start, end, picks} in match seconds.
export function reelClips(rows, before, after) {
  const timed = (row) => row.at !== null && row.at !== "" && Number.isFinite(Number(row.at));
  // A moment without a clock is its own clip, never joined and never dropped.
  const clips = rows.filter((row) => !timed(row)).map((row) => ({ part: null, start: 0, end: before + after, picks: [row.pick] }));
  const ordered = rows
    .filter(timed)
    .map((row, index) => ({ row, index }))
    .sort((a, b) => String(a.row.part).localeCompare(String(b.row.part)) || a.row.at - b.row.at || a.index - b.index);
  for (const { row } of ordered) {
    const start = Math.max(0, row.at - before);
    const end = row.at + after;
    const last = clips[clips.length - 1];
    if (last && last.part !== null && last.part === String(row.part) && start <= last.end) {
      last.end = Math.max(last.end, end);
      last.picks.push(row.pick);
    } else {
      clips.push({ part: String(row.part), start, end, picks: [row.pick] });
    }
  }
  return clips;
}

// Total running time of the clips, in seconds.
export const reelSeconds = (clips) => clips.reduce((total, clip) => total + (clip.end - clip.start), 0);
