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
  appear over the video now and then use the **stand-in** instead: a copy, in the page, of the picture as it is on
  screen (`player_shown`: cover boxes and texts included, at the size shown), which shows while the native picture
  is hidden.
- **Scrolling.** The native picture is a layer of its own and cannot move in step with the page, so the same
  stand-in shows while the page moves the video. Paused, a copy is kept ready under the picture, so the change is
  at once. Playing, copies are made (about 30 a second) from a press or a turn of the wheel until 0.6 s after it;
  the picture gives way when the first has been painted, so it can trail the page for the first few frames.
- **Large windows.** `fit_page` (`src-tauri/src/lib.rs`) shows the page up to 2.5 times as large, in steps of a
  tenth, once the window is larger than 1600 by 800. On Windows the page's `devicePixelRatio` has that in it; on
  macOS it does not, so the player multiplies the page's places by it (`page_units`).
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
- **No bounce.** Pages do not rubber-band past their ends (`overscroll-behavior: none` on `html` in `ui/design.css`):
  the page cannot read how far it has bounced, so the native picture could not follow.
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
| Intake | Open a match video; preview shows its first frame; duration shown | Works in the installed Windows app (launch test); on a Mac, unit tested only |
| Intake | Play/pause button and keyboard shortcut | The button works in the installed Windows app (launch test); the shortcut, and Macs, unit tested only |
| Intake | Scrub bar seeks; time shown while scrubbing | Wired, unit tested; not yet run in the installed app |
| Intake | Step back/forward by one frame, by the measured frame length | One frame forward works in the installed Windows app (launch test); back, and Macs, not yet run in the integrated app |
| Intake | Step by a number of seconds | Wired, unit tested; not yet run in the installed app |
| Intake | Playback speed menu, kept across files | Wired, unit tested; not yet run in the installed app |
| Intake | Mute button | Wired, unit tested; not yet run in the installed app |
| Intake | Set a period's kickoff to the current time | Wired, unit tested; not yet run in the installed app |
| Intake | Loading progress over the frame while a file opens | Picture hidden until the first frame, so the note shows; not yet run in the installed app |
| Intake | Placeholder pitch drawing when there is no video | Unchanged: the picture is hidden while there is no video (unit tested) |
| Intake | Clearing the video when the project changes | Wired, unit tested; not yet run in the installed app |
| Intake | Frame-exact time from frame callbacks | Wired, unit tested; not yet run in the installed app |
| Code | Load the project's video; swap source keeping time and play state | Wired, unit tested; not yet run in the installed app |
| Code | Event times taken from the current position | Wired, unit tested; not yet run in the installed app |
| Code | Scrub, seek by seconds, play/pause | Wired, unit tested; not yet run in the installed app |
| Code | Jump to an event's start or end; nudge an edge | Wired, unit tested; not yet run in the installed app |
| Code | Clock and period shown for the current time | Wired, unit tested; not yet run in the installed app |
| Code | Frame length measured from frame callbacks | Frame numbers come from the frame rate; unit tested, not yet run in the installed app |
| Code | Live recording played while it records (stays on `<video>` with MediaSource) | The element goes back to the web view's player while live; unit tested, not yet run in the installed app |
| Code | A saved live recording plays like any other file | Wired, unit tested; not yet run in the installed app |
| Filters | Show a clip: seek to its start, play to its end and stop | Wired: libmpv pauses by itself on the clip's last frame (`pauseAt`, checked each frame in the player's event thread), no jump back; unit tested; not yet run in the installed app |
| Filters | Playhead follows playback | Wired (the element's time and play/pause events); not yet run in the installed app |
| Filters | Trim a clip's edges to the current time, with and without seeking | Wired: keyframe jumps while an edge is dragged, the exact frame when it is let go; not yet run in the installed app |
| Filters | Step through a clip; change clips while playing | Wired: "Play all" carries on from the pause point into the next clip; not yet run in the installed app |
| Filters | Converted fallback file when a source cannot be played | libmpv opens every file, so there is no freeze watch; a rendered clip still plays when the preview cannot. Viewer messages hide the picture so they can be read |
| Intake, Filters | Cover boxes over the playing video, blurred or black, as the export draws them | Drawn by the player's shader; checked on this PC with the LGPL libmpv build and in the Windows launch test (the shader's passes run); edited over a still of the frame |
| Filters | Clip title and freeze badge over the video | Drawn by the player (mpv OSD), mirrored from the page's own elements; unit tested; the launch test draws a caption |
| Annotate | Sequence playback across clips, cutting at the right frame | Not moved: Annotate plays with the web view's player, as before |
| Annotate | Preloaded next clip, so a cut does not stall | Not moved: Annotate plays with the web view's player, as before |
| Annotate | Drawings shown over the playing video | Not moved: Annotate plays with the web view's player, as before |
| Annotate | Pitch colours from the frame | Not moved: Annotate plays with the web view's player, as before |
| Annotate | Player cut-outs from the frame | Not moved: Annotate plays with the web view's player, as before |
| Annotate | Tracker reading frames | Not moved: Annotate plays with the web view's player, as before |
| Annotate | Magnifier and spotlight drawn from the frame | Not moved: Annotate plays with the web view's player, as before |
| Annotate | Still frame and frame capture for export | Not moved: Annotate plays with the web view's player, as before |
| Annotate | Mute carried over between clips | Not moved: Annotate plays with the web view's player, as before |
| All | Menus, toasts and dialogs over the video stay visible | Built: the picture gives way to anything listed in `ui/player.js` (`OVER_PAGE`, `MENUS`, `NOTES`), over a copy of what is on screen that is ready before the menu shows. Unit tested; the Windows launch test covers a menu over a paused video. A new menu has to be added to those lists. Not yet run on a Mac |
| All | Video follows window resize, scroll, layout changes and full screen | Placement follows the element every frame; while the page scrolls, a copy in the page stands in (see Scrolling). The Windows launch test covers scrolling a paused video and a window of 2560 by 1400. Under the fixed top bar or footer the picture is cut off at their edge (`BARS` in `ui/player.js`): unit tested, tried on this PC with the LGPL libmpv, and in the Windows launch test. Not yet run on a Mac |
| All | Keyboard shortcuts work while the video has the pointer | Built on Windows: the picture is a disabled window, so the page keeps the mouse and keyboard. On a Mac the view around the picture passes clicks to the page. Neither tried by hand in the installed app |
| All | Clear message and `<video>` fallback when libmpv cannot load | Built and unit tested |
| All | Linux unchanged | Built and unit tested; Rust check runs on Linux |
| Packaging | libmpv, its DLLs and licence notices in the Windows installer | Done: the Windows launch test plays, steps and draws with it (E2E 50995394952, 22 December 2026) |
| Packaging | libmpv and licence notices in the Mac app (Apple Silicon and Intel) | Done: both disk images passed their launch tests, which require the page to report the app's player (50871308088 and 50871314965, commit a45e9f0, 21 December 2026) |
| Packaging | Homebrew app (built from source on the user's Mac) | Built: the formula downloads the tested libmpv from the release and bundles it (`packaging/libmpv/archive.py`); the Homebrew job requires the app to report its own player. Passed on 22 December 2026 on an Apple Silicon Mac: installed, upgraded and opened with its own player |
| Licence | VizorPlay's licence allows what the LGPL requires (modifying libmpv, reverse engineering to debug it) | Done: an exception from B4L1 in `LICENSE` (above the unchanged PolyForm text), covering every VizorPlay licence; tested |
| Packaging | Packaged-app launch tests on Windows and macOS play a file | Windows: done (plays the match video). Mac: the app must report its own player; the test does not play a file yet |

## Where it stands (22 December 2026)

- The engine side, the native player (`src-tauri/src/player.rs`) and the page side (`ui/player.js`) are built,
  with unit tests. Intake, Code and Filters use them; Annotate, Analyst and Tactical keep the web view's player.
- The Windows installer and both Mac apps bundle libmpv with its notice (`NOTICE.txt`), the LGPL text and each
  library's own licence. The Homebrew formula downloads the same player from the release and bundles it in the
  app it builds. On an Intel Mac it does so only when the Intel disk image passed.
- Menus, dialogs and notes that open over the video show over a copy of the picture. The cover boxes, clip title
  and freeze badge are drawn by the player.
- The proof of concept was tested by hand on Windows, Apple Silicon and Intel. The integrated app has only been
  through the launch tests: rows that say "not yet run in the installed app" need a try by hand before release.
