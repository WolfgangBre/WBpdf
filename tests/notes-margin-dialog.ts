// The notes margin dialog: dragging its dots adds room on any side, up to half
// the page's width sideways and 35 mm above and below. Checks the limits, one
// undo step, cancel, shrinking and removing, a rotated view and the ruled paper.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlClient, ControlCommand } from "./control.ts";
import { answerMargins, Dot, dragDot, Margins, openMargins } from "./margin-dialog.ts";
import { assemblePdf, cmdId, runStandalone, tmpPath } from "./util.ts";
import { killAndWait, launchControlled, sendCommandSync } from "./win-automation.ts";
import { captureWindowToPng, sleep } from "./winapi.ts";

type Rect = { x: number; y: number; dx: number; dy: number };

// 35 mm and the 7 mm between ruled lines, in points
const kEndMax = (35 * 72) / 25.4;
const kLineSpacing = 19.84;
const kPages = [
  { dx: 600, dy: 800 },
  { dx: 400, dy: 500 },
];
// further than any limit, in pixels
const kFar = 2000;

function makePdf(): string {
  return assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] >>",
  ]);
}

function fail(what: string): never {
  throw new Error(`notes-margin-dialog: ${what}`);
}

async function box(client: ControlClient, pageNo: number, name: "engineMedia" | "engineContent"): Promise<Rect> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await client.request(ControlCommand.TestPageBoxes, [pageNo]);
    const raw = String(res[1] ?? "");
    const m = new RegExp(`${name}=([-\\d.]+),([-\\d.]+),([-\\d.]+),([-\\d.]+)`).exec(raw);
    if (res[0] === 0 && m) {
      return { x: +m[1]!, y: +m[2]!, dx: +m[3]!, dy: +m[4]! };
    }
    if (res[0] !== 2 || Date.now() > deadline) {
      fail(`TestPageBoxes: ${raw}`);
    }
    await sleep(50);
  }
}

// each page's size is its own plus the given fraction of its width and points
async function wantSizes(client: ControlClient, step: string, sizes: { dx: number; dy: number }[]): Promise<void> {
  for (let i = 0; i < sizes.length; i++) {
    const got = await box(client, i + 1, "engineMedia");
    const want = sizes[i]!;
    if (Math.abs(got.dx - want.dx) > 0.2 || Math.abs(got.dy - want.dy) > 0.2) {
      fail(`${step}: page ${i + 1} is ${got.dx}x${got.dy}, want ${want.dx}x${want.dy}`);
    }
  }
}

const grown = (fraction: number, points: number) =>
  kPages.map((p) => ({ dx: p.dx * (1 + fraction), dy: p.dy + points }));

