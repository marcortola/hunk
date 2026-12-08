---
"hunkdiff": minor
---

VCS adapters can now report whitespace-ignoring diffs, list whitespace-only files in place, and order extra files (extension API 34).

Notes on a file left with no diff hunks, such as a mode-only change, now stay drawn beneath its row in the terminal and the browser, stay reachable with next/previous note, are listed to agents as file-level notes, and open with `hunk session navigate --comment <id>`.

Notes, drafts, the selection and loaded source now survive reloads that change only how a file's diff is shown, while a real edit still marks notes stale.
