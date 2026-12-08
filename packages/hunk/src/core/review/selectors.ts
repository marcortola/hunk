/**
 * Answers the questions about review state that more than one consumer asks.
 *
 * State changes go through the reducer; shared questions go through here, so two
 * consumers cannot answer "is this gap expanded" or "what does this clear touch"
 * differently. Selectors stay pure functions of state, and the ones that encode a rule
 * rather than a lookup say so by name.
 */
import { normalizeDiffPath } from "../changeset/diffPaths";
import {
  reviewGapId,
  reviewGapSourceForFile,
  reviewLeadingGap,
  reviewTrailingGap,
} from "./expansion";
import { reviewCanonicalHunkLine, reviewHunkRange } from "./geometry";
import { REVIEW_FILE_JUMP_HUNK_INDEX, type ReviewNavigationFile } from "./navigation";
import {
  isRenderableStoredReviewNote,
  reviewNoteAnchorLine,
  reviewFileHasHunks,
  reviewFileRevisionsEqual,
  reviewFileLevelNoteRefusal,
  reviewNoteOwnerHunkIndex,
  reviewNotePlacement,
  reviewNoteVisibleByPolicy,
  type ReviewExpandedGapState,
  type ReviewExpansionMemo,
  type ReviewNotePlacement,
  type ReviewSelectionMemo,
  type ReviewSemanticSelection,
  type ReviewState,
  type ReviewStoredNote,
} from "./state";
import type { ReviewDocument, ReviewFile, ReviewLineAddress, ReviewNote } from "./types";

/** Select one semantic file by key. */
export function selectReviewFileByKey(
  state: Pick<ReviewState, "document">,
  fileKey: string | null,
): ReviewFile | undefined {
  return fileKey === null ? undefined : state.document.files.find((file) => file.key === fileKey);
}

/**
 * Whether the reviewer marked one file viewed at the content it has now.
 *
 * A mark taken at different content does not count, whether or not a reload has dropped it
 * yet: viewed means "I looked at exactly this".
 */
export function selectIsReviewFileViewed(
  state: Pick<ReviewState, "document" | "viewedFiles">,
  fileKey: string,
): boolean {
  const mark = state.viewedFiles?.[fileKey];
  const file = mark ? selectReviewFileByKey(state, fileKey) : undefined;
  return file !== undefined && file.contentIdentity === mark!.contentIdentity;
}

/**
 * Scope policy for a bulk note clear: naming no file clears the whole review.
 *
 * The reducer removes what this covers and the intent counts it, so "which notes does
 * this clear touch" cannot be answered two ways.
 */
export function isReviewNoteWithinClearScope(entry: ReviewStoredNote, fileKey?: string) {
  return fileKey === undefined || entry.note.fileKey === fileKey;
}

/** Keys of the previous document's files that are gone or whose replacement fails `keeps`. */
function reviewFileKeysRetiredBy(
  previous: ReviewDocument,
  next: ReviewDocument,
  keeps: (file: ReviewFile, replacement: ReviewFile) => boolean,
): ReadonlySet<string> {
  const nextByKey = new Map(next.files.map((file) => [file.key, file] as const));
  return new Set(
    previous.files
      .filter((file) => {
        const replacement = nextByKey.get(file.key);
        return !replacement || !keeps(file, replacement);
      })
      .map((file) => file.key),
  );
}

/**
 * Source-retirement policy: which files' loaded source text a new document voids.
 *
 * Loaded text describes the source behind a file, not a path. A file that disappears, or
 * comes back backed by different source (`sourceIdentity`), must not keep answering with the
 * text the previous load produced. A reload that only reshaped the diff of the same blobs
 * keeps it; whether the reader attested its snapshot is decided where the text is kept.
 */
export function reviewFileKeysWithRetiredSource(
  previous: ReviewDocument,
  next: ReviewDocument,
): ReadonlySet<string> {
  return reviewFileKeysRetiredBy(
    previous,
    next,
    (file, replacement) => replacement.sourceIdentity === file.sourceIdentity,
  );
}

/**
 * Expansion-retirement policy: which files' expanded gaps a new document voids.
 *
 * A gap id names a position between this diff's hunks, so it outlives neither the source
 * behind the file nor the diff that laid out its gaps: a file whose source retired, or whose
 * content identity changed, closes every expanded gap rather than opening a different gap
 * under the same id.
 */
