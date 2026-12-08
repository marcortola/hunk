import { describe, expect, test } from "bun:test";
import {
  createTestReviewState,
  createTestStoredNote,
} from "../../../../../test/helpers/review-store-helpers";
import { createTestReviewFile } from "../../../../../test/helpers/review-store-helpers";
import { reduceReviewState } from "./reducer";
import { createInitialReviewState, type ReviewState } from "./state";
import type { ReviewFile } from "./types";
import {
  isReviewGapExpanded,
  remapReviewSelectionForBasisChange,
  reviewFileKeysWithRetiredExpansion,
  reviewFileKeysWithRetiredSource,
  reviewFileMatchesFilter,
  selectActiveEditableReviewNoteId,
  selectActiveReplyableReviewNoteId,
  selectActiveRevealNoteId,
  selectActiveStoredReviewNote,
  selectActiveFileLevelNoteRefusal,
  selectNavigableStoredReviewNotes,
  selectExpandedGapIdsByFileKey,
  selectFallbackFileKey,
  selectNearestShownFileKey,
  selectNormalizedSelection,
  selectNotesByHunk,
  selectReviewFileByKey,
  selectReviewGapForSelection,
  selectReviewNavigationFiles,
  selectStoredReviewNotes,
  selectThreadedStoredReviewNotes,
  selectVisibleThreadedStoredReviewNotes,
  resolveReviewRevealNoteId,
  selectRevealTarget,
  selectVisibleReviewFiles,
} from "./selectors";
import { REVIEW_FILE_JUMP_HUNK_INDEX } from "./navigation";

describe("file selectors", () => {
  test("resolve a file by key and reject an unknown one", () => {
    const state = createTestReviewState();

    expect(selectReviewFileByKey(state, "beta")?.key).toBe("beta");
    expect(selectReviewFileByKey(state, "missing")).toBeUndefined();
    expect(selectReviewFileByKey(state, null)).toBeUndefined();
  });
});

describe("file retirement policies", () => {
  test("retire source and expansion for files that left the review or changed source", () => {
    const previous = createTestReviewState([
      { key: "alpha", sourceIdentity: "source-1" },
      { key: "beta", sourceIdentity: "source-1" },
      { key: "gamma" },
    ]).document;
    const next = createTestReviewState([
      { key: "alpha", sourceIdentity: "source-1" },
      { key: "beta", sourceIdentity: "source-2" },
      { key: "delta" },
    ]).document;

    expect([...reviewFileKeysWithRetiredSource(previous, next)]).toEqual(["beta", "gamma"]);
    expect([...reviewFileKeysWithRetiredExpansion(previous, next)]).toEqual(["beta", "gamma"]);
  });

  // Intent: a reload that reshapes the diff of the same blobs reads the same source, but its
  // gap ids name positions between other hunks.
  test("keep loaded source but retire expansion when only the diff content changed", () => {
    const previous = createTestReviewState([
      { key: "alpha", sourceIdentity: "source-1", contentIdentity: "content-1" },
    ]).document;
    const next = createTestReviewState([
      { key: "alpha", sourceIdentity: "source-1", contentIdentity: "content-2" },
    ]).document;

    expect([...reviewFileKeysWithRetiredSource(previous, next)]).toEqual([]);
    expect([...reviewFileKeysWithRetiredExpansion(previous, next)]).toEqual(["alpha"]);
  });

  test("retire nothing when the same content is reloaded", () => {
    const document = createTestReviewState([{ key: "alpha", sourceIdentity: "source-1" }]).document;

    expect([...reviewFileKeysWithRetiredSource(document, document)]).toEqual([]);
    expect([...reviewFileKeysWithRetiredExpansion(document, document)]).toEqual([]);
  });
});

/**
 * Build one file whose hunks cover the given new-side ranges, old-side ranges offset by 100 so
 * a test can tell which side the policy read.
 */
