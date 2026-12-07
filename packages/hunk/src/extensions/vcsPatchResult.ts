import {
  buildDiffFile,
  createSkippedDiffMetadata,
  type BuildDiffFileOptions,
} from "../core/changeset/diffFile";
import { normalizeDiffPath } from "../core/changeset/diffPaths";
import { parseSingleFilePatch } from "../core/patch/singleFile";
import {
  DEFAULT_SOURCE_TEXT_MAX_BYTES,
  SourceTextTooLargeError,
  type FileSourceSide,
} from "../core/changeset/fileSource";
import type { DiffFile } from "../core/changeset/model";
import { REVIEW_WHITESPACE_MODES, type ReviewWhitespaceMode } from "../core/review/types";
import { escapeUntrackedPatchPath } from "../lib/patchPath";
import { asRecord } from "../core/review/validation";
import type { VcsPatchResult } from "../core/vcs/types";
import type {
  ExtensionVcsExtraFile,
  ExtensionVcsFileBytesReader,
  ExtensionVcsFileOrderEntry,
  ExtensionVcsFileSourceReader,
  ExtensionVcsPatchResult,
  ExtensionVcsSkippedFile,
} from "../extension-api/types";
import { validateExtensionReviewDescriptor } from "../core/reviewDescriptor";

/**
 * Turning a published VCS patch result into the model Hunk reviews.
 *
 * The published result describes files; the internal one holds the diff
 * engine's parsed model of them. Every adapter Hunk ships — Git included —
 * crosses this boundary, so a capability that cannot be expressed here is a
 * capability the published contract is genuinely missing.
 */

type SourceFetcherBuilder = NonNullable<BuildDiffFileOptions["sourceFetcherBuilder"]>;
type ByteFetcherBuilder = NonNullable<BuildDiffFileOptions["byteFetcherBuilder"]>;

/**
 * Adapt a published per-file source reader to the internal per-file fetcher.
 *
 * Two policies live here rather than in each adapter. Binary files are never
 * read, because there is no source text worth highlighting and every backend
 * would otherwise repeat the check. And each side is read at most once and
 * cached, so the published contract can promise that and adapters can stay
 * stateless. Ordinary rejected reads remain retryable, while a structural
 * too-large answer is cached and rethrown without asking the adapter again.
 */
function toSourceFetcherBuilder(
  read: ExtensionVcsFileSourceReader,
  sourceCacheKey: string | undefined,
): SourceFetcherBuilder {
  return (file) => {
    if (file.isBinary) {
      return undefined;
    }

    const cache = new Map<FileSourceSide, string | null>();
    const tooLargeCache = new Map<FileSourceSide, number>();

    return {
      cacheKey: sourceCacheKey,
      async getFullText(side) {
        if (cache.has(side)) {
          return cache.get(side) ?? null;
        }
        const cachedLimit = tooLargeCache.get(side);
        if (cachedLimit !== undefined) {
          throw new SourceTextTooLargeError(cachedLimit);
        }

        const result = await read({
          path: file.path,
          previousPath: file.previousPath,
          changeType: file.type,
          isUntracked: file.isUntracked,
          side,
        });
        if (typeof result === "object" && result !== null) {
          if (result.kind === "too-large") {
            const maxBytes =
              typeof result.maxBytes === "number" &&
              Number.isFinite(result.maxBytes) &&
              result.maxBytes > 0
                ? result.maxBytes
                : DEFAULT_SOURCE_TEXT_MAX_BYTES;
            tooLargeCache.set(side, maxBytes);
            throw new SourceTextTooLargeError(maxBytes);
          }
          throw new Error("VCS source readers must return text, null, or a too-large result.");
        }

        cache.set(side, result);
        return result;
      },
    };
  };
}

/**
 * Adapt a published per-file byte reader to the internal per-file byte fetcher.
 *
 * Binary files are read here on purpose: they are what byte readers exist for. Each side is
 * read at most once: the pending read is cached as soon as it starts, so a layout request that
 * replaces an aborted one shares the read already in flight instead of starting another, and
 * adapters can stay stateless. An over-limit side caches as unavailable. A rejected read or a
 * malformed answer resolves `null` and is evicted, so a later layout request can retry it.
 */
