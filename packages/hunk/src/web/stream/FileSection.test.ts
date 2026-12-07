import { describe, expect, test } from "bun:test";
import { projectReviewDocument } from "../../core/review/document";
import { createTestDiffFile } from "../../../../../test/helpers/diff-helpers";
import { planReviewFileRender } from "./fileProjection";
import { fileHasBody, reservedBodyHeight } from "./FileSection";

/** A file whose only change is its mode, as a reload of a reverted content change leaves it. */
function createTestModeOnlyPlan() {
  const file = projectReviewDocument(
    [createTestDiffFile({ id: "run", path: "bin/run.sh", before: "echo\n", after: "echo\n" })],
    { sourceLabel: "/test" },
  ).files[0]!;
  return planReviewFileRender(
    { ...file, hunks: [] },
    { expandedGaps: [], sourceStatusByFileKey: {} },
  );
}

describe("file section body", () => {
  // Intent: a hunkless file's file-level notes are its body, so a viewed file collapses them
  // behind a chevron that can reopen them, and an unmeasured file reserves room for them.
  test("counts a hunkless file's file-level notes as its body", () => {
    const plan = createTestModeOnlyPlan();

    expect(plan.emptyReason).toBeDefined();
    expect(fileHasBody(plan)).toBe(false);
    expect(fileHasBody(plan, 2)).toBe(true);
    expect(reservedBodyHeight(plan, undefined, "split")).toBe(0);
    expect(reservedBodyHeight(plan, undefined, "split", 2)).toBe(
      2 * reservedBodyHeight(plan, undefined, "split", 1),
    );
    expect(reservedBodyHeight(plan, undefined, "split", 1)).toBeGreaterThan(0);
  });
});
