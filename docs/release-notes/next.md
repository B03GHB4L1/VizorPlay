**VizorPlay X.Y.Z ...** (one line: what's better for users). Already on an earlier version? Click **Update and restart** at the bottom of the app.

<!-- Copy the Download table, Homebrew line, first-launch note and "Other files" table from the last
     release's notes, with X.Y.Z in place of its version. See README.md in this folder. -->

## What's new

- **Split clips on the Filter timeline.** Put the playhead where you want the cut and press **Split** (or `S`). Each part can then be trimmed or removed on its own, and **Undo split** joins them again.
- **Build reels from several searches.** With clips on the Filter timeline, change the filters and press **Add to timeline**: the new clips go after yours, and your trims, splits and order stay. Clips already on the timeline can be added again.
- **Duplicate a clip** (`D`) to show a moment twice or cut it two ways.
- **Find clips can be undone.** Starting a new timeline over an edited one shows **Undo new timeline**.
- **Arrange the Filter timeline your way.** Drag clips into a new order (or `Alt`+arrow keys), sort by match time, player or action, remove repeated moments, and add or take seconds from every ticked clip at once. Choose whether added clips go at the end or after the clip in the player.
- **Clips from any moment.** **New clip from a moment** makes a clip at a match time you type (such as 67:30 in the second half) or around the playhead, without needing an event.
- **Name and effects for each clip.** Rename a clip and show the name on the video, play it at 0.75×, 0.5× or 0.25×, or hold a freeze frame. The player shows them as the export will.
- **Title cards and fades.** Reels can open and close with a card (the teams and score in one click) and fade between clips.
- **Several timelines per project.** Save the timeline under a name, then open it again or add it to another. Timelines can also be saved and opened as CSV clip lists to share or edit in a spreadsheet.
- **Export clips as GIFs.** Choose **GIF** as the format to make a reel or each clip a GIF, at Small, Standard or High quality or your own size, frame rate and colours, looping or playing once. VizorPlay shows how big each GIF will be and how long it will take, warns about long or large GIFs, and asks before making a very heavy one. GIFs have no sound.
- **Cover part of the picture.** **Cover** under the Intake and Filter players adds boxes that blur or black out part of the picture. Drag to move them, drag a corner to resize, and remove them with one click. They are kept with the match and applied to every clip, reel, GIF and preview cut from it.
- **Any shape can be a magnifier.** In Annotate, give the magnifier any shape (a rectangle, triangle, star and more), or tick **Magnify what is under it** on any shape or zone. A magnifier now enlarges the drawings under it as well as the picture, and **Bring to front** and **Send to back** choose which drawings those are.
- **Clearer pass networks, one team at a time.** Show both teams or just one, and save that team's network as its own picture or GIF. Each network now follows its own team's substitutions, with a heading that gives the minutes covered and the number of passes. Choose before the first substitution, after the first, after the last, or the full match.
- **Watch full screen.** Every player (Intake, Code, Filter, Analyst and Tactical) has a full-screen button, with its own controls along the bottom. `Esc` leaves; in Filter and Intake `F` toggles it.
- **Made for large screens.** On 2K, 4K and ultrawide monitors every screen now fills the window, with larger text, controls and video, instead of a small column in the middle.

## Fixes

- Filter: the video no longer grows or shrinks, and the timeline no longer jumps, as you go from clip to clip.
- Analyst and Tactical Lab: the scroll bar is back at the edge of the window.
- Scrolling past the top or bottom of a screen no longer makes the page bounce behind the video.
- Analyst and Tactical Lab charts no longer show as black boxes while they load.
- Intake: the green SCRUB badge no longer stays behind, or sits in the corner of the window, when the page scrolls.
- Windows: a screen could now and then open without its data ("Setup needs attention") because the system dropped one of its many connections to the engine. Screens now use a few connections and keep them open.
- Tactical Lab: a pitch map's title no longer runs into the "ATTACK ->" label on a wide window, and the list for analysing several matches shows more of them at once.
- Tactical Lab Video Lab: reel moments whose clips overlap, such as two events in the same second, play once as one clip instead of repeating the same footage. The list marks them and the reel length counts them once.
- Filter: the title cards settings sit in rows again instead of being squeezed into narrow columns.
- Clicking a clip on the Filter timeline after lengthening or shortening it now plays that clip, not the first clip.
- Linux: captions and title cards are drawn with the system's FFmpeg, which the .deb now installs, because the FFmpeg bundled for Linux cannot draw text.
