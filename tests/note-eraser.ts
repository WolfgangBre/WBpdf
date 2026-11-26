// Ink eraser: removes the whole strokes it is dragged over, one drag being one
// undo step. Covers fast drags, switching between pen and eraser, the ways a
// drag can be cut short, and an ink annotation made of several strokes.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlClient, ControlCommand } from "./control.ts";
import { assemblePdf, cmdId, pollUntil, runStandalone, tmpPath } from "./util.ts";
import {
  clientToScreen,
  getClientRect,
  packCoords,
  postMessage,
  sendMessage,
  setCursorPos,
  sleep,
  MK_LBUTTON,
  VK_ESCAPE,
  WM_KEYDOWN,
  WM_LBUTTONDOWN,
  WM_LBUTTONUP,
  WM_MOUSEMOVE,
} from "./winapi.ts";
import { findCanvas, killAndWait, launchControlled, sendCommandSync } from "./win-automation.ts";

type Point = { x: number; y: number };

type State = {
  raw: string;
  eraser: boolean;
  erasing: boolean;
  annotations: number;
  // number of strokes of each ink annotation
  strokes: number[];
  canUndo: boolean;
  canRedo: boolean;
};

function fail(what: string, s?: State): never {
  throw new Error(`note-eraser: ${what}${s ? `\n${s.raw}` : ""}`);
}

async function state(client: ControlClient): Promise<State> {
  const res = await client.request(ControlCommand.TestMarkupAnnots, []);
  const raw = String(res[1] ?? "");
  const eraser = /eraserPlacement active=(\d) erasing=(\d)/.exec(raw);
  const count = /annotations=(\d+)/.exec(raw);
  const undo = /undo canUndo=(\d) canRedo=(\d)/.exec(raw);
  if (res[0] !== 0 || !eraser || !count || !undo) {
    fail(`could not read the state\n${raw}`);
  }
  return {
    raw,
    eraser: eraser[1] === "1",
    erasing: eraser[2] === "1",
    annotations: +count[1]!,
    strokes: [...raw.matchAll(/^ink strokes=(\d+)/gm)].map((m) => +m[1]!),
    canUndo: undo[1] === "1",
    canRedo: undo[2] === "1",
  };
}

function want(s: State, step: string, annotations: number): void {
  if (s.annotations !== annotations) {
    fail(`${step}: ${s.annotations} annotations, want ${annotations}`, s);
  }
}

function mouse(canvas: number, msg: number, p: Point, buttons: number): void {
  const s = clientToScreen(canvas, p.x, p.y);
  setCursorPos(s.x, s.y);
  sendMessage(canvas, msg, buttons, packCoords(p.x, p.y));
}

async function press(canvas: number, p: Point): Promise<void> {
  mouse(canvas, WM_MOUSEMOVE, p, 0);
  mouse(canvas, WM_LBUTTONDOWN, p, MK_LBUTTON);
  // Let SetCapture's physical-cursor move settle before going on.
  await sleep(50);
}

async function drag(client: ControlClient, canvas: number, points: Point[]): Promise<void> {
  await press(canvas, points[0]!);
  for (const p of points.slice(1)) {
    mouse(canvas, WM_MOUSEMOVE, p, MK_LBUTTON);
  }
  mouse(canvas, WM_LBUTTONUP, points[points.length - 1]!, 0);
  await client.waitForRenderIdle();
}

async function open(dir: string, pdf: string) {
  const appdata = join(dir, "appdata");
  mkdirSync(appdata, { recursive: true });
  writeFileSync(
    join(appdata, "SumatraPDF-settings.txt"),
    "UiLanguage = en\nRestoreSession = false\nShowStartPage = false\nCheckForUpdates = false\n",
  );
  const app = await launchControlled(["-appdata", appdata, "-view", "single page", "-zoom", "fit page", pdf]);
  await app.client.waitForRenderIdle();
  await app.client.setNotificationsEnabled(false);
  const canvas = findCanvas(app.frame);
  const rc = getClientRect(canvas);
  const center = { x: Math.floor(rc.right / 2), y: Math.floor(rc.bottom / 2) };
  return { ...app, canvas, center };
}

async function command(client: ControlClient, frame: number, name: string): Promise<State> {
  sendCommandSync(frame, cmdId(name));
  await client.waitForRenderIdle();
  return state(client);
}

// the shortcuts, as the toolbar tooltips show them
async function checkShortcuts(client: ControlClient, frame: number): Promise<void> {
  await command(client, frame, "CmdToggleEditPDF");
  const raw = String((await client.request(ControlCommand.TestToolbarButtons, []))[1] ?? "");
  for (const [name, key] of [
    ["CmdNotePen", "H"],
    ["CmdInkEraser", "J"],
  ] as const) {
    const re = new RegExp(`cmd=${cmdId(name)} hidden=0 .*tip=.*\\(Ctrl \\+ ${key}\\)`);
    if (!re.test(raw)) {
      fail(`${name} is not on the toolbar with Ctrl + ${key}\n${raw}`);
    }
  }
}