function createTestRangedReviewFile(
  ranges: ReadonlyArray<readonly [number, number]>,
  facts: { contentIdentity: string; revisionIdentity?: string; deleted?: boolean },
): ReviewFile {
  const file = createTestReviewFile({
    key: "alpha",
    hunkCount: ranges.length,
    contentIdentity: facts.contentIdentity,
    ...(facts.revisionIdentity !== undefined ? { revisionIdentity: facts.revisionIdentity } : {}),
  });
  return {
    ...file,
    changeKind: facts.deleted ? "deleted" : file.changeKind,
    hunks: file.hunks.map((hunk, index) => {
      const [start, end] = ranges[index]!;
      return {
        ...hunk,
        additionStart: start,
        additionCount: end - start + 1,
        deletionStart: start + 100,
        deletionCount: end - start + 1,
      };
    }),
  };
}

describe("selection remap on a basis-only reload", () => {
  const shown = [
    [1, 3],
    [11, 13],
    [21, 23],
  ] as const;

  test.each([
    [
      "the first hunk overlapping the selected lines",
      1,
      [
        [1, 3],
        [12, 25],
      ],
      1,
    ],
    [
      "the nearest hunk when none overlaps",
      2,
      [
        [5, 8],
        [30, 32],
      ],
      1,
    ],
    [
      "the earlier hunk when two are equally near",
      1,
      [
        [1, 6],
        [18, 20],
      ],
      0,
    ],
  ] as const)("moves to %s", (_case, selectedHunk, nextRanges, expectedHunk) => {
    const previous = createTestRangedReviewFile(shown, {
      contentIdentity: "content:shown",
      revisionIdentity: "revision:1",
    });
    const next = createTestRangedReviewFile(nextRanges, {
      contentIdentity: "content:ignored",
      revisionIdentity: "revision:1",
    });

    expect(
      remapReviewSelectionForBasisChange(
        {
          document: { files: [previous] },
          selection: { fileKey: "alpha", hunkIndex: selectedHunk },
        },
        { files: [next] },
      ).selection,
    ).toEqual({ fileKey: "alpha", hunkIndex: expectedHunk });
  });

  test("reads a deleted file's lines on the old side", () => {
    const previous = createTestRangedReviewFile(shown, {
      contentIdentity: "content:shown",
      revisionIdentity: "revision:1",
      deleted: true,
    });
    const reshaped = createTestRangedReviewFile(
      [
        [1, 3],
        [50, 52],
      ],
      {
        contentIdentity: "content:ignored",
        revisionIdentity: "revision:1",
        deleted: true,
      },
    );
    // The new side points at the first hunk; the old side, which a deleted file has, at the second.
    const [first, second] = reshaped.hunks;
    const next = {
      ...reshaped,
      hunks: [
        { ...first!, deletionStart: 150 },
        { ...second!, deletionStart: 101 },
      ],
    };

    expect(
      remapReviewSelectionForBasisChange(
        { document: { files: [previous] }, selection: { fileKey: "alpha", hunkIndex: 0 } },
        { files: [next] },
      ).selection,
    ).toEqual({ fileKey: "alpha", hunkIndex: 1 });
  });

  test.each([
    [
      "the blobs changed",
      "revision:2",
      "content:ignored",
      [
        [1, 3],
        [12, 25],
      ],
      1,
    ],
    [
      "the revision is unknown",
      undefined,
      "content:ignored",
      [
        [1, 3],
        [12, 25],
      ],
      1,
    ],
    [
      "the diff is unchanged",
      "revision:1",
      "content:shown",
      [
        [1, 3],
        [12, 25],
      ],
      1,
    ],
    [
      "the selected hunk did not exist",
      "revision:1",
      "content:ignored",
      [
        [1, 3],
        [12, 25],
      ],
      7,
    ],
  ] as const)(
    "keeps the selection when %s",
    (_case, revisionIdentity, contentIdentity, nextRanges, selectedHunk) => {
      const previous = createTestRangedReviewFile(shown, {
        contentIdentity: "content:shown",
        revisionIdentity: "revision:1",
      });
      const next = createTestRangedReviewFile(nextRanges, {
        contentIdentity,
        ...(revisionIdentity !== undefined ? { revisionIdentity } : {}),
      });
      const state = {
        document: { files: [previous] },
        selection: { fileKey: "alpha", hunkIndex: selectedHunk },
      };

      expect(remapReviewSelectionForBasisChange(state, { files: [next] }).selection).toBe(
        state.selection,
      );
    },
  );

  test("selects a file left with no hunks at its file jump", () => {
    const previous = createTestRangedReviewFile(shown, {
      contentIdentity: "content:shown",
      revisionIdentity: "revision:1",
    });
    const next = createTestRangedReviewFile([], {
      contentIdentity: "content:skipped",
      revisionIdentity: "revision:1",
    });

    const remap = remapReviewSelectionForBasisChange(
      { document: { files: [previous] }, selection: { fileKey: "alpha", hunkIndex: 2 } },
      { files: [next] },
    );

    expect(remap.selection).toEqual({ fileKey: "alpha", hunkIndex: 0 });
    expect(remap.selectionMemo).toMatchObject({ contentIdentity: "content:shown", hunkIndex: 2 });
  });

  // Intent: a basis round trip returns the reviewer to the hunk they left, even where measuring
  // lines alone would pick a different one, and their own navigation in between wins.
  test("returns to the remembered hunk when its diff comes back, until the reviewer navigates", () => {
    const facts = (contentIdentity: string) => ({
      contentIdentity,
      revisionIdentity: "revision:1",
    });
    const showDiff = createTestRangedReviewFile(shown, facts("content:shown"));
    // One hunk covering the last two, so its lines alone cannot say which one the reviewer left.
    const ignoredDiff = createTestRangedReviewFile(
      [
        [1, 3],
        [11, 23],
      ],
      facts("content:ignored"),
    );
    const skippedDiff = createTestRangedReviewFile([], facts("content:skipped"));
    const reload = (state: ReviewState, file: ReviewFile) =>
      reduceReviewState(state, { type: "document/reconcile", document: { files: [file] } });
    const start = reduceReviewState(createInitialReviewState({ files: [showDiff] }), {
      type: "selection/select",
      fileKey: "alpha",
      hunkIndex: 2,
      reveal: { anchor: "hunk", scrollToNote: false },
    });

    const throughSkipped = reload(reload(reload(start, ignoredDiff), skippedDiff), showDiff);
    const navigated = reload(
      reduceReviewState(reload(start, ignoredDiff), {
        type: "selection/select",
        fileKey: "alpha",
        hunkIndex: 0,
        reveal: { anchor: "none", scrollToNote: false },
      }),
      showDiff,
    );

    expect(reload(reload(start, ignoredDiff), showDiff).selection.hunkIndex).toBe(2);
    expect(throughSkipped.selection.hunkIndex).toBe(2);
    expect(throughSkipped.selectionMemo).toBeUndefined();
    expect(navigated.selection.hunkIndex).toBe(0);
  });

  test("forgets the remembered hunk on a real edit", () => {
    const showDiff = createTestRangedReviewFile(shown, {
      contentIdentity: "content:shown",
      revisionIdentity: "revision:1",
    });
    const ignoredDiff = createTestRangedReviewFile([[1, 23]], {
      contentIdentity: "content:ignored",
      revisionIdentity: "revision:1",
    });
    const editedDiff = createTestRangedReviewFile(shown, {
      contentIdentity: "content:edited",
      revisionIdentity: "revision:2",
    });
    const state = {
      document: { files: [ignoredDiff] },
      selection: { fileKey: "alpha", hunkIndex: 0 },
      selectionMemo: {
        fileKey: "alpha",
        contentIdentity: "content:shown",
        hunkIndex: 2,
        side: "new" as const,
        start: 21,
        end: 23,
      },
    };

    expect(
      remapReviewSelectionForBasisChange(state, { files: [showDiff] }).selection.hunkIndex,
    ).toBe(2);
    expect(remapReviewSelectionForBasisChange(state, { files: [editedDiff] })).toEqual({
      selection: state.selection,
      selectionMemo: undefined,
    });
  });
});

