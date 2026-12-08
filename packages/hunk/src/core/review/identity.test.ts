import { describe, expect, test } from "bun:test";
import {
  reviewContentDigest,
  reviewFileContentIdentity,
  reviewFileKey,
  reviewRevisionIdentity,
  reviewSourceIdentity,
  type ReviewRevisionIdentityInput,
} from "./identity";

/** The facts one unchanged file reports every time it is projected. */
function contentInput(overrides: Partial<Parameters<typeof reviewFileContentIdentity>[0]> = {}) {
  return {
    path: "src/alpha.ts",
    changeKind: "change",
    patch: "@@ -1 +1 @@\n-a\n+b\n",
    stats: { additions: 1, deletions: 1, truncated: false },
    flags: { untracked: false, binary: false, tooLarge: false, partial: false },
    hunkSignature: "0,1,1,0,1,1,0",
    additionLines: ["b\n"],
    deletionLines: ["a\n"],
    ...overrides,
  };
}

describe("reviewContentDigest", () => {
  test("is stable and fixed width for the same parts", () => {
    const digest = reviewContentDigest(["alpha", "beta"]);

    expect(digest).toBe(reviewContentDigest(["alpha", "beta"]));
    expect(digest).toMatch(/^[0-9a-f]{32}$/);
  });

  test("frames parts so a different split cannot produce the same digest", () => {
    expect(reviewContentDigest(["ab", "c"])).not.toBe(reviewContentDigest(["a", "bc"]));
    expect(reviewContentDigest(["a", ""])).not.toBe(reviewContentDigest([""]));
  });

  test("distinguishes order", () => {
    expect(reviewContentDigest(["a", "b"])).not.toBe(reviewContentDigest(["b", "a"]));
  });
});

describe("reviewFileContentIdentity", () => {
  test("is unchanged when nothing about the file changed", () => {
    expect(reviewFileContentIdentity(contentInput())).toBe(
      reviewFileContentIdentity(contentInput()),
    );
  });

  test("changes when the rendered lines change, even at identical geometry", () => {
    expect(reviewFileContentIdentity(contentInput({ additionLines: ["c\n"] }))).not.toBe(
      reviewFileContentIdentity(contentInput()),
    );
  });

  test("changes when a line moves from one side to the other", () => {
    expect(
      reviewFileContentIdentity(contentInput({ additionLines: ["a\n", "b\n"], deletionLines: [] })),
    ).not.toBe(
      reviewFileContentIdentity(contentInput({ additionLines: ["a\n"], deletionLines: ["b\n"] })),
    );
  });

  test("changes when the same content is re-parsed at another context width", () => {
    expect(reviewFileContentIdentity(contentInput({ hunkSignature: "3,1,7,0,1,7,0" }))).not.toBe(
      reviewFileContentIdentity(contentInput()),
    );
  });

  // Intent: identities persist across builds (saved notes, a running daemon), so adding the skip
  // reason must leave every file without one at the digest earlier builds computed for it.
  test("keeps the earlier digest for a file without a skip reason", () => {
    expect(reviewFileContentIdentity(contentInput())).toBe("e0fb26535d1c1f3bbf63b22b98c77877");
    expect(reviewFileContentIdentity(contentInput({ skipReason: "whitespace-only" }))).not.toBe(
      reviewFileContentIdentity(contentInput()),
    );
  });

  test("changes when a flag flips without the content moving", () => {
    expect(
      reviewFileContentIdentity(
        contentInput({
          flags: { untracked: true, binary: false, tooLarge: false, partial: false },
        }),
      ),
    ).not.toBe(reviewFileContentIdentity(contentInput()));
  });
});

describe("reviewFileKey", () => {
  const key = { sourceLabel: "HEAD", path: "src/alpha.ts", duplicateIndex: 0 };

  test("addresses the same file the same way regardless of its content", () => {
    expect(reviewFileKey(key)).toBe(reviewFileKey({ ...key }));
  });

  test("separates two entries for the same path", () => {
    expect(reviewFileKey({ ...key, duplicateIndex: 1 })).not.toBe(reviewFileKey(key));
  });

  test("separates the same path in two different reviews", () => {
    expect(reviewFileKey({ ...key, sourceLabel: "HEAD~1" })).not.toBe(reviewFileKey(key));
  });

  test("separates a renamed file from an unrenamed one at the same path", () => {
    expect(reviewFileKey({ ...key, previousPath: "src/old.ts" })).not.toBe(reviewFileKey(key));
  });
});

