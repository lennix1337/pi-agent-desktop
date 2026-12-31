import { createContext, runInContext, type Context } from 'node:vm';
import { binaryPath, execute, OBSERVE, page, plan, run, shown, shownKey, type Params, type Result, type Runner } from './cli.ts';
import { overlay, type ScreenshotOptions } from './image.ts';

/** One `exec` call: the body of an async JavaScript function run with the desktop helpers. */
export interface CellParams {
  code?: string;
  host?: string;
  headed?: boolean;
  nonIntrusive?: boolean;
  noScreenshot?: boolean;
  screenshot?: ScreenshotOptions;
  timeout?: number;
  offset?: number;
  limit?: number;
  /** Set by a watch: its own variables, apart from those of the cells, and commands that only read. */
  watching?: Context;
}

interface Win { id: string; app_name: string; title: string; bounds: { x: number; y: number; width: number; height: number }; is_focused?: boolean; minimized?: boolean }

const KEY_NAMES: Record<string, string> = { ' ': 'space', '\n': 'return', '\t': 'tab' };

class CellError extends Error {}

/** Variables a cell assigns without let/const live here until the session ends, apart for each PC: a window id of one means nothing, or another window, on the next. */
const contexts = new Map<string, Context>();

/** The output of the last cell, kept so that reading the rest of it never runs the code a second time. */
let last: { code: string; output: string } | undefined;

export function resetCells(): void { contexts.clear(); shown.clear(); last = undefined; }

const READS_ON = ', which reads on in this output and runs nothing';

const show = (v: unknown) => typeof v === 'string' ? v : JSON.stringify(v);

const refused = (error: string): Result => ({ value: { ok: false, error }, text: JSON.stringify({ ok: false, error }), isError: true });

/** An `exec` call with an offset asks for more of the last output. It never runs code: that would repeat the cell's actions. */
function readOn(p: CellParams, offset: number): Result {
  if (!last) return refused('offset reads on in the output of the last cell, and no cell has run since the tool loaded. Nothing ran. Run the code without offset; if it already acted, look at the window before acting again.');
  if (p.code?.trim() && p.code !== last.code) return refused('offset reads on in the output of the last cell, and this is not its code. Nothing ran. To read on, send offset alone or with that cell\'s code; to run this code, send it without offset.');
  if (offset >= last.output.length) return refused(`offset ${offset} is past the end of the last cell's output (${last.output.length} chars). Nothing ran.`);
  return { value: { ok: true }, text: page(last.output, offset, p.limit, READS_ON), isError: false };
}

function failure(value: unknown): string {
  const { error: err, stderr } = value as { error?: unknown; stderr?: string };
  const e = typeof err === 'object' && err ? err as { code?: string; message?: string; suggestion?: string; disposition?: { delivery?: string } } : { message: String(err ?? (stderr || 'failed')) };
  const hint = (value as { hint?: string }).hint ?? e.suggestion;
  return [e.code, e.disposition?.delivery, e.message].filter(Boolean).join(': ') + (hint ? ` (${hint})` : '');
}