describe("expansion selectors", () => {
  test("report expansion per gap and per file", () => {
    const expanded = [
      { fileKey: "alpha", gapId: "before:1", expanded: true },
      { fileKey: "alpha", gapId: "before:2", expanded: false },
      { fileKey: "beta", gapId: "trailing:0", expanded: true },
    ].reduce(
      (state, gap) => reduceReviewState(state, { type: "expansion/toggle", ...gap }),
      createTestReviewState(),
    );

    expect(isReviewGapExpanded(expanded, "alpha", "before:1")).toBe(true);
    expect(isReviewGapExpanded(expanded, "alpha", "before:2")).toBe(false);
    expect(isReviewGapExpanded(expanded, "gamma", "before:1")).toBe(false);
    expect(selectExpandedGapIdsByFileKey(expanded)).toEqual({
      alpha: new Set(["before:1"]),
      beta: new Set(["trailing:0"]),
    });
  });
});

describe("filter selectors", () => {
  // Intent: one matcher answers for every surface, over every field a reviewer expects.
  test("match a query against path, previous path, and agent summary", () => {
    const file = {
      path: "src/review/stream.ts",
      previousPath: "src/legacy/stream.ts",
      agentSummary: "Rewrites the note placement policy",
    };

    expect(reviewFileMatchesFilter(file, "")).toBe(true);
    expect(reviewFileMatchesFilter(file, "   ")).toBe(true);
    expect(reviewFileMatchesFilter(file, "REVIEW/stream")).toBe(true);
    expect(reviewFileMatchesFilter(file, "legacy")).toBe(true);
    expect(reviewFileMatchesFilter(file, "placement policy")).toBe(true);
    expect(reviewFileMatchesFilter(file, "unrelated")).toBe(false);
  });

  // Intent: a parser's stray line ending must not decide whether a file matches.
  test("normalize paths before matching", () => {
    expect(reviewFileMatchesFilter({ path: "src/alpha.ts\r\n" }, "alpha.ts")).toBe(true);
  });

  test("select visible files and the navigable stream in review order", () => {
    const state = { ...createTestReviewState(["alpha", "beta"]), filter: "beta" };

    expect(selectVisibleReviewFiles(state).map((file) => file.key)).toEqual(["beta"]);
    expect(selectReviewNavigationFiles(state)).toEqual([{ fileKey: "beta", hunkCount: 2 }]);
  });
});

