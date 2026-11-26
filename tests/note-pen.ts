// Notes pen: thin opaque strokes, one after another without leaving the pen.
// Each stroke is one undo step, undo keeps the pen on, a press beside the page
// is ignored, and strokes drawn in a notes margin are saved there.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControlClient, ControlCommand } from "./control.ts";
import { addRightMargin } from "./margin-dialog.ts";
import { cmdId, makeOnePagePdf, pollUntil, runStandalone, tmpPath } from "./util.ts";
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
import { clickAt, findCanvas, killAndWait, launchControlled, sendCommandSync } from "./win-automation.ts";

type Point = { x: number; y: number };

type State = {
  raw: string;
  active: boolean;
  command: number;
  annotations: number;
  // opacity and width of each ink annotation
  inks: string[];
  // left edge of each ink's points, in page coordinates
  inkLefts: number[];
  ghosts: number;
};

const kDefaultStyle = "opacity=255 width=2";

function fail(what: string, s?: State): never {
  throw new Error(`note-pen: ${what}${s ? `\n${s.raw}` : ""}`);
}

async function state(client: ControlClient): Promise<State> {
  const res = await client.request(ControlCommand.TestMarkupAnnots, []);
  const raw = String(res[1] ?? "");
  const pen = /inkPlacement active=(\d) .*? cmd=(\d+)/.exec(raw);
  const count = /annotations=(\d+)/.exec(raw);
  const ghosts = /inkGhosts n=(\d+)/.exec(raw);
  if (res[0] !== 0 || !pen || !count || !ghosts) {
    fail(`could not read the state\n${raw}`);
  }
  return {
    raw,
    active: pen[1] === "1",
    command: +pen[2]!,
    annotations: +count[1]!,
    inks: [...raw.matchAll(/^ink strokes=\d+ points=\d+ (opacity=\d+ width=\d+)/gm)].map((m) => m[1]!),
    inkLefts: [...raw.matchAll(/^inkRect=([-\d.]+),/gm)].map((m) => +m[1]!),
    ghosts: +ghosts[1]!,
  };
}

function wantPen(s: State, step: string, annotations: number): void {
  if (!s.active || s.command !== cmdId("CmdNotePen")) {
    fail(`${step}: the notes pen is not on`, s);
  }
  if (s.annotations !== annotations) {
    fail(`${step}: ${s.annotations} annotations, want ${annotations}`, s);
  }
}

async function drawStroke(client: ControlClient, canvas: number, from: Point): Promise<void> {
  const points = [0, 1, 2, 3].map((i) => ({ x: from.x + i * 14, y: from.y + (i % 2) * 22 }));
  const move = (p: Point, buttons: number) => {
    const s = clientToScreen(canvas, p.x, p.y);
    setCursorPos(s.x, s.y);
    sendMessage(canvas, WM_MOUSEMOVE, buttons, packCoords(p.x, p.y));
  };
  move(points[0]!, 0);
  sendMessage(canvas, WM_LBUTTONDOWN, MK_LBUTTON, packCoords(from.x, from.y));
  // Let SetCapture's physical-cursor move settle before submitting the path.
  await sleep(50);
  for (const p of points.slice(1)) {
    move(p, MK_LBUTTON);
  }
  const last = points[points.length - 1]!;
  sendMessage(canvas, WM_LBUTTONUP, 0, packCoords(last.x, last.y));
  await client.waitForRenderIdle();
}

async function undoButtonEnabled(client: ControlClient): Promise<boolean> {
  const raw = String((await client.request(ControlCommand.TestToolbarButtons, []))[1] ?? "");
  const re = new RegExp(`annotation-idx=\\d+ cmd=${cmdId("CmdUndo")} hidden=0 enabled=(\\d)`);
  return re.exec(raw)?.[1] === "1";
}

async function open(dir: string, pdf: string, annotationSettings: string = "") {
  const appdata = join(dir, "appdata");
  mkdirSync(appdata, { recursive: true });
  writeFileSync(
    join(appdata, "SumatraPDF-settings.txt"),
    "UiLanguage = en\nRestoreSession = false\nShowStartPage = false\nCheckForUpdates = false\n" +
      `Annotations [\n${annotationSettings}\n]\n`,
  );
  const app = await launchControlled(["-appdata", appdata, "-view", "single page", "-zoom", "fit page", pdf]);
  await app.client.waitForRenderIdle();
  await app.client.setNotificationsEnabled(false);
  sendCommandSync(app.frame, cmdId("CmdToggleEditPDF"));
  await app.client.waitForRenderIdle();
  const canvas = findCanvas(app.frame);
  const rc = getClientRect(canvas);
  const center = { x: Math.floor(rc.right / 2), y: Math.floor(rc.bottom / 2) };
  return { ...app, canvas, center, canvasDy: rc.bottom };
}

