// Insert Blank Page: a page as large as the current one goes after it. Checks
// that the other pages, their annotations and bookmarks follow, that it is one
// undo step and that it survives a save.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlClient, ControlCommand } from "./control.ts";
import { assemblePdf, cmdId, runStandalone, tmpPath } from "./util.ts";
import { killAndWait, launchControlled, sendCommandSync } from "./win-automation.ts";
import { sleep } from "./winapi.ts";

type Rect = { x: number; y: number; dx: number; dy: number };

// page 2 draws its square and its annotation
const kSecondDrawn = [182, 330];
const kThirdDrawn = [150, 150];
const kSizes = [
  { dx: 600, dy: 800 },
  { dx: 400, dy: 500 },
  { dx: 612, dy: 792 },
];

function stream(content: string): string {
  return `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
}

// every page draws a square of its own size; bookmarks point to pages 2 and 3
function makePdf(): string {
  const page = (i: number, extra = "") =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${kSizes[i]!.dx} ${kSizes[i]!.dy}] /Contents ${6 + i} 0 R ${extra}>>`;
  return assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R /Outlines 10 0 R >>",
    "<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >>",
    page(0),
    page(1, "/Annots [9 0 R] "),
    page(2),
    stream("10 10 50 50 re f"),
    stream("10 10 100 100 re f"),
    stream("10 10 150 150 re f"),
    "<< /Type /Annot /Subtype /Square /P 4 0 R /Rect [72 220 192 340] /C [1 0 0] /BS << /W 2 >> >>",
    "<< /Type /Outlines /First 11 0 R /Last 12 0 R /Count 2 >>",
    "<< /Title (Second) /Parent 10 0 R /Next 12 0 R /Dest [4 0 R /Fit] >>",
    "<< /Title (Third) /Parent 10 0 R /Prev 11 0 R /Dest [5 0 R /Fit] >>",
  ]);
}

function fail(what: string): never {
  throw new Error(`blank-page: ${what}`);
}

async function pageBoxes(client: ControlClient, pageNo: number): Promise<{ ok: boolean; media: Rect; content: Rect }> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await client.request(ControlCommand.TestPageBoxes, [pageNo]);
    const raw = String(res[1] ?? "");
    const rect = (name: string): Rect => {
      const m = new RegExp(`${name}=([-\\d.]+),([-\\d.]+),([-\\d.]+),([-\\d.]+)`).exec(raw);
      return m ? { x: +m[1]!, y: +m[2]!, dx: +m[3]!, dy: +m[4]! } : { x: 0, y: 0, dx: 0, dy: 0 };
    };
    if (res[0] !== 2) {
      return { ok: res[0] === 0, media: rect("engineMedia"), content: rect("engineContent") };
    }
    if (Date.now() > deadline) {
      fail(`TestPageBoxes: ${raw}`);
    }
    await sleep(50);
  }
}

// the pages are these, in order, and there are no more
async function wantPages(client: ControlClient, step: string, sizes: { dx: number; dy: number }[]): Promise<void> {
  for (let i = 0; i < sizes.length; i++) {
    const got = (await pageBoxes(client, i + 1)).media;
    const want = sizes[i]!;
    if (Math.abs(got.dx - want.dx) > 0.1 || Math.abs(got.dy - want.dy) > 0.1) {
      fail(`${step}: page ${i + 1} is ${got.dx}x${got.dy}, want ${want.dx}x${want.dy}`);
    }
  }
  if ((await pageBoxes(client, sizes.length + 1)).ok) {
    fail(`${step}: more than ${sizes.length} pages`);
  }
}

// the size of what a page draws
async function wantDrawn(client: ControlClient, step: string, pageNo: number, size: number[]): Promise<void> {
  const got = (await pageBoxes(client, pageNo)).content;
  const [dx, dy] = [size[0]!, size[1]!];
  if (Math.abs(got.dx - dx) > 2 || Math.abs(got.dy - dy) > 2) {
    fail(`${step}: page ${pageNo} draws ${got.dx}x${got.dy}, want ${dx}x${dy}`);
  }
}