describe("selection selectors", () => {
  // Intent: filtering changes what is browsable, not where the reviewer was looking.
  test("keep a selection the filter hides", () => {
    const state = {
      ...createTestReviewState(["alpha", "beta"]),
      filter: "beta",
      selection: { fileKey: "alpha", hunkIndex: 1 },
    };

    expect(selectNormalizedSelection(state)).toEqual({ fileKey: "alpha", hunkIndex: 1 });
  });

  // Intent: a selection whose file vanished falls back, and reports nothing when it cannot.
  test("fall back only when the document no longer has the selected file", () => {
    const state = {
      ...createTestReviewState(["alpha", "beta"]),
      selection: { fileKey: "vanished", hunkIndex: 3 },
    };

    expect(selectFallbackFileKey(state)).toBe("alpha");
    expect(selectNormalizedSelection(state)).toEqual({ fileKey: "alpha", hunkIndex: 0 });

    const filteredOut = { ...state, filter: "nothing-matches" };
    expect(selectFallbackFileKey(filteredOut)).toBeNull();
    expect(selectNormalizedSelection(filteredOut)).toEqual({ fileKey: null, hunkIndex: 0 });
  });

  // Intent: a file the reader hides by finishing it hands the selection on — forward first,
  // backward at the end, never to a file the filter or the same choice hides — and says
  // "nothing" when every file is hidden.
  test("move a selection off a hidden file to the nearest shown one", () => {
    const state = createTestReviewState(["alpha", "beta", "gamma", "delta"]);

    expect(selectNearestShownFileKey(state, "beta", new Set(["beta", "gamma"]))).toBe("delta");
    expect(selectNearestShownFileKey(state, "delta", new Set(["delta", "gamma"]))).toBe("beta");
    expect(
      selectNearestShownFileKey({ ...state, filter: "alpha" }, "beta", new Set(["beta"])),
    ).toBe("alpha");
    expect(
      selectNearestShownFileKey(state, "alpha", new Set(["alpha", "beta", "gamma", "delta"])),
    ).toBeNull();
    expect(selectNearestShownFileKey(state, "vanished", new Set(["alpha"]))).toBe("beta");
  });

  test("clamp a stale hunk index onto the file it addresses", () => {
    const state = {
      ...createTestReviewState([{ key: "alpha", hunkCount: 2 }]),
      selection: { fileKey: "alpha", hunkIndex: 9 },
    };

    expect(selectNormalizedSelection(state)).toEqual({ fileKey: "alpha", hunkIndex: 1 });
  });
});