export async function testit(): Promise<void> {
  const dir = tmpPath("note-pen");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const pdf = join(dir, "pen.pdf");
  writeFileSync(pdf, makeOnePagePdf(), "latin1");

  {
    const { proc, client, frame, canvas, center, canvasDy } = await open(dir, pdf);
    try {
      // the margin goes on first: it ends any tool
      await addRightMargin(client, frame, "CmdAddNotesMargin");

      sendCommandSync(frame, cmdId("CmdNotePen"));
      wantPen(await state(client), "start", 0);

      await drawStroke(client, canvas, { x: center.x - 120, y: center.y - 60 });
      let s = await state(client);
      wantPen(s, "first stroke", 1);
      // right of the original 612pt wide page: in the margin
      const marginX = center.x + Math.floor(canvasDy * 0.3);
      await drawStroke(client, canvas, { x: marginX, y: center.y });
      s = await state(client);
      wantPen(s, "second stroke", 2);
      if (s.inks.join() !== [kDefaultStyle, kDefaultStyle].join()) {
        fail(`strokes are '${s.inks.join("; ")}', want '${kDefaultStyle}'`, s);
      }
      if (!s.inkLefts.some((x) => x > 612)) {
        fail("no stroke landed in the margin", s);
      }
      await pollUntil(
        () => state(client),
        (st) => st.ghosts === 0,
        { error: "note-pen: strokes stayed painted over the rendered page" },
      );

      await clickAt(canvas, 2, center.y, 0);
      wantPen(await state(client), "press beside the page", 2);

      if (!(await undoButtonEnabled(client))) {
        fail("the Undo button is disabled while the pen is on");
      }
      sendCommandSync(frame, cmdId("CmdUndo"));
      await client.waitForRenderIdle();
      wantPen(await state(client), "undo", 1);
      sendCommandSync(frame, cmdId("CmdRedo"));
      await client.waitForRenderIdle();
      wantPen(await state(client), "redo", 2);

      // saving reloads the document; drawing has to keep working after it
      sendCommandSync(frame, cmdId("CmdSaveAnnotations"));
      await client.waitForRenderIdle();
      s = await pollUntil(
        () => state(client),
        (st) => st.annotations === 2,
        { error: "note-pen: the strokes are gone after saving with the pen on" },
      );
      if (!s.active) {
        sendCommandSync(frame, cmdId("CmdNotePen"));
      }
      await drawStroke(client, canvas, { x: center.x - 120, y: center.y + 60 });
      wantPen(await state(client), "stroke after saving", 3);

      postMessage(frame, WM_KEYDOWN, VK_ESCAPE, 0);
      s = await pollUntil(
        () => state(client),
        (st) => !st.active,
        { error: "note-pen: Esc did not put the pen away" },
      );
      if (s.annotations !== 3) {
        fail("Esc dropped drawn strokes", s);
      }
      sendCommandSync(frame, cmdId("CmdSaveAnnotations"));
      await client.waitForRenderIdle();
    } finally {
      client.close();
      await killAndWait(proc);
    }
  }

  {
    const { proc, client, frame, canvas, center } = await open(dir, pdf, "\tNotePenWidth = 5");
    try {
      let s = await pollUntil(
        () => state(client),
        (st) => st.annotations === 3 && st.inks.length === 3,
        { error: "note-pen: the strokes were not saved" },
      );
      if (!s.inkLefts.some((x) => x > 612)) {
        fail("the stroke in the margin was not saved there", s);
      }

      sendCommandSync(frame, cmdId("CmdNotePen"));
      await drawStroke(client, canvas, { x: center.x, y: center.y + 120 });
      s = await state(client);
      wantPen(s, "wider pen", 4);
      if (!s.inks.includes("opacity=255 width=5")) {
        fail("NotePenWidth is not the width of new strokes", s);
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
