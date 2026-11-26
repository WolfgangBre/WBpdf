// Drives the notes margin dialog: opens it, drags its dots and answers it.

import { ControlClient, ControlCommand } from "./control.ts";
import { cmdId } from "./util.ts";
import { sendCommand } from "./win-automation.ts";
import { postMessage, sleep } from "./winapi.ts";

const WM_MOUSEMOVE = 0x0200;
const WM_LBUTTONDOWN = 0x0201;
const WM_LBUTTONUP = 0x0202;
const MK_LBUTTON = 0x0001;

// the dots, clockwise from the top left corner
export enum Dot {
  TopLeft,
  Top,
  TopRight,
  Right,
  BottomRight,
  Bottom,
  BottomLeft,
  Left,
}

export type Point = { x: number; y: number };
// the margins shown: percent for left and right, mm for top and bottom
export type Margins = { left: number; top: number; right: number; bottom: number };
export type MarginDialog = { hwnd: number; margins: Margins; dots: Point[] };

async function request(client: ControlClient, action: string): Promise<string> {
  return String((await client.request(ControlCommand.TestMarginDialog, [action]))[1] ?? "");
}

function parse(state: string): MarginDialog | null {
  const m = /ready=1 hwnd=(-?\d+) v0=(\d+) v1=(\d+) v2=(\d+) v3=(\d+)/.exec(state);
  if (!m) {
    return null;
  }
  const dots = [...state.matchAll(/handle=(-?\d+),(-?\d+)/g)].map((d) => ({ x: +d[1]!, y: +d[2]! }));
  return { hwnd: +m[1]!, margins: { left: +m[2]!, top: +m[3]!, right: +m[4]!, bottom: +m[5]! }, dots };
}

async function waitFor<T>(what: string, get: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await get();
    if (res !== null) {
      return res;
    }
    if (Date.now() > deadline) {
      throw new Error(`margin dialog: ${what}`);
    }
    await sleep(50);
  }
}

export async function dialogState(client: ControlClient): Promise<MarginDialog> {
  return waitFor("not open", async () => parse(await request(client, "state")));
}

// the dialog is modal, so the command is posted, not sent
export async function openMargins(client: ControlClient, frame: number, name: string): Promise<MarginDialog> {
  sendCommand(frame, cmdId(name));
  return dialogState(client);
}

// drags a dot by (dx, dy) pixels and returns the dialog as it is after
export async function dragDot(client: ControlClient, dot: Dot, dx: number, dy: number): Promise<MarginDialog> {
  const d = await dialogState(client);
  const from = d.dots[dot]!;
  const at = (x: number, y: number) => ((y & 0xffff) << 16) | (x & 0xffff);
  postMessage(d.hwnd, WM_LBUTTONDOWN, MK_LBUTTON, at(from.x, from.y));
  postMessage(d.hwnd, WM_MOUSEMOVE, MK_LBUTTON, at(from.x + dx, from.y + dy));
  postMessage(d.hwnd, WM_LBUTTONUP, 0, at(from.x + dx, from.y + dy));
  return dialogState(client);
}

export async function answerMargins(client: ControlClient, answer: "apply" | "cancel"): Promise<void> {
  await request(client, answer);
  await waitFor("did not close", async () => ((await request(client, "state")) === "open=0" ? true : null));
  await client.waitForRenderIdle();
}

// the widest margin on the right of the screen, as one click used to add
export async function addRightMargin(client: ControlClient, frame: number, name: string): Promise<void> {
  await openMargins(client, frame, name);
  await dragDot(client, Dot.Right, 2000, 0);
  await answerMargins(client, "apply");
}
