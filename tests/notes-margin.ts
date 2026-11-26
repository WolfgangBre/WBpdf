// Notes margin: pages grow to the right of the screen, in the PDF itself. Checks
// that it is one undo step, doesn't accumulate, survives a save, can be removed
// (restoring the boxes the page declared) and follows the view rotation.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlClient, ControlCommand } from "./control.ts";
import { addRightMargin } from "./margin-dialog.ts";
import { assemblePdf, cmdId, runStandalone, tmpPath } from "./util.ts";
import { killAndWait, launchControlled, sendCommandSync } from "./win-automation.ts";
import { sleep } from "./winapi.ts";

type Rect = { x: number; y: number; dx: number; dy: number };

const kPageCount = 4;
// the default margin is half the page's width
const kGrow = 1.5;

// page sizes as shown: plain, /Rotate 90, CropBox smaller than MediaBox, and
// MediaBox inherited from the page tree
const kSizes = [
  { dx: 600, dy: 800 },
  { dx: 800, dy: 600 },
  { dx: 500, dy: 700 },
  { dx: 612, dy: 792 },
];

function makePdf(): string {
  return assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 4 /Kids [3 0 R 4 0 R 5 0 R 6 0 R] /MediaBox [0 0 612 792] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [7 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Rotate 90 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 700 900] /CropBox [50 100 550 800] >>",
    "<< /Type /Page /Parent 2 0 R >>",
    "<< /Type /Annot /Subtype /Square /P 3 0 R /Rect [72 420 192 540] /C [1 0 0] /BS << /W 2 >> >>",
  ]);
}

function fail(what: string): never {
  throw new Error(`notes-margin: ${what}`);
}

async function pageBoxes(client: ControlClient, pageNo: number): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await client.request(ControlCommand.TestPageBoxes, [pageNo]);
    const raw = String(res[1] ?? "").trim();
    if (res[0] === 0) {
      return raw;
    }
    if (res[0] !== 2 || Date.now() > deadline) {
      fail(`TestPageBoxes: ${raw}`);
    }
    await sleep(50);
  }
}

function mediaOf(boxes: string): Rect {
  const m = /engineMedia=([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)/.exec(boxes);
  if (!m) {
    fail(`no engineMedia in '${boxes}'`);
  }
  return { x: +m[1]!, y: +m[2]!, dx: +m[3]!, dy: +m[4]! };
}

// what the pages declare and their sizes, without the measured content box
async function allBoxes(client: ControlClient): Promise<string[]> {
  const res: string[] = [];
  for (let pageNo = 1; pageNo <= kPageCount; pageNo++) {
    res.push((await pageBoxes(client, pageNo)).replace(/ engineContent=\S+/, ""));
  }
  return res;
}

async function wantSizes(client: ControlClient, step: string, grown: (pageNo: number) => boolean): Promise<void> {
  for (let pageNo = 1; pageNo <= kPageCount; pageNo++) {
    const got = mediaOf(await pageBoxes(client, pageNo));
    const want = kSizes[pageNo - 1]!;
    const wantDx = want.dx * (grown(pageNo) ? kGrow : 1);
    if (Math.abs(got.dx - wantDx) > 0.1 || Math.abs(got.dy - want.dy) > 0.1) {
      fail(`${step}: page ${pageNo} is ${got.dx}x${got.dy}, want ${wantDx}x${want.dy}`);
    }
  }
}

type State = { square: Rect; canUndo: boolean; modified: boolean };

async function state(client: ControlClient): Promise<State> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const res = await client.request(ControlCommand.TestMarkupAnnots, []);
    const raw = String(res[1] ?? "");
    const sq = /type=Square page=1 rect=([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)/.exec(raw);
    const undo = /undo canUndo=(\d) canRedo=\d modified=(\d)/.exec(raw);
    if (res[0] === 0 && sq && undo) {
      const square = { x: +sq[1]!, y: +sq[2]!, dx: +sq[3]!, dy: +sq[4]! };
      return { square, canUndo: undo[1] === "1", modified: undo[2] === "1" };
    }
    if (Date.now() > deadline) {
      fail(`could not read the annotations\n${raw}`);
    }
    await sleep(50);
  }
}

function wantSquare(s: State, step: string, x: number, y: number): void {
  if (Math.abs(s.square.x - x) > 1 || Math.abs(s.square.y - y) > 1) {
    fail(`${step}: the square is at ${s.square.x},${s.square.y}, want ${x},${y}`);
  }
}

