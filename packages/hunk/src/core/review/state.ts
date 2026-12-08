/**
 * Holds the semantic state of one live review, plus the policies that read it.
 *
 * Every review consumer — terminal UI, session runtime, browser client — observes this
 * shape instead of keeping its own selection, filter, note, and expansion state. It
 * carries no renderer state: no rendered rows, no measured geometry, no framework
 * objects. Renderer-local concerns (measured line cursors, scroll offsets, pane sizes)
 * stay with the renderer that measures them.
 *
 * Policies that interpret a stored value rather than change it live beside the shape
 * they read, so "which notes are visible" or "where does a note hang" gets one named
 * answer instead of an inline conditional per consumer.
 */
import { resolveReviewNoteAnchor, reviewGapOwnerHunkIndex } from "./anchors";
import type {
  ReviewDocument,
  ReviewFile,
  ReviewLineAddress,
  ReviewNote,
  ReviewRangeAnchor,
  ReviewSide,
} from "./types";

export type ReviewNoteResolution = "active" | "stale" | "orphaned";

/** The hunk ownership one anchor records: which hunk renders it and which hunks it touches. */
export type ReviewNoteOwnership = Pick<
  ReviewRangeAnchor,
  "ownerHunkIndex" | "intersectingHunkIndices"
>;

/**
 * The diff a stored note was anchored against when it was stored, and the ownership it had
 * there. A reload that brings that exact diff back restores this ownership, so toggling a
 * diff basis away and back returns every note to the hunk it was written on.
 */
export interface ReviewNoteCreationBasis extends ReviewNoteOwnership {
  contentIdentity: string;
  /**
   * The blobs that diff compared, when known. A file absent from one reload that returns under
   * another basis of the same blobs re-derives ownership from geometry against this revision.
   */
  revisionIdentity?: string;
}

/** One mutable note plus the reconciliation verdict its latest anchor check produced. */
export interface ReviewStoredNote {
  note: ReviewNote;
  resolution: ReviewNoteResolution;
  /**
   * Session-local record of the diff the note was stored against. Shared state, snapshots,
   * and wire formats project notes field by field and leave it out; a note without one
   * (restored from elsewhere) follows geometry on a reload that changed only the diff basis.
   */
  creationBasis?: ReviewNoteCreationBasis;
}

/** Copy one anchor's ownership, so a stored basis never aliases a live anchor's arrays. */
function copyReviewNoteOwnership(ownership: ReviewNoteOwnership): ReviewNoteOwnership {
  return {
    ...(ownership.ownerHunkIndex !== undefined ? { ownerHunkIndex: ownership.ownerHunkIndex } : {}),
    intersectingHunkIndices: [...ownership.intersectingHunkIndices],
  };
}

/**
 * Record the diff and ownership a note is being stored against.
 *
 * A reply shares its parent's anchor and so shares its parent's basis when the parent has one,
 * so every reload places the whole thread under one hunk.
 */
export function reviewNoteCreationBasis(
  file: Pick<ReviewFile, "contentIdentity" | "revisionIdentity">,
  anchor: ReviewRangeAnchor,
  parent?: Pick<ReviewStoredNote, "creationBasis">,
): ReviewNoteCreationBasis {
  return (
    parent?.creationBasis ?? {
      contentIdentity: file.contentIdentity,
      ...(file.revisionIdentity !== undefined ? { revisionIdentity: file.revisionIdentity } : {}),
      ...copyReviewNoteOwnership(anchor),
    }
  );
}

/**
 * Record the source authority behind a draft line the file's hunks do not cover.
 *
 * An expanded-gap line is read from the file's source rather than the patch, so a draft on one
 * survives a reload of unchanged content only while that source is provably the same.
 */
export function reviewExpandedLineSource(
  file: Pick<ReviewFile, "sourceIdentity" | "sourceAttested">,
): NonNullable<ReviewDraftNoteBase["expandedLineSource"]> {
  return {
    ...(file.sourceIdentity !== undefined ? { sourceIdentity: file.sourceIdentity } : {}),
    sourceAttested: file.sourceAttested === true,
  };
}

