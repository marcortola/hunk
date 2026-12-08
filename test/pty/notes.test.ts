import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createPtyHarness,
  dragMouse,
  lineIndexOf,
  moveMouse,
  pressKeyRepeat,
  revealAddNoteAffordance,
  revealAddNoteNear,
  revealAddNoteOnRow,
  sleep,
} from "./harness";

const harness = createPtyHarness();

/**
 * A "demo" VCS serving calc.ts in the state named by the `basis-state` file in the repo, so a
 * test can switch the diff basis while a composer holds the keyboard, as an agent would:
 * - absent (shown): three hunks, at lines 3, 15 and a whitespace-only change at 27;
 * - `w`: the same blobs with whitespace ignored, two hunks;
 * - `skip`: the same blobs reported whitespace-only, with no hunks;
 * - `edit`: a real edit, a new blob whose line 15 changed again.
 * Every change of state requests a reload.
 */
const BASIS_RELOAD_EXTENSION_SOURCE = `
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const OLD_ID = "37a446ec046c88f53322e1f2ec92d9d8cd738baa";
const NEW_ID = "1116403f7c4dbc85e9b967f4e9e3739130892fa1";
const EDITED_ID = "9a0b6f3e2d1c4b5a69788796a5b4c3d2e1f00112";
const oldLines = Array.from({ length: 30 }, (_unused, index) => "const v" + (index + 1) + " = " + (index + 1) + ";");

function newLines(v15) {
  return oldLines.map((line, index) =>
    index === 2 ? "const v3 = 30;" : index === 14 ? "const v15 = " + v15 + ";" : index === 26 ? "  " + line : line,
  );
}

function hunk(lines, header, from, to, changed) {
  const body = [header];
  for (let line = from; line <= to; line += 1) {
    if (line === changed) body.push("-" + oldLines[line - 1], "+" + lines[line - 1]);
    else body.push(" " + oldLines[line - 1]);
  }
  return body;
}

function patch(newId, lines, hunkCount) {
  const hunks = [
    hunk(lines, "@@ -1,6 +1,6 @@", 1, 6, 3),
    hunk(lines, "@@ -12,7 +12,7 @@ const v11 = 11;", 12, 18, 15),
    hunk(lines, "@@ -24,7 +24,7 @@ const v23 = 23;", 24, 30, 27),
  ].slice(0, hunkCount);
  return [
    "diff --git a/calc.ts b/calc.ts",
    "index " + OLD_ID + ".." + newId + " 100644",
    "--- a/calc.ts",
    "+++ b/calc.ts",
    ...hunks.flat(),
    "",
  ].join("\\n");
}

// Full sources let the review expand the context between hunks.
function sourceReader(lines) {
  return async ({ side }) => (side === "old" ? oldLines : lines).join("\\n") + "\\n";
}

function basisState(cwd) {
  const path = join(cwd, "basis-state");
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "shown";
}

let watching = false;

export default function (hunk) {
  hunk.registerVcsAdapter({
    id: "demo",
    name: "Demo VCS",
    detect: (cwd) => ({ id: "demo", repoRoot: cwd }),
    operations: {
      "working-tree-diff": {
        async load(_input, ctx) {
          const base = { repoRoot: ctx.cwd, sourceLabel: ctx.cwd, title: "demo working copy" };
          const state = basisState(ctx.cwd);
          const shown = { ...base, readFileSource: sourceReader(newLines(150)) };
          if (state === "w") return { ...shown, patchText: patch(NEW_ID, newLines(150), 2) };
          if (state === "edit") {
            const edited = newLines(151);
            return { ...base, readFileSource: sourceReader(edited), patchText: patch(EDITED_ID, edited, 3) };
          }
          if (state !== "skip") return { ...shown, patchText: patch(NEW_ID, newLines(150), 3) };
          return {
            ...base,
            patchText: "",
            extraFiles: [
              { kind: "skipped", path: "calc.ts", reason: "whitespace-only", oldObjectId: OLD_ID, newObjectId: NEW_ID },
            ],
          };
        },
      },
    },
  });

  hunk.events.on("basis-fixture:changed", async (_payload, ctx) => {
    const result = await ctx.review.requestReload();
    if (!result.ok) ctx.notify(result.detail, "error");
  });

  hunk.on("startup", (_event, ctx) => {
    if (watching) return;
    watching = true;
    let current = "shown";
    setInterval(() => {
      const next = basisState(ctx.cwd);
      if (next === current) return;
      current = next;
      hunk.events.emit("basis-fixture:changed", {});
    }, 50);
  });
}
`;

/** Give PTY-backed startup and redraws enough headroom for slower CI machines. */
setDefaultTimeout(20_000);

afterEach(() => {
  harness.cleanup();
});

/** Launch the basis fixture's review and return a switch for its `basis-state` file. */
async function launchBasisReloadTestReview(rows: number) {
  const configHome = harness.createIsolatedConfigHome();
  const fixture = harness.createRepoExtensionFixture(BASIS_RELOAD_EXTENSION_SOURCE);
  const stateFile = join(fixture.dir, "basis-state");
  const session = await harness.launchHunk({
    args: [
      "--extension",
      join(fixture.dir, ".hunk", "extensions", "fixture.ts"),
      "diff",
      "--vcs",
      "demo",
      "--mode",
      "unified",
    ],
    cwd: fixture.dir,
    cols: 120,
    rows,
    env: { XDG_CONFIG_HOME: configHome },
  });

  /** Move the fixture to another state; the extension requests the reload. */
  const setBasisState = (state: "shown" | "w" | "skip" | "edit") => {
    if (state === "shown") rmSync(stateFile, { force: true });
    else writeFileSync(stateFile, state);
  };

  return { session, setBasisState };
}

