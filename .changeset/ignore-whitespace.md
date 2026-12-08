---
"hunkdiff": minor
---

VCS adapters can now report whitespace-ignoring diffs, list whitespace-only files in place, and order extra files (extension API 34).

Notes on a file left with no diff hunks, such as a mode-only change, now stay drawn beneath its row in line order in the terminal and the browser, stay reachable with next/previous note, are listed to agents as file-level notes, and open with `hunk session navigate --comment <id>`.

Reloads that change only how a file's diff is shown now keep notes and loaded source, keep an open draft's text with the draft drawn where its note would be (beneath a file left with no hunks too), and return the selection and the gaps it had expanded when that diff comes back; a real edit still marks notes stale and closes drafts, and the terminal says when a closed draft held text and hands the keyboard back to the review.
