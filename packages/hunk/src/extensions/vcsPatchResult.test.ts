import { describe, expect, test } from "bun:test";
import { toInternalVcsPatchResult } from "./vcsPatchResult";
import { HunkExtensionUserError } from "../extension-api/types";
import {
  createTestBasisDocument,
  TEST_BASIS_NEW_OBJECT_ID,
  TEST_BASIS_OLD_OBJECT_ID,
  TEST_BASIS_PATH,
} from "../../../../test/helpers/review-basis-helpers";
import { HunkUserError, toUserFacingError } from "../core/run/errors";
import { SourceTextTooLargeError } from "../core/changeset/fileSource";
import { extractHunk } from "../core/patch/hunk";
import { parseCanonicalReviewFile } from "../core/review/canonicalFile";
import { projectReviewDocument } from "../core/review/document";
import { planReviewIntent } from "../core/review/intents";
import { reduceReviewState } from "../core/review/reducer";
import { createInitialReviewState, reviewNotePlacement } from "../core/review/state";
import { toInternalVcsAdapter } from "./runExtension";
import type {
  ExtensionVcsFileSourceRequest,
  ExtensionVcsPatchResult,
  ExtensionVcsSkippedFile,
} from "../extension-api/types";

const ADDED_FILE_PATCH = [
  "diff --git a/note.txt b/note.txt",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/note.txt",
  "@@ -0,0 +1 @@",
  "+hello",
  "",
].join("\n");

function baseResult(overrides: Partial<ExtensionVcsPatchResult> = {}): ExtensionVcsPatchResult {
  return {
    repoRoot: "/repo",
    sourceLabel: "/repo",
    title: "demo working copy",
    patchText: "",
    ...overrides,
  };
}

/** Convert one skipped entry and project it into the semantic file the review addresses. */
function projectTestSkippedFile(entry: Omit<ExtensionVcsSkippedFile, "kind">) {
  const result = toInternalVcsPatchResult(
    baseResult({ extraFiles: [{ kind: "skipped", ...entry }] }),
  );
  return projectReviewDocument(result.extraFiles ?? [], { sourceLabel: "/repo" }).files[0]!;
}

/** Whether a reader that receives the file over a transport accepts it as published. */
function acceptedAfterTransport(file: ReturnType<typeof projectTestSkippedFile>) {
  return parseCanonicalReviewFile(JSON.parse(JSON.stringify(file)), { fileKey: file.key }).ok;
}

describe("published source readers", () => {
  test("become a per-file fetcher that reads each side once", async () => {
    const requests: ExtensionVcsFileSourceRequest[] = [];
    const result = toInternalVcsPatchResult(
      baseResult({
        sourceCacheKey: "snapshot-1",
        readFileSource: async (request) => {
          requests.push(request);
          return `${request.side} text`;
        },
      }),
    );

    const fetcher = result.sourceFetcherBuilder?.({
      path: "src/a.ts",
      previousPath: "src/old.ts",
      type: "rename-changed",
      isUntracked: false,
      isBinary: false,
    });

    expect(fetcher?.cacheKey).toBe("snapshot-1");
    expect(await fetcher?.getFullText("old")).toBe("old text");
    expect(await fetcher?.getFullText("new")).toBe("new text");
    // Asking again is served from the cache the boundary owns, so an adapter
    // never has to memoize reads itself.
    expect(await fetcher?.getFullText("old")).toBe("old text");
    expect(requests).toEqual([
      {
        path: "src/a.ts",
        previousPath: "src/old.ts",
        changeType: "rename-changed",
        isUntracked: false,
        side: "old",
      },
      {
        path: "src/a.ts",
        previousPath: "src/old.ts",
        changeType: "rename-changed",
        isUntracked: false,
        side: "new",
      },
    ]);
  });

  test("are never consulted for binary files", () => {
    let calls = 0;
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileSource: async () => {
          calls += 1;
          return "unreachable";
        },
      }),
    );

    expect(
      result.sourceFetcherBuilder?.({
        path: "logo.png",
        type: "change",
        isUntracked: false,
        isBinary: true,
      }),
    ).toBeUndefined();
    expect(calls).toBe(0);
  });

  test("do not cache a failed read, so expansion can be retried", async () => {
    let attempts = 0;
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileSource: async () => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error("source too large");
          }
          return "recovered";
        },
      }),
    );

    const fetcher = result.sourceFetcherBuilder?.({
      path: "src/a.ts",
      type: "change",
      isUntracked: false,
      isBinary: false,
    });

    await expect(fetcher?.getFullText("new")).rejects.toThrow("source too large");
    expect(await fetcher?.getFullText("new")).toBe("recovered");
  });

  test("translate and cache public too-large results without re-reading the adapter", async () => {
    let attempts = 0;
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileSource: async () => {
          attempts += 1;
          return attempts === 1 ? { kind: "too-large", maxBytes: 42 } : "recovered";
        },
      }),
    );
    const fetcher = result.sourceFetcherBuilder?.({
      path: "src/a.ts",
      type: "change",
      isUntracked: false,
      isBinary: false,
    });

    await expect(fetcher?.getFullText("new")).rejects.toEqual(new SourceTextTooLargeError(42));
    await expect(fetcher?.getFullText("new")).rejects.toEqual(new SourceTextTooLargeError(42));
    expect(attempts).toBe(1);
  });

  test("are absent when the result declares none", () => {
    expect(toInternalVcsPatchResult(baseResult()).sourceFetcherBuilder).toBeUndefined();
  });
});

