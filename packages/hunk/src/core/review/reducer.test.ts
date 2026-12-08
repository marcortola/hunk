import { describe, expect, test } from "bun:test";
import {
  createTestReviewDocument,
  createTestReviewHunk,
  createTestReviewState,
  createTestStoredNote,
} from "../../../../../test/helpers/review-store-helpers";
import {
  createTestBasisDocument,
  type TestBasisFileOptions,
  type TestDiffBasis,
} from "../../../../../test/helpers/review-basis-helpers";
import { planReviewIntent, type ReviewIntent, type ReviewIntentFacts } from "./intents";
import { reduceReviewState } from "./reducer";
import { selectNormalizedSelection } from "./selectors";
import {
  createInitialReviewState,
  isRenderableStoredReviewNote,
  reviewNotePlacement,
  type ReviewState,
} from "./state";

/** Apply several actions in order, as one dispatch batch would. */
function reduceAll(state: ReviewState, ...actions: Parameters<typeof reduceReviewState>[1][]) {
  return actions.reduce(reduceReviewState, state);
}

/** Review the basis test file, with whitespace shown or ignored, as a fresh session would. */
function createTestBasisState(basis: TestDiffBasis, options: TestBasisFileOptions = {}) {
  return createInitialReviewState(createTestBasisDocument(basis, options));
}

/** Plan one intent and apply its actions, as the session host does. */
function applyTestIntent(state: ReviewState, intent: ReviewIntent, facts: ReviewIntentFacts = {}) {
  return planReviewIntent(state, intent, facts).actions.reduce(reduceReviewState, state);
}

/** Store one reviewer note on a new-side line, declared on the given hunk. */
function addTestUserNote(
  state: ReviewState,
  note: { id: string; hunkIndex: number; line: number; parentId?: string },
) {
  const fileKey = state.document.files[0]!.key;
  return applyTestIntent(
    state,
    {
      type: "notes/add-user",
      fileKey,
      hunkIndex: note.hunkIndex,
      body: `note ${note.id}`,
      ...(note.parentId !== undefined
        ? { parentId: note.parentId }
        : { target: { side: "new" as const, line: note.line } }),
    },
    { noteId: note.id, timestamp: "2024-01-01T00:00:00.000Z" },
  );
}

/** Reload the state onto the basis test file under another basis. */
function reloadTestBasis(
  state: ReviewState,
  basis: TestDiffBasis,
  options: TestBasisFileOptions = {},
) {
  return reduceReviewState(state, {
    type: "document/reconcile",
    document: createTestBasisDocument(basis, options),
  });
}

/** Each stored note's id, verdict and ownership, in storage order. */
function testNoteOwnership(state: ReviewState) {
  return state.userNotes.map(({ note, resolution }) => ({
    id: note.id,
    resolution,
    ownerHunkIndex: note.anchor.ownerHunkIndex,
    intersectingHunkIndices: note.anchor.intersectingHunkIndices,
  }));
}

/** Build a draft whose line is backed by full-source authority rather than a patch row. */
function createExpandedLineDraftState() {
  return reduceReviewState(
    createTestReviewState([
      { key: "alpha", sourceIdentity: "source:alpha", sourceAttested: true },
      { key: "beta" },
    ]),
    {
      type: "draft/start",
      draft: {
        id: "draft-gap",
        fileKey: "alpha",
        hunkIndex: 1,
        side: "new",
        line: 7,
        targetKind: "line",
        expandedLineSource: {
          sourceIdentity: "source:alpha",
          sourceAttested: true,
        },
        anchor: {
          newRange: [7, 7],
          preferred: { side: "new", line: 7 },
          intersectingHunkIndices: [],
          ownerHunkIndex: 1,
        },
        body: "gap feedback",
      },
    },
  );
}

