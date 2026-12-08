/**
 * Builds one file reviewed under two diff bases, for tests of reloads that change only how a
 * file's diff is shown.
 *
 * `calc.ts` has thirty lines; the change re-indents lines 3 and 27 and edits line 15. Shown
 * with whitespace, Git writes three hunks (new lines 1-6, 12-18, 24-30); ignoring whitespace,
 * one hunk (12-18). Both patches are Git's own output with full blob ids, parsed by the real
 * changeset builder, so the two projections share a revision identity and nothing else.
 *
 * A third basis delivers the file with no hunks at all, as Hunk projects a file a VCS adapter
 * reports as whitespace-only: Git's header-only patch with the same blob ids. The fixture's
 * line-15 edit would keep a real adapter from skipping it; these tests read only the shape each
 * basis delivers.
 */
import { changesetFromPatch } from "../../packages/hunk/src/core/changeset/fromPatch";
import type { DiffFile } from "../../packages/hunk/src/core/changeset/model";
import { projectReviewDocument } from "../../packages/hunk/src/core/review/document";
import type { ReviewDocument } from "../../packages/hunk/src/core/review/types";

export const TEST_BASIS_OLD_OBJECT_ID = "37a446ec046c88f53322e1f2ec92d9d8cd738baa";
export const TEST_BASIS_NEW_OBJECT_ID = "1116403f7c4dbc85e9b967f4e9e3739130892fa1";
export const TEST_BASIS_PATH = "calc.ts";

/**
 * How the test file's diff is shown: every change, whitespace changes ignored, or the whole file
 * skipped as whitespace-only.
 */
export type TestDiffBasis = "show" | "ignore-whitespace" | "skip-whitespace-only";

/** Which blob ids the test patch declares; anything but `full` leaves the revision unknown. */
export type TestBasisObjectIds = "full" | "abbreviated" | "none" | "zero-new";

export interface TestBasisFileOptions {
  ids?: TestBasisObjectIds;
  /** A different new-side blob, as a real edit would produce. */
  newObjectId?: string;
  /** Attach a source reader that attests its snapshot with this cache key. */
  sourceCacheKey?: string;
}

/** The thirty lines on the old side. */
function testBasisOldLines() {
  return Array.from({ length: 30 }, (_unused, index) => `const v${index + 1} = ${index + 1};`);
}

/** The thirty lines on the new side. */
function testBasisNewLines() {
  return testBasisOldLines().map((line, index) => {
    if (index === 2 || index === 26) return `  ${line}`;
    if (index === 14) return "const v15 = 150;";
    return line;
  });
}

/** Render one hunk of the fixture's changes from Git's header and body lines. */
function testBasisHunk(header: string, from: number, to: number, changed: readonly number[]) {
  const oldLines = testBasisOldLines();
  const newLines = testBasisNewLines();
  const body: string[] = [];
  for (let line = from; line <= to; line += 1) {
    if (changed.includes(line)) {
      body.push(`-${oldLines[line - 1]}`, `+${newLines[line - 1]}`);
    } else {
      body.push(` ${oldLines[line - 1]}`);
    }
  }
  return [header, ...body];
}

/** Build the patch text Git writes for the test file under one basis. */
export function createTestBasisPatch(basis: TestDiffBasis, options: TestBasisFileOptions = {}) {
  const ids = options.ids ?? "full";
  const newObjectId = options.newObjectId ?? TEST_BASIS_NEW_OBJECT_ID;
  const indexLine =
    ids === "full"
      ? `index ${TEST_BASIS_OLD_OBJECT_ID}..${newObjectId} 100644`
      : ids === "abbreviated"
        ? `index ${TEST_BASIS_OLD_OBJECT_ID.slice(0, 7)}..${newObjectId.slice(0, 7)} 100644`
        : ids === "zero-new"
          ? `index ${TEST_BASIS_OLD_OBJECT_ID}..${"0".repeat(40)} 100644`
          : undefined;
  const hunks =
    basis === "skip-whitespace-only"
      ? []
      : basis === "show"
        ? [
            ...testBasisHunk("@@ -1,6 +1,6 @@", 1, 6, [3]),
            ...testBasisHunk("@@ -12,7 +12,7 @@ const v11 = 11;", 12, 18, [15]),
            ...testBasisHunk("@@ -24,7 +24,7 @@ const v23 = 23;", 24, 30, [27]),
          ]
        : testBasisHunk("@@ -12,7 +12,7 @@ const v11 = 11;", 12, 18, [15]);

  return [
    `diff --git a/${TEST_BASIS_PATH} b/${TEST_BASIS_PATH}`,
    ...(indexLine !== undefined ? [indexLine] : []),
    // Git writes no file headers for a patch without hunks.
    ...(hunks.length > 0 ? [`--- a/${TEST_BASIS_PATH}`, `+++ b/${TEST_BASIS_PATH}`] : []),
    ...hunks,
    "",
  ].join("\n");
}

/** Parse the test file under one basis through the real changeset builder. */
export function createTestBasisDiffFiles(
  basis: TestDiffBasis,
  options: TestBasisFileOptions = {},
): DiffFile[] {
  const { sourceCacheKey } = options;
  return changesetFromPatch(
    createTestBasisPatch(basis, options),
    "basis test",
    "/repo",
    null,
    sourceCacheKey === undefined
      ? undefined
      : {
          sourceFetcherBuilder: () => ({
            cacheKey: sourceCacheKey,
            getFullText: async (side) =>
              `${(side === "old" ? testBasisOldLines() : testBasisNewLines()).join("\n")}\n`,
          }),
        },
  ).files;
}

/** Project the test file under one basis into the review document a reload delivers. */
export function createTestBasisDocument(
  basis: TestDiffBasis,
  options: TestBasisFileOptions = {},
): ReviewDocument {
  return projectReviewDocument(createTestBasisDiffFiles(basis, options), { sourceLabel: "/repo" });
}
