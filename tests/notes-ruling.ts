// Notes margin paper: ruled lines or a grid drawn in the margin, in the PDF
// itself. Checks that they stay in the margin, follow the view rotation, are one
// undo step, survive a save and go away with the margin.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlClient, ControlCommand } from "./control.ts";
import { addRightMargin } from "./margin-dialog.ts";
import { assemblePdf, cmdId, runStandalone, tmpPath } from "./util.ts";
import { killAndWait, launchControlled, sendCommandSync } from "./win-automation.ts";
import { sleep } from "./winapi.ts";

type Rect = { x: number; y: number; dx: number; dy: number };

// 7 mm and 5 mm in points
const kLineSpacing = 19.84;
const kGridSpacing = 14.17;
// the content box includes the width of the lines
const kTolerance = 2;

// page 1 leaves a q open and its coordinates scaled, page 2 is empty
function makePdf(): string {
  const content = "q 0.5 0 0 0.5 0 0 cm 100 100 200 200 re f";
  return assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 600 800] >>",
    "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>",
    "<< /Type /Page /Parent 2 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ]);
}

function fail(what: string): never {
  throw new Error(`notes-ruling: ${what}`);
}

// the box around what the page draws
async function contentBox(client: ControlClient, pageNo: number): Promise<Rect> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await client.request(ControlCommand.TestPageBoxes, [pageNo]);
    const raw = String(res[1] ?? "");
    const m = /engineContent=([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)/.exec(raw);
    if (res[0] === 0 && m) {
      return { x: +m[1]!, y: +m[2]!, dx: +m[3]!, dy: +m[4]! };
    }
    if (res[0] !== 2 || Date.now() > deadline) {
      fail(`TestPageBoxes: ${raw}`);
    }
    await sleep(50);
  }
}

const show = (r: Rect) => `${r.x},${r.y} ${r.dx}x${r.dy}`;

function wantBox(got: Rect, want: Rect, step: string): void {
  const off = [got.x - want.x, got.y - want.y, got.dx - want.dx, got.dy - want.dy];
  if (off.some((d) => Math.abs(d) > kTolerance)) {
    fail(`${step}: content is at ${show(got)}, want ${show(want)}`);
  }
}

async function canUndo(client: ControlClient): Promise<boolean> {
  const raw = String((await client.request(ControlCommand.TestMarkupAnnots, []))[1] ?? "");
  const m = /undo canUndo=(\d)/.exec(raw);
  if (!m) {
    fail(`could not read the undo state\n${raw}`);
  }
  return m[1] === "1";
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

// the 300 point wide margin of the 600 x 800 page 2
const kLines = { x: 600, y: kLineSpacing, dx: 300, dy: Math.floor(800 / kLineSpacing - 1) * kLineSpacing };
const kGrid = { x: 600, y: 0, dx: 300, dy: 800 };

export async function testit(): Promise<void> {
  const dir = tmpPath("notes-ruling");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const pdf = join(dir, "ruling.pdf");
  writeFileSync(pdf, makePdf(), "latin1");

  let original: Rect;
  {
    const { proc, client, frame } = await open(dir, pdf);
    try {
      original = await contentBox(client, 1);
      await run(client, frame, "CmdToggleEditPDF");
      await run(client, frame, "CmdNotesMarginLines");
      if (await canUndo(client)) {
        fail("paper without a margin must not change the document");
      }

      await addRightMargin(client, frame, "CmdAddNotesMargin");
      const blank = await contentBox(client, 2);

      await run(client, frame, "CmdNotesMarginLines");
      wantBox(await contentBox(client, 2), kLines, "lines");
      // the page's own content is where it was, the lines reach the new edge
      const first = await contentBox(client, 1);
      wantBox(first, { ...kLines, x: original.x, dx: 900 - original.x }, "lines after unbalanced content");

      await run(client, frame, "CmdUndo");
      wantBox(await contentBox(client, 2), blank, "undo");
      wantBox(await contentBox(client, 1), original, "undo, page 1");
      await run(client, frame, "CmdRedo");
      wantBox(await contentBox(client, 2), kLines, "redo");

      await run(client, frame, "CmdNotesMarginGrid");
      wantBox(await contentBox(client, 2), kGrid, "grid");

      await run(client, frame, "CmdNotesMarginBlank");
      wantBox(await contentBox(client, 2), blank, "blank");
      await run(client, frame, "CmdNotesMarginGrid");
      await run(client, frame, "CmdSaveAnnotations");
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }

  // reopened: the paper is in the file, can change and goes with the margin
  {
    const { proc, client, frame } = await open(dir, pdf);
    try {
      wantBox(await contentBox(client, 2), kGrid, "reopened");
      await run(client, frame, "CmdNotesMarginLines");
      wantBox(await contentBox(client, 2), kLines, "grid to lines");

      await run(client, frame, "CmdRemoveNotesMargin");
      wantBox(await contentBox(client, 1), original, "margin removed");
      await run(client, frame, "CmdUndo");
      wantBox(await contentBox(client, 2), kLines, "removal undone");

      // view rotated 90: lines across the screen run down the page
      await run(client, frame, "CmdRotateRight");
      await run(client, frame, "CmdNotesMarginLines");
      const dx = Math.floor(300 / kLineSpacing) * kLineSpacing;
      wantBox(await contentBox(client, 2), { x: 600 + kLineSpacing, y: 0, dx: dx - kLineSpacing, dy: 800 }, "rotated");

      // a second margin, on the top of page 1, gets the paper too
      await addRightMargin(client, frame, "CmdAddNotesMarginPage");
      const both = await contentBox(client, 1);
      if (both.x > kLineSpacing + kTolerance || both.y > kTolerance) {
        fail(`second margin: no lines on it, content is at ${show(both)}`);
      }
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }
}

if (import.meta.main) {
  await runStandalone(testit);
}
