/**
 * Hand-authored fixtures for where each note hangs (`reviewNotePlacement` in
 * `core/review/state.ts`).
 *
 * Each fixture builds files, drives a review session host — notes added while a file has hunks,
 * then a reload that leaves it with none, or one that reshapes its hunks without changing its
 * blobs — and states, from the placement policy and never captured, which hunk every visible
 * note hangs beneath or that it hangs beneath the file's row, in the order the surface shows
 * them. Every surface that draws, lists, or reports notes must agree. Files are named by index.
 */
import type { ReviewSessionHost } from "../../packages/hunk/src/app/review/reviewSessionHost";
import type { DiffFile } from "../../packages/hunk/src/core/changeset/model";
import { createTestBasisDiffFiles } from "../helpers/review-basis-helpers";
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

/**
 * Add the basis fixture's notes while whitespace is shown (hunks at new lines 1-6, 12-18 and
 * 24-30): an agent comment on re-indented line 3, a reviewer note on gap line 9 declared on the
 * hunk above its gap, which geometry alone would not choose, and a reviewer note on re-indented
 * line 27. None sits on a line the ignore-whitespace diff draws, so every surface stacks them at
 * the one remaining hunk in the same order.
 */
function addBasisNotes(host: ReviewSessionHost) {
  const fileKey = host.getDocument().files[0]!.key;
  host.setShowAgentNotes(true);
  host.addLiveComment(
    { filePath: "calc.ts", side: "new", line: 3, summary: "Indent" },
    "mcp:indent-top",
  );
  const notes = [
    { id: "user:gap", hunkIndex: 0, line: 9 },
    { id: "user:indent-bottom", hunkIndex: 2, line: 27 },
  ];
  for (const note of notes) {
    host.applyIntent(
      {
        type: "notes/add-user",
        fileKey,
        hunkIndex: note.hunkIndex,
        target: { side: "new", line: note.line },
        body: note.id,
      },
      { noteId: note.id, timestamp: "2024-01-01T00:00:00.000Z" },
    );
  }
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
      // File order; a hunkless file stacks its notes by anchor line, and on one line its sidecar
      // annotations, then its stored notes in thread order (a reply right after its parent).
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
  {
    id: "notes-follow-a-basis-only-reload",
    findings: ["NP2"],
    description:
      "A reload that ignores whitespace leaves calc.ts with only the hunk holding its real edit and the same blobs: the re-indented lines' notes and the gap note all hang beneath that one hunk instead of the hunks they were made on, with their lines unchanged.",
    build: () => createTestBasisDiffFiles("show"),
    act: (host) => {
      addBasisNotes(host);
      host.replaceFiles(createTestBasisDiffFiles("ignore-whitespace"));
    },
    expected: {
      notes: [
        { id: "mcp:indent-top", file: 0, placement: 0 },
        { id: "user:gap", file: 0, placement: 0 },
        { id: "user:indent-bottom", file: 0, placement: 0 },
      ],
    },
  },
  {
    id: "notes-return-to-their-hunks-when-the-basis-returns",
    findings: ["NP2"],
    description:
      "Showing whitespace again after ignoring it gives every calc.ts note back the hunk it was made on, including the gap note declared on the hunk above its gap rather than the hunk its gap leads into.",
    build: () => createTestBasisDiffFiles("show"),
    act: (host) => {
      addBasisNotes(host);
      host.replaceFiles(createTestBasisDiffFiles("ignore-whitespace"));
      host.replaceFiles(createTestBasisDiffFiles("show"));
    },
    expected: {
      notes: [
        { id: "mcp:indent-top", file: 0, placement: 0 },
        { id: "user:gap", file: 0, placement: 0 },
        { id: "user:indent-bottom", file: 0, placement: 2 },
      ],
    },
  },
  {
    id: "file-level-notes-stack-by-line",
    findings: ["NP1"],
    description:
      "Notes added bottom-up on calc.ts (a reviewer note on line 27 and its reply, a gap note on line 9, then an agent comment on line 3) stack top-down by line once a reload reports the file as whitespace-only, the reply still beneath its root.",
    build: () => createTestBasisDiffFiles("show"),
    act: (host) => {
      const fileKey = host.getDocument().files[0]!.key;
      host.setShowAgentNotes(true);
      const added = [
        { id: "user:indent-bottom", hunkIndex: 2, line: 27 },
        { id: "user:reply", hunkIndex: 2, line: 27, parentId: "user:indent-bottom" },
        { id: "user:gap", hunkIndex: 0, line: 9 },
      ];
      for (const note of added) {
        host.applyIntent(
          {
            type: "notes/add-user",
            fileKey,
            hunkIndex: note.hunkIndex,
            body: note.id,
            ...(note.parentId
              ? { parentId: note.parentId }
              : { target: { side: "new" as const, line: note.line } }),
          },
          { noteId: note.id, timestamp: "2024-01-01T00:00:00.000Z" },
        );
      }
      host.addLiveComment(
        { filePath: "calc.ts", side: "new", line: 3, summary: "Indent" },
        "mcp:indent-top",
      );

      host.replaceFiles(createTestBasisDiffFiles("skip-whitespace-only"));
    },
    expected: {
      notes: [
        { id: "mcp:indent-top", file: 0, placement: "file" },
        { id: "user:gap", file: 0, placement: "file" },
        { id: "user:indent-bottom", file: 0, placement: "file" },
        { id: "user:reply", file: 0, placement: "file" },
      ],
    },
  },
];