export function reviewFileKeysWithRetiredExpansion(
  previous: ReviewDocument,
  next: ReviewDocument,
): ReadonlySet<string> {
  return reviewFileKeysRetiredBy(
    previous,
    next,
    (file, replacement) =>
      replacement.sourceIdentity === file.sourceIdentity &&
      replacement.contentIdentity === file.contentIdentity,
  );
}

/** The expanded gaps and expansion memo one reload leaves behind. */
export interface ReviewExpansionReconcile {
  expandedGaps: ReviewExpandedGapState[];
  expansionMemo: ReviewExpansionMemo[] | undefined;
}

/**
 * Expansion-memo policy: which gaps a reload closes, remembers, and reopens.
 *
 * Gaps close as `reviewFileKeysWithRetiredExpansion` says. When only a file's diff basis changed
 * (`reviewFileRevisionsEqual`), the gaps it had open are remembered under the diff that laid
 * them out, and a later reload that brings that exact diff back reopens them, so a basis round
 * trip, even through a state with no hunks, returns the expansion it started with. A gap id is
 * reopened only on the diff that issued it, never on a different gap. Each file keeps one memo:
 * a reload that closes open gaps replaces it, one that closes none keeps it until its diff
 * returns, and a real edit, an unknown revision, or a file gone forgets it. Returns the same
 * objects when no expansion retires.
 */
export function reconcileReviewExpansionForBasisChange(
  state: Pick<ReviewState, "document" | "expandedGaps" | "expansionMemo">,
  next: ReviewDocument,
): ReviewExpansionReconcile {
  const retired = reviewFileKeysWithRetiredExpansion(state.document, next);
  if (retired.size === 0) {
    return { expandedGaps: state.expandedGaps, expansionMemo: state.expansionMemo };
  }

  const nextByKey = new Map(next.files.map((file) => [file.key, file] as const));
  const memoByKey = new Map((state.expansionMemo ?? []).map((memo) => [memo.fileKey, memo]));
  const expandedGaps = state.expandedGaps.filter((gap) => !retired.has(gap.fileKey));
  for (const previous of state.document.files) {
    if (!retired.has(previous.key)) continue;
    const memo = memoByKey.get(previous.key);
    memoByKey.delete(previous.key);
    const replacement = nextByKey.get(previous.key);
    if (!replacement || !reviewFileRevisionsEqual(previous, replacement)) continue;

    const openGapIds = state.expandedGaps
      .filter((gap) => gap.fileKey === previous.key && gap.expanded)
      .map((gap) => gap.gapId);
    if (openGapIds.length > 0) {
      memoByKey.set(previous.key, {
        fileKey: previous.key,
        contentIdentity: previous.contentIdentity,
        gapIds: openGapIds,
      });
    }
    if (memo?.contentIdentity === replacement.contentIdentity) {
      for (const gapId of memo.gapIds) {
        expandedGaps.push({ fileKey: previous.key, gapId, expanded: true });
      }
    } else if (memo && openGapIds.length === 0) {
      memoByKey.set(previous.key, memo);
    }
  }

  const expansionMemo = [...memoByKey.values()];
  return { expandedGaps, expansionMemo: expansionMemo.length > 0 ? expansionMemo : undefined };
}

/** The file facts the shared filter reads. */
export type ReviewFilterFile = Pick<ReviewFile, "path" | "previousPath" | "agentSummary">;

/**
 * Matches one file against the shared review filter.
 *
 * A query matches a file's current path, the path it came from, or the agent's summary of
 * it, case-insensitively. The fields are joined before matching, so a query may span the
 * boundary between them — that is the terminal's long-standing behavior, kept exactly
 * (`docs/browser-review-seam-audit.md`, B5), rather than three surfaces each searching a
 * different subset of the same file.
 *
 * Paths are normalized first: a parser leaving a stray carriage return on a path must not
 * decide whether that file matches.
 */
export function reviewFileMatchesFilter(file: ReviewFilterFile, filter: string) {
  const query = filter.trim().toLowerCase();
  if (!query) {
    return true;
  }

  return [normalizeDiffPath(file.path), normalizeDiffPath(file.previousPath), file.agentSummary]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .includes(query);
}

/** Select the files the current filter leaves visible, in review order. */
export function selectVisibleReviewFiles(
  state: Pick<ReviewState, "document" | "filter">,
): ReviewFile[] {
  return state.document.files.filter((file) => reviewFileMatchesFilter(file, state.filter));
}

/** Reduce the visible stream to what relative navigation walks over. */
export function selectReviewNavigationFiles(
  state: Pick<ReviewState, "document" | "filter">,
): ReviewNavigationFile[] {
  return selectVisibleReviewFiles(state).map((file) => ({
    fileKey: file.key,
    hunkCount: file.hunks.length,
  }));
}