async function wantAnnotPage(client: ControlClient, step: string, pageNo: number): Promise<void> {
  const raw = String((await client.request(ControlCommand.TestMarkupAnnots, []))[1] ?? "");
  const m = /type=Square page=(\d+)/.exec(raw);
  if (!m || +m[1]! !== pageNo) {
    fail(`${step}: the annotation should be on page ${pageNo}\n${raw}`);
  }
}

// where the bookmarks lead
async function wantBookmarks(client: ControlClient, step: string, pages: number[]): Promise<void> {
  for (let i = 0; i < pages.length; i++) {
    const raw = String((await client.request(ControlCommand.TestTocNavigate, [i + 1]))[1] ?? "");
    if (!raw.startsWith(`OK dest=${i + 1} expect=${pages[i]} `)) {
      fail(`${step}: bookmark ${i + 1} should lead to page ${pages[i]}: ${raw}`);
    }
    await client.waitForRenderIdle();
  }
}

async function currentPage(client: ControlClient): Promise<number> {
  const raw = String((await client.request(ControlCommand.TestScrollState, []))[1] ?? "");
  return +(/page=(\d+)/.exec(raw)?.[1] ?? 0);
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
    "UiLanguage = en\nRestoreSession = false\nShowStartPage = false\nCheckForUpdates = false\nShowToc = true\n",
  );
  const app = await launchControlled(["-appdata", appdata, "-view", "single page", "-zoom", "fit page", pdf]);
  await app.client.waitForRenderIdle();
  await app.client.setNotificationsEnabled(false);
  return app;
}

export async function testit(): Promise<void> {
  const dir = tmpPath("blank-page");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const pdf = join(dir, "pages.pdf");
  writeFileSync(pdf, makePdf(), "latin1");

  const [a, b, c] = [kSizes[0]!, kSizes[1]!, kSizes[2]!];
  const afterFirst = [a, a, b, c];
  {
    const { proc, client, frame } = await open(dir, pdf);
    try {
      await run(client, frame, "CmdToggleEditPDF");
      await wantPages(client, "as opened", kSizes);
      await wantBookmarks(client, "as opened", [2, 3]);
      await run(client, frame, "CmdGoToFirstPage");

      await run(client, frame, "CmdInsertBlankPage");
      await wantPages(client, "inserted", afterFirst);
      if ((await currentPage(client)) !== 2) {
        fail("the new page should be shown");
      }
      await wantDrawn(client, "inserted", 3, kSecondDrawn);
      await wantDrawn(client, "inserted", 4, kThirdDrawn);
      await wantAnnotPage(client, "inserted", 3);
      await wantBookmarks(client, "inserted", [3, 4]);

      await run(client, frame, "CmdUndo");
      await wantPages(client, "undo", kSizes);
      await wantDrawn(client, "undo", 2, kSecondDrawn);
      await wantAnnotPage(client, "undo", 2);
      await wantBookmarks(client, "undo", [2, 3]);
      await run(client, frame, "CmdRedo");
      await wantPages(client, "redo", afterFirst);
      await wantAnnotPage(client, "redo", 3);
      await wantBookmarks(client, "redo", [3, 4]);

      // after the last page, then undone while it is shown
      await run(client, frame, "CmdGoToLastPage");
      await run(client, frame, "CmdInsertBlankPage");
      await wantPages(client, "after the last", [...afterFirst, c]);
      await run(client, frame, "CmdUndo");
      await wantPages(client, "last page undone", afterFirst);
      if ((await currentPage(client)) !== 4) {
        fail("undoing the shown page should show the one before it");
      }
      await run(client, frame, "CmdGoToPrevPage");

      // two in a row, with an annotation's page moving twice
      await run(client, frame, "CmdGoToFirstPage");
      await run(client, frame, "CmdInsertBlankPage");
      await wantAnnotPage(client, "second insert", 4);
      await run(client, frame, "CmdUndo");
      await run(client, frame, "CmdSaveAnnotations");
      await wantPages(client, "saved", afterFirst);
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }

  {
    const { proc, client, frame } = await open(dir, pdf);
    try {
      await run(client, frame, "CmdToggleEditPDF");
      await wantPages(client, "reopened", afterFirst);
      await wantDrawn(client, "reopened", 3, kSecondDrawn);
      await wantAnnotPage(client, "reopened", 3);
      await wantBookmarks(client, "reopened", [3, 4]);
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }
}

if (import.meta.main) {
  await runStandalone(testit);
}