describe("published byte readers", () => {
  const binaryImage = {
    path: "icon.png",
    type: "change" as const,
    isUntracked: false,
    isBinary: true,
  };

  test("serve binary files and read each side once", async () => {
    const requests: ExtensionVcsFileSourceRequest[] = [];
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileBytes: async (request) => {
          requests.push(request);
          return request.side === "old" ? new Uint8Array([1]) : null;
        },
      }),
    );

    const fetcher = result.byteFetcherBuilder?.(binaryImage);

    expect(await fetcher?.getBytes("old")).toEqual(new Uint8Array([1]));
    expect(await fetcher?.getBytes("new")).toBeNull();
    // Both answers, the absent side included, come from the boundary's cache the second time.
    expect(await fetcher?.getBytes("old")).toEqual(new Uint8Array([1]));
    expect(await fetcher?.getBytes("new")).toBeNull();
    expect(requests.map((request) => [request.path, request.side])).toEqual([
      ["icon.png", "old"],
      ["icon.png", "new"],
    ]);
  });

  test("share one in-flight read between overlapping requests for the same side", async () => {
    let attempts = 0;
    let finish: (bytes: Uint8Array) => void = () => undefined;
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileBytes: () => {
          attempts += 1;
          return new Promise<Uint8Array>((resolve) => {
            finish = resolve;
          });
        },
      }),
    );
    const fetcher = result.byteFetcherBuilder?.(binaryImage);

    // A replacement layout request asks again before the first read has answered.
    const first = fetcher?.getBytes("old");
    const replacement = fetcher?.getBytes("old");
    finish(new Uint8Array([3]));

    expect(await first).toEqual(new Uint8Array([3]));
    expect(await replacement).toEqual(new Uint8Array([3]));
    expect(attempts).toBe(1);
  });

  test("resolve a failed read to null without caching it, so a later layout can retry", async () => {
    let attempts = 0;
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileBytes: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("transient");
          return new Uint8Array([2]);
        },
      }),
    );
    const fetcher = result.byteFetcherBuilder?.(binaryImage);

    expect(await fetcher?.getBytes("new")).toBeNull();
    expect(await fetcher?.getBytes("new")).toEqual(new Uint8Array([2]));
    expect(attempts).toBe(2);
  });

  test("cache a too-large side as unavailable and refuse malformed answers", async () => {
    let attempts = 0;
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileBytes: async (request) => {
          attempts += 1;
          return request.side === "old"
            ? { kind: "too-large", maxBytes: 10 }
            : ("text is not bytes" as unknown as Uint8Array);
        },
      }),
    );
    const fetcher = result.byteFetcherBuilder?.(binaryImage);

    expect(await fetcher?.getBytes("old")).toBeNull();
    expect(await fetcher?.getBytes("old")).toBeNull();
    expect(await fetcher?.getBytes("new")).toBeNull();
    expect(attempts).toBe(2);
  });

  test("are absent when the result declares none", () => {
    expect(toInternalVcsPatchResult(baseResult()).byteFetcherBuilder).toBeUndefined();
  });
});