/**
 * The file a selection falls back to when its own file is gone.
 *
 * The first visible file, or nothing at all. "Nothing" is a real answer: a review whose
 * filter matches no file has no selection to offer, and inventing one would put the
 * reviewer somewhere they never asked to be.
 */
export function selectFallbackFileKey(
  state: Pick<ReviewState, "document" | "filter">,
): string | null {
  return selectVisibleReviewFiles(state)[0]?.key ?? null;
}

/**
 * The file a selection moves to when the caller's surface hides its file by the reader's own
 * choice (a page's "hide viewed"): the next shown file in review order, else the previous one,
 * else nothing.
 *
 * This is deliberately not the filter rule in `selectNormalizedSelection`, which keeps a
 * filtered-out selection: filtering changes what the reviewer browses, while hiding a viewed
 * file follows from finishing it, and a selection left on a file nothing shows has no place in
 * the stream to navigate from. "Nothing" means every file the filter leaves is hidden.
 */
export function selectNearestShownFileKey(
  state: Pick<ReviewState, "document" | "filter">,
  fileKey: string,
  hiddenFileKeys: ReadonlySet<string>,
): string | null {
  const files = state.document.files;
  const shown = (index: number) => {
    const file = files[index]!;
    return !hiddenFileKeys.has(file.key) && reviewFileMatchesFilter(file, state.filter);
  };
  // A file the document no longer has starts from the top, as the fallback rule does.
  const index = files.findIndex((file) => file.key === fileKey);
  for (let next = index + 1; next < files.length; next += 1) {
    if (shown(next)) return files[next]!.key;
  }
  for (let previous = index - 1; previous >= 0; previous -= 1) {
    if (shown(previous)) return files[previous]!.key;
  }
  return null;
}

/**
 * The selection every consumer should read, normalized against the current document.
 *
 * Two rules, both of which the prototype's clients answered differently (B4):
 *
 * - A selected file the filter currently hides is still the selection. Filtering changes
 *   what the reviewer is browsing, not what they were last looking at, and quietly
 *   re-pointing the selection at another file would lose their place.
 * - A selected file the document no longer has falls back to the first visible file, and
 *   to nothing when there is none — never to a hidden file.
 *
 * The hunk index is clamped rather than rejected, so a stale index from a file that was
 * re-parsed smaller still lands on a real hunk.
 */
export function selectNormalizedSelection(
  state: Pick<ReviewState, "document" | "filter" | "selection">,
): ReviewSemanticSelection {
  const file = selectReviewFileByKey(state, state.selection.fileKey);
  if (!file) {
    return { fileKey: selectFallbackFileKey(state), hunkIndex: 0 };
  }

  return {
    fileKey: file.key,
    hunkIndex: Math.min(Math.max(state.selection.hunkIndex, 0), Math.max(0, file.hunks.length - 1)),
  };
}

/** The selection and selection memo one reload leaves behind. */
export interface ReviewSelectionRemap {
  selection: ReviewSemanticSelection;
  selectionMemo: ReviewSelectionMemo | undefined;
}

/** Select one hunk of the selected file, reusing the selection object when nothing moves. */
function reviewSelectionAtHunk(selection: ReviewSemanticSelection, hunkIndex: number) {
  return hunkIndex === selection.hunkIndex ? selection : { fileKey: selection.fileKey, hunkIndex };
}

/**
 * Selection-remap policy: where the selection lands when a reload reshapes the selected file's
 * diff without changing its blobs (`reviewFileRevisionsEqual`), and what it remembers.
 *
 * The hunk index alone means nothing once hunks were reshaped, so the selection moves to the
 * first new hunk overlapping the lines the selected hunk covered, else to the hunk nearest
 * them by line distance; on a tie the earlier hunk wins. Lines are read on the new side, the
 * old side for a deleted file. A file left without hunks is selected at its file jump.
 *
 * Selection-memo policy: every such reload remembers the selection it started from (the first
 * one, while a memo is held), and a later reload that brings that exact diff back restores the
 * remembered hunk instead of measuring, so a basis round trip, even through a state with no
 * hunks, returns to the hunk it started on. Reloads in between measure from the remembered
 * lines. A reload that keeps the file's diff keeps the memo; a real edit, an unknown revision,
 * or a file gone forgets it and keeps the selection as it was, as does a selected hunk that did
 * not exist. The reviewer's own navigation forgets it too (`reviewSelectionMemoAfterSelect`).
 * Returns the same selection and memo objects when nothing changes.
 */
