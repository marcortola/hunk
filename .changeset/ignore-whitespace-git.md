---
"hunkdiff": minor
---

Git reviews can now ignore whitespace: `hunk diff`, `hunk show` and `hunk stash show` take `--whitespace <mode>` (`show`, `ignore-space-change` or `ignore-all-space`) with the `-b` and `-w` shorthands, and the `whitespace` config key sets the default the flag overrides. As with `git diff -w`, files whose only change is whitespace leave the review, while a whitespace-only rename or mode change stays listed with no hunks. The menu bar marks a review that ignores whitespace, and an empty one says so. An agent's `hunk session reload` picks the mode from its own flags, or else from config. Extensions see the requested mode as `options.whitespace` and acknowledge the mode they applied on their patch result, in extension API version 34.