describe("selection", () => {
  test("clamps the hunk index into the addressed file", () => {
    const next = reduceReviewState(createTestReviewState([{ key: "alpha", hunkCount: 2 }]), {
      type: "selection/select",
      fileKey: "alpha",
      hunkIndex: 7,
    });

    expect(next.selection).toEqual({ fileKey: "alpha", hunkIndex: 1 });
  });

  test("keeps a file with no hunks selectable", () => {
    const next = reduceReviewState(createTestReviewState([{ key: "alpha", hunkCount: 0 }]), {
      type: "selection/select",
      fileKey: "alpha",
      hunkIndex: 3,
    });

    expect(next.selection).toEqual({ fileKey: "alpha", hunkIndex: 0 });
  });

  test("ignores a selection of a file the review does not contain", () => {
    const state = createTestReviewState();

    expect(
      reduceReviewState(state, {
        type: "selection/select",
        fileKey: "missing",
        hunkIndex: 0,
      }),
    ).toBe(state);
  });

  test("advances only the reveal counter the requested anchor belongs to", () => {
    const state = createTestReviewState();
    const hunkRevealed = reduceReviewState(state, {
      type: "selection/select",
      fileKey: "beta",
      hunkIndex: 0,
      reveal: { anchor: "hunk", scrollToNote: false },
    });
    const fileRevealed = reduceReviewState(hunkRevealed, {
      type: "selection/select",
      fileKey: "alpha",
      hunkIndex: 0,
      reveal: { anchor: "file-top", scrollToNote: false },
    });

    expect(hunkRevealed.reveal).toEqual({ fileTopToken: 0, hunkToken: 1, scrollToNote: false });
    expect(fileRevealed.reveal).toEqual({ fileTopToken: 1, hunkToken: 1, scrollToNote: false });
  });

  test("re-reveals the same target so a repeated request still scrolls", () => {
    const state = createTestReviewState();
    const first = reduceReviewState(state, {
      type: "selection/select",
      fileKey: "alpha",
      hunkIndex: 0,
      reveal: { anchor: "hunk", scrollToNote: false },
    });
    const second = reduceReviewState(first, {
      type: "selection/select",
      fileKey: "alpha",
      hunkIndex: 0,
      reveal: { anchor: "hunk", scrollToNote: false },
    });

    expect(second.reveal.hunkToken).toBe(first.reveal.hunkToken + 1);
  });

  test("leaves the viewport alone when no reveal anchor is named", () => {
    const state = createTestReviewState();
    const next = reduceReviewState(state, {
      type: "selection/select",
      fileKey: "beta",
      hunkIndex: 1,
      reveal: { anchor: "none", scrollToNote: false },
    });

    expect(next.selection).toEqual({ fileKey: "beta", hunkIndex: 1 });
    expect(next.reveal).toEqual(state.reveal);
  });

  test("commits exact note focus with selection and clears it on ordinary selection", () => {
    const noteSelected = reduceReviewState(createTestReviewState(), {
      type: "selection/select",
      fileKey: "beta",
      hunkIndex: 1,
      activeNoteId: "note-2",
      reveal: { anchor: "hunk", scrollToNote: true },
    });
    expect(noteSelected.activeNoteId).toBe("note-2");
    expect(noteSelected.selection).toEqual({ fileKey: "beta", hunkIndex: 1 });

    const ordinarySelection = reduceReviewState(noteSelected, {
      type: "selection/select",
      fileKey: "beta",
      hunkIndex: 0,
    });
    expect(ordinarySelection.activeNoteId).toBeNull();
  });

  test("retires a note-scroll request even when the selection is unchanged", () => {
    const noteSelected = reduceReviewState(createTestReviewState(), {
      type: "selection/select",
      fileKey: "alpha",
      hunkIndex: 0,
      reveal: { anchor: "hunk", scrollToNote: true },
    });
    const anchored = reduceReviewState(noteSelected, {
      type: "selection/select",
      fileKey: "alpha",
      hunkIndex: 0,
      reveal: { anchor: "none", scrollToNote: false },
    });

    expect(anchored.reveal.scrollToNote).toBe(false);
    expect(anchored.reveal.hunkToken).toBe(noteSelected.reveal.hunkToken);
  });
});