describe("published review metadata", () => {
  test("is validated, copied, and frozen at the adapter boundary", () => {
    const review = {
      kind: "commit" as const,
      provider: "Demo VCS",
      title: "Direct commit",
      revision: "abc123",
      displayRevision: "abc123",
      author: "demo",
      authoredAt: "2026-09-08T12:00:00Z",
    };
    const result = toInternalVcsPatchResult(baseResult({ review }));

    expect(result.review).toEqual(review);
    expect(result.review).not.toBe(review);
    expect(Object.isFrozen(result.review)).toBe(true);
    expect(() =>
      toInternalVcsPatchResult(baseResult({ review: { ...review, title: "unsafe\nmetadata" } })),
    ).toThrow("cannot contain control characters");
  });

  test("stays absent when an operation does not describe a commit review", () => {
    expect(toInternalVcsPatchResult(baseResult()).review).toBeUndefined();
  });
});

describe("published extra files", () => {
  test("build a diff file from a one-file patch, labeled with the declared path", async () => {
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileSource: async () => "hello\n",
        readFileBytes: async () => new Uint8Array([104, 105]),
        extraFiles: [
          { kind: "patch", path: "note.txt", patchText: ADDED_FILE_PATCH, isUntracked: true },
        ],
      }),
    );

    const [file] = result.extraFiles ?? [];
    expect(file?.id).toBe("/repo:0:note.txt");
    expect(file?.path).toBe("note.txt");
    expect(file?.isUntracked).toBe(true);
    expect(file?.stats).toEqual({ additions: 1, deletions: 0 });
    expect(file?.metadata.type).toBe("new");
    // Patch entries share the result's source and byte readers; a size skip cannot.
    expect(file?.sourceFetcher).toBeDefined();
    expect(await file?.byteFetcher?.getBytes("new")).toEqual(new Uint8Array([104, 105]));
  });

  test("build a placeholder for a skipped file with no content to read", () => {
    const result = toInternalVcsPatchResult(
      baseResult({
        extraFiles: [
          {
            kind: "skipped",
            path: "generated.txt",
            reason: "too-large",
            changeType: "new",
            isUntracked: true,
            stats: { additions: 100_001, deletions: 0 },
            statsTruncated: true,
          },
        ],
        readFileSource: async () => "unreachable",
        readFileBytes: async () => new Uint8Array(),
      }),
    );

    const [file] = result.extraFiles ?? [];
    expect(file?.path).toBe("generated.txt");
    expect(file?.isTooLarge).toBe(true);
    expect(file?.isUntracked).toBe(true);
    expect(file?.stats).toEqual({ additions: 100_001, deletions: 0 });
    expect(file?.statsTruncated).toBe(true);
    expect(file?.metadata.hunks).toHaveLength(0);
    expect(file?.sourceFetcher).toBeUndefined();
    expect(file?.byteFetcher).toBeUndefined();
  });

  test("defaults a skipped file to a modification with no counted lines", () => {
    const result = toInternalVcsPatchResult(
      baseResult({
        extraFiles: [{ kind: "skipped", path: "huge.bin", reason: "too-large" }],
      }),
    );

    const [file] = result.extraFiles ?? [];
    expect(file?.metadata.type).toBe("change");
    expect(file?.stats).toEqual({ additions: 0, deletions: 0 });
    expect(file?.isUntracked).toBeUndefined();
  });

  test("keeps declared order and numbers ids by position", () => {
    const result = toInternalVcsPatchResult(
      baseResult({
        extraFiles: [
          { kind: "skipped", path: "big.txt", reason: "too-large" },
          { kind: "patch", path: "note.txt", patchText: ADDED_FILE_PATCH },
        ],
      }),
    );

    expect(result.extraFiles?.map((file) => file.id)).toEqual([
      "/repo:0:big.txt",
      "/repo:1:note.txt",
    ]);
  });

  // Intent: a whitespace-only file is not a size skip, and under the applied mode it changed
  // no lines, whatever counts the adapter measured without that mode. Its two sides exist, so a
  // file view can still read them.
  test("label a whitespace-only skipped file without claiming a size, keeping its blob ids and readers", async () => {
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileSource: async (request) => `${request.side} text`,
        readFileBytes: async () => new Uint8Array([104, 105]),
        extraFiles: [
          {
            kind: "skipped",
            path: "spaced.ts",
            reason: "whitespace-only",
            oldObjectId: "1111111",
            newObjectId: "2222222",
            stats: { additions: 4, deletions: 4 },
            statsTruncated: true,
          },
        ],
      }),
    );

    const [file] = result.extraFiles ?? [];
    expect(file?.skipReason).toBe("whitespace-only");
    expect(file?.isTooLarge).toBeFalsy();
    expect(file?.stats).toEqual({ additions: 0, deletions: 0 });
    expect(file?.statsTruncated).toBeUndefined();
    expect(file?.metadata.prevObjectId).toBe("1111111");
    expect(file?.metadata.newObjectId).toBe("2222222");
    expect(await file?.sourceFetcher?.getFullText("new")).toBe("new text");
    expect(await file?.byteFetcher?.getBytes("old")).toEqual(new Uint8Array([104, 105]));
  });

  // Intent: an adapter written against a newer API still loads, and its file never reads as
  // too large; only a reason that is not a non-empty string is refused.
  test("accept an unknown skip reason as unrecognized and refuse a missing one", () => {
    const result = toInternalVcsPatchResult(
      baseResult({
        readFileSource: async () => "unreachable",
        readFileBytes: async () => new Uint8Array(),
        extraFiles: [{ kind: "skipped", path: "later.ts", reason: "vendored" as "too-large" }],
      }),
    );

    expect(result.extraFiles?.[0]?.skipReason).toBe("unrecognized");
    expect(result.extraFiles?.[0]?.isTooLarge).toBeFalsy();
    // A reason this Hunk cannot name says nothing about whether the content is safe to read.
    expect(result.extraFiles?.[0]?.sourceFetcher).toBeUndefined();
    expect(result.extraFiles?.[0]?.byteFetcher).toBeUndefined();
    for (const reason of ["", 7, undefined]) {
      expect(() =>
        toInternalVcsPatchResult(
          baseResult({
            extraFiles: [{ kind: "skipped", path: "x.ts", reason: reason as "too-large" }],
          }),
        ),
      ).toThrow("skipped file reason must be a non-empty string");
    }
  });

  // Intent: a skipped file has no hunks to hash, so its blob ids are what tell a re-edit apart.
  // They travel in the header Git writes for a hunk-free file, so a reader that recomputes the
  // identity from the published file agrees with the producer.
  test("give a skipped file with blob ids Git's header-only patch, so a re-edit changes its identity", () => {
    const before = projectTestSkippedFile({
      path: "spaced.ts",
      reason: "whitespace-only",
      oldObjectId: "1111111",
      newObjectId: "2222222",
    });
    const reEdited = projectTestSkippedFile({
      path: "spaced.ts",
      reason: "whitespace-only",
      oldObjectId: "1111111",
      newObjectId: "3333333",
    });
    const withoutIds = projectTestSkippedFile({ path: "spaced.ts", reason: "whitespace-only" });

    expect(before.patch).toBe("diff --git a/spaced.ts b/spaced.ts\nindex 1111111..2222222\n");
    expect(before.hunks).toEqual([]);
    expect(reEdited.key).toBe(before.key);
    expect(reEdited.contentIdentity).not.toBe(before.contentIdentity);
    expect(withoutIds.contentIdentity).not.toBe(before.contentIdentity);
    expect(acceptedAfterTransport(before)).toBe(true);
    expect(extractHunk(before.patch, 0)).toBeUndefined();
  });

  // Intent: identities persist across builds (saved viewed marks, a running daemon), so a
  // skipped file that declares no ids keeps the patch and the digest earlier builds gave it.
  test("keep an empty patch and the earlier identity for a skipped file without blob ids", () => {
    const file = projectTestSkippedFile({ path: "spaced.ts", reason: "whitespace-only" });

    expect(file.patch).toBe("");
    expect(file.contentIdentity).toBe("80d7b210d5994f88cb03f2607e21a38c");
  });

  test("write a renamed skipped file's rename header, an all-zero absent side, and escaped paths and ids", () => {
    const newObjectId = "4444444\n@@ -1 +1 @@";
    const file = projectTestSkippedFile({
      path: "dir/tab\there.ts",
      previousPath: "old\\name.ts",
      reason: "whitespace-only",
      changeType: "rename-changed",
      newObjectId,
    });

    expect(file.path).toBe("dir/tab\there.ts");
    expect(file.patch).toBe(
      [
        "diff --git a/old\\\\name.ts b/dir/tab\\there.ts",
        "rename from old\\\\name.ts",
        "rename to dir/tab\\there.ts",
        `index ${"0".repeat(newObjectId.length)}..4444444\\n@@ -1 +1 @@`,
        "",
      ].join("\n"),
    );
    // The id was escaped, so it opened no hunk a copy or a search could pick up.
    expect(extractHunk(file.patch, 0)).toBeUndefined();
    expect(acceptedAfterTransport(file)).toBe(true);
  });

  // Intent: the revision names the blobs, not how their diff is shown, so the same change
  // published as a patch file or, once whitespace is ignored, as a whitespace-only extra is the
  // same revision. Modes are not part of it.
  test("give a whitespace-only extra the revision of the same file shown as a patch", () => {
    const shown = createTestBasisDocument("show").files[0]!;
    const extra = projectTestSkippedFile({
      path: TEST_BASIS_PATH,
      reason: "whitespace-only",
      oldObjectId: TEST_BASIS_OLD_OBJECT_ID,
      newObjectId: TEST_BASIS_NEW_OBJECT_ID,
    });
    const abbreviated = projectTestSkippedFile({
      path: TEST_BASIS_PATH,
      reason: "whitespace-only",
      oldObjectId: TEST_BASIS_OLD_OBJECT_ID.slice(0, 7),
      newObjectId: TEST_BASIS_NEW_OBJECT_ID.slice(0, 7),
    });

    expect(extra.key).toBe(shown.key);
    expect(extra.revisionIdentity).toBeDefined();
    expect(extra.revisionIdentity).toBe(shown.revisionIdentity);
    expect(extra.contentIdentity).not.toBe(shown.contentIdentity);
    expect(abbreviated.revisionIdentity).toBeUndefined();
    expect(acceptedAfterTransport(extra)).toBe(true);
  });

  test("keep notes active beneath the placeholder when a file becomes a whitespace-only extra", () => {
    const shownDocument = createTestBasisDocument("show");
    const fileKey = shownDocument.files[0]!.key;
    const shown = planReviewIntent(
      createInitialReviewState(shownDocument),
      {
        type: "notes/add-user",
        fileKey,
        hunkIndex: 0,
        target: { side: "new", line: 3 },
        body: "re-indented",
      },
      { noteId: "user:1", timestamp: "2024-01-01T00:00:00.000Z" },
    ).actions.reduce(reduceReviewState, createInitialReviewState(shownDocument));
    const extraDocument = projectReviewDocument(
      toInternalVcsPatchResult(
        baseResult({
          extraFiles: [
            {
              kind: "skipped",
              path: TEST_BASIS_PATH,
              reason: "whitespace-only",
              oldObjectId: TEST_BASIS_OLD_OBJECT_ID,
              newObjectId: TEST_BASIS_NEW_OBJECT_ID,
            },
          ],
        }),
      ).extraFiles ?? [],
      { sourceLabel: "/repo" },
    );

    const skipped = reduceReviewState(shown, {
      type: "document/reconcile",
      document: extraDocument,
    });
    const restored = reduceReviewState(skipped, {
      type: "document/reconcile",
      document: shownDocument,
    });

    const [entry] = skipped.userNotes;
    expect(entry?.resolution).toBe("active");
    expect(entry && reviewNotePlacement(entry.note, skipped.document.files[0]!)).toEqual({
      kind: "file",
    });
    expect(restored.userNotes).toEqual(shown.userNotes);
  });
});

