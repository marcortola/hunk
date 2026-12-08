/**
 * Applies one action to the review state and returns the next state.
 *
 * Runs synchronously with no I/O. An action that changes nothing returns the
 * previous state object, so observers can skip work with an identity check.
 * Timestamps and ids never originate here — callers put them on the action.
 */
import type { ReviewAction } from "./actions";
import { resolveReviewNoteAnchor, reviewGapOwnerHunkIndex, reviewLineAnchor } from "./anchors";
import { reviewLineCoveredByHunks, reviewRangeTargetCoverageIssue } from "./geometry";
import { clamp } from "./navigation";
import {
  isReviewNoteWithinClearScope,
  remapReviewSelectionForBasisChange,
  reviewFileKeysWithRetiredExpansion,
  reviewFileKeysWithRetiredSource,
  selectReviewFileByKey,
} from "./selectors";
import {
  applyReviewRevealRequest,
  reconcileStoredReviewNote,
  reviewFileHasHunks,
  reviewFileRevisionsEqual,
  reviewRevealIntentsEqual,
  type ReviewDraftNote,
  type ReviewSourceStatus,
  type ReviewState,
  type ReviewStoredNote,
} from "./state";

/** Compare renderer-neutral source statuses by semantic value. */
function sourceStatusesEqual(left: ReviewSourceStatus | undefined, right: ReviewSourceStatus) {
  if (!left || left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "loaded" && right.kind === "loaded") {
    return left.text === right.text;
  }
  if (left.kind === "error" && right.kind === "error") {
    return left.reason === right.reason;
  }
  return true;
}

/** Drop one note by id from a stored-note list, or return the same list when absent. */
function withoutNote(notes: ReviewStoredNote[], noteId: string) {
  const index = notes.findIndex((entry) => entry.note.id === noteId);
  if (index < 0) {
    return notes;
  }
  const next = [...notes];
  next.splice(index, 1);
  return next;
}

/**
 * Preserve and re-resolve a draft only while its addressed content still exists.
 *
 * A draft survives a reload that kept its file's content, or that changed only the diff
 * basis of the same blobs (`reviewFileRevisionsEqual`); it is re-resolved against the new
 * hunks and dropped when its target is no longer addressable there, a line draft on a file
 * left without hunks included. A real edit drops it.
 */
function reconcileDraftNote(
  state: ReviewState,
  document: ReviewState["document"],
): ReviewDraftNote | null {
  const draft = state.draftNote;
  if (!draft) return null;
  const previousFile = state.document.files.find((file) => file.key === draft.fileKey);
  const file = document.files.find((candidate) => candidate.key === draft.fileKey);
  if (!previousFile || !file) return null;
  if (
    previousFile.contentIdentity !== file.contentIdentity &&
    !reviewFileRevisionsEqual(previousFile, file)
  ) {
    return null;
  }

  const oldRange = draft.anchor?.oldRange;
  const newRange = draft.anchor?.newRange;
  const legacyRangeDraft =
    draft.targetKind === undefined &&
    ((oldRange !== undefined && newRange !== undefined) ||
      (oldRange !== undefined && oldRange[0] !== oldRange[1]) ||
      (newRange !== undefined && newRange[0] !== newRange[1]));
  const isRangeDraft = draft.targetKind === "range" || legacyRangeDraft;

  if (!isRangeDraft) {
    const wasExpandedLine = !reviewLineCoveredByHunks(previousFile.hunks, draft.side, draft.line);
    if (wasExpandedLine) {
      const source = draft.expandedLineSource;
      if (
        !source ||
        source.sourceIdentity !== file.sourceIdentity ||
        source.sourceAttested !== (file.sourceAttested === true)
      ) {
        return null;
      }
    }
    // Under the same diff the draft's hunk must still exist; a reshaped diff renumbers its
    // hunks, so there only the line decides, and a file left without hunks takes no draft.
    const basisChanged = previousFile.contentIdentity !== file.contentIdentity;
    if (basisChanged ? !reviewFileHasHunks(file) : !file.hunks[draft.hunkIndex]) return null;
    const fallbackOwnerHunkIndex = reviewGapOwnerHunkIndex(file.hunks, draft.side, draft.line);
    if (fallbackOwnerHunkIndex === undefined) return null;
    const anchor = reviewLineAnchor(file.hunks, {
      hunkIndex: fallbackOwnerHunkIndex,
      side: draft.side,
      line: draft.line,
    });
    if (anchor.ownerHunkIndex === undefined) return null;
    // A line the reshaped diff moved into a gap is now an expanded line, read from the same
    // blobs; recording that source keeps the draft alive through the reload that reshapes back.
    const becameExpandedLine =
      !draft.expandedLineSource && !reviewLineCoveredByHunks(file.hunks, draft.side, draft.line);
    return {
      ...draft,
      targetKind: "line",
      hunkIndex: anchor.ownerHunkIndex,
      anchor,
      ...(becameExpandedLine
        ? {
            expandedLineSource: {
              ...(file.sourceIdentity !== undefined ? { sourceIdentity: file.sourceIdentity } : {}),
              sourceAttested: file.sourceAttested === true,
            },
          }
        : {}),
    };
  }

  const preferred = draft.anchor?.preferred ?? { side: draft.side, line: draft.line };
  const target = {
    ...(oldRange ? { oldRange } : {}),
    ...(newRange ? { newRange } : {}),
    preferred,
  };
  if (reviewRangeTargetCoverageIssue(file.hunks, target)) return null;

  const anchor = resolveReviewNoteAnchor(file.hunks, {
    ...(target.oldRange ? { oldRange: target.oldRange } : {}),
    ...(target.newRange ? { newRange: target.newRange } : {}),
    preferred: target.preferred,
    fallbackOwnerHunkIndex: draft.hunkIndex,
  });
  if (anchor.ownerHunkIndex === undefined) return null;
  return {
    ...draft,
    targetKind: "range",
    hunkIndex: anchor.ownerHunkIndex,
    side: target.preferred.side,
    line: target.preferred.line,
    anchor,
  };
}