describe("document reconciliation", () => {
  test("drops expansion and loaded source for a file whose source identity changed", () => {
    const state = reduceAll(
      createTestReviewState([
        { key: "alpha", sourceIdentity: "source-1", sourceAttested: true },
        { key: "beta", sourceIdentity: "source-1", sourceAttested: true },
      ]),
      { type: "expansion/toggle", fileKey: "alpha", gapId: "before:1", expanded: true },
      { type: "expansion/toggle", fileKey: "beta", gapId: "before:1", expanded: true },
      {
        type: "expansion/set-source-status",
        fileKey: "alpha",
        status: { kind: "loaded", text: "a" },
      },
      {
        type: "expansion/set-source-status",
        fileKey: "beta",
        status: { kind: "loaded", text: "b" },
      },
    );

    const next = reduceReviewState(state, {
      type: "document/reconcile",
      document: createTestReviewDocument([
        { key: "alpha", sourceIdentity: "source-2", sourceAttested: true },
        { key: "beta", sourceIdentity: "source-1", sourceAttested: true },
      ]),
    });

    expect(next.expandedGaps).toEqual([{ fileKey: "beta", gapId: "before:1", expanded: true }]);
    expect(next.sourceStatusByFileKey).toEqual({ beta: { kind: "loaded", text: "b" } });
  });

  test("drops unattested loaded source on reconcile while keeping the gap open", () => {
    const state = reduceAll(
      createTestReviewState([{ key: "alpha", sourceIdentity: "source-1" }]),
      { type: "expansion/toggle", fileKey: "alpha", gapId: "before:1", expanded: true },
      {
        type: "expansion/set-source-status",
        fileKey: "alpha",
        status: { kind: "loaded", text: "a" },
      },
    );

    // Same identity, but no reader attestation: the diff not moving proves nothing about
    // the full source behind it, so the cached text goes and the open gap refetches.
    const next = reduceReviewState(state, {
      type: "document/reconcile",
      document: createTestReviewDocument([{ key: "alpha", sourceIdentity: "source-1" }]),
    });

    expect(next.expandedGaps).toEqual([{ fileKey: "alpha", gapId: "before:1", expanded: true }]);
    expect(next.sourceStatusByFileKey).toEqual({});
  });

  test("drops file-scoped state for a file the new document retired", () => {
    const state = reduceReviewState(createTestReviewState(["alpha", "beta"]), {
      type: "expansion/toggle",
      fileKey: "beta",
      gapId: "before:1",
      expanded: true,
    });

    const next = reduceReviewState(state, {
      type: "document/reconcile",
      document: createTestReviewDocument(["alpha"]),
    });

    expect(next.expandedGaps).toEqual([]);
  });

  test("keeps a note renderable and active when a reload drops the hunk it hangs from", () => {
    const state = reduceReviewState(
      createTestReviewState([{ key: "alpha", hunkCount: 3, contentIdentity: "content:1" }]),
      {
        type: "notes/add-live",
        notes: [createTestStoredNote({ id: "late", fileKey: "alpha", hunkIndex: 2, line: 22 })],
      },
    );
    const selected = reduceReviewState(state, {
      type: "selection/select",
      fileKey: "alpha",
      hunkIndex: 0,
      activeNoteId: "late",
    });

    const next = reduceReviewState(selected, {
      type: "document/reconcile",
      document: createTestReviewDocument([
        { key: "alpha", hunkCount: 1, contentIdentity: "content:2" },
      ]),
    });

    const [entry] = next.liveNotes;
    expect(entry && isRenderableStoredReviewNote(entry)).toBe(true);
    expect(entry?.resolution).not.toBe("orphaned");
    expect(entry?.note.id).toBe("late");
    expect(next.activeNoteId).toBe("late");
  });

  test("preserves and re-resolves an unchanged expanded-gap line draft", () => {
    const next = reduceReviewState(createExpandedLineDraftState(), {
      type: "document/reconcile",
      document: createTestReviewDocument([
        { key: "alpha", sourceIdentity: "source:alpha", sourceAttested: true },
        { key: "beta" },
      ]),
    });

    expect(next.draftNote).toMatchObject({
      id: "draft-gap",
      hunkIndex: 1,
      side: "new",
      line: 7,
      targetKind: "line",
      expandedLineSource: {
        sourceIdentity: "source:alpha",
        sourceAttested: true,
      },
      body: "gap feedback",
      anchor: {
        newRange: [7, 7],
        preferred: { side: "new", line: 7 },
        intersectingHunkIndices: [],
        ownerHunkIndex: 1,
      },
    });
  });

  test("retires an expanded-gap line draft when source identity or attestation changes", () => {
    const changedIdentity = reduceReviewState(createExpandedLineDraftState(), {
      type: "document/reconcile",
      document: createTestReviewDocument([
        { key: "alpha", sourceIdentity: "source:changed", sourceAttested: true },
        { key: "beta" },
      ]),
    });
    const changedAttestation = reduceReviewState(createExpandedLineDraftState(), {
      type: "document/reconcile",
      document: createTestReviewDocument([
        { key: "alpha", sourceIdentity: "source:alpha", sourceAttested: false },
        { key: "beta" },
      ]),
    });

    expect(changedIdentity.draftNote).toBeNull();
    expect(changedAttestation.draftNote).toBeNull();
  });

  test("retires a zero-count-side draft when its source authority changes", () => {
    const state = createTestReviewState([
      { key: "alpha", sourceIdentity: "source:one", sourceAttested: true },
    ]);
    const hunk = { ...createTestReviewHunk(0), deletionCount: 0, deletionLines: 0 };
    state.document.files[0]!.hunks = [hunk];
    const withDraft = reduceReviewState(state, {
      type: "draft/start",
      draft: {
        id: "draft-zero-side",
        fileKey: "alpha",
        hunkIndex: 0,
        side: "old",
        line: hunk.deletionStart,
        targetKind: "line",
        expandedLineSource: { sourceIdentity: "source:one", sourceAttested: true },
        body: "source-backed",
      },
    });
    const replacement = createTestReviewDocument([
      { key: "alpha", sourceIdentity: "source:two", sourceAttested: true },
    ]);
    replacement.files[0]!.hunks = [hunk];

    expect(
      reduceReviewState(withDraft, { type: "document/reconcile", document: replacement }).draftNote,
    ).toBeNull();
  });

  test("keeps ordinary patch-line and range drafts when only source authority changes", () => {
    const state = reduceReviewState(
      createTestReviewState([
        { key: "alpha", sourceIdentity: "source:one", sourceAttested: true },
        { key: "beta" },
      ]),
      {
        type: "draft/start",
        draft: {
          id: "draft-patch",
          fileKey: "alpha",
          hunkIndex: 0,
          side: "new",
          line: 2,
          targetKind: "line",
          body: "patch feedback",
        },
      },
    );

    const replacementDocument = createTestReviewDocument([
      { key: "alpha", sourceIdentity: "source:two", sourceAttested: false },
      { key: "beta" },
    ]);
    const next = reduceReviewState(state, {
      type: "document/reconcile",
      document: replacementDocument,
    });
    const rangeState = reduceReviewState(
      createTestReviewState([
        { key: "alpha", sourceIdentity: "source:one", sourceAttested: true },
        { key: "beta" },
      ]),
      {
        type: "draft/start",
        draft: {
          id: "draft-range",
          fileKey: "alpha",
          hunkIndex: 0,
          side: "new",
          line: 2,
          targetKind: "range",
          anchor: {
            newRange: [1, 3],
            preferred: { side: "new", line: 2 },
            intersectingHunkIndices: [0],
            ownerHunkIndex: 0,
          },
          body: "range feedback",
        },
      },
    );
    const rangeNext = reduceReviewState(rangeState, {
      type: "document/reconcile",
      document: replacementDocument,
    });

    expect(next.draftNote).toMatchObject({ id: "draft-patch", body: "patch feedback" });
    expect(rangeNext.draftNote).toMatchObject({ id: "draft-range", body: "range feedback" });
  });

  test("keeps notes and the active draft across a reload", () => {
    const state = reduceAll(
      createTestReviewState(),
      { type: "notes/add-live", notes: [createTestStoredNote({ id: "live-1", fileKey: "alpha" })] },
      {
        type: "draft/start",
        draft: {
          id: "draft-1",
          fileKey: "alpha",
          hunkIndex: 0,
          side: "new",
          line: 2,
          body: "wip",
        },
      },
    );

    const next = reduceReviewState(state, {
      type: "document/reconcile",
      document: createTestReviewDocument(["alpha", "beta"]),
    });

    expect(next.liveNotes).toHaveLength(1);
    expect(next.draftNote).toMatchObject({
      body: "wip",
      targetKind: "line",
      hunkIndex: 0,
      anchor: {
        newRange: [2, 2],
        preferred: { side: "new", line: 2 },
        ownerHunkIndex: 0,
      },
    });
  });
});

