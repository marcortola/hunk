---
"hunkdiff": minor
---

VCS adapters can now review with whitespace ignored (extension API version 34). `options.whitespace` asks an adapter for `"show"`, `"ignore-space-change"` or `"ignore-all-space"`, and the result's `whitespace` field acknowledges the mode the diff applied. A file whose only changes the mode ignores stays listed in place as a skipped entry with the new `"whitespace-only"` reason and optional `oldObjectId`/`newObjectId` blob ids, shown as "Only whitespace changed." The result's optional `fileOrder` places extra files among the patch's files, and a skip reason Hunk does not know renders as a neutral placeholder instead of a too-large one.