describe("reveal selectors", () => {
  test("resolve the selected hunk's canonical line", () => {
    const state = createTestReviewState(["alpha"]);

    expect(selectRevealTarget(state)).toEqual({ side: "new", line: 1 });
    expect(selectRevealTarget({ ...state, selection: { fileKey: "alpha", hunkIndex: 1 } })).toEqual(
      { side: "new", line: 11 },
    );
    expect(
      selectRevealTarget({ ...state, selection: { fileKey: null, hunkIndex: 0 } }),
    ).toBeUndefined();
  });
});

describe("note selectors", () => {
  test("return every saved note in collection order without drafts or resolution filtering", () => {
    const state = {
      ...createTestReviewState(["alpha"]),
      liveNotes: [
        createTestStoredNote({ id: "live-active", fileKey: "alpha" }),
        createTestStoredNote({ id: "live-orphaned", fileKey: "gone", resolution: "orphaned" }),
      ],
      userNotes: [
        createTestStoredNote({
          id: "user-stale",
          fileKey: "alpha",
          source: "user",
          resolution: "stale",
        }),
      ],
      draftNote: {
        id: "draft:1",
        fileKey: "alpha",
        hunkIndex: 0,
        side: "new" as const,
        line: 1,
        body: "not saved",
      },
    };

    expect(
      selectStoredReviewNotes(state).map((entry) => [entry.note.id, entry.resolution]),
    ).toEqual([
      ["live-active", "active"],
      ["live-orphaned", "orphaned"],
      ["user-stale", "stale"],
    ]);
  });

  test("flattens arbitrarily deep reply trees in deterministic depth-first order", () => {
    const state = {
      ...createTestReviewState(["alpha"], { showAgentNotes: true }),
      liveNotes: [createTestStoredNote({ id: "root", fileKey: "alpha" })],
      userNotes: [
        createTestStoredNote({ id: "child-a", parentId: "root", fileKey: "alpha", source: "user" }),
        createTestStoredNote({ id: "child-b", parentId: "root", fileKey: "alpha", source: "user" }),
        createTestStoredNote({
          id: "grandchild",
          parentId: "child-a",
          fileKey: "alpha",
          source: "user",
        }),
      ],
    };

    expect(
      selectThreadedStoredReviewNotes(state).map(({ entry, rootId, depth }) => ({
        id: entry.note.id,
        rootId,
        depth,
      })),
    ).toEqual([
      { id: "root", rootId: "root", depth: 0 },
      { id: "child-a", rootId: "root", depth: 1 },
      { id: "grandchild", rootId: "root", depth: 2 },
      { id: "child-b", rootId: "root", depth: 1 },
    ]);
    expect(
      selectVisibleThreadedStoredReviewNotes(state).map(
        ({ entry, visibleAncestorHasNextSibling, hasNextVisibleSibling }) => ({
          id: entry.note.id,
          ancestors: visibleAncestorHasNextSibling,
          hasNextSibling: hasNextVisibleSibling,
        }),
      ),
    ).toEqual([
      { id: "root", ancestors: [], hasNextSibling: false },
      { id: "child-a", ancestors: [false], hasNextSibling: true },
      { id: "grandchild", ancestors: [false, true], hasNextSibling: false },
      { id: "child-b", ancestors: [false], hasNextSibling: false },
    ]);
  });

  test("collapses visual depth when an agent parent is hidden", () => {
    const state = {
      ...createTestReviewState(["alpha"], { showAgentNotes: false }),
      liveNotes: [createTestStoredNote({ id: "agent-root", fileKey: "alpha" })],
      userNotes: [
        createTestStoredNote({
          id: "user-reply",
          parentId: "agent-root",
          fileKey: "alpha",
          source: "user",
        }),
      ],
    };

    expect(
      selectVisibleThreadedStoredReviewNotes(state).map(({ entry, visibleDepth }) => ({
        id: entry.note.id,
        visibleDepth,
      })),
    ).toEqual([{ id: "user-reply", visibleDepth: 0 }]);
    expect(selectActiveReplyableReviewNoteId(state)).toBeUndefined();
    expect(selectActiveReplyableReviewNoteId({ ...state, activeNoteId: "user-reply" })).toBe(
      "user-reply",
    );
  });

  test("group notes by the hunk that owns them, not by range containment", () => {
    const state = {
      ...createTestReviewState(["alpha", "beta"]),
      liveNotes: [
        createTestStoredNote({ id: "live-1", fileKey: "alpha", hunkIndex: 1, line: 11 }),
        createTestStoredNote({ id: "live-2", fileKey: "beta", hunkIndex: 0, line: 1 }),
        createTestStoredNote({
          id: "orphaned",
          fileKey: "alpha",
          hunkIndex: 0,
          resolution: "orphaned" as const,
        }),
      ],
      userNotes: [createTestStoredNote({ id: "user-1", fileKey: "alpha", hunkIndex: 1, line: 12 })],
    };

    const byHunk = selectNotesByHunk(state, "alpha");
    expect([...byHunk.keys()]).toEqual([1]);
    expect(byHunk.get(1)?.map((note) => note.id)).toEqual(["live-1", "user-1"]);
  });

  // Intent: the reviewer's own draft is what a "jump to the note" reveal is about.
  test("prefer an active draft in the selected hunk over stored notes", () => {
    const state = {
      ...createTestReviewState(["alpha"], { showAgentNotes: true }),
      selection: { fileKey: "alpha", hunkIndex: 0 },
      liveNotes: [createTestStoredNote({ id: "live-1", fileKey: "alpha", line: 2 })],
      draftNote: {
        id: "draft:1",
        fileKey: "alpha",
        hunkIndex: 0,
        side: "new" as const,
        line: 3,
        body: "",
      },
    };

    expect(selectActiveRevealNoteId(state)).toBe("draft:1");
    // A draft being written in another hunk does not steal this hunk's reveal.
    expect(
      selectActiveRevealNoteId({ ...state, draftNote: { ...state.draftNote, hunkIndex: 1 } }),
    ).toBe("live-1");
  });

  test("uses one explicit active note for reveal and actions", () => {
    const state = {
      ...createTestReviewState(["alpha"], { showAgentNotes: true }),
      activeNoteId: "live-late",
      selection: { fileKey: "alpha", hunkIndex: 0 },
      liveNotes: [
        createTestStoredNote({ id: "live-late", fileKey: "alpha", line: 3 }),
        createTestStoredNote({ id: "live-early", fileKey: "alpha", line: 1 }),
      ],
    };

    expect(selectActiveStoredReviewNote(state)?.note.id).toBe("live-late");
    expect(selectActiveReplyableReviewNoteId(state)).toBe("live-late");
    expect(selectActiveRevealNoteId(state)).toBe("live-late");
  });

  test("orders navigable notes by file, owner hunk, anchor line, then thread order", () => {
    const state = {
      ...createTestReviewState(["alpha", "beta"], { showAgentNotes: true }),
      liveNotes: [
        createTestStoredNote({ id: "alpha-late", fileKey: "alpha", line: 5 }),
        createTestStoredNote({ id: "beta", fileKey: "beta", line: 1 }),
        createTestStoredNote({ id: "alpha-early", fileKey: "alpha", line: 1 }),
      ],
    };

    expect(selectNavigableStoredReviewNotes(state).map(({ entry }) => entry.note.id)).toEqual([
      "alpha-early",
      "alpha-late",
      "beta",
    ]);
  });

  // Intent: a note on a file that renders no hunks hangs beneath the file's row, stays
  // reachable by note navigation and reveal, and offers no composer, which drafts at a hunk.
  // Its notes stack, and so walk, by anchor line, each reply beneath its root.
  test("navigate retained notes on a hunkless file as file-level notes", () => {
    const state = {
      ...createTestReviewState(["alpha", "beta"], { showAgentNotes: true }),
      activeNoteId: "retained-late",
      selection: { fileKey: "alpha", hunkIndex: 0 },
      liveNotes: [
        createTestStoredNote({ id: "retained-late", fileKey: "alpha", hunkIndex: 1, line: 9 }),
        createTestStoredNote({ id: "beta", fileKey: "beta", line: 1 }),
        createTestStoredNote({ id: "retained-early", fileKey: "alpha", line: 2 }),
      ],
      userNotes: [
        createTestStoredNote({
          id: "mine",
          fileKey: "alpha",
          source: "user",
          editable: true,
          line: 5,
        }),
        // A reply shares its root's anchor line.
        createTestStoredNote({
          id: "reply",
          fileKey: "alpha",
          source: "user",
          parentId: "retained-late",
          line: 9,
        }),
      ],
    };
    state.document.files[0]!.hunks = [];

    expect(
      selectNavigableStoredReviewNotes(state).map(({ entry, placement, hunkIndex }) => [
        entry.note.id,
        placement,
        hunkIndex,
      ]),
    ).toEqual([
      ["retained-early", { kind: "file" }, REVIEW_FILE_JUMP_HUNK_INDEX],
      ["mine", { kind: "file" }, REVIEW_FILE_JUMP_HUNK_INDEX],
      ["retained-late", { kind: "file" }, REVIEW_FILE_JUMP_HUNK_INDEX],
      ["reply", { kind: "file" }, REVIEW_FILE_JUMP_HUNK_INDEX],
      ["beta", { kind: "hunk", hunkIndex: 0 }, 0],
    ]);
    expect(selectActiveStoredReviewNote(state)?.note.id).toBe("retained-late");
    expect(selectActiveRevealNoteId(state)).toBe("retained-late");
    expect(selectActiveReplyableReviewNoteId(state)).toBeUndefined();
    expect(selectActiveEditableReviewNoteId({ ...state, activeNoteId: "mine" })).toBeUndefined();
    // E and R on such a note say why instead of doing nothing; E on a note nobody may edit stays
    // silent, as it is on any file.
    expect(selectActiveFileLevelNoteRefusal({ ...state, activeNoteId: "mine" }, "edit")).toBe(
      "alpha.ts has no diff hunks, so its notes cannot be edited; you can still delete them.",
    );
    expect(selectActiveFileLevelNoteRefusal(state, "reply")).toBe(
      "alpha.ts has no diff hunks, so you cannot reply to its notes; you can still delete them.",
    );
    expect(selectActiveFileLevelNoteRefusal(state, "edit")).toBeUndefined();
  });

  test("otherwise take the earliest anchored note in the selected hunk", () => {
    const state = {
      ...createTestReviewState(["alpha"], { showAgentNotes: true }),
      selection: { fileKey: "alpha", hunkIndex: 0 },
      liveNotes: [
        createTestStoredNote({ id: "live-late", fileKey: "alpha", line: 3 }),
        createTestStoredNote({ id: "live-early", fileKey: "alpha", line: 1 }),
      ],
      userNotes: [createTestStoredNote({ id: "user-late", fileKey: "alpha", line: 2 })],
    };

    expect(selectActiveRevealNoteId(state)).toBe("live-early");
    expect(selectActiveRevealNoteId({ ...state, liveNotes: [], userNotes: [] })).toBeUndefined();
  });

  // Intent: a surface that draws notes the store never held — the terminal's sidecar
  // annotations — asks the same policy which of them a reveal targets.
  test("answer the same way for candidates a surface supplies itself", () => {
    expect(
      resolveReviewRevealNoteId([
        { id: "late", line: 9 },
        { id: "draft", line: 40, draft: true },
        { id: "early", line: 1 },
      ]),
    ).toBe("draft");
    expect(
      resolveReviewRevealNoteId([
        { id: "late", line: 9 },
        { id: "early", line: 1 },
      ]),
    ).toBe("early");
    // Same anchor line: the note that arrived first keeps the reveal.
    expect(
      resolveReviewRevealNoteId([
        { id: "first", line: 4 },
        { id: "second", line: 4 },
      ]),
    ).toBe("first");
    expect(resolveReviewRevealNoteId([])).toBeUndefined();
  });
});