describe("notes", () => {
  test("appends live notes in arrival order and removes them by id", () => {
    const added = reduceReviewState(createTestReviewState(), {
      type: "notes/add-live",
      notes: [
        createTestStoredNote({ id: "live-1", fileKey: "alpha" }),
        createTestStoredNote({ id: "live-2", fileKey: "beta" }),
      ],
    });
    const removed = reduceReviewState(added, { type: "notes/remove-live", noteId: "live-1" });

    expect(added.liveNotes.map((entry) => entry.note.id)).toEqual(["live-1", "live-2"]);
    expect(removed.liveNotes.map((entry) => entry.note.id)).toEqual(["live-2"]);
  });

  test("ignores removal of an unknown note", () => {
    const state = createTestReviewState();

    expect(reduceReviewState(state, { type: "notes/remove-live", noteId: "nope" })).toBe(state);
  });

  test("clears one file's live notes while leaving user notes alone", () => {
    const state = reduceAll(
      createTestReviewState(),
      {
        type: "notes/add-live",
        notes: [
          createTestStoredNote({ id: "live-1", fileKey: "alpha" }),
          createTestStoredNote({ id: "live-2", fileKey: "beta" }),
        ],
      },
      {
        type: "draft/start",
        draft: { id: "d", fileKey: "alpha", hunkIndex: 0, side: "new", line: 1, body: "x" },
      },
      {
        type: "draft/save",
        note: createTestStoredNote({ id: "user-1", fileKey: "alpha", source: "user" }),
      },
    );

    const cleared = reduceReviewState(state, { type: "notes/clear", fileKey: "alpha" });

    expect(cleared.liveNotes.map((entry) => entry.note.id)).toEqual(["live-2"]);
    expect(cleared.userNotes.map((entry) => entry.note.id)).toEqual(["user-1"]);
  });

  test("clears user notes too when the caller asks for them", () => {
    const state = reduceAll(
      createTestReviewState(),
      { type: "notes/add-live", notes: [createTestStoredNote({ id: "live-1", fileKey: "alpha" })] },
      {
        type: "draft/start",
        draft: { id: "d", fileKey: "alpha", hunkIndex: 0, side: "new", line: 1, body: "x" },
      },
      {
        type: "draft/save",
        note: createTestStoredNote({ id: "user-1", fileKey: "alpha", source: "user" }),
      },
    );

    const cleared = reduceReviewState(state, { type: "notes/clear", includeUser: true });

    expect(cleared.liveNotes).toEqual([]);
    expect(cleared.userNotes).toEqual([]);
  });
});

describe("drafts", () => {
  const draft = {
    id: "draft-1",
    fileKey: "alpha",
    hunkIndex: 0,
    side: "new" as const,
    line: 4,
    newRange: [4, 4] as [number, number],
    body: "",
  };

  test("edits and cancels the active draft", () => {
    const started = reduceReviewState(createTestReviewState(), { type: "draft/start", draft });
    const edited = reduceReviewState(started, { type: "draft/update", body: "hello" });
    const cancelled = reduceReviewState(edited, { type: "draft/cancel" });

    expect(edited.draftNote?.body).toBe("hello");
    expect(cancelled.draftNote).toBeNull();
  });

  test("ignores edits with no draft in progress", () => {
    const state = createTestReviewState();

    expect(reduceReviewState(state, { type: "draft/update", body: "hello" })).toBe(state);
    expect(reduceReviewState(state, { type: "draft/cancel" })).toBe(state);
  });

  test("saving retires the draft and appends one user note", () => {
    const started = reduceReviewState(createTestReviewState(), { type: "draft/start", draft });
    const saved = reduceReviewState(started, {
      type: "draft/save",
      note: createTestStoredNote({ id: "user-1", fileKey: "alpha", source: "user" }),
    });

    expect(saved.draftNote).toBeNull();
    expect(saved.userNotes.map((entry) => entry.note.id)).toEqual(["user-1"]);
    expect(saved.activeNoteId).toBe("user-1");
  });

  test("saving an edit replaces the note in place", () => {
    const original = createTestStoredNote({ id: "user-1", fileKey: "alpha", source: "user" });
    const state = {
      ...createTestReviewState(),
      userNotes: [
        original,
        createTestStoredNote({ id: "user-2", fileKey: "alpha", source: "user" }),
      ],
      draftNote: { ...draft, kind: "edit" as const, targetNoteId: "user-1" },
    };
    const replacement = { ...original, note: { ...original.note, summary: "updated" } };
    const saved = reduceReviewState(state, { type: "draft/save-edit", note: replacement });

    expect(saved.draftNote).toBeNull();
    expect(saved.userNotes.map(({ note }) => [note.id, note.summary])).toEqual([
      ["user-1", "updated"],
      ["user-2", "note user-2"],
    ]);
    expect(saved.activeNoteId).toBe("user-1");
  });
});

describe("expansion", () => {
  test("collapses a gap without forgetting the other gaps of the file", () => {
    const state = reduceAll(
      createTestReviewState(),
      { type: "expansion/toggle", fileKey: "alpha", gapId: "before:1", expanded: true },
      { type: "expansion/toggle", fileKey: "alpha", gapId: "before:2", expanded: true },
      { type: "expansion/toggle", fileKey: "alpha", gapId: "before:1", expanded: false },
    );

    expect(state.expandedGaps).toEqual([
      { fileKey: "alpha", gapId: "before:1", expanded: false },
      { fileKey: "alpha", gapId: "before:2", expanded: true },
    ]);
  });

  test("ignores a toggle that repeats the current expansion", () => {
    const state = reduceReviewState(createTestReviewState(), {
      type: "expansion/toggle",
      fileKey: "alpha",
      gapId: "before:1",
      expanded: true,
    });

    expect(
      reduceReviewState(state, {
        type: "expansion/toggle",
        fileKey: "alpha",
        gapId: "before:1",
        expanded: true,
      }),
    ).toBe(state);
  });

  test("compares source status by value so a repeated load does not re-render", () => {
    const state = reduceReviewState(createTestReviewState(), {
      type: "expansion/set-source-status",
      fileKey: "alpha",
      status: { kind: "loaded", text: "source" },
    });

    expect(
      reduceReviewState(state, {
        type: "expansion/set-source-status",
        fileKey: "alpha",
        status: { kind: "loaded", text: "source" },
      }),
    ).toBe(state);
    expect(
      reduceReviewState(state, {
        type: "expansion/set-source-status",
        fileKey: "alpha",
        status: { kind: "loaded", text: "changed" },
      }),
    ).not.toBe(state);
  });
});