/**
 * Whether two projections of one file compare the same blobs, so whatever differs between
 * them is only the diff basis (whitespace handling, context width). False whenever either
 * revision is unknown: without blob ids, a different diff may be a real edit.
 */
export function reviewFileRevisionsEqual(
  previous: Pick<ReviewFile, "revisionIdentity">,
  next: Pick<ReviewFile, "revisionIdentity">,
) {
  return (
    previous.revisionIdentity !== undefined && previous.revisionIdentity === next.revisionIdentity
  );
}

/**
 * Stored-note visibility policy: a note whose context moved stays visible at its last
 * known anchor. Only a note carrying the `orphaned` verdict is hidden, and no reload
 * produces that verdict: a reviewer's or agent's note never disappears because a diff
 * changed underneath it.
 */
export function isRenderableStoredReviewNote(entry: ReviewStoredNote) {
  return entry.resolution !== "orphaned";
}

/**
 * Decide one stored note's resolution after a reload replaced the document.
 *
 * A note whose file came back with a real edit is marked stale, whether or not the hunk it
 * hangs from still exists; the mark labels the note for surfaces that show it and never hides
 * or moves it. A note whose file content is unchanged, or whose file is absent from the new
 * document, keeps its verdict, so a later reload that brings the file back shows the note
 * again, as the terminal always has. A reload that changed only the diff basis is not a real
 * edit and never reaches this policy (`reconcileStoredReviewNote`). Coordinates are never
 * rewritten.
 */
export function reconcileReviewNoteResolution(
  entry: ReviewStoredNote,
  contentChanged: boolean,
): ReviewNoteResolution {
  return contentChanged && entry.resolution === "active" ? "stale" : entry.resolution;
}

/** The line a note re-derives its gap owner from: its preferred line, else its first range. */
function reviewNoteReferenceLine(anchor: ReviewRangeAnchor): ReviewLineAddress | undefined {
  if (anchor.preferred) return anchor.preferred;
  if (anchor.newRange) return { side: "new", line: anchor.newRange[0] };
  if (anchor.oldRange) return { side: "old", line: anchor.oldRange[0] };
  return undefined;
}

/**
 * Re-resolve one anchor against a file's reshaped hunks, keeping its ranges and preferred line.
 *
 * Ownership follows the note's ranges and preferred line, falling back to the hunk that owns the
 * gap the reference line now sits in. Stored notes and open range drafts both follow a
 * basis-only reload through this, so a draft renders where its note would.
 */
export function reviewAnchorForReshapedHunks(
  anchor: ReviewRangeAnchor,
  hunks: ReviewFile["hunks"],
): ReviewRangeAnchor {
  const reference = reviewNoteReferenceLine(anchor);
  const gapOwner =
    reference === undefined
      ? undefined
      : reviewGapOwnerHunkIndex(hunks, reference.side, reference.line);
  return resolveReviewNoteAnchor(hunks, {
    ...(anchor.oldRange ? { oldRange: anchor.oldRange } : {}),
    ...(anchor.newRange ? { newRange: anchor.newRange } : {}),
    ...(anchor.preferred ? { preferred: anchor.preferred } : {}),
    ...(gapOwner !== undefined ? { fallbackOwnerHunkIndex: gapOwner } : {}),
  });
}

/**
 * Decide which hunks own one stored note after a reload replaced its file.
 *
 * Coordinates are never rewritten; ownership follows geometry when only the diff basis
 * changed. A file that came back with the diff the note was stored against restores the
 * stored ownership exactly. A file whose blobs are unchanged but whose diff was reshaped
 * (`reviewFileRevisionsEqual` with a different content identity) re-derives ownership through
 * `reviewAnchorForReshapedHunks`; a file absent from the previous document compares against the
 * diff the note was stored on instead. A file left with no hunks keeps the stored ownership, so
 * its notes hang beneath the file row and find their hunk again when hunks return. Any other
 * reload keeps the stored ownership, so a note marked stale keeps the hunk it was marked on
 * through every later unchanged reload.
 */
