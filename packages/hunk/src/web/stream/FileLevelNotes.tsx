/**
 * Draws a hunkless file's notes beneath its header.
 *
 * A mode-only, rename-only, or whitespace-only file renders no Pierre rows, so its notes have no
 * line slot; `planReviewFileNotes` gathers them into one file-level group, and this draws that
 * group with the same card builder the line slots use, so a card looks and acts the same on
 * either. Card actions reach the page through the same `onNoteAction` the diff view reports.
 */
import { useCallback, useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent } from "react";
import {
  markActiveNote,
  renderNoteGroup,
  resolveNoteCardClick,
  type WebNoteActionHints,
  type WebNoteCardAction,
} from "../notes/noteCards";
import type { WebNoteGroup } from "../notes/noteProjection";

export interface FileLevelNotesProps {
  /** The file's note groups; only its file-level group is drawn here. */
  noteGroups: readonly WebNoteGroup[];
  /** A card's action button, or a click on the card itself (`select`). */
  onNoteAction: (action: WebNoteCardAction | "select", noteId: string) => void;
  /** The active note, marked with the accent where it is drawn. */
  activeNoteId?: string | null;
  /** The note actions' shortcuts, for their tooltips and names. */
  actionHints?: WebNoteActionHints;
}

/** Draw the file-level note group, or nothing when the file has none. */
export function FileLevelNotes({
  noteGroups,
  onNoteAction,
  activeNoteId,
  actionHints,
}: FileLevelNotesProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const group = noteGroups.find((candidate) => candidate.placement === "file");

  // Cards are plain DOM from the shared builder; a new plan rebuilds them in place.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.replaceChildren(
      ...(group
        ? [
            renderNoteGroup(group, {
              ...(actionHints ? { hints: actionHints } : {}),
              activeNoteId: activeNoteId ?? null,
            }),
          ]
        : []),
    );
    // The active mark moves in place below, so a selection change rebuilds no card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group, actionHints]);

  useLayoutEffect(() => {
    if (hostRef.current) markActiveNote(hostRef.current, activeNoteId);
  }, [activeNoteId, group]);

  const onClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const noteClick = resolveNoteCardClick(event.nativeEvent.composedPath());
      if (noteClick?.kind === "action") onNoteAction(noteClick.action, noteClick.noteId);
    },
    [onNoteAction],
  );

  if (!group) return null;

  // Clicks are delegated from the cards' own buttons, which carry the keyboard path.
  return <div className="file-level-notes" ref={hostRef} onClick={onClick} />;
}