function wantMargins(got: Margins, want: Margins, step: string): void {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    fail(`${step}: the dialog shows ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }
}

async function canUndo(client: ControlClient): Promise<boolean> {
  const raw = String((await client.request(ControlCommand.TestMarkupAnnots, []))[1] ?? "");
  return /undo canUndo=1/.test(raw);
}

async function run(client: ControlClient, frame: number, name: string): Promise<void> {
  sendCommandSync(frame, cmdId(name));
  await client.waitForRenderIdle();
}

export async function testit(): Promise<void> {
  const dir = tmpPath("notes-margin-dialog");
  rmSync(dir, { recursive: true, force: true });
  const appdata = join(dir, "appdata");
  mkdirSync(appdata, { recursive: true });
  writeFileSync(
    join(appdata, "SumatraPDF-settings.txt"),
    "UiLanguage = en\nRestoreSession = false\nShowStartPage = false\nCheckForUpdates = false\n",
  );
  const pdf = join(dir, "margin.pdf");
  writeFileSync(pdf, makePdf(), "latin1");
  const args = ["-appdata", appdata, "-view", "continuous", "-zoom", "fit page", pdf];
  const { proc, client, frame } = await launchControlled(args);

  const none = { left: 0, top: 0, right: 0, bottom: 0 };
  try {
    await client.waitForRenderIdle();
    await client.setNotificationsEnabled(false);
    await run(client, frame, "CmdToggleEditPDF");

    let d = await openMargins(client, frame, "CmdAddNotesMargin");
    wantMargins(d.margins, none, "no margin yet");
    await dragDot(client, Dot.TopLeft, -kFar, -kFar);
    d = await dragDot(client, Dot.BottomRight, kFar, kFar);
    wantMargins(d.margins, { left: 50, top: 35, right: 50, bottom: 35 }, "limits");
    await sleep(300);
    captureWindowToPng(d.hwnd, join(dir, "dialog.png"));
    await answerMargins(client, "cancel");
    await wantSizes(client, "cancelled", kPages);
    if (await canUndo(client)) {
      fail("cancel must not change the document");
    }

    // half way to the limit on the right, all the way down
    d = await openMargins(client, frame, "CmdAddNotesMargin");
    const rightX = d.dots[Dot.Right]!.x;
    d = await dragDot(client, Dot.Right, kFar, 0);
    const reach = d.dots[Dot.Right]!.x - rightX;
    await dragDot(client, Dot.Right, -Math.round(reach / 2), 0);
    d = await dragDot(client, Dot.Bottom, 0, kFar);
    wantMargins(d.margins, { ...none, right: 25, bottom: 35 }, "right and bottom");
    await answerMargins(client, "apply");
    await wantSizes(client, "right and bottom", grown(0.25, kEndMax));

    // the margin it has can shrink and move to another side in one step
    d = await openMargins(client, frame, "CmdAddNotesMargin");
    wantMargins(d.margins, { ...none, right: 25, bottom: 35 }, "reopened");
    await dragDot(client, Dot.BottomRight, -kFar, -kFar);
    d = await dragDot(client, Dot.Left, -kFar, 0);
    wantMargins(d.margins, { ...none, left: 50 }, "left only");
    await answerMargins(client, "apply");
    await wantSizes(client, "left only", grown(0.5, 0));
    await run(client, frame, "CmdUndo");
    await wantSizes(client, "one undo", grown(0.25, kEndMax));

    // no margin left removes it
    await openMargins(client, frame, "CmdAddNotesMargin");
    await dragDot(client, Dot.BottomRight, -kFar, -kFar);
    await answerMargins(client, "apply");
    await wantSizes(client, "removed", kPages);

    await openMargins(client, frame, "CmdAddNotesMarginPage");
    await dragDot(client, Dot.Top, 0, -kFar);
    await answerMargins(client, "apply");
    await wantSizes(client, "current page only", [{ dx: 600, dy: 800 + kEndMax }, kPages[1]!]);
    await run(client, frame, "CmdUndo");

    // view rotated 90: the top of the screen is the left of the page
    await run(client, frame, "CmdRotateRight");
    await openMargins(client, frame, "CmdAddNotesMarginPage");
    await dragDot(client, Dot.Top, 0, -kFar);
    await answerMargins(client, "apply");
    await wantSizes(client, "rotated view", [{ dx: 600 + kEndMax, dy: 800 }, kPages[1]!]);
    await run(client, frame, "CmdUndo");
    await run(client, frame, "CmdRotateLeft");

    // ruled paper covers every side
    await openMargins(client, frame, "CmdAddNotesMargin");
    await dragDot(client, Dot.TopLeft, -kFar, -kFar);
    await dragDot(client, Dot.BottomRight, kFar, kFar);
    await answerMargins(client, "apply");
    await wantSizes(client, "all sides", grown(1, 2 * kEndMax));
    await run(client, frame, "CmdNotesMarginLines");
    const media = await box(client, 2, "engineMedia");
    const lines = await box(client, 2, "engineContent");
    const gapTop = lines.y - media.y;
    const gapBottom = media.y + media.dy - (lines.y + lines.dy);
    if (Math.abs(lines.dx - media.dx) > 2 || gapTop > kLineSpacing + 2 || gapBottom > kLineSpacing + 2) {
      fail(`lines cover ${JSON.stringify(lines)} of ${JSON.stringify(media)}`);
    }
    await sleep(500);
    captureWindowToPng(frame, join(dir, "ruled.png"));
  } finally {
    client.close();
    await killAndWait(proc);
  }
}

if (import.meta.main) {
  await runStandalone(testit);
}