describe("selectReviewGapForSelection", () => {
  test("reaches forward to the next hunk carrying a collapsed gap", () => {
    const state = createTestReviewState([{ key: "alpha", sourceIdentity: "source:alpha" }]);

    // The first test hunk starts the file, so the only leading gap belongs to the second.
    expect(selectReviewGapForSelection(state)).toEqual({
      fileKey: "alpha",
      gapId: "before:1",
    });
  });

  test("prefers the selected hunk's own gap over a later one", () => {
    const state = createTestReviewState([
      { key: "alpha", hunkCount: 3, sourceIdentity: "source:alpha" },
    ]);

    expect(
      selectReviewGapForSelection({ ...state, selection: { fileKey: "alpha", hunkIndex: 2 } }),
    ).toEqual({ fileKey: "alpha", gapId: "before:2" });
  });

  test("falls back to the file's trailing gap when no leading gap is left", () => {
    const file = createTestReviewFile({
      key: "alpha",
      hunkCount: 1,
      sourceIdentity: "source:alpha",
    });
    const state = createTestReviewState();
    const withTrailing = {
      ...state,
      document: {
        files: [
          {
            ...file,
            additionLines: [...file.additionLines, "tail"],
            deletionLines: [...file.deletionLines, "tail"],
          },
        ],
      },
      selection: { fileKey: "alpha", hunkIndex: 0 },
    };

    expect(selectReviewGapForSelection(withTrailing)).toEqual({
      fileKey: "alpha",
      gapId: "trailing:0",
    });
  });

  test("offers nothing for a file with no expandable source behind it", () => {
    expect(selectReviewGapForSelection(createTestReviewState())).toBeUndefined();
  });

  test("offers nothing when the selection reaches no gap at all", () => {
    const state = createTestReviewState([
      { key: "alpha", hunkCount: 1, sourceIdentity: "source:alpha" },
    ]);

    expect(selectReviewGapForSelection(state)).toBeUndefined();
  });
});
