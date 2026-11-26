// Definitions: the reader marks a term and the area that defines it, and every
// mention of the term then shows that area. Checks words (any font and case,
// plural, across lines) and symbols (same glyphs and layout only), undo, saving,
// the popup, the dictionary window and removal.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlClient, ControlCommand } from "./control.ts";
import { addRightMargin } from "./margin-dialog.ts";
import { assemblePdf, cmdId, runStandalone, tmpPath } from "./util.ts";
import { killAndWait, launchControlled, sendCommandSync } from "./win-automation.ts";
import { captureWindowToPng, moveWindow, postMessage, sleep, waitForTopWindow } from "./winapi.ts";

const kPageHeight = 800;
const kWindowClass = "SumatraPDFGlossary";
const WM_CLOSE = 0x0010;

// a line of text with its baseline at (x, y) in page coordinates
function text(x: number, y: number, font: string, size: number, s: string): string {
  return `BT /${font} ${size} Tf ${x} ${kPageHeight - y} Td (${s}) Tj ET\n`;
}

// d(x) with an italic d, as TeX sets it
function symbol(x: number, y: number): string {
  return `BT /Italic 20 Tf ${x} ${kPageHeight - y} Td (d) Tj /Roman 20 Tf (\\(x\\)) Tj ET\n`;
}

