/**
 * The surfaces that place notes, as conformance consumers.
 *
 * Each reads back where its own output puts every note: the core note list's threads, the rows
 * the terminal's render plan draws, the card groups the browser page stacks, and the summaries
 * the session snapshot reports to agents. A surface that dropped a file-level note, borrowed a
 * hunk the file no longer has, or reported a hunk index for a hunkless file disagrees here.
 */
import { ReviewSessionHost } from "../../../packages/hunk/src/app/review/reviewSessionHost";
import {
  buildReviewPresentationDefaults,
  buildReviewSharedState,
} from "../../../packages/hunk/src/app/review/sharedState";
import { reviewNoteSource } from "../../../packages/hunk/src/core/review/annotations";
import { selectReviewNoteList } from "../../../packages/hunk/src/core/review/noteList";
import { selectThreadedStoredReviewNotes } from "../../../packages/hunk/src/core/review/selectors";
import { reviewNoteVisibleByPolicy } from "../../../packages/hunk/src/core/review/state";
import { buildDiffSectionRowPlan } from "../../../packages/hunk/src/ui/diff/diffSectionRowPlan";
import { createVisibleAgentNote } from "../../../packages/hunk/src/ui/lib/agentAnnotations";
import {
  groupThreadedStoredNotesByFileId,
  storedNoteToLiveComment,
  storedNoteToUserNote,
  storedReviewNoteMetadata,
  storedReviewNoteTarget,
} from "../../../packages/hunk/src/ui/lib/reviewNoteMapping";
import { buildReviewStreamState } from "../../../packages/hunk/src/ui/lib/reviewState";
import { resolveTheme } from "../../../packages/hunk/src/ui/themes";
import { planReviewFileNotes } from "../../../packages/hunk/src/web/notes/noteProjection";
import { createTestReviewBootstrap } from "../../helpers/review-session-harness";
import type {
  ConformanceNotePlacement,
  ReviewNotePlacementConsumer,
  ReviewNotePlacementFixture,
  ReviewNotePlacementProjection,
} from "../notePlacementFixtures";

const THEME = resolveTheme("github-dark-default", null);

/** Build the fixture's host and drive it. */
function actedHost(fixture: ReviewNotePlacementFixture) {
  const host = new ReviewSessionHost({
    files: fixture.build(),
    sourceLabel: "/conformance",
    now: () => 1,
  });
  fixture.act(host);
  return host;
}

/**
 * Report one consumer's placements in the order the surface itself lists or draws them, so a
 * surface that walks a file's notes in another order disagrees as plainly as one that misplaces
 * a note.
 */
function inSurfaceOrder(
  notes: ReviewNotePlacementProjection["notes"],
): ReviewNotePlacementProjection {
  return { notes };
}

export const coreNotePlacementConsumer: ReviewNotePlacementConsumer = {
  name: "core note list",
  phase: "ignore-whitespace phase 8",
  project(fixture) {
    const host = actedHost(fixture);
    const keys = host.getDocument().files.map((file) => file.key);
    const shared = buildReviewSharedState(host, {
      generation: "conformance",
      presentation: buildReviewPresentationDefaults(
        createTestReviewBootstrap([...host.getFiles()]),
      ),
    });
    const sidecar = shared.notes.filter((entry) => entry.origin === "sidecar");
    return inSurfaceOrder(
      selectReviewNoteList(host.getSnapshot(), sidecar).flatMap((file) =>
        file.threads.flatMap((thread) => {
          const placement: ConformanceNotePlacement =
            thread.placement.kind === "file" ? "file" : thread.placement.hunkIndex;
          return [thread.root, ...thread.replies].map((entry) => ({
            id: entry.note.id,
            file: keys.indexOf(file.fileKey),
            placement,
          }));
        }),
      ),
    );
  },
};