export function reconcileReviewNoteOwnership(
  entry: ReviewStoredNote,
  previous: Pick<ReviewFile, "contentIdentity" | "revisionIdentity"> | undefined,
  next: Pick<ReviewFile, "contentIdentity" | "revisionIdentity" | "hunks">,
): ReviewNoteOwnership {
  const basis = entry.creationBasis;
  if (basis?.contentIdentity === next.contentIdentity) {
    return copyReviewNoteOwnership(basis);
  }

  const prior = previous ?? basis;
  if (
    !prior ||
    !reviewFileRevisionsEqual(prior, next) ||
    prior.contentIdentity === next.contentIdentity ||
    !reviewFileHasHunks(next)
  ) {
    return entry.note.anchor;
  }

  return reviewAnchorForReshapedHunks(entry.note.anchor, next.hunks);
}

/** Compare two ownership records by value. */
function reviewNoteOwnershipEqual(left: ReviewNoteOwnership, right: ReviewNoteOwnership) {
  return (
    left.ownerHunkIndex === right.ownerHunkIndex &&
    left.intersectingHunkIndices.length === right.intersectingHunkIndices.length &&
    left.intersectingHunkIndices.every((index, at) => right.intersectingHunkIndices[at] === index)
  );
}

/**
 * Reconcile one stored note against its file's previous and next projection.
 *
 * A note whose file is gone keeps everything, so a reload that brings the file back shows it
 * again. A reload that changes only the diff basis keeps the verdict; any other reload applies
 * `reconcileReviewNoteResolution`. Ownership follows `reconcileReviewNoteOwnership` either way.
 * Returns the same entry when nothing changed, so an unchanged reload keeps its note lists by
 * identity.
 */
export function reconcileStoredReviewNote(
  entry: ReviewStoredNote,
  previous: ReviewFile | undefined,
  next: ReviewFile | undefined,
): ReviewStoredNote {
  if (!next) return entry;

  // Only known, equal revisions prove a reload changed nothing but the diff basis. A note whose
  // revisions are unknown keeps today's verdict, even when the diff it was stored on returns.
  const basisOnly = previous !== undefined && reviewFileRevisionsEqual(previous, next);
  const resolution = basisOnly
    ? entry.resolution
    : reconcileReviewNoteResolution(
        entry,
        previous !== undefined && previous.contentIdentity !== next.contentIdentity,
      );
  const ownership = reconcileReviewNoteOwnership(entry, previous, next);
  const ownershipChanged = !reviewNoteOwnershipEqual(entry.note.anchor, ownership);
  if (resolution === entry.resolution && !ownershipChanged) return entry;

  if (!ownershipChanged) return { ...entry, resolution };

  // Only the ownership fields change; ranges and the preferred line stay as written.
  const anchor: ReviewRangeAnchor = {
    ...entry.note.anchor,
    intersectingHunkIndices: [...ownership.intersectingHunkIndices],
  };
  if (ownership.ownerHunkIndex === undefined) delete anchor.ownerHunkIndex;
  else anchor.ownerHunkIndex = ownership.ownerHunkIndex;
  return { ...entry, resolution, note: { ...entry.note, anchor } };
}

/**
 * Decides whether one note stays visible under the agent-notes toggle.
 *
 * Hiding the note layer hides what the review was given, not what the reviewer wrote:
 * their own notes are their working state and stay on screen. Stated once over the
 * normalized source, so no surface can answer it from a raw producer label
 * (`docs/browser-review-seam-audit.md`, B9).
 */
export function reviewNoteVisibleByPolicy(
  note: Pick<ReviewNote, "source">,
  showAgentNotes: boolean,
) {
  return showAgentNotes || note.source === "user";
}

