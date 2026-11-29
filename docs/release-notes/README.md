# Release notes

The text of each GitHub release lives here and is reviewed like code. The release workflow publishes
`v<version>.md` as the body of the release for tag `v<version>`, so it needs no hand edits afterwards.

- `next.md` collects changes for the next update as they land. When the owner says to release, rename it to
  `v<version>.md`, replace every `X.Y.Z`, and start a fresh `next.md` from it.
- Write for users, not developers: what they can now do, and what was broken and is now fixed. Leave out
  internal refactors and test-only changes.
- Keep the same order every time: a one-line summary, Download table, Homebrew/WinGet lines, first-launch note,
  What's new, Fixes, then the folded "Other files" table.
- Only describe what is in that version. Check each claim against the tagged code.
- `clipmaker-legacy-banner.md` goes at the top of the old ClipMaker v1.x releases, which stay published.