describe("filter and note visibility", () => {
  test("sets the shared filter without touching selection", () => {
    const state = createTestReviewState();
    const next = reduceReviewState(state, { type: "filter/set", filter: "alpha" });

    expect(next.filter).toBe("alpha");
    expect(next.selection).toEqual(state.selection);
  });

  test("clears an active agent note when hiding the agent-note layer", () => {
    const state = {
      ...createTestReviewState([], { showAgentNotes: true }),
      activeNoteId: "agent-1",
      liveNotes: [createTestStoredNote({ id: "agent-1", fileKey: "alpha" })],
    };

    const next = reduceReviewState(state, { type: "notes/set-visibility", visible: false });

    expect(next.showAgentNotes).toBe(false);
    expect(next.activeNoteId).toBeNull();
  });

  test("ignores a repeated filter or visibility value", () => {
    const state = createTestReviewState();

    expect(reduceReviewState(state, { type: "filter/set", filter: "" })).toBe(state);
    expect(reduceReviewState(state, { type: "notes/set-visibility", visible: false })).toBe(state);
    expect(
      reduceReviewState(state, { type: "notes/set-visibility", visible: true }).showAgentNotes,
    ).toBe(true);
  });
});

describe("reloads that change only the diff basis", () => {
  // Shown with whitespace, calc.ts has hunks at new lines 1-6, 12-18 and 24-30; ignoring
  // whitespace leaves only 12-18. Line 15 is a real edit, lines 3 and 27 are re-indents, and
  // line 9 sits in the gap between the first two shown hunks.
  const showNotes = (state: ReviewState) =>
    [
      { id: "edit", hunkIndex: 1, line: 15 },
      { id: "indent-top", hunkIndex: 0, line: 3 },
      { id: "indent-bottom", hunkIndex: 2, line: 27 },
      // Declared on the hunk above its gap, which geometry alone would not choose.
      { id: "gap", hunkIndex: 0, line: 9 },
    ].reduce(addTestUserNote, state);

  test("keep notes active on the hunk that shows their lines, or beside their gap owner", () => {
    const shown = showNotes(createTestBasisState("show"));

    const ignored = reloadTestBasis(shown, "ignore-whitespace");

    expect(testNoteOwnership(ignored)).toEqual([
      { id: "edit", resolution: "active", ownerHunkIndex: 0, intersectingHunkIndices: [0] },
      { id: "indent-top", resolution: "active", ownerHunkIndex: 0, intersectingHunkIndices: [] },
      { id: "indent-bottom", resolution: "active", ownerHunkIndex: 0, intersectingHunkIndices: [] },
      { id: "gap", resolution: "active", ownerHunkIndex: 0, intersectingHunkIndices: [] },
    ]);
    const file = ignored.document.files[0]!;
    for (const [index, entry] of ignored.userNotes.entries()) {
      expect(reviewNotePlacement(entry.note, file)).toEqual({ kind: "hunk", hunkIndex: 0 });
      // Coordinates are never rewritten.
      const before = shown.userNotes[index]!.note.anchor;
      expect(entry.note.anchor.newRange).toEqual(before.newRange);
      expect(entry.note.anchor.preferred).toEqual(before.preferred);
    }
  });

  test("restore the exact ownership notes had when the original basis returns", () => {
    const shown = showNotes(createTestBasisState("show"));

    const roundTrip = reloadTestBasis(reloadTestBasis(shown, "ignore-whitespace"), "show");

    expect(roundTrip.userNotes.map(({ note }) => note.anchor)).toEqual(
      shown.userNotes.map(({ note }) => note.anchor),
    );
    expect(testNoteOwnership(roundTrip).map(({ resolution }) => resolution)).toEqual([
      "active",
      "active",
      "active",
      "active",
    ]);
  });

  test("re-derive ownership from geometry for a note stored without a basis", () => {
    const shown = showNotes(createTestBasisState("show"));
    const withoutBasis = {
      ...shown,
      userNotes: shown.userNotes.map(({ creationBasis: _basis, ...entry }) => entry),
    };

    const roundTrip = reloadTestBasis(reloadTestBasis(withoutBasis, "ignore-whitespace"), "show");

    // Geometry places the gap note under the hunk its gap leads into.
    expect(testNoteOwnership(roundTrip).find(({ id }) => id === "gap")).toEqual({
      id: "gap",
      resolution: "active",
      ownerHunkIndex: 1,
      intersectingHunkIndices: [],
    });
  });

  test("keep a reply with its parent's ownership, and an edited note with its own", () => {
    const ignored = reloadTestBasis(
      addTestUserNote(createTestBasisState("show"), { id: "parent", hunkIndex: 1, line: 15 }),
      "ignore-whitespace",
    );
    const replied = addTestUserNote(ignored, {
      id: "reply",
      hunkIndex: 0,
      line: 15,
      parentId: "parent",
    });

    const edited = applyTestIntent(
      replied,
      {
        type: "notes/edit-user",
        noteId: "parent",
        body: "edited while whitespace was ignored",
      },
      { timestamp: "2024-01-02T00:00:00.000Z" },
    );

    const shown = reloadTestBasis(edited, "show");

    expect(testNoteOwnership(shown)).toEqual([
      { id: "parent", resolution: "active", ownerHunkIndex: 1, intersectingHunkIndices: [1] },
      { id: "reply", resolution: "active", ownerHunkIndex: 1, intersectingHunkIndices: [1] },
    ]);
  });

  test("mark notes stale and keep their ownership when a blob changed", () => {
    const shown = showNotes(createTestBasisState("show"));

    const edited = reloadTestBasis(shown, "ignore-whitespace", { newObjectId: "f".repeat(40) });
    const refreshed = reloadTestBasis(edited, "ignore-whitespace", {
      newObjectId: "f".repeat(40),
    });

    expect(testNoteOwnership(edited)).toEqual(
      testNoteOwnership(shown).map((note) => ({ ...note, resolution: "stale" })),
    );
    // The diff did not move on the unchanged reload, so neither does the note.
    expect(testNoteOwnership(refreshed)).toEqual(testNoteOwnership(edited));
  });

  test("mark a note stale when its file returns reshaped with unknown blobs", () => {
    const shown = addTestUserNote(createTestBasisState("show", { ids: "none" }), {
      id: "edit",
      hunkIndex: 1,
      line: 15,
    });

    const returned = reloadTestBasis(
      reloadTestBasis(
        reduceReviewState(shown, { type: "document/reconcile", document: { files: [] } }),
        "ignore-whitespace",
        { ids: "none" },
      ),
      "show",
      { ids: "none" },
    );

    expect(testNoteOwnership(returned).map(({ resolution }) => resolution)).toEqual(["stale"]);
  });

  test("re-derive ownership when a file returns from absence under another basis", () => {
    const shown = showNotes(createTestBasisState("show"));
    const absent = reduceReviewState(shown, {
      type: "document/reconcile",
      document: { files: [] },
    });

    const ignored = reloadTestBasis(absent, "ignore-whitespace");

    expect(testNoteOwnership(ignored).find(({ id }) => id === "edit")).toMatchObject({
      ownerHunkIndex: 0,
      intersectingHunkIndices: [0],
    });
    expect(reloadTestBasis(ignored, "show").userNotes.map(({ note }) => note.anchor)).toEqual(
      shown.userNotes.map(({ note }) => note.anchor),
    );
  });

  test.each([
    ["no blob ids", "none"],
    ["abbreviated blob ids", "abbreviated"],
    ["a zero id on a side that exists", "zero-new"],
  ] as const)("keep today's reconciliation for a file with %s", (_case, ids) => {
    const shown = showNotes(createTestBasisState("show", { ids }));
    const drafted = applyTestIntent(
      shown,
      {
        type: "notes/start-draft",
        fileKey: shown.document.files[0]!.key,
        hunkIndex: 1,
        target: { side: "new", line: 15 },
      },
      { draftId: "draft-1" },
    );

    const ignored = reloadTestBasis(drafted, "ignore-whitespace", { ids });

    expect(ignored.document.files[0]!.revisionIdentity).toBeUndefined();
    expect(testNoteOwnership(ignored)).toEqual(
      testNoteOwnership(shown).map((note) => ({ ...note, resolution: "stale" })),
    );
    expect(ignored.draftNote).toBeNull();
  });

  test("keep a draft whose line is still addressable, re-resolved onto the new hunks", () => {
    const shown = createTestBasisState("show");
    const fileKey = shown.document.files[0]!.key;
    const draftAt = (line: number, hunkIndex: number) =>
      applyTestIntent(
        shown,
        { type: "notes/start-draft", fileKey, hunkIndex, target: { side: "new", line } },
        { draftId: `draft-${line}` },
      );

    const onEdit = reloadTestBasis(draftAt(15, 1), "ignore-whitespace");
    const onIndent = reloadTestBasis(draftAt(3, 0), "ignore-whitespace");

    expect(onEdit.draftNote).toMatchObject({ hunkIndex: 0, line: 15 });
    expect(onEdit.draftNote?.anchor?.ownerHunkIndex).toBe(0);
    // The re-indented line is context now; the draft keeps it as an expanded line, and
    // survives the reload that shows whitespace again.
    expect(onIndent.draftNote).toMatchObject({ hunkIndex: 0, line: 3 });
    expect(reloadTestBasis(onIndent, "show").draftNote).toMatchObject({ hunkIndex: 0, line: 3 });
  });

  // Intent: an edit or reply composer opened on a line the diff does not draw keeps its body
  // through the reload that draws the line again and through a refresh whose blobs are unknown.
  test.each([
    ["the basis that draws the line", "full", "show"],
    ["a refresh without blob ids", "none", "ignore-whitespace"],
  ] as const)(
    "keep an edit or reply draft on an undrawn line across %s",
    (_case, ids, reloadTo) => {
      // Line 3 is a re-indent: ignoring whitespace leaves it in the gap above the only hunk.
      const ignored = reloadTestBasis(
        addTestUserNote(createTestBasisState("show", { ids }), {
          id: "indent-top",
          hunkIndex: 0,
          line: 3,
        }),
        "ignore-whitespace",
        { ids },
      );
      const draftOn = (intent: ReviewIntent) =>
        applyTestIntent(applyTestIntent(ignored, intent, { draftId: "draft-1" }), {
          type: "notes/update-draft",
          body: "kept across the reload",
        });

      for (const drafted of [
        draftOn({ type: "notes/start-edit", noteId: "indent-top" }),
        draftOn({ type: "notes/start-reply", noteId: "indent-top" }),
      ]) {
        expect(reloadTestBasis(drafted, reloadTo, { ids }).draftNote).toMatchObject({
          kind: drafted.draftNote!.kind,
          hunkIndex: 0,
          line: 3,
          body: "kept across the reload",
        });
      }
    },
  );

  // Intent: a composer follows its note through a basis-only reload, beside the hunk that owns
  // its gap or beneath a file left with no hunks, and comes back with its text; a real edit
  // still drops it.
  test.each([
    [
      "create",
      (state: ReviewState) =>
        applyTestIntent(
          state,
          {
            type: "notes/start-draft",
            fileKey: state.document.files[0]!.key,
            hunkIndex: 1,
            target: { side: "new", line: 15 },
          },
          { draftId: "draft-1" },
        ),
    ],
    [
      "edit",
      (state: ReviewState) =>
        applyTestIntent(
          addTestUserNote(state, { id: "note", hunkIndex: 1, line: 15 }),
          { type: "notes/start-edit", noteId: "note" },
          { draftId: "draft-1" },
        ),
    ],
    [
      "reply",
      (state: ReviewState) =>
        applyTestIntent(
          addTestUserNote(state, { id: "note", hunkIndex: 1, line: 15 }),
          { type: "notes/start-reply", noteId: "note" },
          { draftId: "draft-1" },
        ),
    ],
  ] as const)("carry a %s draft beneath a file left with no hunks and back", (_kind, start) => {
    const drafted = applyTestIntent(start(createTestBasisState("show")), {
      type: "notes/update-draft",
      body: "kept across the reload",
    });

    const skipped = reloadTestBasis(drafted, "skip-whitespace-only");
    const shown = reloadTestBasis(skipped, "show");

    expect(skipped.document.files[0]!.hunks).toEqual([]);
    expect(skipped.draftNote).toMatchObject({
      hunkIndex: 0,
      line: 15,
      body: "kept across the reload",
    });
    expect(shown.draftNote).toMatchObject({
      hunkIndex: 1,
      line: 15,
      body: "kept across the reload",
    });
    expect(shown.draftNote?.anchor?.ownerHunkIndex).toBe(1);
    expect(
      reloadTestBasis(drafted, "skip-whitespace-only", { newObjectId: "f".repeat(40) }).draftNote,
    ).toBeNull();
  });

  // Intent: a reply or edit composer carried beneath a hunkless file saves there, as the
  // composer it shows invites, without naming a hunk the file no longer has.
  test.each([
    [
      "reply",
      { type: "notes/start-reply", noteId: "note" },
      { type: "notes/create-user", consumeDraft: true },
    ],
    [
      "edit",
      { type: "notes/start-edit", noteId: "note" },
      { type: "notes/update-user", noteId: "note", consumeDraft: true },
    ],
  ] as const)("save a carried %s draft beneath a file left with no hunks", (kind, start, save) => {
    const noted = addTestUserNote(createTestBasisState("show"), {
      id: "note",
      hunkIndex: 1,
      line: 15,
    });
    const skipped = reloadTestBasis(
      applyTestIntent(applyTestIntent(noted, start, { draftId: "draft-1" }), {
        type: "notes/update-draft",
        body: "saved without hunks",
      }),
      "skip-whitespace-only",
    );

    const saved = applyTestIntent(skipped, save, {
      noteId: "reply",
      timestamp: "2024-01-02T00:00:00.000Z",
    });

    expect(skipped.document.files[0]!.hunks).toEqual([]);
    expect(saved.draftNote).toBeNull();
    const file = saved.document.files[0]!;
    expect(
      saved.userNotes.map(({ note }) => ({
        id: note.id,
        parentId: note.parentId,
        summary: note.summary,
        placement: reviewNotePlacement(note, file),
      })),
    ).toEqual(
      kind === "reply"
        ? [
            { id: "note", parentId: undefined, summary: "note note", placement: { kind: "file" } },
            {
              id: "reply",
              parentId: "note",
              summary: "saved without hunks",
              placement: { kind: "file" },
            },
          ]
        : [
            {
              id: "note",
              parentId: undefined,
              summary: "saved without hunks",
              placement: { kind: "file" },
            },
          ],
    );
  });

  test("carry a range draft to its gap owner and back, and save a draft beneath a hunkless file", () => {
    const shown = createTestBasisState("show");
    const fileKey = shown.document.files[0]!.key;
    const rangeDraft = applyTestIntent(
      shown,
      {
        type: "notes/start-draft",
        fileKey,
        hunkIndex: 0,
        target: { newRange: [2, 4], preferred: { side: "new", line: 3 } },
      },
      { draftId: "draft-range" },
    );

    const ignored = reloadTestBasis(rangeDraft, "ignore-whitespace");
    const saved = applyTestIntent(
      applyTestIntent(reloadTestBasis(rangeDraft, "skip-whitespace-only"), {
        type: "notes/update-draft",
        body: "saved without hunks",
      }),
      { type: "notes/create-user", consumeDraft: true },
      { noteId: "saved", timestamp: "2024-01-01T00:00:00.000Z" },
    );

    expect(ignored.draftNote).toMatchObject({ hunkIndex: 0, targetKind: "range" });
    expect(ignored.draftNote?.anchor).toMatchObject({ newRange: [2, 4], ownerHunkIndex: 0 });
    expect(reloadTestBasis(ignored, "show").draftNote?.anchor).toEqual(
      rangeDraft.draftNote?.anchor,
    );
    expect(saved.draftNote).toBeNull();
    expect(saved.userNotes.map(({ note }) => note.anchor.newRange)).toEqual([[2, 4]]);
    expect(reviewNotePlacement(saved.userNotes[0]!.note, saved.document.files[0]!)).toEqual({
      kind: "file",
    });
  });

  test("drop any draft on a real edit", () => {
    const shown = createTestBasisState("show");
    const lineDraft = applyTestIntent(
      shown,
      {
        type: "notes/start-draft",
        fileKey: shown.document.files[0]!.key,
        hunkIndex: 1,
        target: { side: "new", line: 15 },
      },
      { draftId: "draft-line" },
    );

    expect(
      reloadTestBasis(lineDraft, "ignore-whitespace", { newObjectId: "f".repeat(40) }).draftNote,
    ).toBeNull();
  });

  test("move the selection to the hunk showing the previously selected lines", () => {
    const ignored = createTestBasisState("ignore-whitespace");
    const fileKey = ignored.document.files[0]!.key;

    const shown = reloadTestBasis(ignored, "show");
    const backAtEdit = reloadTestBasis(
      reduceReviewState(shown, { type: "selection/select", fileKey, hunkIndex: 2 }),
      "ignore-whitespace",
    );

    expect(shown.selection).toEqual({ fileKey, hunkIndex: 1 });
    expect(shown.reveal).toEqual(ignored.reveal);
    expect(backAtEdit.selection).toEqual({ fileKey, hunkIndex: 0 });
  });

  test("return the selection and active note to their hunk after a round trip without hunks", () => {
    const shown = addTestUserNote(createTestBasisState("show"), {
      id: "indent-bottom",
      hunkIndex: 2,
      line: 27,
    });
    const fileKey = shown.document.files[0]!.key;
    const selected = reduceReviewState(shown, {
      type: "selection/select",
      fileKey,
      hunkIndex: 2,
      activeNoteId: "indent-bottom",
      reveal: { anchor: "hunk", scrollToNote: true },
    });

    const skipped = reloadTestBasis(selected, "skip-whitespace-only");
    const back = reloadTestBasis(skipped, "show");

    expect(skipped.selection).toEqual({ fileKey, hunkIndex: 0 });
    // Neither selection needs a repair, which would clear the active note.
    expect(selectNormalizedSelection(skipped)).toEqual(skipped.selection);
    expect(back.selection).toEqual({ fileKey, hunkIndex: 2 });
    expect(selectNormalizedSelection(back)).toEqual(back.selection);
    expect(back.activeNoteId).toBe("indent-bottom");
  });

  test("keep loaded source but close expanded gaps", () => {
    const shown = createTestBasisState("show", { sourceCacheKey: "snapshot-1" });
    const fileKey = shown.document.files[0]!.key;
    const loaded = reduceAll(
      shown,
      { type: "expansion/toggle", fileKey, gapId: "before:1", expanded: true },
      { type: "expansion/set-source-status", fileKey, status: { kind: "loaded", text: "src" } },
    );

    const ignored = reloadTestBasis(loaded, "ignore-whitespace", { sourceCacheKey: "snapshot-1" });
    const edited = reloadTestBasis(loaded, "ignore-whitespace", {
      sourceCacheKey: "snapshot-1",
      newObjectId: "f".repeat(40),
    });

    expect(ignored.document.files[0]!.sourceIdentity).toBe(
      loaded.document.files[0]!.sourceIdentity,
    );
    expect(ignored.sourceStatusByFileKey).toEqual({ [fileKey]: { kind: "loaded", text: "src" } });
    expect(ignored.expandedGaps.filter((gap) => gap.fileKey === fileKey)).toEqual([]);
    expect(edited.sourceStatusByFileKey).toEqual({});
  });

  // Intent: a basis round trip returns the expansion it started with, even through a state with
  // no hunks; a gap reopens only on the diff that laid it out, and a real edit forgets it.
  test("reopen the gaps a round trip brings back, and forget them on a real edit", () => {
    const shown = createTestBasisState("show");
    const fileKey = shown.document.files[0]!.key;
    const expanded = reduceAll(
      shown,
      { type: "expansion/toggle", fileKey, gapId: "before:1", expanded: true },
      { type: "expansion/toggle", fileKey, gapId: "before:2", expanded: true },
    );
    const openGaps = (state: ReviewState) =>
      state.expandedGaps.filter((gap) => gap.fileKey === fileKey && gap.expanded);
    const edit = { newObjectId: "f".repeat(40) };

    const ignored = reloadTestBasis(expanded, "ignore-whitespace");
    const viaSkipped = reloadTestBasis(reloadTestBasis(ignored, "skip-whitespace-only"), "show");
    const edited = reloadTestBasis(ignored, "ignore-whitespace", edit);

    expect(openGaps(ignored)).toEqual([]);
    expect(openGaps(reloadTestBasis(ignored, "show"))).toEqual(openGaps(expanded));
    expect(openGaps(viaSkipped)).toEqual(openGaps(expanded));
    expect(viaSkipped.expansionMemo).toBeUndefined();
    expect(edited.expansionMemo).toBeUndefined();
    expect(openGaps(reloadTestBasis(edited, "show"))).toEqual([]);
    expect(openGaps(reloadTestBasis(expanded, "show", edit))).toEqual([]);
  });

  test("drop the viewed mark of a reshaped file and keep an unchanged file's", () => {
    const state = reduceAll(
      createTestReviewState([
        { key: "alpha", revisionIdentity: "revision:a", contentIdentity: "content:a1" },
        { key: "beta", revisionIdentity: "revision:b", contentIdentity: "content:b1" },
      ]),
      {
        type: "files/set-viewed",
        fileKey: "alpha",
        contentIdentity: "content:a1",
        viewed: true,
      },
      {
        type: "files/set-viewed",
        fileKey: "beta",
        contentIdentity: "content:b1",
        viewed: true,
      },
    );

    const next = reduceReviewState(state, {
      type: "document/reconcile",
      document: createTestReviewDocument([
        { key: "alpha", revisionIdentity: "revision:a", contentIdentity: "content:a2" },
        { key: "beta", revisionIdentity: "revision:b", contentIdentity: "content:b1" },
      ]),
    });

    expect(next.viewedFiles).toEqual({ beta: { contentIdentity: "content:b1" } });
  });
});