/**
 * Anything carrying a resolved note anchor, whether or not it is a stored note.
 *
 * A surface may hold a note in its own shape — the terminal draws sidecar annotations and
 * open drafts that never became `ReviewNote`s — and still has to ask where that note
 * hangs. Both placement policies read the anchor and nothing else, so they answer for any
 * of them.
 */
export type ReviewAnchoredNote = Pick<ReviewNote, "anchor">;

/**
 * Which hunk renders one note.
 *
 * Ownership is an explicit anchor field rather than a range-containment guess, so a note
 * that core placed through a fallback path is not silently dropped by a consumer that
 * re-derives placement.
 */
export function reviewNoteOwnerHunkIndex(note: ReviewAnchoredNote) {
  return note.anchor.ownerHunkIndex ?? note.anchor.intersectingHunkIndices[0] ?? 0;
}

/** Where a note hangs in its file as drawn now: beneath one hunk, or beneath the file's row. */
export type ReviewNotePlacementKind = "hunk" | "file";

/** One note's placement against the file's current hunks. */
export type ReviewNotePlacement = { kind: "hunk"; hunkIndex: number } | { kind: "file" };

/**
 * Whether a file has diff hunks now. A hunkless file (a mode-only, rename-only, or
 * whitespace-only change) draws one message row instead of a hunk body and hangs its notes beneath
 * that row. It opens no new composer, since every composer opens at a hunk; only a draft a
 * basis-only reload carried there stays open beneath the row, where its note would hang.
 */
export function reviewFileHasHunks(file: { hunks: readonly unknown[] }) {
  return file.hunks.length > 0;
}

/**
 * Place one note against the hunks its file has now.
 *
 * A file with no hunks (a mode-only, rename-only, or whitespace-only change) still keeps the
 * notes a reload or a sidecar anchored to it; they hang beneath the file's row as file-level
 * notes rather than borrowing a hunk that does not exist. A file with hunks places the note at
 * its stored owner, clamped to the hunks that exist now. The stored anchor is never rewritten,
 * so a later reload that restores the hunks places the note at its owner again.
 */
export function reviewNotePlacement(
  note: ReviewAnchoredNote,
  file: { hunks: readonly unknown[] },
): ReviewNotePlacement {
  if (!reviewFileHasHunks(file)) return { kind: "file" };
  const stored = reviewNoteOwnerHunkIndex(note);
  return { kind: "hunk", hunkIndex: Math.min(Math.max(stored, 0), file.hunks.length - 1) };
}

/** What a refused composer would have done: start a note, edit one, or reply to one. */
export type ReviewFileLevelNoteRefusalKind = "create" | "edit" | "reply";

/**
 * Explain why a file without hunks refuses a composer. A new note is refused outright; an edit or
 * a reply names the removal a file-level note still takes.
 */
export function reviewFileLevelNoteRefusal(path: string, kind: ReviewFileLevelNoteRefusalKind) {
  switch (kind) {
    case "create":
      return `${path} has no diff hunks, so it cannot take a new note.`;
    case "edit":
      return `${path} has no diff hunks, so its notes cannot be edited; you can still delete them.`;
    case "reply":
      return `${path} has no diff hunks, so you cannot reply to its notes; you can still delete them.`;
  }
}

/** Which line one note hangs beside, falling back to the new side's first line. */
export function reviewNoteAnchorLine(note: ReviewAnchoredNote): ReviewLineAddress {
  return note.anchor.preferred ?? { side: "new", line: 1 };
}

/**
 * File-level note order policy: notes beneath a hunkless file's row stack by anchor line, top to
 * bottom, as they sit beside the hunks once hunks return. Cards stacked beside one diff row,
 * such as notes on undrawn lines gathered at their gap owner, follow the same order.
 *
 * The sort is stable, so notes on one line keep the order the caller lists them in (sidecar
 * annotations ahead of stored notes, threads in thread order). A reply shares its root's
 * anchor, so it stays beneath its root; a note without a preferred line reads as line 1 and
 * keeps its order among the others that do.
 */
