import { describe, expect, test } from "bun:test";
import { projectReviewDocument } from "../../core/review/document";
import type { ReviewNote } from "../../core/review/types";
import { createTestDiffFile } from "../../../../../test/helpers/diff-helpers";
import { planReviewFileRender } from "./fileProjection";
import { fileHasBody, fileSectionFileLevelNoteCount, reservedBodyHeight } from "./FileSection";

/** One file's render plan, with its hunks dropped when `hunkless`, as a mode-only reload does. */
function createTestPlan({ hunkless }: { hunkless: boolean }) {
  const file = projectReviewDocument(
    [
      createTestDiffFile({
        id: "run",
        path: "bin/run.sh",
        before: "echo\n",
        after: hunkless ? "echo\n" : "echo changed\n",
      }),
    ],
    { sourceLabel: "/test" },
  ).files[0]!;
  return planReviewFileRender(hunkless ? { ...file, hunks: [] } : file, {
    expandedGaps: [],
    sourceStatusByFileKey: {},
  });
}

/** One note on `fileKey` at its first new line. */
function createTestNote(fileKey: string, id: string, source: ReviewNote["source"]) {
  return {
    id,
    source,
    fileKey,
    anchor: {
      intersectingHunkIndices: [0],
      ownerHunkIndex: 0,
      newRange: [1, 1],
      preferred: { side: "new", line: 1 },
    },
    summary: `note ${id}`,
    editable: source === "user",
  } as ReviewNote;
}

describe("file section body", () => {
  // Intent: a hunkless file's file-level notes are its body, so a viewed file collapses them
  // behind a chevron that can reopen them, and an unmeasured file reserves room for them.
  test("counts a hunkless file's file-level notes as its body", () => {
    const plan = createTestPlan({ hunkless: true });

    expect(plan.emptyReason).toBeDefined();
    expect(fileHasBody(plan)).toBe(false);
    expect(fileHasBody(plan, 2)).toBe(true);
    expect(reservedBodyHeight(plan, undefined, "split")).toBe(0);
    expect(reservedBodyHeight(plan, undefined, "split", 2)).toBe(
      2 * reservedBodyHeight(plan, undefined, "split", 1),
    );
    expect(reservedBodyHeight(plan, undefined, "split", 1)).toBeGreaterThan(0);
  });

  // Intent: the stream reserves room for the same cards the section draws, so an unmounted
  // hunkless file counts its visible notes and a file with hunks counts none beneath its header.
  test("counts the file-level cards the section draws", () => {
    const modeOnly = createTestPlan({ hunkless: true });
    const withHunks = createTestPlan({ hunkless: false });
    const key = modeOnly.file.key;
    const notes = {
      liveNotes: [{ note: createTestNote(key, "agent", "agent"), resolution: "active" as const }],
      userNotes: [{ note: createTestNote(key, "mine", "user"), resolution: "active" as const }],
      showAgentNotes: true,
      sidecarNotes: [],
    };

    expect(fileSectionFileLevelNoteCount(key, modeOnly, notes)).toBe(2);
    expect(fileSectionFileLevelNoteCount(key, modeOnly, { ...notes, showAgentNotes: false })).toBe(
      1,
    );
    expect(fileSectionFileLevelNoteCount(withHunks.file.key, withHunks, notes)).toBe(0);
    expect(fileSectionFileLevelNoteCount(key, undefined, notes)).toBe(0);
  });
});