export async function runCell(p: CellParams, signal?: AbortSignal, runner: Runner = run, bin = binaryPath()): Promise<Result> {
  if (p.offset) return readOn(p, p.offset);
  if (!p.code?.trim()) return refused('exec needs code: the body of an async JavaScript function.');
  const host = p.host ?? '';
  const context = p.watching ?? contexts.get(host) ?? createContext({});
  if (!p.watching) contexts.set(host, context);
  const ctx = context as Record<string, unknown>;
  const seconds = Math.min(Math.max(p.timeout ?? 30, 1), 300);
  const deadline = Date.now() + seconds * 1000;
  const logs: string[] = [], steps: string[] = [];
  let image: string | undefined, imageMimeType: 'image/png' | 'image/jpeg' | undefined, acted = false, shotAfterAct = false, closed = false;
  /** Calls in flight, so a cell that forgot an await still reports every effect it started. */
  const running = new Map<Promise<unknown>, string>();
  const call = (command: string, args: unknown[], record = true, extra?: Partial<Params>): Promise<unknown> => {
    const c = step(command, args, record, extra);
    running.set(c, [command, ...args].join(' '));
    c.then(() => running.delete(c), () => running.delete(c));
    return c;
  };

  /** Runs one agent-desktop command; throws on refusal or failure so the cell stops at the first error. */
  const step = async (command: string, args: unknown[], record: boolean, extra?: Partial<Params>): Promise<unknown> => {
    if (closed) throw new CellError('this cell already ended; its later desktop calls are refused');
    if (signal?.aborted || Date.now() > deadline) throw new CellError(`cell stopped (timeout ${seconds}s or abort) before ${command}`);
    const observe = OBSERVE.has(command);
    // A screenshot is left out too: it would move what at() reads a point from.
    if (p.watching && (!observe || command === 'screenshot')) throw new CellError(`${command} refused, not run: a watch only reads, without screenshots. Act when it tells you`);
    const strArgs = args.map(String);
    const params: Params = { command, host: p.host, args: strArgs, headed: observe ? undefined : p.headed, nonIntrusive: p.nonIntrusive, limit: Number.MAX_SAFE_INTEGER, ...extra };
    const planned = plan(params);
    if ('error' in planned) throw new CellError(`${command} refused, not run: ${planned.error}`);
    const r = await execute(params, signal, runner, bin);
    if (!observe) { acted = true; shotAfterAct = false; }
    if (record) steps.push(`${command} ${strArgs.join(' ')}`.trim() + (r.isError ? ' FAILED' : ''));
    if (r.isError) throw new CellError(`${command} failed: ${failure(r.value)}`);
    if (r.image) { image = r.image; imageMimeType = r.imageMimeType; if (acted) shotAfterAct = true; }
    const v = r.value as { data?: unknown };
    return v && typeof v === 'object' && 'data' in v ? v.data : v;
  };
  const current = (): Win => {
    const w = ctx.W as Win | undefined;
    if (!w?.id) throw new CellError('no window selected: call win(app) first');
    return w;
  };
  const target = () => ctx.W ? ['--window-id', current().id] : [];
  /** W as it is now: it may have moved or changed size since win(). */
  const fresh = async (): Promise<Win> => {
    const { id } = current(), w = (await call('list-windows', [], false) as Win[]).find(w => w.id === id);
    if (!w) throw new CellError('W is not open any more: call win(app)');
    return ctx.W = w;
  };
  /** From a pixel of the last screenshot of a window to a point counted from the corner of that window. */
  const inside = ({ id, bounds }: Win, x: number, y: number) => {
    const shot = shown.get(shownKey(host, id)), fit = shot && overlay(bounds, shot);
    if (!shot || !fit) throw new CellError(`${shot ? 'W changed size since its last screenshot' : 'a point is a pixel of a screenshot of W, and there is none yet'}: call shot() and read the point in it. Nothing was done`);
    return [Math.round(x / shot.scale / fit.density + fit.x), Math.round(y / shot.scale / fit.density + fit.y)];
  };

  Object.assign(ctx, {
    console: { log: (...a: unknown[]) => { logs.push(a.map(show).join(' ')); } },
    print: (...a: unknown[]) => { logs.push(a.map(show).join(' ')); },
    sleep: (ms: number) => new Promise(r => setTimeout(r, ms)),
    ad: (command: string, ...args: unknown[]) => call(command, args),
    win: async (app: string, title?: string) => {
      const list = await call('list-windows', []) as Win[];
      const a = app.toLowerCase(), t = title?.toLowerCase();
      const found = list.filter(w => !w.minimized && w.app_name.toLowerCase().startsWith(a) && (!t || w.title.toLowerCase().includes(t)));
      const w = found.find(w => w.is_focused) ?? found[0];
      if (!w) throw new CellError(`no visible window of "${app}"${title ? ` titled "${title}"` : ''}; open: ${[...new Set(list.map(w => w.app_name))].join(', ')}`);
      ctx.W = w;
      return w;
    },
    snap: (...args: unknown[]) => call('snapshot', [...target(), '-i', ...args]),
    find: (...args: unknown[]) => call('find', [...target(), ...args]),
    click: (ref: string) => call('click', [ref]),
    type: (ref: string, text: string) => call('type', [ref, text]),
    // Keys always name their window: without one they would land in whatever the operator has focused.
    press: (combo: string) => call('press', [combo, '--window-id', current().id]),
    keys: async (text: string) => {
      const id = current().id;
      for (const ch of text) {
        const key = KEY_NAMES[ch] ?? (/[A-Z]/.test(ch) ? `shift+${ch.toLowerCase()}` : ch);
        await call('press', [key, '--window-id', id], false);
      }
      steps.push(`keys ${JSON.stringify(text)} (${[...text].length} presses)`);
    },
    at: async (x: number, y: number) => {
      const w = await fresh(), [X, Y] = inside(w, x, y);
      if (!p.headed) return call('mouse-click', ['--window-id', w.id, `--window-xy=${X},${Y}`]);
      await call('focus-window', ['--window-id', w.id]);
      return call('mouse-click', [`--xy=${w.bounds.x + X},${w.bounds.y + Y}`]);
    },
    wheel: async (dy: number, x?: number, y?: number) => {
      const w = await fresh(), b = w.bounds;
      const [X, Y] = x === undefined || y === undefined ? [Math.round(b.width / 2), Math.round(b.height / 2)] : inside(w, x, y);
      return call('mouse-wheel', [`--x=${b.x + X}`, `--y=${b.y + Y}`, `--dy=${dy}`]);
    },
    shot: async (opts?: ScreenshotOptions) => {
      const merged = opts || p.screenshot ? { ...p.screenshot, ...opts } : undefined;
      await call('screenshot', target(), true, merged ? { screenshot: merged } : undefined);
      return 'screenshot attached';
    },
  });

  let ret: unknown, error: string | undefined, timer: NodeJS.Timeout | undefined, live = false;
  try {
    const fn = runInContext(`(async () => {\n${p.code}\n})`, context, { filename: 'desktop-cell.js' }) as () => Promise<unknown>;
    const timedOut = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CellError(`cell timed out after ${seconds}s`)), deadline - Date.now()); });
    live = true;
    ret = await Promise.race([fn().finally(() => { live = false; }), timedOut]);
  } catch (e) {
    error = e instanceof Error ? (e instanceof CellError ? e.message : `${e.name}: ${e.message}`) : String(e);
  } finally {
    clearTimeout(timer);
    closed = true;
  }
  // Code still running past the timeout looks helpers up in its own context: dropping that context
  // leaves it with this ended cell's helpers, which refuse, instead of the next cell's.
  if (live) {
    if (contexts.get(host) === context) contexts.delete(host);
    logs.push('note: the code was still running at the timeout, so the cell variables were dropped and it cannot act later');
  }
  // Calls the cell started but never awaited still finish here, so the answer lists every effect.
  if (running.size) {
    const left = [...running.values()];
    await Promise.allSettled([...running.keys()]);
    logs.push(`note: still running when the cell ended, waited for: ${left.join(", ")}`);
  }
  // An acting cell answers with what the window looks like now, so the agent never has to guess whether input landed.
  const w = ctx.W as Win | undefined;
  if (acted && !shotAfterAct && !p.noScreenshot && w?.id) {
    const after = await execute({ command: 'screenshot', host: p.host, args: ['--window-id', w.id], screenshot: p.screenshot, nonIntrusive: p.nonIntrusive }, undefined, runner, bin);
    if (after.image) { image = after.image; imageMimeType = after.imageMimeType; steps.push(`screenshot --window-id ${w.id} (after)`); }
  }
  const lines = [...logs];
  if (ret !== undefined) lines.push(`=> ${show(ret)}`);
  const output = lines.join('\n');
  if (!p.watching) last = { code: p.code, output };
  // Only the output is cut when it is long. The steps and the error follow the cut, so the first page always
  // says what ran and what failed.
  const paged = lines.length ? [page(output, 0, p.limit, READS_ON)] : [];
  const summary: string[] = [];
  if (steps.length) summary.push(`steps: ${steps.join(' · ')}`);
  if (error) summary.push(`error: ${error}`);
  return { value: { ok: !error, value: ret, steps, error }, text: [...paged, ...summary].join('\n') || 'ok (no output)', image, imageMimeType, isError: !!error };
}