export function orderReviewFileLevelNotes<Item>(
  items: readonly Item[],
  noteOf: (item: Item) => ReviewAnchoredNote,
): Item[] {
  return items
    .map((item, order) => ({ item, order, line: reviewNoteAnchorLine(noteOf(item)).line }))
    .sort((left, right) => left.line - right.line || left.order - right.order)
    .map(({ item }) => item);
}

export interface ReviewSemanticSelection {
  /** Null while nothing is addressable, e.g. an empty changeset. */
  fileKey: string | null;
  hunkIndex: number;
}

/**
 * The selection a reload's basis change moved away from, kept so the basis that drew it can
 * restore it exactly.
 *
 * Session-local: shared state, snapshots, and wire formats never carry it.
 */
export interface ReviewSelectionMemo {
  fileKey: string;
  /** The diff the selection was made on. */
  contentIdentity: string;
  hunkIndex: number;
  /** The lines that hunk covered, which later remaps measure distance from. */
  side: ReviewSide;
  start: number;
  end: number;
}

/**
 * The gaps a basis-only reload closed on one file, kept so the diff that laid them out can
 * reopen them when it returns.
 *
 * Session-local: shared state, snapshots, and wire formats never carry it.
 */
export interface ReviewExpansionMemo {
  fileKey: string;
  /** The diff whose gap ids these are. */
  contentIdentity: string;
  gapIds: string[];
}

/** Which anchor a selection asks the renderer to bring into view. */
export type ReviewRevealAnchor = "hunk" | "file-top" | "none";

/**
 * What one selection change asks of the viewport.
 *
 * Every user-driven selection carries a request, including `none` — preserving the
 * viewport is a decision, not the absence of one. State reconciliation (clamping an
 * index, falling back to another file) carries no request at all and leaves the
 * reviewer's scroll position and note preference exactly as they were.
 */
export interface ReviewRevealRequest {
  anchor: ReviewRevealAnchor;
  /** Prefer the selected hunk's note over the hunk itself as the reveal target. */
  scrollToNote: boolean;
}

/**
 * Reveal counters observed by whichever renderer implements each anchor.
 *
 * Renderers reveal on a *change* of the counter, so re-selecting the same target still
 * scrolls, while a selection that deliberately preserves the viewport never does.
 */
export interface ReviewRevealIntent {
  fileTopToken: number;
  hunkToken: number;
  scrollToNote: boolean;
}

/**
 * The viewport-anchor policy: adopt what the viewport already settled on.
 *
 * A renderer that scrolls and then publishes the hunk it came to rest on is reporting
 * where the reviewer is, not asking to be moved. Anchoring therefore requests no anchor
 * and clears any note preference, so the counters stay put and no other attached surface
 * is scrolled by this one's scrolling (`docs/browser-review-seam-audit.md`, B11).
 */
export const REVIEW_VIEWPORT_ANCHOR_REVEAL: ReviewRevealRequest = Object.freeze({
  anchor: "none",
  scrollToNote: false,
});

/** Advance the reveal counters one selection request asks for. */
export function applyReviewRevealRequest(
  current: ReviewRevealIntent,
  request: ReviewRevealRequest,
): ReviewRevealIntent {
  return {
    fileTopToken: current.fileTopToken + (request.anchor === "file-top" ? 1 : 0),
    hunkToken: current.hunkToken + (request.anchor === "hunk" ? 1 : 0),
    scrollToNote: request.scrollToNote,
  };
}

/** Compare two reveal intents by value so an unchanged request stays a no-op. */
export function reviewRevealIntentsEqual(left: ReviewRevealIntent, right: ReviewRevealIntent) {
  return (
    left.fileTopToken === right.fileTopToken &&
    left.hunkToken === right.hunkToken &&
    left.scrollToNote === right.scrollToNote
  );
}