export function remapReviewSelectionForBasisChange(
  state: Pick<ReviewState, "document" | "selection" | "selectionMemo">,
  next: ReviewDocument,
): ReviewSelectionRemap {
  const { selection } = state;
  const memo = state.selectionMemo?.fileKey === selection.fileKey ? state.selectionMemo : undefined;
  const previous = selectReviewFileByKey(state, selection.fileKey);
  const replacement = previous && next.files.find((file) => file.key === previous.key);
  if (!previous || !replacement) return { selection, selectionMemo: undefined };
  if (previous.contentIdentity === replacement.contentIdentity) {
    return { selection, selectionMemo: memo };
  }
  if (!reviewFileRevisionsEqual(previous, replacement)) {
    return { selection, selectionMemo: undefined };
  }

  if (memo?.contentIdentity === replacement.contentIdentity) {
    return {
      selection: reviewSelectionAtHunk(selection, memo.hunkIndex),
      selectionMemo: undefined,
    };
  }

  let reference = memo;
  if (!reference) {
    const selected = previous.hunks[selection.hunkIndex];
    if (!selected) return { selection, selectionMemo: undefined };
    const side = previous.changeKind === "deleted" ? "old" : "new";
    const [start, end] = reviewHunkRange(selected, side);
    reference = {
      fileKey: previous.key,
      contentIdentity: previous.contentIdentity,
      hunkIndex: selection.hunkIndex,
      side,
      start,
      end,
    };
  }

  if (!reviewFileHasHunks(replacement)) {
    return {
      selection: reviewSelectionAtHunk(selection, REVIEW_FILE_JUMP_HUNK_INDEX),
      selectionMemo: reference,
    };
  }

  let nearest = 0;
  let nearestDistance = Number.POSITIVE_INFINITY;
  const { side, start, end } = reference;
  replacement.hunks.forEach((hunk, index) => {
    const [hunkStart, hunkEnd] = reviewHunkRange(hunk, side);
    const distance = hunkEnd < start ? start - hunkEnd : hunkStart > end ? hunkStart - end : 0;
    if (distance < nearestDistance) {
      nearest = index;
      nearestDistance = distance;
    }
  });

  return { selection: reviewSelectionAtHunk(selection, nearest), selectionMemo: reference };
}

/**
 * Selection-memo policy for a selection change: the reviewer's own navigation to another hunk
 * or file forgets the memo, so a later basis reload measures from where they are now.
 * Reconciliation (a selection without a reveal request) and re-selecting the remembered
 * position keep it.
 */
export function reviewSelectionMemoAfterSelect(
  state: Pick<ReviewState, "selection" | "selectionMemo">,
  next: ReviewSemanticSelection,
  userDriven: boolean,
): ReviewSelectionMemo | undefined {
  const memo = state.selectionMemo;
  if (!memo || !userDriven) return memo;
  return next.fileKey === state.selection.fileKey && next.hunkIndex === state.selection.hunkIndex
    ? memo
    : undefined;
}

/**
 * The line a reveal should bring into view for the current selection.
 *
 * Resolved from the selected hunk's backed sides rather than from whichever side happens
 * to report a range: every hunk has a position on both sides, so testing for a range
 * scrolls a pure-deletion hunk to a new-side line that does not exist (B6). Undefined
 * means the selection has no hunk to reveal, and the caller should reveal the file
 * instead.
 */
export function selectRevealTarget(
  state: Pick<ReviewState, "document" | "selection">,
): ReviewLineAddress | undefined {
  const hunk = selectReviewFileByKey(state, state.selection.fileKey)?.hunks[
    state.selection.hunkIndex
  ];
  return hunk ? reviewCanonicalHunkLine(hunk) : undefined;
}

/**
 * Return every saved mutable note, live arrival order before reviewer creation order.
 *
 * Unlike render selectors, this preserves stale and orphaned entries: exporters and other
 * authoritative consumers must decide how to report an unplaced note rather than losing it.
 * Drafts are separate state and never appear here.
 */
export function selectStoredReviewNotes(
  state: Pick<ReviewState, "liveNotes" | "userNotes">,
): ReviewStoredNote[] {
  return [...state.liveNotes, ...state.userNotes];
}

/** Find one semantically stored note by its stable identity. */
export function selectStoredReviewNoteById(
  state: Pick<ReviewState, "liveNotes" | "userNotes">,
  noteId: string,
): ReviewStoredNote | undefined {
  return selectStoredReviewNotes(state).find((entry) => entry.note.id === noteId);
}

