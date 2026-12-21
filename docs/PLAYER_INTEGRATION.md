# Moving playback to libmpv

The libmpv proof of concept (branch `poc/libmpv`) met its goals on Windows and on Apple Silicon and Intel Macs.
This document is the plan for putting it in the app, and the checklist that has to be complete before it ships.

## Decisions already made

- **Windows and macOS play with libmpv. Linux keeps the web view's `<video>`**: it never had the buffering and
  converting problems the other two had.
- **Decoding.** Windows and Intel Macs decode in hardware (`auto-safe`, `videotoolbox`). Apple Silicon decodes in
  software and switches to VideoToolbox only if frames drop during playback. Speed comes first everywhere.
- **Licence.** Only the LGPL builds from `packaging/libmpv` ship (FFmpeg without GPL parts, mpv with
  `-Dgpl=false`). CI fails if a build is not LGPL. libmpv stays a separate, replaceable library, and its licence
  text, sources and our patch go with the app.
- **No release** until the user asks for one, together with the other unreleased features.

## How it fits together

### Native side (`src-tauri/src/player/`)

- One mpv instance per window, created when a screen first asks for it and destroyed when that screen goes away.
  The PoC engine (`mpv_poc.rs`) moves here, minus the test-only commands.
- **Where the picture goes.** The PoC showed that on Windows a video window behind a transparent WebView2 does not
  render, so the video is a native child window **above** the page:
  - Windows: a child HWND (`vo=gpu`, `wid`).
  - macOS: an NSView with mpv's OpenGL render API (`vo=libmpv`).
- **HTML above the video.** Anything the page must draw over the picture goes in a transparent overlay window
  owned by the main window, as the PoC's Annotate overlay did. Screens that only need a menu, toast or dialog to
  appear over the video now and then use the **still cover** instead: the player grabs the current frame, shows it
  as an image in the page where the video was, and hides the native window until the overlap ends.
- **Drawn by the player.** What sits on the picture while it plays is drawn by libmpv itself
  (`src-tauri/src/overlay.rs`):
  - cover boxes: a GPU shader made for the match's boxes, blurring a copy of the picture 90 pixels high at the
    export's strength, or filling black;
  - the clip's title and the freeze badge: mpv OSD text (libass), at the page's sizes and places.

  While boxes are edited, the page shows a still of the frame (the decoded picture, without them) under its own
  boxes. Frame grabs (Frame to Annotate, colours, stills) are always the decoded picture, without the drawing.
- **Events.** Time, duration, pause, speed, seeking, end of file and errors are observed in mpv and sent to the
  page as one event stream per instance, at least once per displayed frame while playing, so timing checks such as
  "stop at the clip's end" stay as tight as they are with `<video>`.
- **Back step** uses the PoC's order: a near exact seek, then 1.5 and 2.5 frames back from a keyframe, and mpv's
  `frame-back-step` only as the last resort.

### Page side (`ui/player/`)

- `createPlayer(videoElement)` returns an object with the parts of the `<video>` interface the screens use:
  `src`, `currentTime`, `duration`, `paused`, `ended`, `play()`, `pause()`, `playbackRate`,
  `defaultPlaybackRate`, `muted`, `volume`, `readyState`, `videoWidth`, `videoHeight`, `load()`,
  `removeAttribute("src")`, `addEventListener` for the standard media events, and `requestVideoFrameCallback`.
  On Linux, or if libmpv cannot be loaded, it returns the element itself, so each screen changes in one place.
- The element stays in the page as the placeholder whose position and size the native window follows (resize,
  scroll, layout changes, full screen).
- **Pixels.** `grabFrame()` returns the current frame as an `ImageBitmap` from mpv's `screenshot-raw`. Code that
  draws the video into a canvas calls it instead of `drawImage(video)`.
- **If libmpv is missing or fails to load**, the screen says so and plays with `<video>`. It never falls back
  silently.

## Order of work

1. Engine and page component, with unit tests, behind the platform adapter.
2. Intake (main screen): nothing is drawn over the video except the placeholder before a video is chosen.
3. Code screen.
4. Filters screen.
5. Annotate: overlay window for drawings, `grabFrame` for pixel reads, two-clip cuts.
6. Packaging: libmpv and its notices in the Windows installer and the Mac app, launch tests on both.
7. The stall guard, codec check and conversion stay for Linux and for the `<video>` fallback only.

## Parity checklist

Each item is checked against today's `<video>` player on the same files. "Done" means verified on Windows and on a
Mac, not just written.