async function testStrokes(dir: string): Promise<void> {
  const pdf = join(dir, "blank.pdf");
  writeFileSync(
    pdf,
    assemblePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
    ]),
    "latin1",
  );
  const { proc, client, frame, canvas, center } = await open(dir, pdf);
  try {
    // three level strokes, one above the other
    await command(client, frame, "CmdNotePen");
    const ys = [-70, 0, 70].map((dy) => center.y + dy);
    for (const y of ys) {
      await drag(client, canvas, [
        { x: center.x - 60, y },
        { x: center.x - 20, y },
        { x: center.x + 20, y },
        { x: center.x + 60, y },
      ]);
    }
    want(await state(client), "drawing", 3);

    let s = await command(client, frame, "CmdInkEraser");
    if (!s.eraser) {
      fail("the eraser is not on", s);
    }

    // one move from above the first to below the last
    const top = { x: center.x, y: ys[0]! - 40 };
    const bottom = { x: center.x, y: ys[2]! + 40 };
    await drag(client, canvas, [top, bottom]);
    s = await state(client);
    want(s, "a fast drag across the strokes", 0);
    if (!s.eraser || s.erasing) {
      fail("after a drag the eraser should be on and idle", s);
    }

    s = await command(client, frame, "CmdUndo");
    want(s, "one undo for one drag", 3);
    if (!s.eraser) {
      fail("undo put the eraser away", s);
    }
    want(await command(client, frame, "CmdRedo"), "redo", 0);
    want(await command(client, frame, "CmdUndo"), "undo again", 3);

    // a drag over nothing adds no step: redo is still there
    await drag(client, canvas, [
      { x: center.x + 150, y: center.y - 100 },
      { x: center.x + 150, y: center.y + 100 },
    ]);
    s = await state(client);
    want(s, "a drag over nothing", 3);
    if (!s.canRedo) {
      fail("a drag over nothing became an undo step", s);
    }

    await drag(client, canvas, [
      { x: center.x, y: ys[1]! - 25 },
      { x: center.x, y: ys[1]! + 25 },
    ]);
    want(await state(client), "a drag across one stroke", 2);

    // back to the pen and again to the eraser
    s = await command(client, frame, "CmdNotePen");
    if (s.eraser) {
      fail("the pen did not replace the eraser", s);
    }
    await drag(client, canvas, [
      { x: center.x - 60, y: ys[1]! },
      { x: center.x + 60, y: ys[1]! },
    ]);
    want(await state(client), "drawing after erasing", 3);
    await command(client, frame, "CmdInkEraser");

    // Esc in the middle of a drag
    await press(canvas, top);
    mouse(canvas, WM_MOUSEMOVE, { x: center.x, y: ys[0]! }, MK_LBUTTON);
    postMessage(frame, WM_KEYDOWN, VK_ESCAPE, 0);
    s = await pollUntil(
      () => state(client),
      (st) => !st.eraser,
      { error: "note-eraser: Esc did not put the eraser away" },
    );
    want(s, "Esc mid-drag keeps what was erased", 2);
    if (!s.canUndo) {
      fail("Esc mid-drag left undo unavailable", s);
    }
    want(await command(client, frame, "CmdUndo"), "undo after Esc", 3);

    // a command in the middle of a drag
    await command(client, frame, "CmdInkEraser");
    await press(canvas, top);
    mouse(canvas, WM_MOUSEMOVE, { x: center.x, y: ys[0]! }, MK_LBUTTON);
    s = await command(client, frame, "CmdUndo");
    want(s, "undo mid-drag takes the drag back", 3);
    if (s.erasing) {
      fail("the drag went on after a command", s);
    }
    mouse(canvas, WM_LBUTTONUP, top, 0);
    await drag(client, canvas, [top, bottom]);
    want(await state(client), "erasing after an interrupted drag", 0);
    want(await command(client, frame, "CmdUndo"), "undo of that drag", 3);

    // last: showing the toolbar re-lays out the page, moving the strokes
    await checkShortcuts(client, frame);
  } finally {
    client.close();
    await killAndWait(proc);
  }
}

// ink already in the file: only the stroke that is touched goes
async function testSavedInk(dir: string): Promise<void> {
  const pdf = join(dir, "ink.pdf");
  writeFileSync(
    pdf,
    assemblePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R] >>",
      // one stroke through the middle of the page, one near the bottom
      "<< /Type /Annot /Subtype /Ink /P 3 0 R /Rect [200 95 412 400] /C [1 0 0] /BS << /W 3 >>" +
        " /InkList [[206 396 406 396] [206 100 406 100]] >>",
    ]),
    "latin1",
  );
  const { proc, client, frame, canvas, center } = await open(dir, pdf);
  try {
    const before = await pollUntil(
      () => state(client),
      (st) => st.strokes.join() === "2",
      { error: "note-eraser: the ink annotation of the file did not load" },
    );
    want(before, "as opened", 1);
    await command(client, frame, "CmdInkEraser");
    await drag(client, canvas, [
      { x: center.x, y: center.y - 30 },
      { x: center.x, y: center.y + 30 },
    ]);
    let s = await state(client);
    if (s.strokes.join() !== "1") {
      fail(`want the other stroke left, have strokes '${s.strokes.join()}'`, s);
    }
    s = await command(client, frame, "CmdSaveAnnotations");
    if (s.strokes.join() !== "1") {
      fail("the erasure was not saved", s);
    }
  } finally {
    client.close();
    await killAndWait(proc);
  }
}

export async function testit(): Promise<void> {
  const dir = tmpPath("note-eraser");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  await testStrokes(dir);
  await testSavedInk(dir);
}

if (import.meta.main) {
  await runStandalone(testit);
}