/** One stored note annotated with its derived place in a reply tree. */
export interface ReviewThreadedStoredNote {
  entry: ReviewStoredNote;
  rootId: string;
  depth: number;
  parentId?: string;
}

/**
 * Flatten stored note trees depth-first while retaining stable root and sibling order.
 *
 * Legacy roots omit `parentId`. Malformed missing-parent or cyclic entries are retained as
 * roots rather than disappearing; intent planning prevents new malformed relationships.
 */
export function selectThreadedStoredReviewNotes(
  state: Pick<ReviewState, "liveNotes" | "userNotes">,
): ReviewThreadedStoredNote[] {
  const entries = selectStoredReviewNotes(state);
  const byId = new Map(entries.map((entry) => [entry.note.id, entry] as const));
  const children = new Map<string, ReviewStoredNote[]>();
  const roots: ReviewStoredNote[] = [];

  for (const entry of entries) {
    const parentId = entry.note.parentId;
    if (!parentId || parentId === entry.note.id || !byId.has(parentId)) {
      roots.push(entry);
      continue;
    }
    const siblings = children.get(parentId) ?? [];
    siblings.push(entry);
    children.set(parentId, siblings);
  }

  const result: ReviewThreadedStoredNote[] = [];
  const visited = new Set<string>();
  const appendTree = (root: ReviewStoredNote, rootId: string) => {
    const pending = [{ entry: root, depth: 0 }];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (visited.has(current.entry.note.id)) {
        continue;
      }
      visited.add(current.entry.note.id);
      result.push({
        entry: current.entry,
        rootId,
        depth: current.depth,
        ...(current.entry.note.parentId ? { parentId: current.entry.note.parentId } : {}),
      });
      const descendants = children.get(current.entry.note.id) ?? [];
      for (let index = descendants.length - 1; index >= 0; index -= 1) {
        pending.push({ entry: descendants[index]!, depth: current.depth + 1 });
      }
    }
  };

  for (const root of roots) {
    appendTree(root, root.note.id);
  }
  // A pre-existing cycle has no root. Retain its entries without recursing forever so an
  // authoritative export can still report and repair them.
  for (const entry of entries) {
    if (!visited.has(entry.note.id)) {
      appendTree(entry, entry.note.id);
    }
  }
  return result;
}

/** One renderable threaded note with depth and connector facts collapsed across hidden ancestors. */
export interface ReviewVisibleThreadedStoredNote extends ReviewThreadedStoredNote {
  visibleDepth: number;
  visibleParentId?: string;
  hasNextVisibleSibling: boolean;
  /** Whether each visible ancestor has another sibling after its subtree. */
  visibleAncestorHasNextSibling: readonly boolean[];
}

/** Apply shared resolution and agent-note visibility policies to one threaded stream. */
export function selectVisibleThreadedStoredReviewNotes(
  state: Pick<ReviewState, "liveNotes" | "showAgentNotes" | "userNotes">,
): ReviewVisibleThreadedStoredNote[] {
  const threaded = selectThreadedStoredReviewNotes(state);
  const nearestVisibleDepth = new Map<string, number>();
  const nearestVisibleId = new Map<string, string>();
  const visible: Array<
    ReviewThreadedStoredNote & { visibleDepth: number; visibleParentId?: string }
  > = [];

  for (const item of threaded) {
    const { entry } = item;
    const parentDepth = entry.note.parentId
      ? nearestVisibleDepth.get(entry.note.parentId)
      : undefined;
    const visibleParentId = entry.note.parentId
      ? nearestVisibleId.get(entry.note.parentId)
      : undefined;
    if (
      isRenderableStoredReviewNote(entry) &&
      reviewNoteVisibleByPolicy(entry.note, state.showAgentNotes)
    ) {
      const visibleDepth = parentDepth === undefined ? 0 : parentDepth + 1;
      nearestVisibleDepth.set(entry.note.id, visibleDepth);
      nearestVisibleId.set(entry.note.id, entry.note.id);
      visible.push({
        ...item,
        visibleDepth,
        ...(visibleParentId ? { visibleParentId } : {}),
      });
    } else if (parentDepth !== undefined && visibleParentId !== undefined) {
      nearestVisibleDepth.set(entry.note.id, parentDepth);
      nearestVisibleId.set(entry.note.id, visibleParentId);
    }
  }

  const hasNextVisibleSibling = visible.map((item, index) =>
    item.visibleParentId
      ? visible.slice(index + 1).some((candidate) => {
          if (candidate.visibleDepth < item.visibleDepth) {
            return false;
          }
          return candidate.visibleParentId === item.visibleParentId;
        })
      : false,
  );
  const decoratedById = new Map<string, ReviewVisibleThreadedStoredNote>();

  return visible.map((item, index) => {
    const parent = item.visibleParentId ? decoratedById.get(item.visibleParentId) : undefined;
    const decorated: ReviewVisibleThreadedStoredNote = {
      ...item,
      hasNextVisibleSibling: hasNextVisibleSibling[index] ?? false,
      visibleAncestorHasNextSibling: parent
        ? [...parent.visibleAncestorHasNextSibling, parent.hasNextVisibleSibling]
        : [],
    };
    decoratedById.set(item.entry.note.id, decorated);
    return decorated;
  });
}