| Screen | Behaviour today | Status |
|---|---|---|
| Intake | Open a match video; preview shows its first frame; duration shown | Wired, unit tested; not yet run with libmpv in the app |
| Intake | Play/pause button and keyboard shortcut | Wired, unit tested; not yet run with libmpv in the app |
| Intake | Scrub bar seeks; time shown while scrubbing | Wired, unit tested; not yet run with libmpv in the app |
| Intake | Step back/forward by one frame, by the measured frame length | Wired to libmpv's exact steps; not yet run in the app |
| Intake | Step by a number of seconds | Wired, unit tested; not yet run with libmpv in the app |
| Intake | Playback speed menu, kept across files | Wired, unit tested; not yet run with libmpv in the app |
| Intake | Mute button | Wired, unit tested; not yet run with libmpv in the app |
| Intake | Set a period's kickoff to the current time | Wired, unit tested; not yet run with libmpv in the app |
| Intake | Loading progress over the frame while a file opens | Picture hidden until the first frame, so the note shows; not yet run in the app |
| Intake | Placeholder pitch drawing when there is no video | Not started |
| Intake | Clearing the video when the project changes | Wired, unit tested; not yet run with libmpv in the app |
| Intake | Frame-exact time from frame callbacks | Wired, unit tested; not yet run with libmpv in the app |
| Code | Load the project's video; swap source keeping time and play state | Wired, unit tested; not yet run with libmpv in the app |
| Code | Event times taken from the current position | Wired, unit tested; not yet run with libmpv in the app |
| Code | Scrub, seek by seconds, play/pause | Wired, unit tested; not yet run with libmpv in the app |
| Code | Jump to an event's start or end; nudge an edge | Wired, unit tested; not yet run with libmpv in the app |
| Code | Clock and period shown for the current time | Wired, unit tested; not yet run with libmpv in the app |
| Code | Frame length measured from frame callbacks | Frame numbers come from the frame rate; unit tested, not yet run in the app |
| Code | Live recording played while it records (stays on `<video>` with MediaSource) | The element goes back to the web view's player while live; unit tested, not yet run in the app |
| Code | A saved live recording plays like any other file | Wired, unit tested; not yet run with libmpv in the app |
| Filters | Show a clip: seek to its start, play to its end and stop | Wired: libmpv pauses by itself on the clip's last frame (`pauseAt`, checked each frame in the player's event thread), no jump back; unit tested; not yet run with libmpv in the app |
| Filters | Playhead follows playback | Wired (the element's time and play/pause events); not yet run with libmpv in the app |
| Filters | Trim a clip's edges to the current time, with and without seeking | Wired: keyframe jumps while an edge is dragged, the exact frame when it is let go; not yet run with libmpv in the app |
| Filters | Step through a clip; change clips while playing | Wired: "Play all" carries on from the pause point into the next clip; not yet run with libmpv in the app |
| Filters | Converted fallback file when a source cannot be played | libmpv opens every file, so there is no freeze watch; a rendered clip still plays when the preview cannot. Viewer messages hide the picture so they can be read |
| Intake, Filters | Cover boxes over the playing video, blurred or black, as the export draws them | Drawn by the player's shader; checked on this PC with the LGPL libmpv build and in the Windows launch test (the shader's passes run); edited over a still of the frame |
| Filters | Clip title and freeze badge over the video | Drawn by the player (mpv OSD), mirrored from the page's own elements; unit tested; the launch test draws a caption |
| Annotate | Sequence playback across clips, cutting at the right frame | Not started |
| Annotate | Preloaded next clip, so a cut does not stall | Not started |
| Annotate | Drawings shown over the playing video | Not started |
| Annotate | Pitch colours from the frame | Not started |
| Annotate | Player cut-outs from the frame | Not started |
| Annotate | Tracker reading frames | Not started |
| Annotate | Magnifier and spotlight drawn from the frame | Not started |
| Annotate | Still frame and frame capture for export | Not started |
| Annotate | Mute carried over between clips | Not started |
| All | Menus, toasts and dialogs over the video stay visible | Not started |
| All | Video follows window resize, scroll, layout changes and full screen | Placement follows the element every frame; not yet run in the app |
| All | Keyboard shortcuts work while the video has the pointer | Not started |
| All | Clear message and `<video>` fallback when libmpv cannot load | Built and unit tested |
| All | Linux unchanged | Built and unit tested; Rust check runs on Linux |
| Packaging | libmpv, its DLLs and licence notices in the Windows installer | Built (`packaging/libmpv/stage.py`, `src-tauri/libmpv-windows.json`); launch test plays and steps a frame with it; CI result pending |
| Packaging | libmpv and licence notices in the Mac app (Apple Silicon and Intel) | Built (`Contents/Frameworks`, notices in `Contents/Resources/libmpv`); launch test checks the page reports the app's player; CI result pending |
| Packaging | Homebrew app (built from source on the user's Mac) | Not started: it has no libmpv, so it plays with the web view's player and says so |
| Licence | VizorPlay's licence allows what the LGPL requires (modifying libmpv, reverse engineering to debug it) | Done: an exception from B4L1 in `LICENSE` (above the unchanged PolyForm text), covering every VizorPlay licence; tested |
| Packaging | Packaged-app launch tests on Windows and macOS play a file | Not started |

## Where it stands (20 December 2026)

- The engine side, the native player (`src-tauri/src/player.rs`) and the page side (`ui/player.js`) are built,
  with unit tests. Intake, Code and Filters use them.
- The Windows installer and both Mac apps bundle libmpv with its notice (`NOTICE.txt`), the LGPL text and each
  library's own licence. The Homebrew app does not yet: it shows the "video player could not start" message and
  plays with the web view's player.
- Page content drawn over the video box (menus, toasts) is hidden under the native picture until the still cover
  and overlay window are wired. The cover boxes, clip title and freeze badge are drawn by the player instead.
- The launch tests check the packaged app's own player: Windows plays the match video and steps a frame with it;
  the Mac test checks the page reported the app's player and logs libmpv's load result (`app.log`).