describe("published whitespace acknowledgement and file order", () => {
  test("carry an applied ignore mode and drop an acknowledged show", () => {
    expect(toInternalVcsPatchResult(baseResult()).whitespace).toBeUndefined();
    expect(toInternalVcsPatchResult(baseResult({ whitespace: "show" })).whitespace).toBeUndefined();
    expect(
      toInternalVcsPatchResult(baseResult({ whitespace: "ignore-space-change" })).whitespace,
    ).toBe("ignore-space-change");
    expect(() =>
      toInternalVcsPatchResult(baseResult({ whitespace: "ignore-eol" as "show" })),
    ).toThrow("whitespace must be");
  });

  test("normalize file order paths and refuse a malformed order", () => {
    const result = toInternalVcsPatchResult(
      baseResult({ fileOrder: [{ path: "a.ts\n" }, { path: "b.ts", previousPath: "c.ts\r\n" }] }),
    );

    expect(result.fileOrder).toEqual([{ path: "a.ts" }, { path: "b.ts", previousPath: "c.ts" }]);
    expect(toInternalVcsPatchResult(baseResult()).fileOrder).toBeUndefined();
    for (const fileOrder of [
      "a.ts",
      [{ previousPath: "a.ts" }],
      [null],
      [{ path: "a.ts", previousPath: 1 }],
    ]) {
      expect(() => toInternalVcsPatchResult(baseResult({ fileOrder: fileOrder as never }))).toThrow(
        "VCS patch result fileOrder",
      );
    }
  });
});