function stream(content: string): string {
  return `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
}

function makePdf(): string {
  const font = (name: string) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} >>`;
  const first =
    text(100, 100, "Oblique", 20, "metric space") +
    text(100, 140, "Sans", 12, "A metric is a distance.") +
    symbol(100, 200);
  const second =
    text(100, 100, "Sans", 14, "Metric spaces are nice.") +
    text(100, 150, "Sans", 14, "A metrical one.") +
    symbol(200, 200) +
    text(100, 250, "Roman", 20, "d\\(x\\)") +
    text(100, 300, "Sans", 14, "the metric") +
    text(100, 316, "Sans", 14, "space ends");
  const fonts = "/Font << /Sans 7 0 R /Oblique 8 0 R /Italic 9 0 R /Roman 10 0 R >>";
  const page = (contents: number) =>
    `<< /Type /Page /Parent 2 0 R /Contents ${contents} 0 R /Resources << ${fonts} >> >>`;
  return assemblePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 600 ${kPageHeight}] >>`,
    page(5),
    page(6),
    stream(first),
    stream(second),
    font("Helvetica"),
    font("Helvetica-Oblique"),
    font("Times-Italic"),
    font("Times-Roman"),
  ]);
}

function fail(what: string): never {
  throw new Error(`glossary: ${what}`);
}

async function glossary(client: ControlClient, action: string, args: number[]): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await client.request(ControlCommand.TestGlossary, [action, ...args]);
    const raw = String(res[1] ?? "").trim();
    if (res[0] === 0) {
      return raw;
    }
    if (res[0] !== 2 || Date.now() > deadline) {
      fail(`TestGlossary ${action}: ${raw}`);
    }
    await sleep(50);
  }
}

// the page of the definition shown at a point of a page, 0 for none
async function definitionAt(client: ControlClient, pageNo: number, x: number, y: number): Promise<number> {
  const raw = await glossary(client, "at", [pageNo, x, y]);
  const m = /def=(\d+)/.exec(raw);
  if (!m) {
    fail(`could not parse '${raw}'`);
  }
  return +m[1]!;
}

async function want(client: ControlClient, what: string, pageNo: number, x: number, y: number, def: number) {
  const got = await definitionAt(client, pageNo, x, y);
  if (got !== def) {
    fail(`${what}: definition on page ${got} at ${pageNo}:${x},${y}, want ${def}`);
  }
}

async function run(client: ControlClient, frame: number, name: string): Promise<void> {
  sendCommandSync(frame, cmdId(name));
  await client.waitForRenderIdle();
}

// marks term and definition, each an area [x, y, dx, dy] of page 1
async function define(client: ControlClient, frame: number, term: number[], def: number[]): Promise<void> {
  for (const area of [term, def]) {
    await glossary(client, "select", [1, ...area]);
    await run(client, frame, "CmdAddDefinition");
  }
}

const kWordTerm = [95, 80, 140, 28];
const kWordDef = [95, 128, 300, 18];
const kSymbolTerm = [95, 178, 60, 32];

async function wantMentions(client: ControlClient, step: string): Promise<void> {
  await want(client, `${step}: capital and plural`, 2, 115, 95, 1);
  await want(client, `${step}: second word of a plural`, 2, 165, 95, 1);
  await want(client, `${step}: longer word`, 2, 130, 145, 0);
  await want(client, `${step}: symbol`, 2, 205, 195, 1);
  await want(client, `${step}: symbol in other fonts`, 2, 105, 245, 0);
  await want(client, `${step}: phrase, first line`, 2, 140, 296, 1);
  await want(client, `${step}: phrase, second line`, 2, 115, 312, 1);
  await want(client, `${step}: the term itself`, 1, 115, 95, 1);
  await want(client, `${step}: no mention`, 2, 500, 500, 0);
}

// polls the dictionary window until its state matches
async function waitWindow(client: ControlClient, what: string, ok: (state: string) => boolean): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const state = await glossary(client, "window", [0, 0, 0]);
    if (ok(state)) {
      return state;
    }
    if (Date.now() > deadline) {
      fail(`dictionary window, ${what}: ${state}`);
    }
    await sleep(50);
  }
}

// all entries listed and what's visible rendered
function listed(n: number): (state: string) => boolean {
  return (state) => state.startsWith(`open=1 entries=${n} laidout=1 pending=0 `);
}

// the width the rows are laid out for
function listWidth(state: string): number {
  return +(/ dx=(\d+)/.exec(state)?.[1] ?? 0);
}

// the widest a definition is shown
function defWidth(state: string): number {
  return Math.max(...[...state.matchAll(/defdx=(\d+)/g)].map((m) => +m[1]!));
}

async function checkWindow(client: ControlClient, frame: number, pid: number, dir: string): Promise<void> {
  await waitWindow(client, "before opening", (s) => s === "open=0");
  await run(client, frame, "CmdShowDictionary");
  const hwnd = await waitForTopWindow(pid, kWindowClass);
  if (!hwnd) {
    fail("no dictionary window");
  }

  moveWindow(hwnd, 0, 0, 420, 500);
  const narrow = await waitWindow(client, "narrow", (s) => listed(2)(s) && listWidth(s) <= 420);
  if (!narrow.includes("term=1 def=1 ")) {
    fail(`wrong pages: ${narrow}`);
  }
  moveWindow(hwnd, 0, 0, 800, 600);
  await waitWindow(client, "wider", (s) => listed(2)(s) && defWidth(s) > defWidth(narrow));
  await sleep(300);
  captureWindowToPng(hwnd, join(dir, "window.png"));

  // it follows the document's definitions
  await glossary(client, "select", [2, 95, 80, 80, 28]);
  await run(client, frame, "CmdRemoveDefinition");
  await waitWindow(client, "one removed", listed(1));
  await run(client, frame, "CmdUndo");
  await waitWindow(client, "removal undone", listed(2));

  postMessage(hwnd, WM_CLOSE, 0, 0);
  await waitWindow(client, "closed", (s) => s === "open=0");
  await run(client, frame, "CmdShowDictionary");
  await waitWindow(client, "reopened", listed(2));
}

async function open(dir: string, ...pdfs: string[]) {
  const appdata = join(dir, "appdata");
  mkdirSync(appdata, { recursive: true });
  writeFileSync(
    join(appdata, "SumatraPDF-settings.txt"),
    "UiLanguage = en\nRestoreSession = false\nShowStartPage = false\nCheckForUpdates = false\n",
  );
  const app = await launchControlled(["-appdata", appdata, "-view", "continuous", "-zoom", "fit page", ...pdfs]);
  await app.client.waitForRenderIdle();
  await app.client.setNotificationsEnabled(false);
  return app;
}

export async function testit(): Promise<void> {
  const dir = tmpPath("glossary");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const pdf = join(dir, "glossary.pdf");
  writeFileSync(pdf, makePdf(), "latin1");

  {
    const { proc, client, frame } = await open(dir, pdf);
    try {
      await want(client, "as opened", 2, 115, 95, 0);
      await define(client, frame, kWordTerm, kWordDef);
      await want(client, "word added", 2, 115, 95, 1);
      // inside its own definition a mention stays quiet
      await want(client, "inside the definition", 1, 125, 136, 0);

      await run(client, frame, "CmdUndo");
      await want(client, "undo", 2, 115, 95, 0);
      await run(client, frame, "CmdRedo");
      await want(client, "redo", 2, 115, 95, 1);

      await define(client, frame, kSymbolTerm, kWordDef);
      await wantMentions(client, "added");
      await run(client, frame, "CmdSaveAnnotations");
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }

  {
    const { proc, client, frame } = await open(dir, pdf);
    try {
      await wantMentions(client, "reopened");

      // a notes margin moves the page's coordinates, not its text
      await addRightMargin(client, frame, "CmdAddNotesMargin");
      await want(client, "with a margin", 2, 115, 95, 1);
      await run(client, frame, "CmdUndo");

      await run(client, frame, "CmdGoToNextPage");
      await glossary(client, "show", [2, 115, 95]);
      const deadline = Date.now() + 5_000;
      for (;;) {
        const raw = String((await client.request(ControlCommand.TestRefHover, []))[1] ?? "");
        if (raw.includes("visible=1")) {
          break;
        }
        if (Date.now() > deadline) {
          fail(`no popup: ${raw}`);
        }
        await sleep(50);
      }

      await glossary(client, "select", [2, 95, 80, 80, 28]);
      await run(client, frame, "CmdRemoveDefinition");
      await want(client, "removed", 2, 115, 95, 0);
      await want(client, "the other definition stays", 2, 205, 195, 1);
      await run(client, frame, "CmdUndo");
      await want(client, "removal undone", 2, 115, 95, 1);

      await checkWindow(client, frame, proc.pid, dir);
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }

  // the window lists the definitions of the current tab
  {
    const other = join(dir, "other.pdf");
    writeFileSync(other, makePdf(), "latin1");
    const { proc, client, frame } = await open(dir, pdf, other);
    try {
      await run(client, frame, "CmdShowDictionary");
      // the last file's tab is current and has no definitions
      await waitWindow(client, "other file", listed(0));
      sendCommandSync(frame, cmdId("CmdPrevTab"));
      await waitWindow(client, "back to the file", listed(2));
      sendCommandSync(frame, cmdId("CmdNextTab"));
      await waitWindow(client, "other file again", listed(0));
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }
}

if (import.meta.main) {
  await runStandalone(testit);
}