function toByteFetcherBuilder(read: ExtensionVcsFileBytesReader): ByteFetcherBuilder {
  return (file) => {
    const reads = new Map<FileSourceSide, Promise<Uint8Array | null>>();

    /** Ask the adapter for one side; `undefined` marks an answer that must not be cached. */
    async function requestBytes(side: FileSourceSide): Promise<Uint8Array | null | undefined> {
      let result: unknown;
      try {
        result = await read({
          path: file.path,
          previousPath: file.previousPath,
          changeType: file.type,
          isUntracked: file.isUntracked,
          side,
        });
      } catch {
        return undefined;
      }

      if (result === null || result instanceof Uint8Array) {
        return result;
      }
      if (typeof result === "object" && (result as { kind?: unknown }).kind === "too-large") {
        return null;
      }
      return undefined;
    }

    return {
      getBytes(side) {
        const cached = reads.get(side);
        if (cached) {
          return cached;
        }

        // The continuation always runs after `set` below, so eviction sees this exact promise.
        const pending: Promise<Uint8Array | null> = requestBytes(side).then((bytes) => {
          if (bytes !== undefined) {
            return bytes;
          }
          if (reads.get(side) === pending) {
            reads.delete(side);
          }
          return null;
        });
        reads.set(side, pending);
        return pending;
      },
    };
  };
}

/** Validate an optional string field of a patch result, naming it in the failure. */
function optionalString(value: unknown, field: string): string | undefined {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`VCS patch result ${field} must be a string when present.`);
  }
  return value;
}

/**
 * Validate the acknowledged whitespace mode, dropping `show` because it is the default.
 *
 * An unknown mode fails the load rather than reading as `show`: the UI claims a mode only
 * on acknowledgement, so a mode it cannot name must not pass for one.
 */
function validateWhitespaceMode(value: unknown): Exclude<ReviewWhitespaceMode, "show"> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!REVIEW_WHITESPACE_MODES.includes(value as ReviewWhitespaceMode)) {
    throw new Error(
      'VCS patch result whitespace must be "show", "ignore-space-change", or "ignore-all-space".',
    );
  }
  return value === "show" ? undefined : (value as Exclude<ReviewWhitespaceMode, "show">);
}

/**
 * Validate the backend's file order and normalize its paths the way file paths are.
 *
 * Only the shape is checked here. Entries that match no file and repeated entries are
 * legal: placement ignores the first and keeps the first position of the second.
 */
function validateFileOrder(value: unknown): ExtensionVcsFileOrderEntry[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("VCS patch result fileOrder must be an array.");
  }

  return value.map((item: unknown) => {
    const entry = asRecord(item);
    if (!entry || typeof entry.path !== "string") {
      throw new Error("VCS patch result fileOrder entries must have a string path.");
    }
    const previousPath = optionalString(entry.previousPath, "fileOrder previousPath");
    return {
      path: normalizeDiffPath(entry.path) ?? entry.path,
      ...(previousPath !== undefined ? { previousPath: normalizeDiffPath(previousPath) } : {}),
    };
  });
}

/**
 * Validate a skipped entry's reason and split it into Hunk's two size-independent facts.
 *
 * `too-large` keeps its own flag. Any other non-empty reason Hunk does not know is accepted
 * as `unrecognized`, so an adapter written against a newer API still loads and its file
 * renders neutrally instead of claiming a size it never measured.
 */
function validateSkippedFileReason(entry: ExtensionVcsSkippedFile) {
  const reason: unknown = entry.reason;
  if (typeof reason !== "string" || reason.length === 0) {
    throw new Error("VCS patch result skipped file reason must be a non-empty string.");
  }
  if (reason === "too-large") {
    return { isTooLarge: true } as const;
  }
  return { skipReason: reason === "whitespace-only" ? "whitespace-only" : "unrecognized" } as const;
}

/**
 * Synthesize the header-only Git patch that carries a skipped file's blob ids.
 *
 * A skipped file has no hunks, so nothing else in its content identity moves when the file
 * is edited again. Git keeps a hunk-free file's blob ids on its `index` line, and patch text
 * is an identity input, so the ids reach the identity the same way here. Without ids (an
 * empty id counts as none) the patch stays empty, so a file that declares none keeps its
 * identity. Ids are escaped like paths because they are accepted as given, and an id must
 * never open a line of its own.
 */