export const terminalNotePlacementConsumer: ReviewNotePlacementConsumer = {
  name: "terminal render plan",
  phase: "ignore-whitespace phase 8",
  project(fixture) {
    const host = actedHost(fixture);
    const state = host.getSnapshot();
    const files = host.getFiles();
    const fileByKey = new Map(
      host.getDocument().files.map((file, index) => [file.key, files[index]!] as const),
    );
    // The stored notes reach the pane as annotations, as `useTerminalReview` merges them.
    const { allFiles } = buildReviewStreamState({
      files: [...files],
      liveCommentsByFileId: groupThreadedStoredNotesByFileId(
        selectThreadedStoredReviewNotes(state),
        fileByKey,
        (note, filePath, depth, hasReplies) =>
          note.source === "user"
            ? storedNoteToUserNote(note, filePath, depth, hasReplies)
            : storedNoteToLiveComment(note, filePath, depth, hasReplies),
      ),
      filterQuery: "",
    });

    return inSurfaceOrder(
      allFiles.flatMap((file, fileIndex) => {
        // Each annotation resolves its anchor once, as the diff pane does before planning rows.
        const visibleAgentNotes = (file.agent?.annotations ?? [])
          .filter((annotation) =>
            reviewNoteVisibleByPolicy(
              { source: reviewNoteSource(annotation) },
              state.showAgentNotes,
            ),
          )
          .map((annotation, index) => {
            const target = storedReviewNoteTarget(annotation);
            return createVisibleAgentNote(file.metadata.hunks, {
              id: storedReviewNoteMetadata(annotation)?.reviewNoteId ?? annotation.id ?? `${index}`,
              annotation,
              ...(target ? { target } : {}),
            });
          });
        return buildDiffSectionRowPlan({
          file,
          layout: "split",
          showHunkHeaders: true,
          theme: THEME,
          visibleAgentNotes,
        }).plannedRows.flatMap((row) =>
          row.kind === "inline-note"
            ? [{ id: row.note.id, file: fileIndex, placement: row.hunkIndex ?? ("file" as const) }]
            : [],
        );
      }),
    );
  },
};

export const browserNotePlacementConsumer: ReviewNotePlacementConsumer = {
  name: "browser note projection",
  phase: "ignore-whitespace phase 8",
  project(fixture) {
    const host = actedHost(fixture);
    const shared = buildReviewSharedState(host, {
      generation: "conformance",
      presentation: buildReviewPresentationDefaults(
        createTestReviewBootstrap([...host.getFiles()]),
      ),
    });
    const liveNotes = shared.notes.filter((entry) => entry.origin === "live");
    const userNotes = shared.notes.filter((entry) => entry.origin === "user");
    const sidecar = shared.notes.filter((entry) => entry.origin === "sidecar");

    // The page reads each file's hunks from the review document it fetched, as `FileSection` does.
    return inSurfaceOrder(
      host.getDocument().files.flatMap((file, fileIndex) =>
        planReviewFileNotes({
          file: { key: file.key, hunks: file.hunks },
          state: { liveNotes, userNotes, showAgentNotes: shared.showAgentNotes },
          sidecar,
        }).flatMap((group) =>
          group.cards.map((card) => ({
            id: card.id,
            file: fileIndex,
            // A card group on a file with hunks hangs at a drawn line; the hunk that owns it is
            // the one whose new-side range holds that line.
            placement:
              group.placement === "file"
                ? ("file" as const)
                : file.hunks.findIndex(
                    (hunk) =>
                      group.line >= hunk.additionStart &&
                      group.line < hunk.additionStart + Math.max(hunk.additionCount, 1),
                  ),
          })),
        ),
      ),
    );
  },
};

export const sessionSnapshotNotePlacementConsumer: ReviewNotePlacementConsumer = {
  name: "session snapshot",
  phase: "ignore-whitespace phase 8",
  project(fixture) {
    const host = actedHost(fixture);
    const paths = host.getFiles().map((file) => file.path);
    return inSurfaceOrder(
      host.getReviewNoteSummaries().map((note) => ({
        id: note.noteId,
        file: paths.indexOf(note.filePath),
        // A sidecar summary on a file with hunks names no hunk; the fixtures give each one.
        placement: note.placement ?? note.hunkIndex ?? -1,
      })),
    );
  },
};