describe("PTY notes", () => {
  test("agent notes can be revealed and hidden in the live diff UI", async () => {
    const fixture = harness.createAgentFilePair();
    const session = await harness.launchHunk({
      args: [
        "diff",
        "--files",
        fixture.before,
        fixture.after,
        "--mode",
        "split",
        "--agent-context",
        fixture.agentContext,
      ],
      cols: 140,
      rows: 20,
    });

    try {
      const initial = await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, {
        timeout: 15_000,
      });

      expect(initial).not.toContain("Adds bonus export.");

      const withNotes = await harness.pressAndWaitForText(session, "a", /Adds bonus export\./, {
        timeout: 5_000,
      });

      expect(withNotes).toContain("Highlights the follow-up addition for review.");
      expect(withNotes).not.toContain("STML ACTIVE");

      const withoutNotes = await harness.pressAndWaitForSnapshot(
        session,
        "a",
        (text) => !text.includes("Adds bonus export."),
        5_000,
      );

      expect(withoutNotes).not.toContain("Adds bonus export.");
    } finally {
      session.close();
    }
  });

  test("a note anchored to collapsed lines renders inside its owning hunk", async () => {
    const fixture = harness.createGapAnnotatedAgentFilePair();
    const session = await harness.launchHunk({
      args: [
        "diff",
        "--files",
        fixture.before,
        fixture.after,
        "--mode",
        "split",
        "--agent-context",
        fixture.agentContext,
      ],
      cols: 140,
      rows: 30,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
      const withNotes = await harness.pressAndWaitForText(session, "a", /GAP NOTE/, {
        timeout: 5_000,
      });

      // Lines 6-7 are collapsed away, so the note hangs from the hunk that owns the gap:
      // it lands just below that hunk's first row, not at the top of the file.
      const noteIndex = lineIndexOf(withNotes, "GAP NOTE");
      expect(noteIndex).toBeGreaterThan(lineIndexOf(withNotes, "line8 = 8;"));
      expect(noteIndex).toBeLessThan(lineIndexOf(withNotes, "line9 = 9;"));
    } finally {
      session.close();
    }
  });

  test("experimental launches render STML note bodies", async () => {
    const fixture = harness.createAgentFilePair();
    const session = await harness.launchHunk({
      args: [
        "diff",
        "--files",
        fixture.before,
        fixture.after,
        "--mode",
        "split",
        "--agent-context",
        fixture.agentContext,
        "--experimental",
      ],
      cols: 140,
      rows: 20,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
      const withMarkup = await harness.pressAndWaitForText(session, "a", /STML ACTIVE/, {
        timeout: 5_000,
      });

      expect(withMarkup).not.toContain("Highlights the follow-up addition for review.");
    } finally {
      session.close();
    }
  });

  test("opening a draft keeps the active line fixed unless the composer needs more room", async () => {
    const fixture = harness.createScrollableFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 120,
      rows: 26,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });

      await session.waitIdle({ timeout: 500 });
      await pressKeyRepeat(session, "down", 8);

      const beforePushedDraft = await session.text({ immediate: true });
      const firstActiveLine = "export const line09 = 9;";
      const followingLine = "export const line10 = 10;";
      const firstActiveRow = lineIndexOf(beforePushedDraft, firstActiveLine);
      const followingRowBefore = lineIndexOf(beforePushedDraft, followingLine);

      await harness.pressAndWaitForText(session, "c", /Draft note - before\.ts -> after\.ts L9/, {
        timeout: 5_000,
      });
      await sleep(100);
      const pushedDraft = await session.text({ immediate: true });

      expect(firstActiveRow).toBeGreaterThan(0);
      expect(lineIndexOf(pushedDraft, firstActiveLine)).toBe(firstActiveRow);
      expect(lineIndexOf(pushedDraft, "Draft note")).toBe(firstActiveRow + 1);
      expect(lineIndexOf(pushedDraft, followingLine)).toBeGreaterThan(followingRowBefore);
      expect(pushedDraft).toContain("Ctrl+S save");
      expect(pushedDraft).toContain("Esc cancel");

      await harness.pressAndWaitForSnapshot(
        session,
        "escape",
        (text) => !text.includes("Draft note"),
        5_000,
      );
      await pressKeyRepeat(session, "down", 8);

      const beforeBottomDraft = await session.text({ immediate: true });
      const bottomActiveLine = "export const line17 = 17;";
      const bottomActiveRow = lineIndexOf(beforeBottomDraft, bottomActiveLine);
      expect(bottomActiveRow).toBeGreaterThan(0);

      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await sleep(100);
      const bottomDraft = await session.text({ immediate: true });

      const revealedActiveRow = lineIndexOf(bottomDraft, bottomActiveLine);
      expect(revealedActiveRow).toBeGreaterThan(0);
      expect(revealedActiveRow).toBeLessThan(bottomActiveRow);
      expect(lineIndexOf(bottomDraft, "Draft note")).toBe(revealedActiveRow + 1);
      expect(bottomDraft).toContain("Write a note");
      expect(bottomDraft).toContain("Ctrl+S save");
      expect(bottomDraft).toContain("Esc cancel");
    } finally {
      session.close();
    }
  });

  for (const mode of ["unified", "split"] as const) {
    test(`a draft on the last line reveals its full composer in ${mode} mode`, async () => {
      const fixture = harness.createScrollableFilePair();
      writeFileSync(fixture.before, "");
      writeFileSync(
        fixture.after,
        Array.from({ length: 64 }, (_, index) => `added line ${index + 1}\n`).join(""),
      );
      const session = await harness.launchHunk({
        args: ["diff", "--files", fixture.before, fixture.after, "--mode", mode],
        cols: 100,
        rows: 30,
      });

      try {
        await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
        await session.waitIdle({ timeout: 500 });
        await pressKeyRepeat(session, "j", 63);
        const beforeDraft = await session.text({ immediate: true });
        const targetRow = lineIndexOf(beforeDraft, "added line 64");
        expect(targetRow).toBeGreaterThan(0);

        const draft = await harness.pressAndWaitForText(session, "c", /Esc cancel/, {
          timeout: 5_000,
        });
        const revealedTargetRow = lineIndexOf(draft, "added line 64");
        expect(revealedTargetRow).toBeGreaterThan(0);
        expect(revealedTargetRow).toBeLessThan(targetRow);
        expect(lineIndexOf(draft, "Draft note")).toBe(revealedTargetRow + 1);
        expect(draft).toContain("Write a note");
        // At the end of the stream, the footer takes the old bottom row: no extra scrolling.
        expect(lineIndexOf(draft, "Ctrl+S save")).toBe(targetRow);
      } finally {
        session.close();
      }
    });
  }

  test("cursor-line-off drafts still reveal their default target and full composer", async () => {
    const fixture = harness.createScrollableFilePair();
    const session = await harness.launchHunk({
      args: [
        "diff",
        "--files",
        fixture.before,
        fixture.after,
        "--mode",
        "unified",
        "--cursor-line",
        "off",
      ],
      cols: 120,
      rows: 12,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
      // Paging is a render, not a keypress: snapshotting before it settles reads
      // the pre-scroll frame. The same page-down assertion in cursor-line.test.ts
      // brackets the key with the same waits.
      await session.waitIdle({ timeout: 300 });
      await session.press("space");
      await session.waitIdle({ timeout: 400 });
      const paged = await session.text({ immediate: true });
      expect(paged).not.toContain("export const line01 = 1;");

      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await sleep(100);
      const draft = await session.text({ immediate: true });

      expect(draft).toContain("Draft note - before.ts -> after.ts R1");
      expect(draft).toContain("Esc cancel");
    } finally {
      session.close();
    }
  });

  test("user notes can be drafted and saved inline in a real PTY", async () => {
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 20,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, {
        timeout: 15_000,
      });

      const freshDraft = await harness.pressAndWaitForText(session, "c", /Draft note/, {
        timeout: 5_000,
      });
      // The "c" that opened the note must not be inserted into the editor. A fresh, empty draft
      // shows its placeholder; if the opening keystroke leaked in, the editor would hold "c" and
      // the placeholder would be gone.
      expect(freshDraft).toContain("Write a note");
      const composerBorder = freshDraft
        .split("\n")
        .find((line) => line.includes("Ctrl+S save") && line.includes("Esc cancel"));
      expect(composerBorder?.trimStart().startsWith("╰")).toBe(true);
      expect(composerBorder?.trimEnd().endsWith("╯")).toBe(true);

      await session.type("Please cover this edge case.");

      const draftBeforeNewline = await session.waitForText(/Please cover this edge case\./, {
        timeout: 5_000,
      });
      const saveRowBeforeNewline = draftBeforeNewline
        .split("\n")
        .findIndex((line) => line.includes("Ctrl+S save") && line.includes("Esc cancel"));
      expect(saveRowBeforeNewline).toBeGreaterThanOrEqual(0);

      await session.type("\x0a");
      await harness.waitForSnapshot(
        session,
        (text) => {
          const saveRowAfterNewline = text
            .split("\n")
            .findIndex((line) => line.includes("Ctrl+S save") && line.includes("Esc cancel"));
          return (
            text.includes("Please cover this edge case.") &&
            saveRowAfterNewline > saveRowBeforeNewline
          );
        },
        5_000,
      );

      await session.type("Second line.");
      const savedNote = await harness.pressAndWaitForText(session, ["ctrl", "s"], /Your note/, {
        timeout: 5_000,
      });
      expect(savedNote).toContain("Please cover this edge case.");
      expect(savedNote).toContain("Second line.");
    } finally {
      session.close();
    }
  });

  for (const binding of ["ctrl+enter", false] as const) {
    test(`save-note binding ${binding} owns only its resolved chord in a real PTY`, async () => {
      const fixture = harness.createLongWrapFilePair();
      const configHome = harness.createIsolatedConfigHome();
      mkdirSync(join(configHome, "hunk"), { recursive: true });
      writeFileSync(
        join(configHome, "hunk", "config.toml"),
        `[keybindings]\n"hunk.review.saveNote" = ${JSON.stringify(binding)}\n`,
      );
      const session = await harness.launchHunk({
        args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
        cols: 120,
        rows: 20,
        env: { XDG_CONFIG_HOME: configHome },
      });

      try {
        await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
        const draft = await harness.pressAndWaitForText(session, "c", /Draft note/);
        expect(draft).not.toContain("Ctrl+S save");
        expect(draft).toContain(binding ? "Ctrl+Enter save" : "save Esc cancel");
        await session.type("Keep the remapped draft.");
        await session.waitForText(/Keep the remapped draft\./);

        // Legacy C0 and CSI-u must both stop saving after remapping or unbinding.
        await session.type("\x13\x1b[115;5u");
        await sleep(150);
        const unsaved = await session.text({ immediate: true });
        expect(unsaved).toContain("Draft note");
        expect(unsaved).not.toContain("Your note");

        let saved: string;
        if (binding) {
          await session.type("\x1b[13;5u");
          saved = await session.waitForText(/Your note/);
        } else {
          saved = await harness.clickAndWaitForText(session, /save Esc cancel/, /Your note/);
        }
        expect(saved).toContain("Keep the remapped draft.");
        expect(saved).not.toContain("Draft note");

        // The same binding applies before the newly opened editor mounts.
        session.writeRaw("cMounting draft.\x13\x1b[115;5u");
        const mounting = await session.waitForText(/Mounting draft\./);
        expect(mounting).toContain("Draft note");
        if (binding) {
          await session.type("\x1b[13;5u");
        } else {
          await session.click(/save Esc cancel/);
        }
        const settled = await harness.waitForSnapshot(
          session,
          (text) => text.includes("Mounting draft.") && !text.includes("Draft note"),
        );
        expect(settled).toContain("Mounting draft.");
      } finally {
        session.close();
      }
    });
  }

  test("saved notes remain active and keyboard-navigable after live resizes without hover", async () => {
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 100,
      rows: 30,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });

      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await session.type("First keyboard note.");
      await harness.pressAndWaitForSnapshot(
        session,
        ["ctrl", "s"],
        (text) =>
          !text.includes("Draft note") &&
          text.includes("Your note") &&
          text.includes("First keyboard note."),
      );

      // The saved note stays selected, and `c` would stack the next note on its line. Step down
      // to the added row first so the two notes sit on different rows.
      await harness.pressAndWaitForSnapshot(
        session,
        "down",
        (text) => !text.includes("● Your note"),
        5_000,
      );
      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await session.type("Second keyboard note.");
      const savedActive = await harness.pressAndWaitForSnapshot(
        session,
        ["ctrl", "s"],
        (text) =>
          lineIndexOf(text, "Second keyboard note.") - lineIndexOf(text, "● Your note") === 2,
        5_000,
      );
      expect(savedActive).toContain("R reply");
      expect(savedActive).toContain("E edit");
      expect(savedActive).toContain("D delete");

      const noteBorderEnd = savedActive
        .split("\n")
        .find((line) => line.includes("● Your note"))!.length;
      for (const cols of [80, 120, 100]) {
        session.resize({ cols, rows: 30 });
        await harness.waitForSnapshot(session, (text) => {
          const border = text.split("\n").find((line) => line.includes("● Your note"));
          return border?.length === noteBorderEnd + cols - 100;
        });
      }

      await session.press("k");
      const firstActive = await harness.pressAndWaitForSnapshot(
        session,
        "k",
        (text) => {
          const markerRow = lineIndexOf(text, "● Your note");
          const firstBodyRow = lineIndexOf(text, "First keyboard note.");
          return markerRow >= 0 && firstBodyRow - markerRow === 2;
        },
        5_000,
      );
      expect(firstActive).toContain("R reply");
      expect(firstActive).toContain("E edit");
      expect(firstActive).toContain("D delete");

      await session.press("down");
      const secondActive = await harness.pressAndWaitForSnapshot(
        session,
        "down",
        (text) => {
          const markerRow = lineIndexOf(text, "● Your note");
          const secondBodyRow = lineIndexOf(text, "Second keyboard note.");
          return markerRow >= 0 && secondBodyRow - markerRow === 2;
        },
        5_000,
      );
      expect(secondActive).toContain("Second keyboard note.");

      await session.press("k");
      await harness.pressAndWaitForSnapshot(
        session,
        "k",
        (text) => {
          const markerRow = lineIndexOf(text, "● Your note");
          const firstBodyRow = lineIndexOf(text, "First keyboard note.");
          return markerRow >= 0 && firstBodyRow - markerRow === 2;
        },
        5_000,
      );
      await session.press("j");
      await session.press("j");
      await session.type("D");
      const deleted = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Second keyboard note."),
        5_000,
      );
      expect(deleted).toContain("First keyboard note.");
    } finally {
      session.close();
    }
  });

  test("next and previous note work when the current-line marker is off", async () => {
    // Note stepping ships unbound (`n` / `N` belong to content search); bind it
    // the documented way, which takes the chords back from search.
    const configHome = harness.createIsolatedConfigHome();
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    writeFileSync(
      join(configHome, "hunk", "config.toml"),
      '[keybindings]\n"hunk.review.nextNote" = "n"\n"hunk.review.previousNote" = "N"\n',
    );
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: [
        "diff",
        "--files",
        fixture.before,
        fixture.after,
        "--mode",
        "unified",
        "--cursor-line",
        "off",
      ],
      cols: 100,
      rows: 30,
      env: { XDG_CONFIG_HOME: configHome },
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
      for (const body of ["First note-only stop.", "Second note-only stop."]) {
        await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
        await session.type(body);
        await harness.pressAndWaitForSnapshot(
          session,
          ["ctrl", "s"],
          (text) =>
            !text.includes("Draft note") && text.includes("Your note") && text.includes(body),
        );
      }

      await session.type("N");
      await harness.waitForSnapshot(
        session,
        (text) =>
          lineIndexOf(text, "First note-only stop.") - lineIndexOf(text, "● Your note") === 2,
        5_000,
      );
      await harness.pressAndWaitForSnapshot(
        session,
        "n",
        (text) =>
          lineIndexOf(text, "Second note-only stop.") - lineIndexOf(text, "● Your note") === 2,
        5_000,
      );
      await session.type("N");
      await harness.waitForSnapshot(
        session,
        (text) =>
          lineIndexOf(text, "First note-only stop.") - lineIndexOf(text, "● Your note") === 2,
        5_000,
      );
    } finally {
      session.close();
    }
  });

  // Intent: a note kept on a file whose content change a reload reverted (leaving a mode-only
  // change) still draws beneath the file's message row and stays a note stop, while hunk
  // navigation passes over the file that has no hunk to land on.
  test("a note on a file left with only a mode change stays drawn and navigable", async () => {
    const configHome = harness.createIsolatedConfigHome();
    mkdirSync(join(configHome, "hunk"), { recursive: true });
    writeFileSync(
      join(configHome, "hunk", "config.toml"),
      '[keybindings]\n"hunk.review.nextNote" = "n"\n"hunk.review.previousNote" = "N"\n',
    );
    const textLines = (name: string, value: number) =>
      Array.from(
        { length: 30 },
        (_unused, index) => `export const ${name}${index} = ${value};\n`,
      ).join("");
    const fixture = harness.createGitRepoFixture([
      { path: "alpha.ts", before: textLines("alpha", 1), after: textLines("alpha", 2) },
      { path: "mode.sh", before: "echo before\n", after: "echo after\n" },
      { path: "zeta.ts", before: textLines("zeta", 1), after: textLines("zeta", 2) },
    ]);
    const modeFile = join(fixture.dir, "mode.sh");
    chmodSync(modeFile, 0o755);
    const message = "No textual hunks to render for this file.";
    const body = "Why is this executable now?";
    const session = await harness.launchHunk({
      args: ["diff", "--watch", "--mode", "unified"],
      cwd: fixture.dir,
      cols: 120,
      rows: 16,
      env: { XDG_CONFIG_HOME: configHome },
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
      await session.waitForText(/\+61\s+-61/, { timeout: 15_000 });
      await harness.pressAndWaitForText(session, ".", /echo after/, { timeout: 5_000 });
      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await session.type(body);
      await harness.pressAndWaitForSnapshot(
        session,
        ["ctrl", "s"],
        (text) => !text.includes("Draft note") && text.includes(body),
      );

      writeFileSync(modeFile, "echo before\n");
      const modeOnly = await harness.waitForSnapshot(
        session,
        (text) => text.includes(message) && text.includes(body),
        10_000,
      );
      expect(lineIndexOf(modeOnly, body)).toBeGreaterThan(lineIndexOf(modeOnly, message));

      await harness.pressAndWaitForSnapshot(
        session,
        "[",
        (text) => text.includes("alpha0 = 1") && !text.includes(message),
        5_000,
      );
      await harness.pressAndWaitForSnapshot(
        session,
        "]",
        (text) => text.includes("zeta0 = 1") && !text.includes(message),
        5_000,
      );
      await session.type("N");
      const revealed = await harness.waitForSnapshot(
        session,
        (text) => text.includes(message) && text.includes(body),
        5_000,
      );
      expect(lineIndexOf(revealed, body)).toBeGreaterThan(lineIndexOf(revealed, message));

      // The note is active but takes no composer, so E explains why instead of doing nothing.
      await harness.pressAndWaitForText(session, ["shift", "e"], /has no diff hunks/, {
        timeout: 5_000,
      });
    } finally {
      session.close();
    }
  });

  test("a draft follows its note beneath a file left with no hunks and back", async () => {
    const { session, setBasisState } = await launchBasisReloadTestReview(30);
    const message = "Only whitespace changed.";

    try {
      await session.waitForText(/v15 = 150/, { timeout: 20_000 });
      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await session.type("Indented");

      setBasisState("skip");
      const skipped = await harness.waitForSnapshot(
        session,
        (text) =>
          text.includes(message) && text.includes("Draft note") && text.includes("Indented"),
        10_000,
      );
      expect(lineIndexOf(skipped, "Draft note")).toBeGreaterThan(lineIndexOf(skipped, message));
      expect(skipped).not.toContain("v15 = 150");

      // The composer beneath the placeholder still takes typing.
      await session.type(" here");
      await harness.waitForSnapshot(session, (text) => text.includes("Indented here"), 5_000);

      setBasisState("shown");
      const shown = await harness.waitForSnapshot(
        session,
        (text) =>
          !text.includes(message) && text.includes("Draft note") && text.includes("Indented here"),
        10_000,
      );
      expect(shown).toContain("v3 = 3");

      // The composer back on its hunk keeps the keyboard and the caret where typing left it.
      await session.type(" too");
      await harness.waitForSnapshot(session, (text) => text.includes("Indented here too"), 5_000);
      await harness.pressAndWaitForSnapshot(
        session,
        ["ctrl", "s"],
        (text) => !text.includes("Draft note") && text.includes("Indented here too"),
      );
    } finally {
      session.close();
    }
  });

  // Intent: whatever removes the open draft from review state, the keyboard goes back to the
  // review, as Escape would leave it, and the reviewer learns the typed text is gone.
  test("a real edit that discards an open draft returns the keyboard to the review", async () => {
    const { session, setBasisState } = await launchBasisReloadTestReview(30);

    try {
      await session.waitForText(/v15 = 150/, { timeout: 20_000 });
      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await session.type("Lost to the edit");

      setBasisState("edit");
      const edited = await harness.waitForSnapshot(
        session,
        (text) => text.includes("v15 = 151") && !text.includes("Draft note"),
        10_000,
      );
      expect(edited).toContain("Draft discarded");

      await harness.pressAndWaitForSnapshot(
        session,
        "?",
        (text) => text.includes("Keyboard help") || text.includes("Controls help"),
        5_000,
      );
    } finally {
      session.close();
    }
  });

  // Intent: a basis round trip reopens the gap the reviewer expanded, and the draft written on
  // one of its lines hangs from that line again rather than from the gap owner's edge.
  test("a gap expanded before a basis round trip reopens with its draft", async () => {
    const { session, setBasisState } = await launchBasisReloadTestReview(40);

    try {
      await session.waitForText(/v3 = 30/, { timeout: 20_000 });
      await session.press("]");
      await session.press("]");
      await session.waitIdle({ timeout: 300 });
      // Hunk 3 has no gap below it, so the nearest gap is lines 19-23, and the current line
      // moves onto its first line.
      await harness.pressAndWaitForText(session, "z", /v21 = 21/, { timeout: 5_000 });
      await session.waitIdle({ timeout: 500 });
      for (const _step of [1, 2, 3]) await session.press("j");
      await session.waitIdle({ timeout: 300 });
      await harness.pressAndWaitForText(session, "c", /Draft note - calc\.ts R22/, {
        timeout: 5_000,
      });
      await session.type("Gap draft");

      setBasisState("w");
      await harness.waitForSnapshot(
        session,
        (text) => !text.includes("v21 = 21") && text.includes("Gap draft"),
        10_000,
      );

      setBasisState("shown");
      const shown = await harness.waitForSnapshot(
        session,
        (text) => text.includes("v21 = 21") && text.includes("Gap draft"),
        10_000,
      );
      expect(lineIndexOf(shown, "Draft note - calc.ts R22")).toBe(
        lineIndexOf(shown, "v22 = 22") + 1,
      );
    } finally {
      session.close();
    }
  });

  // Intent: a basis round trip returns the selection to the hunk it left, even through a state
  // with no hunks, unless the reviewer chose another hunk in between. A new draft opens on the
  // selected hunk's first line, which names the selection.
  test.each([
    ["returns to the hunk it left", ["w"], 24],
    ["returns through a state with no hunks", ["skip"], 24],
    ["stays where the reviewer moved in between", ["w", "["], 1],
  ] as const)("a basis round trip's selection %s", async (_case, between, draftLine) => {
    const { session, setBasisState } = await launchBasisReloadTestReview(14);

    try {
      await session.waitForText(/v3 = 30/, { timeout: 20_000 });
      await harness.pressAndWaitForText(session, "]", /v15 = 150/, { timeout: 5_000 });
      await harness.pressAndWaitForText(session, "]", /v27 = 27/, { timeout: 5_000 });

      for (const step of between) {
        if (step === "[") {
          await harness.pressAndWaitForText(session, "[", /v3 = 30/, { timeout: 5_000 });
          continue;
        }
        setBasisState(step);
        await harness.waitForSnapshot(
          session,
          (text) => !text.includes("v27 = 27") && !text.includes("+3"),
          10_000,
        );
      }

      setBasisState("shown");
      await session.waitForText(/\+3/, { timeout: 10_000 });
      await session.waitIdle({ timeout: 500 });
      await harness.pressAndWaitForText(
        session,
        "c",
        new RegExp(`Draft note - calc\\.ts R${draftLine} `),
        { timeout: 5_000 },
      );
    } finally {
      session.close();
    }
  });

  test("starting a note from a selected note card drafts on that note's line", async () => {
    const fixture = harness.createSpreadHunkFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 120,
      rows: 40,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });

      // Step the current line from the top of the hunk down to the added row R27.
      await session.waitIdle({ timeout: 500 });
      await pressKeyRepeat(session, "down", 13);
      await harness.pressAndWaitForText(session, "c", /Draft note - before\.ts -> after\.ts R27/, {
        timeout: 5_000,
      });
      await session.type("Saved on R27.");
      await harness.pressAndWaitForSnapshot(
        session,
        ["ctrl", "s"],
        (text) => !text.includes("Draft note") && text.includes("Saved on R27."),
        5_000,
      );

      // Move onto the saved note card, so it owns the selection instead of a code line.
      let selected = await session.text({ immediate: true });
      for (let step = 0; step < 5 && !selected.includes("● Your note"); step += 1) {
        await session.press("down");
        await session.waitIdle({ timeout: 50 });
        selected = await session.text({ immediate: true });
      }
      expect(selected).toContain("● Your note");

      const withDraft = await harness.pressAndWaitForText(session, "c", /Draft note/, {
        timeout: 5_000,
      });
      expect(withDraft).toMatch(/Draft note - before\.ts -> after\.ts R27/);
      expect(lineIndexOf(withDraft, "Draft note")).toBeGreaterThan(
        lineIndexOf(withDraft, "Saved on R27."),
      );
    } finally {
      session.close();
    }
  });

  test("saved notes can be edited and replied to through clickable threaded actions", async () => {
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 100,
      rows: 30,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });

      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await session.type("Root review note.");
      await session.waitForText(/Root review note\./, { timeout: 5_000 });
      const root = await harness.pressAndWaitForText(
        session,
        ["ctrl", "s"],
        /R reply E edit D delete/,
        { timeout: 5_000 },
      );
      expect(root).toMatch(/before\.ts -> after\.ts [LR]1/);

      const selectNoteByBody = async (body: string, assertHoverOnly = false) => {
        const snapshot = await session.waitForText(
          new RegExp(body.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
          {
            timeout: 5_000,
          },
        );
        const row = lineIndexOf(snapshot, body);
        const column = snapshot.split("\n")[row]!.indexOf(body) + 1;
        await moveMouse(session, 0, 0);
        await moveMouse(session, column, row - 2);
        const hovered = await session.waitForText(/reply.*edit/, { timeout: 5_000 });
        if (assertHoverOnly) {
          expect(hovered).not.toContain("● Your note");
        }
        await session.clickAt(column, row);
        return harness.waitForSnapshot(
          session,
          (text) => {
            const markerRow = lineIndexOf(text, "● Your note");
            return markerRow >= 0 && lineIndexOf(text, body) - markerRow === 2;
          },
          5_000,
        );
      };

      const hoveredRoot = await selectNoteByBody("Root review note.");
      const rootBottomBorder = hoveredRoot
        .split("\n")
        .find((line) => line.includes("R reply E edit D delete"));
      expect(rootBottomBorder?.trimStart().startsWith("╰")).toBe(true);
      expect(rootBottomBorder?.trimEnd().endsWith("╯")).toBe(true);

      const rootRowBeforeEdit = lineIndexOf(hoveredRoot, "Root review note.");
      const editing = await harness.clickAndWaitForText(session, /edit/, /Edit note/, {
        timeout: 5_000,
      });
      expect(editing).toContain("Root review note.");
      expect(lineIndexOf(editing, "Root review note.")).toBe(rootRowBeforeEdit);
      await session.type("Updated. ");
      await session.waitForText(/Updated\. Root review note\./, { timeout: 5_000 });
      await moveMouse(session, 0, 0);
      await session.type("\x13");
      const edited = await session.waitForText(/Updated\. Root review note\./, { timeout: 5_000 });
      expect((edited.match(/Your note/g) ?? []).length).toBe(1);
      await session.press("j");

      const rootBeforeReply = await selectNoteByBody("Updated. Root review note.", true);
      const rootRowBeforeReply = lineIndexOf(rootBeforeReply, "Updated. Root review note.");
      await session.type("R");
      const replying = await session.waitForText(/╰─╭─ Reply -/, { timeout: 5_000 });
      expect(lineIndexOf(replying, "Updated. Root review note.")).toBe(rootRowBeforeReply);
      await session.type("First reply.");
      await session.waitForText(/First reply\./, { timeout: 5_000 });
      await session.type("\x13");
      const firstReply = await session.waitForText(/First reply\./, { timeout: 5_000 });
      expect(firstReply).toMatch(/╰─╭─ ● Your note/);

      await harness.pressAndWaitForSnapshot(
        session,
        "k",
        (text) => {
          const markerRow = lineIndexOf(text, "● Your note");
          return (
            markerRow >= 0 && lineIndexOf(text, "Updated. Root review note.") - markerRow === 2
          );
        },
        5_000,
      );
      await harness.pressAndWaitForSnapshot(
        session,
        "j",
        (text) => {
          const markerRow = lineIndexOf(text, "● Your note");
          return markerRow >= 0 && lineIndexOf(text, "First reply.") - markerRow === 2;
        },
        5_000,
      );
      await selectNoteByBody("First reply.");
      await harness.clickAndWaitForText(session, /R reply/, /╰─╭─ Reply -/, { timeout: 5_000 });
      await session.type("Nested reply.");
      await session.waitForText(/Nested reply\./, { timeout: 5_000 });
      await session.type("\x13");

      const nested = await session.waitForText(/Nested reply\./, { timeout: 5_000 });
      expect(nested).toMatch(/╰─╭─ ● Your note/);

      await selectNoteByBody("Updated. Root review note.");
      const siblingDraft = await harness.clickAndWaitForText(session, /R reply/, /╰─╭─ Reply -/, {
        timeout: 5_000,
      });
      expect(siblingDraft).toMatch(/├─╭─ Your note/);
      expect(siblingDraft).toMatch(/│ ╰─╭─ Your note/);
      await session.click(/Esc cancel/);
      await harness.waitForSnapshot(session, (text) => !text.includes("╭─ Reply -"), 5_000);

      await session.press("j");
      await harness.pressAndWaitForText(session, ["shift", "e"], /╭─ Edit note -/, {
        timeout: 5_000,
      });
      await session.click(/Esc cancel/);
      await harness.waitForSnapshot(session, (text) => !text.includes("╭─ Edit note -"), 5_000);
      await session.press("j");
      const keyboardReply = await harness.pressAndWaitForText(
        session,
        ["shift", "r"],
        /╭─ Reply -/,
        {
          timeout: 5_000,
        },
      );

      const threadedTitles = keyboardReply
        .split("\n")
        .filter((line) => line.includes("╭─ Your note"));
      expect(threadedTitles.length).toBeGreaterThanOrEqual(2);
      expect(threadedTitles[1]!.indexOf("╭")).toBeGreaterThan(threadedTitles[0]!.indexOf("╭"));

      await session.click(/Esc cancel/);
      await harness.waitForSnapshot(session, (text) => !text.includes("╭─ Reply -"), 5_000);
      await session.press("j");
      await session.press("j");
      await session.press("j");
      await selectNoteByBody("Nested reply.");
      await session.click(/delete/);
      const deletedLeaf = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Nested reply."),
        5_000,
      );
      expect(deletedLeaf).not.toContain("Nested reply.");
    } finally {
      session.close();
    }
  });

  test("mouse range across replacement sides opens and saves the exact multiline draft", async () => {
    const fixture = harness.createWideCharacterFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 110,
      rows: 22,
    });

    try {
      const initial = await session.waitForText(/export const plain = 'after';/, {
        timeout: 15_000,
      });
      const oldEndRow = lineIndexOf(initial, "export const plain = 'before';") - 1;
      const newStartRow = lineIndexOf(initial, "export const wide = '한국어';") - 1;
      expect(oldEndRow).toBeGreaterThan(0);
      expect(newStartRow).toBe(oldEndRow + 1);

      await dragMouse(session, 12, oldEndRow, 24, newStartRow);
      await session.waitForText(/c Comment\s+y Copy\s+Esc Clear/, { timeout: 5_000 });
      const draft = await harness.pressAndWaitForText(session, "c", /Draft note/, {
        timeout: 5_000,
      });
      expect(draft).toContain("L2 → R1");

      await session.type("Mixed replacement feedback.");
      const saved = await harness.pressAndWaitForText(session, ["ctrl", "s"], /Your note/, {
        timeout: 5_000,
      });
      expect(saved).toContain("L2 → R1");
      expect(saved).toContain("Mixed replacement feedback.");
    } finally {
      session.close();
    }
  });

  test("CJK draft notes wrap instead of scrolling out of view in a real PTY", async () => {
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 24,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, {
        timeout: 15_000,
      });

      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });

      // 48 characters, 86 cells: past the wrap point of any reasonable
      // composer width, and long enough that a code-unit row estimate would
      // keep the composer at one row.
      const body =
        "这个包主要是为了在普通的chatmodel外面包一层,把工具调用的编号统一转换后再返回给调用方使用";
      await session.type(body);

      const draft = await session.waitForText(/这个包主要是为了/, { timeout: 5_000 });
      expect(draft).toContain(body.slice(0, 10));
      expect(draft).toContain(body.slice(-6));

      const savedNote = await harness.pressAndWaitForText(session, ["ctrl", "s"], /Your note/, {
        timeout: 5_000,
      });
      expect(savedNote).toContain(body.slice(0, 10));
      expect(savedNote).toContain(body.slice(-6));
    } finally {
      session.close();
    }
  });

  test("rapid Ctrl+S presses save a draft note exactly once", async () => {
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 24,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });

      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await session.type("Save exactly one note.");
      await session.waitForText(/Save exactly one note\./, { timeout: 5_000 });

      // Send both Ctrl+S bytes in one PTY write so the second save request runs
      // before the draft-clearing state update commits.
      session.writeRaw("\x13\x13");
      await session.waitIdle();

      const saved = await session.waitForText(/Your note/, { timeout: 5_000 });
      expect(saved).toContain("Save exactly one note.");

      // A duplicated save renders numbered "Your note 1/2" cards; a single save must not.
      await sleep(250);
      const settled = await session.text({ immediate: true });
      expect(settled).not.toContain("Your note 1/");
      expect((settled.match(/Your note/g) ?? []).length).toBe(1);
    } finally {
      session.close();
    }
  });

  test("late textarea events after a fast save do not crash the review", async () => {
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 24,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });

      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await session.type("Fast sav");
      await session.waitForText(/Fast sav/, { timeout: 5_000 });

      // Keep the final edits and save in one PTY write so queued textarea events can
      // arrive after the semantic draft has already been consumed.
      session.writeRaw("e.\x13");
      await session.waitIdle();

      const saved = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Draft note") && text.includes("Your note"),
      );
      expect(saved).toContain("Fast save.");
      await sleep(250);
      expect(await session.text({ immediate: true })).not.toContain("Console (Focused)");
    } finally {
      session.close();
    }
  });

  test("add-note affordance appears only after mouse movement in a real PTY", async () => {
    const fixture = harness.createScrollableFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 12,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, {
        timeout: 15_000,
      });

      await moveMouse(session, 8, 5);
      await session.waitForText(/\[\+\]/, { timeout: 5_000 });

      await session.scrollDown(2);
      const afterWheel = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("[+]"),
        5_000,
      );
      expect(afterWheel).not.toContain("[+]");

      await sleep(250);
      const afterWheelIdle = await session.text({ immediate: true });
      expect(afterWheelIdle).not.toContain("[+]");

      await moveMouse(session, 9, 5);
      await session.waitForText(/\[\+\]/, { timeout: 5_000 });

      const afterKeyboard = await harness.pressAndWaitForSnapshot(
        session,
        "down",
        (text) => !text.includes("[+]"),
        5_000,
      );
      expect(afterKeyboard).not.toContain("[+]");

      await sleep(250);
      const afterKeyboardIdle = await session.text({ immediate: true });
      expect(afterKeyboardIdle).not.toContain("[+]");
    } finally {
      session.close();
    }
  });

  test("a single Escape cancels a freshly opened empty draft note", async () => {
    const fixture = harness.createMultiHunkFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 20,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, {
        timeout: 15_000,
      });

      // Open an empty draft via the keyboard and immediately cancel it. The very first Escape must
      // close it — a regression once required two presses because the focus area had not yet
      // settled to the note when the first Escape arrived.
      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });

      const cancelled = await harness.pressAndWaitForSnapshot(
        session,
        "escape",
        (text) => !text.includes("Draft note"),
        5_000,
      );

      expect(cancelled).not.toContain("Draft note");
    } finally {
      session.close();
    }
  });

  test("clicked add-note drafts can cancel and save with keyboard shortcuts", async () => {
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 20,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, {
        timeout: 15_000,
      });

      await revealAddNoteAffordance(session, 8, [4, 5]);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await session.type("Cancel this shortcut draft.");
      await session.type("\x1b");
      const cancelled = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Draft note") && !text.includes("Cancel this shortcut draft."),
        5_000,
      );

      expect(cancelled).not.toContain("Your note");

      await revealAddNoteAffordance(session, 8, [4, 5]);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await session.type("Save this shortcut draft.");
      const saved = await harness.pressAndWaitForText(session, ["ctrl", "s"], /Your note/, {
        timeout: 5_000,
      });

      expect(saved).toContain("Save this shortcut draft.");
    } finally {
      session.close();
    }
  });

  test("clicking unified-mode add-note affordances can save draft notes", async () => {
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 100,
      rows: 20,
    });

    try {
      const initial = await session.waitForText(/this is a very long/, {
        timeout: 15_000,
      });
      const targetRow = lineIndexOf(initial, "this is a very long");
      expect(targetRow).toBeGreaterThan(0);

      await revealAddNoteNear(session, targetRow);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await session.type("Save this unified draft.");
      const saved = await harness.pressAndWaitForText(session, ["ctrl", "s"], /Your note/, {
        timeout: 5_000,
      });

      expect(saved).toContain("Save this unified draft.");
    } finally {
      session.close();
    }
  });

  test("clicking deletion-only add-note affordances can save draft notes", async () => {
    const fixture = harness.createDeletionOnlyFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 16,
    });

    try {
      const initial = await session.waitForText(/removeMe/, {
        timeout: 15_000,
      });
      const targetRow = lineIndexOf(initial, "removeMe");
      expect(targetRow).toBeGreaterThan(0);

      await revealAddNoteNear(session, targetRow);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await session.type("Save this deletion draft.");
      const saved = await harness.pressAndWaitForText(session, ["ctrl", "s"], /Your note/, {
        timeout: 5_000,
      });

      expect(saved).toContain("Save this deletion draft.");
    } finally {
      session.close();
    }
  });

  test("clicking context-row add-note affordances can save draft notes", async () => {
    const fixture = harness.createDeletionOnlyFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 16,
    });

    try {
      const initial = await session.waitForText(/keep = true/, {
        timeout: 15_000,
      });
      const targetRow = lineIndexOf(initial, "keep = true");
      expect(targetRow).toBeGreaterThan(0);

      // Put the keyboard cursor on the deletion, then click the separate context row. Opening the
      // clicked draft must preserve the clicked row rather than the old keyboard-cursor anchor.
      await session.press("down");
      const beforeDraft = await session.text({ immediate: true });
      const clickedRowBefore = lineIndexOf(beforeDraft, "keep = true");
      await revealAddNoteOnRow(session, clickedRowBefore);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await sleep(100);
      const withDraft = await session.text({ immediate: true });
      expect(lineIndexOf(withDraft, "keep = true")).toBe(clickedRowBefore);
      expect(lineIndexOf(withDraft, "Draft note")).toBeGreaterThan(clickedRowBefore);

      await session.type("Save this context draft.");
      const saved = await harness.pressAndWaitForText(session, ["ctrl", "s"], /Your note/, {
        timeout: 5_000,
      });

      expect(saved).toContain("Save this context draft.");
    } finally {
      session.close();
    }
  });

  test("draft note focus blocks app shortcuts until cancelled", async () => {
    const fixture = harness.createMultiHunkFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 104,
      rows: 12,
    });

    try {
      const initial = await session.waitForText(/line1 = 100/, {
        timeout: 15_000,
      });
      expect(initial).not.toContain("line60 = 6000");

      await harness.pressAndWaitForText(session, "c", /Draft note/, { timeout: 5_000 });
      await session.type("Keep focus here");
      const whileFocused = await harness.pressAndWaitForSnapshot(
        session,
        "]",
        (text) => text.includes("Keep focus here]") && !text.includes("line60 = 6000"),
        5_000,
      );
      expect(whileFocused).toContain("Draft note");

      // Cancel from the focused editor so the tight viewport can keep the target line fixed even
      // when the form's action row is intentionally below the visible bounds.
      await harness.pressAndWaitForSnapshot(
        session,
        "escape",
        (text) => !text.includes("Draft note"),
        5_000,
      );
      const afterCancel = await harness.pressAndWaitForSnapshot(
        session,
        "]",
        (text) => text.includes("line60 = 6000"),
        5_000,
      );

      expect(afterCancel).not.toContain("Keep focus here]");
    } finally {
      session.close();
    }
  });

  test("draft note focus blocks pager shortcuts until cancelled", async () => {
    const fixture = harness.createPagerPatchFixture();
    const session = await harness.launchHunk({
      args: ["patch", fixture.patchFile, "--pager"],
      cols: 120,
      rows: 20,
    });

    try {
      const initial = await session.waitForText(/before_01/, { timeout: 15_000 });
      const targetRow = lineIndexOf(initial, "before_01");
      const sidebarRow = /\bM scroll\.ts\s+\+40 -40/;

      expect(targetRow).toBeGreaterThan(0);
      expect(initial).not.toMatch(sidebarRow);

      await revealAddNoteNear(session, targetRow);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await session.type("sidebar-trigger text");
      const whileFocused = await harness.waitForSnapshot(
        session,
        (text) => text.includes("Draft note") && text.includes("sidebar-trigger text"),
        5_000,
      );

      expect(whileFocused).not.toMatch(sidebarRow);

      await session.click(/Esc cancel/);
      await harness.waitForSnapshot(session, (text) => !text.includes("Draft note"), 5_000);
      const afterCancel = await harness.pressAndWaitForSnapshot(
        session,
        "s",
        (text) => sidebarRow.test(text),
        5_000,
      );

      expect(afterCancel).toMatch(sidebarRow);
    } finally {
      session.close();
    }
  });

  test("multiple add-note drafts can be saved on one hunk", async () => {
    const fixture = harness.createDeletionOnlyFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 20,
    });

    try {
      const initial = await session.waitForText(/keep = true/, {
        timeout: 15_000,
      });
      const contextRow = lineIndexOf(initial, "keep = true");
      expect(contextRow).toBeGreaterThan(0);

      await revealAddNoteOnRow(session, contextRow);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await session.type("First note on the context row.");
      await session.press(["ctrl", "s"]);
      const firstSaved = await session.waitForText(/First note on the context row\./, {
        timeout: 5_000,
      });
      const deletionRow = lineIndexOf(firstSaved, "removeMe");
      expect(deletionRow).toBeGreaterThan(0);

      await revealAddNoteNear(session, deletionRow);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await session.type("Second note on the deletion row.");
      await session.press(["ctrl", "s"]);
      const secondSaved = await session.waitForText(/Second note on the deletion row\./, {
        timeout: 5_000,
      });

      expect(secondSaved).toContain("First note on the context row.");
    } finally {
      session.close();
    }
  });

  test("keystrokes that arrive with the draft-opening key land in the note", async () => {
    const fixture = harness.createScrollableFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 120,
      rows: 26,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
      await harness.ensureKeyboardIsLive(session);
      await session.press("down");

      // One PTY write: the draft-opening key and the body arrive as a single
      // chunk, so the characters are routed before the editor can mount.
      session.writeRaw("cbeta");
      const snapshot = await session.waitForText("beta");

      expect(snapshot).toContain("Draft note");
      expect(snapshot).toContain("beta");
    } finally {
      session.close();
    }
  });

  test("input held for a mounting draft survives an immediate save", async () => {
    const fixture = harness.createScrollableFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 120,
      rows: 26,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
      await harness.ensureKeyboardIsLive(session);
      await session.press("down");

      session.writeRaw("cbeta\u0013");
      const snapshot = await harness.waitForSnapshot(
        session,
        (text) => text.includes("beta") && !text.includes("Draft note"),
      );

      expect(snapshot).not.toContain("Draft note");
      expect(snapshot).toContain("beta");
    } finally {
      session.close();
    }
  });

  test("a command key in the same chunk as the draft key keeps the note focused", async () => {
    const fixture = harness.createScrollableFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 120,
      rows: 26,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, { timeout: 15_000 });
      await harness.ensureKeyboardIsLive(session);
      await session.press("down");
      await session.waitIdle({ timeout: 500 });

      // 's' is a global command (toggle sidebar). In the same chunk as the draft
      // key it must not run, and it must not leave the draft open without the
      // keyboard: that state swallows every later keystroke and cannot be left
      // with Escape.
      session.writeRaw("cs");
      await session.waitForText("Draft note");
      session.writeRaw("check");
      await session.waitForText("scheck");
      const saved = await harness.pressAndWaitForSnapshot(
        session,
        ["ctrl", "s"],
        (text) => text.includes("scheck") && !text.includes("Draft note"),
      );
      expect(saved).not.toContain("Draft note");
      expect(saved).toContain("scheck");
    } finally {
      session.close();
    }
  });

  test("mouse-opened drafts retain typing from the same input chunk", async () => {
    const fixture = harness.createDeletionOnlyFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 120,
      rows: 26,
    });
    try {
      await session.waitForText("keep = true");
      await harness.ensureKeyboardIsLive(session);
      const initial = await session.text({ immediate: true });
      await revealAddNoteOnRow(session, lineIndexOf(initial, "keep = true"));
      const rows = session
        .getTerminalData()
        .lines.map((line) => line.spans.map((span) => span.text).join(""));
      const y = rows.findIndex((row) => row.includes("[+]"));
      expect(y).toBeGreaterThanOrEqual(0);
      const x = rows[y]!.indexOf("[+]") + 1;
      // Mouse down, mouse up, and typing share one write with no mount delay.
      session.writeRaw(`\u001b[<0;${x + 1};${y + 1}M\u001b[<0;${x + 1};${y + 1}msmouse`);
      const draft = await session.waitForText("smouse");
      expect(draft).toContain("Draft note");
      await harness.pressAndWaitForSnapshot(
        session,
        ["ctrl", "s"],
        (text) => text.includes("smouse") && !text.includes("Draft note"),
      );
    } finally {
      session.close();
    }
  });

  test("cancelling a mounting draft discards its buffered text", async () => {
    const fixture = harness.createScrollableFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "unified"],
      cols: 120,
      rows: 26,
    });
    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/);
      await harness.ensureKeyboardIsLive(session);
      await session.press("down");
      // CSI-u Escape avoids ambiguity with legacy Alt-prefixed typing.
      session.writeRaw("cdiscarded\u001b[27u");
      await session.waitIdle({ timeout: 500 });
      session.writeRaw("ckept\u0013");
      const saved = await harness.waitForSnapshot(
        session,
        (text) => text.includes("kept") && !text.includes("Draft note"),
      );
      expect(saved).not.toContain("discarded");
    } finally {
      session.close();
    }
  });

  test("clicking diff add-note affordances can cancel and save draft notes", async () => {
    const fixture = harness.createLongWrapFilePair();
    const session = await harness.launchHunk({
      args: ["diff", "--files", fixture.before, fixture.after, "--mode", "split"],
      cols: 120,
      rows: 20,
    });

    try {
      await session.waitForText(/View\s+Navigate\s+Agent\s+Help/, {
        timeout: 15_000,
      });

      await revealAddNoteAffordance(session, 8, [4, 5]);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await session.type("Cancel this draft.");
      await session.click(/Esc cancel/);
      const cancelled = await harness.waitForSnapshot(
        session,
        (text) => !text.includes("Draft note") && !text.includes("Cancel this draft."),
        5_000,
      );

      expect(cancelled).not.toContain("Your note");

      await revealAddNoteAffordance(session, 8, [4, 5]);
      await harness.clickAndWaitForText(session, /\[\+\]/, /Draft note/, { timeout: 5_000 });
      await session.type("Save this clicked draft.");
      const saved = await harness.clickAndWaitForText(session, /Ctrl\+S save/, /Your note/, {
        timeout: 5_000,
      });

      expect(saved).toContain("Save this clicked draft.");
    } finally {
      session.close();
    }
  });
});