/** Apply one named semantic action without renderer or framework dependencies. */
export function reduceReviewState(state: ReviewState, action: ReviewAction): ReviewState {
  switch (action.type) {
    case "document/reconcile": {
      if (action.document === state.document) {
        return state;
      }
      // Which file becomes selected when the current one disappears depends on the consumer's
      // visible stream, so consumers dispatch the follow-up selection they want. Only a
      // selected file whose diff basis changed is remapped here, onto the hunk showing the
      // lines the reviewer had selected.
      const selection = remapReviewSelectionForBasisChange(state, action.document);
      const retiredExpansion = reviewFileKeysWithRetiredExpansion(state.document, action.document);
      const expandedGaps = state.expandedGaps.filter((gap) => !retiredExpansion.has(gap.fileKey));
      // Loaded text is a cache of what a reader returned, not a fact of the diff: it
      // survives a reload only when the file's reader attested its snapshot. Unattested
      // text is dropped so an open gap refetches instead of rendering lines the source
      // may no longer contain; the gap itself stays open either way.
      const retiredSource = reviewFileKeysWithRetiredSource(state.document, action.document);
      const attested = new Set(
        action.document.files.filter((file) => file.sourceAttested).map((file) => file.key),
      );
      const sourceStatusByFileKey = Object.fromEntries(
        Object.entries(state.sourceStatusByFileKey).filter(
          ([fileKey]) => !retiredSource.has(fileKey) && attested.has(fileKey),
        ),
      );
      const draftNote = reconcileDraftNote(state, action.document);
      // A viewed mark names the content the reviewer looked at; it survives only while the
      // file is still in the review with exactly that content.
      const identityByKey = new Map(
        action.document.files.map((file) => [file.key, file.contentIdentity] as const),
      );
      const viewedFiles = state.viewedFiles
        ? Object.fromEntries(
            Object.entries(state.viewedFiles).filter(
              ([fileKey, mark]) => identityByKey.get(fileKey) === mark.contentIdentity,
            ),
          )
        : undefined;
      // Stored notes keep their coordinates; their verdict follows real edits and their
      // ownership follows geometry when only the diff basis changed.
      const previousByKey = new Map(state.document.files.map((file) => [file.key, file] as const));
      const nextByKey = new Map(action.document.files.map((file) => [file.key, file] as const));
      const reconcileNotes = (notes: ReviewStoredNote[]) => {
        let changed = false;
        const next = notes.map((entry) => {
          const fileKey = entry.note.fileKey;
          const reconciled = reconcileStoredReviewNote(
            entry,
            previousByKey.get(fileKey),
            nextByKey.get(fileKey),
          );
          if (reconciled !== entry) changed = true;
          return reconciled;
        });
        return changed ? next : notes;
      };
      const liveNotes = reconcileNotes(state.liveNotes);
      const userNotes = reconcileNotes(state.userNotes);
      return {
        ...state,
        document: action.document,
        selection,
        draftNote,
        expandedGaps,
        sourceStatusByFileKey,
        liveNotes,
        userNotes,
        ...(viewedFiles ? { viewedFiles } : {}),
      };
    }
    case "selection/select": {
      const file = selectReviewFileByKey(state, action.fileKey);
      if (!file) {
        return state;
      }
      const hunkIndex = clamp(action.hunkIndex, 0, Math.max(0, file.hunks.length - 1));
      const selectionChanged =
        file.key !== state.selection.fileKey || hunkIndex !== state.selection.hunkIndex;
      const activeNoteId = action.activeNoteId ?? null;
      const activeNoteChanged = activeNoteId !== state.activeNoteId;
      const reveal = action.reveal
        ? applyReviewRevealRequest(state.reveal, action.reveal)
        : state.reveal;
      if (
        !selectionChanged &&
        !activeNoteChanged &&
        reviewRevealIntentsEqual(reveal, state.reveal)
      ) {
        return state;
      }
      return {
        ...state,
        selection: { fileKey: file.key, hunkIndex },
        activeNoteId,
        reveal,
      };
    }
    case "filter/set":
      return action.filter === state.filter ? state : { ...state, filter: action.filter };
    case "notes/set-visibility": {
      if (action.visible === state.showAgentNotes) {
        return state;
      }
      const activeNote = [...state.liveNotes, ...state.userNotes].find(
        (entry) => entry.note.id === state.activeNoteId,
      );
      return {
        ...state,
        showAgentNotes: action.visible,
        activeNoteId:
          !action.visible && activeNote?.note.source !== "user" ? null : state.activeNoteId,
      };
    }
    case "notes/add-live":
      return action.notes.length === 0
        ? state
        : { ...state, liveNotes: [...state.liveNotes, ...action.notes] };
    case "notes/remove-live": {
      const liveNotes = withoutNote(state.liveNotes, action.noteId);
      return liveNotes === state.liveNotes
        ? state
        : {
            ...state,
            liveNotes,
            activeNoteId: state.activeNoteId === action.noteId ? null : state.activeNoteId,
          };
    }
    case "notes/clear": {
      const keep = (entry: ReviewStoredNote) =>
        !isReviewNoteWithinClearScope(entry, action.fileKey);
      const liveNotes = state.liveNotes.filter(keep);
      const userNotes = action.includeUser ? state.userNotes.filter(keep) : state.userNotes;
      if (
        liveNotes.length === state.liveNotes.length &&
        userNotes.length === state.userNotes.length
      ) {
        return state;
      }
      const activeStillExists = [...liveNotes, ...userNotes].some(
        (entry) => entry.note.id === state.activeNoteId,
      );
      return {
        ...state,
        liveNotes,
        userNotes,
        activeNoteId: activeStillExists ? state.activeNoteId : null,
      };
    }
    case "notes/remove-user": {
      const userNotes = withoutNote(state.userNotes, action.noteId);
      return userNotes === state.userNotes
        ? state
        : {
            ...state,
            userNotes,
            activeNoteId: state.activeNoteId === action.noteId ? null : state.activeNoteId,
          };
    }
    case "draft/start":
      return { ...state, draftNote: action.draft };
    case "draft/update":
      return !state.draftNote || state.draftNote.body === action.body
        ? state
        : { ...state, draftNote: { ...state.draftNote, body: action.body } };
    case "draft/cancel":
      return state.draftNote ? { ...state, draftNote: null } : state;
    case "draft/save":
      return state.draftNote
        ? {
            ...state,
            draftNote: null,
            userNotes: [...state.userNotes, action.note],
            activeNoteId: action.note.note.id,
          }
        : state;
    case "notes/add-user":
      return { ...state, userNotes: [...state.userNotes, action.note] };
    case "notes/replace-user": {
      const index = state.userNotes.findIndex((entry) => entry.note.id === action.note.note.id);
      if (index < 0) {
        return state;
      }
      const userNotes = [...state.userNotes];
      userNotes[index] = action.note;
      return { ...state, userNotes };
    }
    case "files/set-viewed": {
      const current = state.viewedFiles?.[action.fileKey];
      if (action.viewed ? current?.contentIdentity === action.contentIdentity : !current) {
        return state;
      }
      const viewedFiles = { ...state.viewedFiles };
      if (action.viewed) {
        viewedFiles[action.fileKey] = { contentIdentity: action.contentIdentity };
      } else {
        delete viewedFiles[action.fileKey];
      }
      return { ...state, viewedFiles };
    }
    case "draft/save-edit": {
      if (!state.draftNote) {
        return state;
      }
      const index = state.userNotes.findIndex((entry) => entry.note.id === action.note.note.id);
      if (index < 0) {
        return state;
      }
      const userNotes = [...state.userNotes];
      userNotes[index] = action.note;
      return {
        ...state,
        draftNote: null,
        userNotes,
        activeNoteId: action.note.note.id,
      };
    }
    case "expansion/toggle": {
      const index = state.expandedGaps.findIndex(
        (gap) => gap.fileKey === action.fileKey && gap.gapId === action.gapId,
      );
      if (index >= 0 && state.expandedGaps[index]!.expanded === action.expanded) {
        return state;
      }
      const gap = { fileKey: action.fileKey, gapId: action.gapId, expanded: action.expanded };
      const expandedGaps = [...state.expandedGaps];
      if (index >= 0) {
        expandedGaps[index] = gap;
      } else {
        expandedGaps.push(gap);
      }
      return { ...state, expandedGaps };
    }
    case "expansion/set-source-status":
      return sourceStatusesEqual(state.sourceStatusByFileKey[action.fileKey], action.status)
        ? state
        : {
            ...state,
            sourceStatusByFileKey: {
              ...state.sourceStatusByFileKey,
              [action.fileKey]: action.status,
            },
          };
  }
}