/** Whether one note owns any direct or transitive replies. */
export function reviewNoteHasDescendants(
  state: Pick<ReviewState, "liveNotes" | "userNotes">,
  noteId: string,
) {
  const children = new Map<string, string[]>();
  for (const { note } of selectStoredReviewNotes(state)) {
    if (!note.parentId) {
      continue;
    }
    const ids = children.get(note.parentId) ?? [];
    ids.push(note.id);
    children.set(note.parentId, ids);
  }
  const pending = [...(children.get(noteId) ?? [])];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const childId = pending.pop()!;
    if (visited.has(childId)) {
      continue;
    }
    visited.add(childId);
    if (childId !== noteId) {
      return true;
    }
    pending.push(...(children.get(childId) ?? []));
  }
  return false;
}

/** Every mutable note currently safe to render, in shared threaded order. */
function renderableNotes(state: Pick<ReviewState, "liveNotes" | "userNotes">): ReviewNote[] {
  return selectThreadedStoredReviewNotes(state)
    .map(({ entry }) => entry)
    .filter(isRenderableStoredReviewNote)
    .map((entry) => entry.note);
}

/**
 * Group one file's notes by the hunk that renders them.
 *
 * Grouping reads the ownership the anchor resolver already decided; it never re-tests
 * range containment. A note core placed through its fallback path — one anchored to an
 * expanded context line, or to a range the current patch collapsed — has an owner but no
 * intersecting hunk, and a consumer that re-filters by containment drops it (B8).
 */
export function selectNotesByHunk(
  state: Pick<ReviewState, "liveNotes" | "userNotes">,
  fileKey: string,
): ReadonlyMap<number, ReviewNote[]> {
  const byHunk = new Map<number, ReviewNote[]>();
  for (const note of renderableNotes(state)) {
    if (note.fileKey !== fileKey) {
      continue;
    }
    const hunkIndex = reviewNoteOwnerHunkIndex(note);
    const notes = byHunk.get(hunkIndex);
    if (notes) {
      notes.push(note);
    } else {
      byHunk.set(hunkIndex, [note]);
    }
  }
  return byHunk;
}

/** One note a reveal could land on, described the way any surface can describe what it draws. */
export interface ReviewRevealNoteCandidate {
  id: string;
  /** The line the note hangs beside; "earliest in the hunk" compares these. */
  line: number;
  /** The reviewer's open draft, which outranks every settled note. */
  draft?: boolean;
  /** The explicitly selected stored note, which outranks unselected settled notes. */
  active?: boolean;
}

/**
 * Picks the note a "jump to the note" reveal targets, among one hunk's notes.
 *
 * Named policy: an open draft wins, because the reviewer is writing it right now;
 * otherwise the note whose anchor sits earliest, with arrival order breaking ties.
 * Candidates arrive already scoped to the hunk being revealed, because *which* notes a
 * surface shows is that surface's own fact — the terminal draws sidecar annotations that
 * never entered the note store — while which of them wins is this one rule. Undefined
 * means the hunk has nothing to reveal and the caller should reveal the hunk itself.
 */
export function resolveReviewRevealNoteId(
  candidates: readonly ReviewRevealNoteCandidate[],
): string | undefined {
  const draft = candidates.find((candidate) => candidate.draft);
  if (draft) {
    return draft.id;
  }
  const active = candidates.find((candidate) => candidate.active);
  if (active) {
    return active.id;
  }

  return candidates
    .map((candidate, arrival) => ({ candidate, arrival }))
    .sort(
      (left, right) => left.candidate.line - right.candidate.line || left.arrival - right.arrival,
    )[0]?.candidate.id;
}