describe("reviewSourceIdentity", () => {
  const base = { path: "src/alpha.ts", contentIdentity: "content-1" };

  test("stays put while the content behind the file does", () => {
    expect(reviewSourceIdentity(base)).toBe(reviewSourceIdentity({ ...base }));
  });

  test("moves when the file's content identity moves", () => {
    expect(reviewSourceIdentity({ ...base, contentIdentity: "content-2" })).not.toBe(
      reviewSourceIdentity(base),
    );
  });

  test("moves when the reader addresses a different source snapshot", () => {
    expect(reviewSourceIdentity({ ...base, fetcherCacheKey: "worktree:2" })).not.toBe(
      reviewSourceIdentity({ ...base, fetcherCacheKey: "worktree:1" }),
    );
  });

  test("folds the revision in place of the content when the revision is known", () => {
    const revised = { ...base, revisionIdentity: "revision:1" };

    expect(reviewSourceIdentity({ ...revised, contentIdentity: "content-2" })).toBe(
      reviewSourceIdentity(revised),
    );
    expect(reviewSourceIdentity({ ...revised, revisionIdentity: "revision:2" })).not.toBe(
      reviewSourceIdentity(revised),
    );
  });
});

describe("reviewRevisionIdentity", () => {
  const OLD = "37a446ec046c88f53322e1f2ec92d9d8cd738baa";
  const NEW = "1116403f7c4dbc85e9b967f4e9e3739130892fa1";
  const ZERO = "0".repeat(40);
  const base: ReviewRevisionIdentityInput = {
    path: "src/alpha.ts",
    changeKind: "change",
    oldObjectId: OLD,
    newObjectId: NEW,
  };
  const known = reviewRevisionIdentity(base);

  test("is known for full SHA-1 and SHA-256 ids and ignores their case", () => {
    expect(known).toMatch(/^revision:[0-9a-f]{32}$/);
    expect(
      reviewRevisionIdentity({ ...base, oldObjectId: OLD.toUpperCase(), newObjectId: NEW }),
    ).toBe(known);
    expect(
      reviewRevisionIdentity({ ...base, oldObjectId: "a".repeat(64), newObjectId: "b".repeat(64) }),
    ).toMatch(/^revision:/);
  });

  test.each([
    ["an abbreviated id", { oldObjectId: OLD.slice(0, 7) }],
    ["ids of two widths", { newObjectId: "b".repeat(64) }],
    ["a non-hex id", { newObjectId: `${NEW.slice(0, 39)}g` }],
    ["a missing id on a present side", { newObjectId: undefined }],
    ["a zero id on a side the change kind says exists", { oldObjectId: ZERO }],
    ["a real id on the absent side of a new file", { changeKind: "new" as const }],
    ["a real id on the absent side of a deleted file", { changeKind: "deleted" as const }],
  ])("is unknown for %s", (_case, overrides) => {
    expect(reviewRevisionIdentity({ ...base, ...overrides })).toBeUndefined();
  });

  test("accepts a zero or omitted id only on the side the change kind says is absent", () => {
    const added = reviewRevisionIdentity({ ...base, changeKind: "new", oldObjectId: ZERO });
    const deleted = reviewRevisionIdentity({ ...base, changeKind: "deleted", newObjectId: ZERO });

    expect(added).toMatch(/^revision:/);
    expect(reviewRevisionIdentity({ ...base, changeKind: "new", oldObjectId: undefined })).toBe(
      added,
    );
    expect(deleted).toMatch(/^revision:/);
    expect(reviewRevisionIdentity({ ...base, changeKind: "deleted", newObjectId: undefined })).toBe(
      deleted,
    );
  });

  test("moves with either blob or the paths, and ignores how the change is shaped", () => {
    expect(reviewRevisionIdentity({ ...base, newObjectId: OLD })).not.toBe(known);
    expect(reviewRevisionIdentity({ ...base, path: "src/beta.ts" })).not.toBe(known);
    expect(reviewRevisionIdentity({ ...base, previousPath: "src/old.ts" })).not.toBe(known);
    expect(reviewRevisionIdentity({ ...base, changeKind: "rename-changed" })).toBe(known);
  });
});