describe("published user errors", () => {
  test("normalize into Hunk's own user-facing error", () => {
    const normalized = toUserFacingError(
      new HunkExtensionUserError("No Mercurial repository here.", {
        suggestions: ["Run the command from an `hg` checkout."],
      }),
    );

    expect(normalized).toBeInstanceOf(HunkUserError);
    expect((normalized as HunkUserError).message).toBe("No Mercurial repository here.");
    expect((normalized as HunkUserError).suggestions).toEqual([
      "Run the command from an `hg` checkout.",
    ]);
  });

  test("are recognized structurally, so a plain object carries the same weight", () => {
    const normalized = toUserFacingError({
      name: "HunkExtensionUserError",
      message: "Backend unavailable.",
      suggestions: ["Install it.", 42],
    });

    expect(normalized).toBeInstanceOf(HunkUserError);
    // A non-string suggestion is dropped rather than rendered as "42".
    expect((normalized as HunkUserError).suggestions).toEqual(["Install it."]);
  });

  test("leave ordinary failures alone", () => {
    const bug = new TypeError("cannot read property of undefined");
    expect(toUserFacingError(bug)).toBe(bug);
  });

  test("reach the user through the adapter boundary", async () => {
    const adapter = toInternalVcsAdapter({
      id: "demo",
      name: "Demo VCS",
      detect: () => null,
      operations: {
        "working-tree-diff": {
          load: async () => {
            throw new HunkExtensionUserError("Demo VCS cannot review a working copy.", {
              suggestions: ["Commit first."],
            });
          },
          watchSignature: () => {
            throw new HunkExtensionUserError("No signature available.");
          },
        },
      },
    });

    const operation = adapter.operations["working-tree-diff"]!;
    const input = { kind: "vcs", staged: false, options: {} } as const;

    await expect(operation.load(input, { cwd: "/repo" })).rejects.toBeInstanceOf(HunkUserError);
    expect(() => operation.watchSignature!(input, { cwd: "/repo" })).toThrow(
      "No signature available.",
    );
  });

  test("normalizes rejected async watch signatures through the adapter boundary", async () => {
    const adapter = toInternalVcsAdapter({
      id: "demo",
      name: "Demo VCS",
      detect: () => null,
      operations: {
        "working-tree-diff": {
          load: async () => ({
            repoRoot: process.cwd(),
            sourceLabel: "demo",
            title: "demo",
            patchText: "",
          }),
          watchSignature: async () => {
            throw new HunkExtensionUserError("No signature available.");
          },
        },
      },
    });
    await expect(
      adapter.operations["working-tree-diff"]!.watchSignature!(
        { kind: "vcs", staged: false, options: {} },
        { cwd: process.cwd() },
      ),
    ).rejects.toBeInstanceOf(HunkUserError);
  });

  test("drop an operation whose load is not callable rather than crashing mid-review", () => {
    const adapter = toInternalVcsAdapter({
      id: "bare",
      name: "Bare VCS",
      detect: () => null,
      operations: { "working-tree-diff": {} as never },
    });

    expect(adapter.operations["working-tree-diff"]).toBeUndefined();
  });
});