function skippedFilePatchText(
  entry: ExtensionVcsSkippedFile,
  oldObjectId: string | undefined,
  newObjectId: string | undefined,
) {
  const knownId = oldObjectId || newObjectId;
  if (!knownId) {
    return "";
  }

  const oldPath = escapeUntrackedPatchPath(entry.previousPath ?? entry.path);
  const newPath = escapeUntrackedPatchPath(entry.path);
  const header = [`diff --git a/${oldPath} b/${newPath}`];
  if (oldPath !== newPath) {
    header.push(`rename from ${oldPath}`, `rename to ${newPath}`);
  }

  // Git writes an absent side as an all-zero id as long as the present one.
  const absentId = "0".repeat(knownId.length);
  const sideIds = [oldObjectId || absentId, newObjectId || absentId];
  header.push(`index ${sideIds.map(escapeUntrackedPatchPath).join("..")}`);
  return `${header.join("\n")}\n`;
}

/**
 * Build the diff model for one file an adapter reported outside its patch text.
 *
 * A skipped entry gets placeholder metadata, while a patch entry is parsed like any other
 * file and relabeled with the path the adapter declared. A skipped entry's blob ids land
 * where a patch file's `index` line puts them, so later readers find both alike, and in the
 * header-only patch Git would write for it, so editing the file again changes its identity.
 *
 * Only a `whitespace-only` entry gets the result's readers: its two sides exist and differ,
 * so a file view can still open them. A size skip or an unrecognized reason names no content
 * Hunk should read.
 */
function toInternalExtraFile(
  entry: ExtensionVcsExtraFile,
  index: number,
  sourcePrefix: string,
  sourceFetcherBuilder: SourceFetcherBuilder | undefined,
  byteFetcherBuilder: ByteFetcherBuilder | undefined,
): DiffFile {
  if (entry.kind === "skipped") {
    const reason = validateSkippedFileReason(entry);
    const oldObjectId = optionalString(entry.oldObjectId, "skipped file oldObjectId");
    const newObjectId = optionalString(entry.newObjectId, "skipped file newObjectId");
    const whitespaceOnly = entry.reason === "whitespace-only";

    return buildDiffFile(
      {
        ...createSkippedDiffMetadata(entry.path, entry.changeType ?? "change"),
        ...(oldObjectId !== undefined ? { prevObjectId: oldObjectId } : {}),
        ...(newObjectId !== undefined ? { newObjectId } : {}),
      },
      skippedFilePatchText(entry, oldObjectId, newObjectId),
      index,
      sourcePrefix,
      null,
      {
        previousPath: entry.previousPath,
        isUntracked: entry.isUntracked,
        ...reason,
        // Under the applied mode a whitespace-only file changed no lines.
        stats: whitespaceOnly ? { additions: 0, deletions: 0 } : entry.stats,
        statsTruncated: whitespaceOnly ? undefined : entry.statsTruncated,
        ...(whitespaceOnly ? { sourceFetcherBuilder, byteFetcherBuilder } : {}),
      },
    );
  }

  return buildDiffFile(
    parseSingleFilePatch(entry.patchText, entry.path, entry.previousPath),
    entry.patchText,
    index,
    sourcePrefix,
    null,
    {
      previousPath: entry.previousPath,
      isUntracked: entry.isUntracked,
      sourceFetcherBuilder,
      byteFetcherBuilder,
    },
  );
}

/** Convert one published patch result into the internal result loaders consume. */
export function toInternalVcsPatchResult(result: ExtensionVcsPatchResult): VcsPatchResult {
  const sourceFetcherBuilder = result.readFileSource
    ? toSourceFetcherBuilder(result.readFileSource, result.sourceCacheKey)
    : undefined;
  const byteFetcherBuilder = result.readFileBytes
    ? toByteFetcherBuilder(result.readFileBytes)
    : undefined;
  const whitespace = validateWhitespaceMode(result.whitespace);
  const fileOrder = validateFileOrder(result.fileOrder);

  return {
    repoRoot: result.repoRoot,
    sourceLabel: result.sourceLabel,
    title: result.title,
    patchText: result.patchText,
    review:
      result.review === undefined ? undefined : validateExtensionReviewDescriptor(result.review),
    untrackedPaths: result.untrackedPaths,
    sourceFetcherBuilder,
    byteFetcherBuilder,
    extraFiles: result.extraFiles?.map((entry, index) =>
      toInternalExtraFile(entry, index, result.repoRoot, sourceFetcherBuilder, byteFetcherBuilder),
    ),
    ...(whitespace !== undefined ? { whitespace } : {}),
    ...(fileOrder !== undefined ? { fileOrder } : {}),
  };
}
