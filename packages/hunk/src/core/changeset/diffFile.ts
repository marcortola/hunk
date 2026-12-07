import { setLanguageOverride, type FileDiffMetadata } from "@pierre/diffs";
import { findSidecarFileContext } from "./sidecar";
import { patchLooksBinary } from "./binary";
import { fileLanguageForPath } from "../documents/fileLanguageLookup";
import { normalizeDiffMetadataPaths, normalizeDiffPath } from "./diffPaths";
import type { FileByteFetcher, FileSourceFetcher } from "./fileSource";
import type { DiffFile, DiffLineMoveKinds, SidecarContext } from "./model";
import type { ReviewWhitespaceMode } from "../review/types";

/** Count visible additions and deletions from parsed diff metadata. */
export function countDiffStats(metadata: FileDiffMetadata) {
  let additions = 0;
  let deletions = 0;

  for (const hunk of metadata.hunks) {
    for (const content of hunk.hunkContent) {
      if (content.type === "change") {
        additions += content.additions;
        deletions += content.deletions;
      }
    }
  }

  return { additions, deletions };
}

export interface DiffFileSourceContext {
  path: string;
  previousPath?: string;
  type: FileDiffMetadata["type"];
  isUntracked: boolean;
  isBinary: boolean;
}

export interface BuildDiffFileOptions {
  isUntracked?: boolean;
  previousPath?: string;
  isBinary?: boolean;
  sourceFetcherBuilder?: (file: DiffFileSourceContext) => FileSourceFetcher | undefined;
  byteFetcherBuilder?: (file: DiffFileSourceContext) => FileByteFetcher | undefined;
  isTooLarge?: boolean;
  skipReason?: DiffFile["skipReason"];
  stats?: DiffFile["stats"];
  statsTruncated?: boolean;
  lineMoveKinds?: DiffLineMoveKinds;
  pathsAreExact?: boolean;
}

/** Build the normalized per-file model used by the UI regardless of input mode. */
export function buildDiffFile(
  metadata: FileDiffMetadata,
  patch: string,
  index: number,
  sourcePrefix: string,
  sidecar: SidecarContext | null,
  {
    isUntracked,
    previousPath,
    isBinary,
    sourceFetcherBuilder,
    byteFetcherBuilder,
    isTooLarge,
    skipReason,
    stats,
    statsTruncated,
    lineMoveKinds,
    pathsAreExact,
  }: BuildDiffFileOptions = {},
): DiffFile {
  const normalizedMetadata = pathsAreExact ? metadata : normalizeDiffMetadataPaths(metadata);
  const path = normalizedMetadata.name;
  const resolvedPreviousPath = pathsAreExact
    ? (previousPath ?? normalizedMetadata.prevName)
    : (normalizeDiffPath(previousPath) ?? normalizedMetadata.prevName);
  const resolvedIsBinary = isBinary ?? patchLooksBinary(patch);
  const language = fileLanguageForPath(path);
  const sourceContext: DiffFileSourceContext = {
    path,
    previousPath: resolvedPreviousPath,
    type: normalizedMetadata.type,
    isUntracked: Boolean(isUntracked),
    isBinary: resolvedIsBinary,
  };
  const sourceFetcher = sourceFetcherBuilder?.(sourceContext);
  const byteFetcher = byteFetcherBuilder?.(sourceContext);

  return {
    id: `${sourcePrefix}:${index}:${path}`,
    path,
    previousPath: resolvedPreviousPath,
    patch,
    language,
    stats: stats ?? countDiffStats(normalizedMetadata),
    // Pierre otherwise re-derives the language from the path and cannot see Hunk-only selectors.
    metadata: setLanguageOverride(normalizedMetadata, language),
    lineMoveKinds,
    agent: findSidecarFileContext(sidecar, path, resolvedPreviousPath),
    isUntracked,
    isBinary: resolvedIsBinary,
    isTooLarge,
    ...(skipReason !== undefined ? { skipReason } : {}),
    statsTruncated,
    sourceFetcher,
    byteFetcher,
  };
}

/** Build hunk-free placeholder metadata for a file whose diff the source left out. */
export function createSkippedDiffMetadata(
  filePath: string,
  type: FileDiffMetadata["type"],
): FileDiffMetadata {
  return {
    name: filePath,
    type,
    hunks: [],
    splitLineCount: 0,
    unifiedLineCount: 0,
    isPartial: true,
    additionLines: [],
    deletionLines: [],
    cacheKey: `${filePath}:diff-skipped`,
  };
}

/** True for a blob id that names content: present and not Git's all-zero absent-side id. */
function namesContent(objectId: string | undefined) {
  return objectId !== undefined && objectId !== "" && !/^0+$/.test(objectId);
}

/**
 * Decide whether a hunk-free file is a whitespace-only change under the applied mode.
 *
 * An ignore mode makes Git drop every hunk of a file whose changes are all whitespace, yet
 * keep the file when its header still changed, as a rename or mode change does. Such a
 * file is whitespace-only only when the mode was acknowledged, it is text, it changed
 * content (`change` or `rename-changed`), and both blob ids name different contents, so
 * an empty new file, a deletion, a pure rename or a bare mode change never qualify.
 */
export function isWhitespaceOnlyDiffFile(
  file: DiffFile,
  whitespace: ReviewWhitespaceMode | undefined,
) {
  const { metadata } = file;
  return (
    whitespace !== undefined &&
    whitespace !== "show" &&
    metadata.hunks.length === 0 &&
    !file.isBinary &&
    !file.isTooLarge &&
    file.skipReason === undefined &&
    (metadata.type === "change" || metadata.type === "rename-changed") &&
    namesContent(metadata.prevObjectId) &&
    namesContent(metadata.newObjectId) &&
    metadata.prevObjectId !== metadata.newObjectId
  );
}

/** Label every whitespace-only hunk-free file, leaving the rest as they are. */
export function labelWhitespaceOnlyDiffFiles(
  files: readonly DiffFile[],
  whitespace: ReviewWhitespaceMode | undefined,
): DiffFile[] {
  return files.map((file) =>
    isWhitespaceOnlyDiffFile(file, whitespace) ? { ...file, skipReason: "whitespace-only" } : file,
  );
}