type ActiveNoteState = Pick<
  ReviewState,
  | "activeNoteId"
  | "document"
  | "filter"
  | "liveNotes"
  | "selection"
  | "showAgentNotes"
  | "userNotes"
>;

/**
 * Return the selection hunk that lands on a note placed this way: its owner hunk, or the
 * file-jump hunk a hunkless file's normalized selection keeps. Navigation, note links, and card
 * clicks all select a note through it, so they land on the same selection.
 */
export function reviewNoteSelectionHunkIndex(placement: ReviewNotePlacement) {
  return placement.kind === "hunk" ? placement.hunkIndex : REVIEW_FILE_JUMP_HUNK_INDEX;
}

/** One keyboard-addressable stored note in top-to-bottom review order. */
export interface ReviewNavigableStoredNote extends ReviewVisibleThreadedStoredNote {
  fileKey: string;
  /** Where the note hangs now: beneath a hunk, or beneath a hunkless file's row. */
  placement: ReviewNotePlacement;
  /**
   * The selection hunk that lands on the note: its owner hunk, or the file-jump hunk a hunkless
   * file's normalized selection keeps, so selection matching needs no placement branch.
   */
  hunkIndex: number;
  line: number;
}

/**
 * Order visible stored notes exactly as keyboard note navigation walks them.
 *
 * Notes walk in file order, then hunk, then anchor line, then thread order. A hunkless file's
 * file-level notes walk in the same line order they stack in beneath its row
 * (`orderReviewFileLevelNotes`), so every surface lists them alike.
 */