// the Undo button of the Edit PDF toolbar
async function wantUndoButton(client: ControlClient, step: string, enabled: boolean): Promise<void> {
  const raw = String((await client.request(ControlCommand.TestToolbarButtons, []))[1] ?? "");
  const re = new RegExp(`annotation-idx=\\d+ cmd=${cmdId("CmdUndo")} hidden=0 enabled=(\\d)`);
  const m = re.exec(raw);
  if (!m || (m[1] === "1") !== enabled) {
    fail(`${step}: the Undo button should be ${enabled ? "enabled" : "disabled"}\n${raw}`);
  }
}

async function run(client: ControlClient, frame: number, name: string): Promise<void> {
  sendCommandSync(frame, cmdId(name));
  await client.waitForRenderIdle();
}

async function open(dir: string, pdf: string) {
  const appdata = join(dir, "appdata");
  mkdirSync(appdata, { recursive: true });
  writeFileSync(
    join(appdata, "SumatraPDF-settings.txt"),
    "UiLanguage = en\nRestoreSession = false\nShowStartPage = false\nCheckForUpdates = false\n",
  );
  const app = await launchControlled(["-appdata", appdata, "-view", "continuous", "-zoom", "fit page", pdf]);
  await app.client.waitForRenderIdle();
  await app.client.setNotificationsEnabled(false);
  return app;
}

export async function testit(): Promise<void> {
  const dir = tmpPath("notes-margin");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const pdf = join(dir, "margin.pdf");
  writeFileSync(pdf, makePdf(), "latin1");

  let original: string[] = [];
  {
    const { proc, client, frame } = await open(dir, pdf);
    try {
      await wantSizes(client, "as opened", () => false);
      original = await allBoxes(client);
      await run(client, frame, "CmdToggleEditPDF");
      await wantUndoButton(client, "as opened", false);
      const sq = (await state(client)).square;

      await addRightMargin(client, frame, "CmdAddNotesMargin");
      await wantSizes(client, "margin added", () => true);
      await wantUndoButton(client, "margin added", true);
      let s = await state(client);
      wantSquare(s, "margin on the right", sq.x, sq.y);
      if (!s.modified || !s.canUndo) {
        fail("adding a margin must be undoable and leave unsaved changes");
      }

      await addRightMargin(client, frame, "CmdAddNotesMargin");
      await wantSizes(client, "margin added twice", () => true);

      await run(client, frame, "CmdUndo");
      await wantSizes(client, "undo", () => false);
      s = await state(client);
      if (s.canUndo || s.modified) {
        fail("one undo must take back the margin of every page");
      }
      await run(client, frame, "CmdRedo");
      await wantSizes(client, "redo", () => true);

      await run(client, frame, "CmdSaveAnnotations");
      await wantSizes(client, "saved", () => true);
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }

  // reopened: the margin is in the file and can still be removed
  {
    const { proc, client, frame } = await open(dir, pdf);
    try {
      await wantSizes(client, "reopened", () => true);
      await run(client, frame, "CmdRemoveNotesMargin");
      await wantSizes(client, "removed", () => false);
      const restored = await allBoxes(client);
      for (let i = 0; i < kPageCount; i++) {
        if (restored[i] !== original[i]) {
          fail(`page boxes not restored:\n  was ${original[i]}\n  is  ${restored[i]}`);
        }
      }
      await run(client, frame, "CmdUndo");
      await wantSizes(client, "removal undone", () => true);
      await run(client, frame, "CmdRedo");
      await run(client, frame, "CmdSaveAnnotations");
      await wantSizes(client, "saved without margin", () => false);

      await addRightMargin(client, frame, "CmdAddNotesMarginPage");
      await wantSizes(client, "current page only", (pageNo) => pageNo === 1);
      await run(client, frame, "CmdUndo");

      // view rotated 90: the right of the screen is the top of the page, so the
      // content moves down in page coordinates
      const sq = (await state(client)).square;
      await run(client, frame, "CmdRotateRight");
      await addRightMargin(client, frame, "CmdAddNotesMarginPage");
      const media = mediaOf(await pageBoxes(client, 1));
      if (Math.abs(media.dx - 600) > 0.1 || Math.abs(media.dy - 800 * kGrow) > 0.1) {
        fail(`rotated view: page 1 is ${media.dx}x${media.dy}, want 600x${800 * kGrow}`);
      }
      wantSquare(await state(client), "margin on the top", sq.x, sq.y + 800 * (kGrow - 1));
      await run(client, frame, "CmdUndo");
      await wantSizes(client, "rotated margin undone", () => false);
      wantSquare(await state(client), "rotated margin undone", sq.x, sq.y);
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }
}

if (import.meta.main) {
  await runStandalone(testit);
}