interface ReviewDraftNoteBase {
  id: string;
  fileKey: string;
  hunkIndex: number;
  /** Preferred placement retained for existing terminal and remote projections. */
  side: ReviewSide;
  line: number;
  /** Distinguishes proof-backed legacy lines from ranges that require patch coverage. */
  targetKind?: "line" | "range";
  /** Source authority retained only for a line the patch itself does not cover. */
  expandedLineSource?: {
    sourceIdentity?: string;
    sourceAttested: boolean;
  };
  /** Full resolved anchor retained unchanged when the draft is saved. */
  anchor?: ReviewRangeAnchor;
  body: string;
}

/** One composer transaction, distinguished by what saving it will do. */
export type ReviewDraftNote =
  | (ReviewDraftNoteBase & { kind?: "create" })
  | (ReviewDraftNoteBase & { kind: "edit"; targetNoteId: string })
  | (ReviewDraftNoteBase & { kind: "reply"; parentId: string });

export type ReviewSourceStatus =
  | { kind: "loading" }
  | { kind: "loaded"; text: string }
  | { kind: "error"; reason?: "too-large" };

export interface ReviewExpandedGapState {
  fileKey: string;
  gapId: string;
  expanded: boolean;
}

/**
 * Everything a review is, semantically, at one moment: the document plus what the reviewer
 * has done to it. Rows, scroll offsets, widths, and themes belong to the surface drawing
 * it, not here.
 */
export interface ReviewState {
  document: ReviewDocument;
  /** Monotonic counter advanced by every state-changing dispatch. */
  stateRevision: number;
  selection: ReviewSemanticSelection;
  /**
   * Where the selection stood before a basis-only reload moved it
   * (`remapReviewSelectionForBasisChange`). Absent until such a reload; cleared when the reviewer
   * navigates elsewhere or the file really changes.
   */
  selectionMemo?: ReviewSelectionMemo;
  reveal: ReviewRevealIntent;
  filter: string;
  showAgentNotes: boolean;
  /** Stable identity of the stored note the reviewer explicitly selected. */
  activeNoteId: string | null;
  /** Notes contributed by agents during the review, in arrival order. */
  liveNotes: ReviewStoredNote[];
  /** Notes written by the reviewer, in creation order. */
  userNotes: ReviewStoredNote[];
  draftNote: ReviewDraftNote | null;
  expandedGaps: ReviewExpandedGapState[];
  /**
   * Gaps basis-only reloads closed, one entry per file
   * (`reconcileReviewExpansionForBasisChange`). Absent until such a reload closes an open gap.
   */
  expansionMemo?: ReviewExpansionMemo[];
  sourceStatusByFileKey: Record<string, ReviewSourceStatus>;
  /**
   * Files the reviewer marked viewed, by file key, with the content identity each was viewed
   * at. Shared review state (G1): every surface reads the same marks. A reload drops a mark
   * whose file's content changed. Absent until the first mark.
   */
  viewedFiles?: Record<string, ReviewViewedFileMark>;
}

/** One viewed-file mark: the content the reviewer actually looked at. */
export interface ReviewViewedFileMark {
  contentIdentity: string;
}

/** Create the first authoritative semantic state for one review document. */
export function createInitialReviewState(
  document: ReviewDocument,
  options: { showAgentNotes?: boolean } = {},
): ReviewState {
  return {
    document,
    stateRevision: 0,
    selection: {
      fileKey: document.files[0]?.key ?? null,
      hunkIndex: 0,
    },
    reveal: {
      fileTopToken: 0,
      hunkToken: 0,
      scrollToNote: false,
    },
    filter: "",
    showAgentNotes: options.showAgentNotes ?? false,
    activeNoteId: null,
    liveNotes: [],
    userNotes: [],
    draftNote: null,
    expandedGaps: [],
    sourceStatusByFileKey: {},
  };
}