export function selectNavigableStoredReviewNotes(
  state: ActiveNoteState,
): ReviewNavigableStoredNote[] {
  const files = selectVisibleReviewFiles(state);
  const fileOrder = new Map(files.map((file, index) => [file.key, index] as const));
  const fileByKey = new Map(files.map((file) => [file.key, file] as const));

  return selectVisibleThreadedStoredReviewNotes(state)
    .map((item, threadedOrder) => {
      const file = fileByKey.get(item.entry.note.fileKey);
      if (!file) return null;

      const placement = reviewNotePlacement(item.entry.note, file);
      return {
        ...item,
        fileKey: file.key,
        placement,
        hunkIndex: reviewNoteSelectionHunkIndex(placement),
        line: reviewNoteAnchorLine(item.entry.note).line,
        threadedOrder,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort(
      (left, right) =>
        (fileOrder.get(left.fileKey) ?? 0) - (fileOrder.get(right.fileKey) ?? 0) ||
        left.hunkIndex - right.hunkIndex ||
        left.line - right.line ||
        left.threadedOrder - right.threadedOrder,
    )
    .map(({ threadedOrder: _threadedOrder, ...item }) => item);
}

/** Resolve the explicitly selected stored note keyboard actions target. */
export function selectActiveStoredReviewNote(state: ActiveNoteState): ReviewStoredNote | undefined {
  if (!state.activeNoteId) {
    return undefined;
  }
  const { fileKey, hunkIndex } = selectNormalizedSelection(state);
  if (fileKey === null) {
    return undefined;
  }
  return selectNavigableStoredReviewNotes(state).find(
    (item) =>
      item.entry.note.id === state.activeNoteId &&
      item.fileKey === fileKey &&
      item.hunkIndex === hunkIndex,
  )?.entry;
}

/**
 * Whether a composer may open on one stored note: an edit or reply drafts at the note's owner
 * hunk, so a file-level note on a hunkless file takes neither (removal still applies).
 */
function storedNoteTakesComposer(state: ActiveNoteState, entry: ReviewStoredNote) {
  const file = selectReviewFileByKey(state, entry.note.fileKey);
  return file !== undefined && reviewFileHasHunks(file);
}

/**
 * Why the keyboard's edit or reply refuses the active note: a file-level note on a hunkless file
 * takes no composer. Undefined when the active note takes one, or when edit has nothing to
 * refuse because the active note is not the reviewer's own editable note.
 */
export function selectActiveFileLevelNoteRefusal(
  state: ActiveNoteState,
  kind: "edit" | "reply",
): string | undefined {
  const entry = selectActiveStoredReviewNote(state);
  if (!entry || (kind === "edit" && !(entry.note.source === "user" && entry.note.editable))) {
    return undefined;
  }

  const file = selectReviewFileByKey(state, entry.note.fileKey);
  return file && !reviewFileHasHunks(file)
    ? reviewFileLevelNoteRefusal(file.path, kind)
    : undefined;
}

/** Editable reviewer note the keyboard acts on in the selected hunk. */
export function selectActiveEditableReviewNoteId(state: ActiveNoteState) {
  const entry = selectActiveStoredReviewNote(state);
  return entry?.note.source === "user" &&
    entry.note.editable &&
    storedNoteTakesComposer(state, entry)
    ? entry.note.id
    : undefined;
}

/** Replyable semantic note the keyboard acts on in the selected hunk. */
export function selectActiveReplyableReviewNoteId(state: ActiveNoteState) {
  const entry = selectActiveStoredReviewNote(state);
  return entry && storedNoteTakesComposer(state, entry) ? entry.note.id : undefined;
}

/** Removable leaf note the keyboard acts on, including its owning collection. */
export function selectActiveRemovableReviewNote(
  state: ActiveNoteState,
): { noteId: string; source: "live" | "user" } | undefined {
  const entry = selectActiveStoredReviewNote(state);
  if (!entry || reviewNoteHasDescendants(state, entry.note.id)) {
    return undefined;
  }
  return {
    noteId: entry.note.id,
    source: entry.note.source === "user" ? "user" : "live",
  };
}

/** Which note a "jump to the note" reveal targets among the notes the store holds. */
export function selectActiveRevealNoteId(
  state: ActiveNoteState & Pick<ReviewState, "draftNote">,
): string | undefined {
  const { fileKey, hunkIndex } = selectNormalizedSelection(state);
  if (fileKey === null) {
    return undefined;
  }

  const draft = state.draftNote;
  const activeNoteId = selectActiveStoredReviewNote(state)?.note.id;
  return resolveReviewRevealNoteId([
    ...(draft && draft.fileKey === fileKey && draft.hunkIndex === hunkIndex
      ? [{ id: draft.id, line: draft.line, draft: true }]
      : []),
    ...selectNavigableStoredReviewNotes(state)
      .filter((item) => item.fileKey === fileKey && item.hunkIndex === hunkIndex)
      .map(({ entry, line }) => ({
        id: entry.note.id,
        line,
        active: entry.note.id === activeNoteId,
      })),
  ]);
}

/** Return whether one collapsed gap is currently expanded. */
export function isReviewGapExpanded(
  state: Pick<ReviewState, "expandedGaps">,
  fileKey: string,
  gapId: string,
) {
  return state.expandedGaps.some(
    (gap) => gap.fileKey === fileKey && gap.gapId === gapId && gap.expanded,
  );
}

/** One collapsed gap, addressed the way an expansion intent names it. */
export interface ReviewGapTarget {
  fileKey: string;
  gapId: string;
}

/**
 * The gap a "toggle unchanged context" command acts on.
 *
 * Named policy, because "the nearest gap" has to mean the same thing wherever the command
 * is invoked from: the selected hunk's own leading gap first, then the leading gap of each
 * later hunk, and finally the file's trailing gap. Undefined means the selection reaches
 * no gap at all — a file with no collapsed context, or one whose content has no expandable
 * source behind it, which is a semantic fact (`sourceIdentity`) rather than a renderer's
 * knowledge of its fetcher.
 */
export function selectReviewGapForSelection(
  state: Pick<ReviewState, "document" | "filter" | "selection">,
): ReviewGapTarget | undefined {
  const { fileKey, hunkIndex } = selectNormalizedSelection(state);
  const file = selectReviewFileByKey(state, fileKey);
  if (!file || file.sourceIdentity === undefined || file.hunks.length === 0) {
    return undefined;
  }

  const gapSource = reviewGapSourceForFile(file);
  for (let index = hunkIndex; index < file.hunks.length; index += 1) {
    if (reviewLeadingGap(gapSource, index)) {
      return { fileKey: file.key, gapId: reviewGapId("before", index) };
    }
  }

  const trailing = reviewTrailingGap(gapSource);
  return trailing
    ? { fileKey: file.key, gapId: reviewGapId("trailing", trailing.hunkIndex) }
    : undefined;
}

/** Select the expanded gap ids of every file that currently has any. */
export function selectExpandedGapIdsByFileKey(
  state: Pick<ReviewState, "expandedGaps">,
): Record<string, ReadonlySet<string>> {
  const result: Record<string, Set<string>> = {};
  for (const gap of state.expandedGaps) {
    const gaps = (result[gap.fileKey] ??= new Set());
    if (gap.expanded) {
      gaps.add(gap.gapId);
    } else {
      gaps.delete(gap.gapId);
    }
  }
  return result;
}
