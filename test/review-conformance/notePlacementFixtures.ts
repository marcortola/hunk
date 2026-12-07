/**
 * Hand-authored fixtures for where each note hangs (`reviewNotePlacement` in
 * `core/review/state.ts`).
 *
 * Each fixture builds files, drives a review session host — notes added while a file has hunks,
 * then a reload that leaves it with none — and states, from the placement policy and never
 * captured, which hunk every visible note hangs beneath or that it hangs beneath the file's row.
 * Every surface that draws, lists, or reports notes must agree. Files are named by index.
 */
import type { ReviewSessionHost } from "../../packages/hunk/src/app/review/reviewSessionHost";
import type { DiffFile } from "../../packages/hunk/src/core/changeset/model";
import { createTestDiffFile, lines } from "../helpers/diff-helpers";

/** Where one note hangs: beneath the hunk at this index, or beneath a hunkless file's row. */
export type ConformanceNotePlacement = number | "file";

/** What one consumer reports of the review's notes, in the order it lists or draws them. */
export interface ReviewNotePlacementProjection {
  notes: Array<{ id: string; file: number; placement: ConformanceNotePlacement }>;
}

export interface ReviewNotePlacementFixture {
  id: string;
  findings: string[];
  description: string;
  build: () => DiffFile[];
  act: (host: ReviewSessionHost) => void;
  expected: ReviewNotePlacementProjection;
}

/** One surface that places notes. */
export interface ReviewNotePlacementConsumer {
  name: string;
  phase: string;
  project: (fixture: ReviewNotePlacementFixture) => ReviewNotePlacementProjection;
}

/** Twelve numbered lines, one of them changed, so the file has exactly one hunk. */
function changedFile(path: string, changedValue: number, agent: DiffFile["agent"] = null) {
  const before = Array.from(
    { length: 12 },
    (_unused, index) => `export const value${index + 1} = ${index + 1};`,
  );
  const after = [...before];
  after[7] = `export const value8 = ${changedValue};`;
  return createTestDiffFile({
    id: path.replaceAll(/[^a-z0-9]/gi, "-"),
    path,
    before: lines(...before),
    after: lines(...after),
    agent,
  });
}

/** Twelve numbered lines with two far-apart changes, so the file has two hunks. */
function twoHunkFile(path: string) {
  const before = Array.from(
    { length: 12 },
    (_unused, index) => `export const value${index + 1} = ${index + 1};`,
  );
  const after = [...before];
  after[1] = "export const value2 = 200;";
  after[10] = "export const value11 = 1100;";
  return createTestDiffFile({
    id: path.replaceAll(/[^a-z0-9]/gi, "-"),
    path,
    before: lines(...before),
    after: lines(...after),
  });
}

/** The same file with its hunks gone, as a reload of a mode-only change leaves it. */
function withoutHunks(file: DiffFile): DiffFile {
  return { ...file, metadata: { ...file.metadata, hunks: [] } };
}

export const REVIEW_NOTE_PLACEMENT_FIXTURES: readonly ReviewNotePlacementFixture[] = [
  {
    id: "file-level-notes-on-a-hunkless-file",
    findings: ["NP1"],
    description:
      "A reload reverts one file's content change and leaves only its mode change: its sidecar annotation, agent comment, reviewer note, and reply hang beneath the file's row, while the other file's comment keeps its hunk, and a third file's comment on its second hunk hangs beneath that file's row once a reload leaves it with none.",
    build: () => [
      changedFile("bin/run.sh", 800),
      changedFile("src/keep.ts", 900),
      twoHunkFile("src/two.ts"),
    ],
    act: (host) => {
      host.setShowAgentNotes(true);
      host.addLiveComment(
        { filePath: "bin/run.sh", side: "new", line: 8, summary: "Agent" },
        "mcp:run",
      );
      host.startUserNote({ fileId: "bin-run-sh", hunkIndex: 0 });
      host.updateDraftNote("Mine");
      host.saveDraftNote();
      host.addLiveComment({ replyTo: "mcp:run", summary: "Reply" }, "mcp:reply");
      host.addLiveComment({ filePath: "src/keep.ts", hunkIndex: 0, summary: "Kept" }, "mcp:keep");
      host.addLiveComment({ filePath: "src/two.ts", hunkIndex: 1, summary: "Second" }, "mcp:two");

      const [run, keep, two] = host.getFiles();
      host.replaceFiles([
        withoutHunks({
          ...run!,
          agent: {
            path: "bin/run.sh",
            annotations: [{ id: "sidecar:run", newRange: [8, 8], summary: "Sidecar" }],
          },
        }),
        keep!,
        withoutHunks(two!),
      ]);
    },
    expected: {
      // File order; a hunkless file stacks its sidecar annotations, then its stored notes in
      // thread order (a reply right after its parent).
      notes: [
        { id: "sidecar:run", file: 0, placement: "file" },
        { id: "mcp:run", file: 0, placement: "file" },
        { id: "mcp:reply", file: 0, placement: "file" },
        { id: "user:1-1", file: 0, placement: "file" },
        { id: "mcp:keep", file: 1, placement: 0 },
        { id: "mcp:two", file: 2, placement: "file" },
      ],
    },
  },
];
