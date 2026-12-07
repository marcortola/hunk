import { describe, expect, test } from "bun:test";
import { createTestDiffFile } from "../../../../../test/helpers/diff-helpers";
import { parseCanonicalReviewFile } from "./canonicalFile";
import { projectReviewDocument, recomputeReviewFileContentIdentity } from "./document";

const [file] = projectReviewDocument([createTestDiffFile({ id: "alpha", path: "src/alpha.ts" })], {
  sourceLabel: "/repo",
}).files;

/** Round-trip a file through JSON, the way a reader receives it. */
function received(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

describe("parseCanonicalReviewFile", () => {
  test("accepts exactly what the projection wrote, after a JSON round trip", () => {
    const result = parseCanonicalReviewFile(received(file), { fileKey: file!.key });

    expect(result).toEqual({ ok: true, file: file! });
  });

  test("recomputes the identity the projection hashed", () => {
    expect(recomputeReviewFileContentIdentity(file!)).toBe(file!.contentIdentity);
  });

  // Intent: an unknown field is refused rather than dropped, so a field added on one side
  // cannot be silently ignored on the other (D4/D5).
  test("refuses an unknown field, a missing field, and a wrongly typed one", () => {
    const { patch: _patch, ...missing } = file!;
    for (const value of [
      { ...file, extra: true },
      missing,
      { ...file, splitLineCount: "4" },
      { ...file, changeKind: "renamed" },
      { ...file, skipReason: "too-large" },
      { ...file, hunks: [{ ...file!.hunks[0], surprise: 1 }] },
      null,
      [],
    ]) {
      expect(parseCanonicalReviewFile(received(value), { fileKey: file!.key })).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
  });

  // Intent: a skip reason is part of what the file says, so it survives the round trip and
  // its identity, and a reader holding the unskipped file sees a different identity.
  test("accepts a skipped file and hashes its reason into the identity", () => {
    const [skipped] = projectReviewDocument(
      [
        {
          ...createTestDiffFile({ id: "alpha", path: "src/alpha.ts" }),
          skipReason: "unrecognized",
        },
      ],
      { sourceLabel: "/repo" },
    ).files;

    expect(parseCanonicalReviewFile(received(skipped), { fileKey: skipped!.key })).toEqual({
      ok: true,
      file: skipped!,
    });
    expect(skipped!.contentIdentity).not.toBe(file!.contentIdentity);
  });

  test("refuses a file served as another file's resource", () => {
    expect(parseCanonicalReviewFile(received(file), { fileKey: "file:other" })).toEqual({
      ok: false,
      reason: "wrong-file",
    });
  });

  // Intent: content edited after projection no longer hashes to its identity, which is the
  // check a reader without a manifest can still make.
  test("refuses content that no longer matches its identity", () => {
    const edited = { ...file!, additionLines: [...file!.additionLines, "injected"] };

    expect(parseCanonicalReviewFile(received(edited), { fileKey: file!.key })).toEqual({
      ok: false,
      reason: "identity-mismatch",
    });
  });
});
