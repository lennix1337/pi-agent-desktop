import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import { PNG } from 'pngjs';
import { execute, type Runner } from '../src/cli.ts';
import { resetCells, runCell } from '../src/exec.ts';
import { readPngDimensions } from '../src/image.ts';

const WINDOWS = [
  { id: 'w-1', app_name: 'WindowsTerminal.exe', title: 'pi', bounds: { x: 0, y: 0, width: 800, height: 600 }, is_focused: true },
  { id: 'w-2', app_name: 'brave.exe', title: 'Google - Brave', bounds: { x: 6, y: 16, width: 1000, height: 800 } },
  { id: 'w-3', app_name: 'brave.exe', title: 'Slack API: Applications - Brave', bounds: { x: -100, y: 10, width: 1000, height: 800 } },
];

/** Fake agent-desktop: records every argv, answers list-windows, writes a PNG for screenshots. */
function desktop(fail?: string) {
  const calls: string[][] = [];
  const runner: Runner = async (_bin, args) => {
    calls.push(args);
    if (args[0] === fail) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'ACTION_FAILED', message: 'nope' } }), stderr: '' };
    if (args[0] === 'list-windows') return { code: 0, stdout: JSON.stringify({ ok: true, data: WINDOWS }), stderr: '' };
    if (args[0] === 'screenshot') writeFileSync(args.at(-1)!, Buffer.from('png'));
    return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: '' };
  };
  return { calls, runner, names: () => calls.map(c => c[0]) };
}

beforeEach(() => resetCells());

test('values assigned in one cell are there in the next', async () => {
  const d = desktop();
  await runCell({ code: 'n = 41' }, undefined, d.runner, 'bin');
  // A cell that does not even parse leaves them alone.
  assert.equal((await runCell({ code: 'return (' }, undefined, d.runner, 'bin')).isError, true);
  const r = await runCell({ code: 'return n + 1' }, undefined, d.runner, 'bin');
  assert.equal(r.isError, false);
  assert.match(r.text, /=> 42/);
});

test('win picks an app window by name prefix and title, and keys/press go to it', async () => {
  const d = desktop();
  const r = await runCell({ code: 'await win("brave", "slack"); await keys("Ab:"); await press("return"); return W.id' }, undefined, d.runner, 'bin');
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /=> w-3/);
  const presses = d.calls.filter(c => c[0] === 'press');
  assert.deepEqual(presses.map(c => c[1]), ['shift+a', 'b', ':', 'return']);
  assert.ok(presses.every(c => c.join(' ').includes('--window-id w-3')));
  assert.match(r.text, /keys "Ab:" \(3 presses\)/);
});

test('at clicks a point of the last screenshot inside the window, and moves the real pointer only when headed', async () => {
  // Windows leaves the invisible borders, 7 px at the sides and below, out of the image.
  const shots = (d: ReturnType<typeof desktop>, width = 986, height = 793): Runner => async (bin, args) => {
    const out = await d.runner(bin, args);
    if (args[0] === 'screenshot') writeFileSync(args.at(-1)!, PNG.sync.write(new PNG({ width, height })));
    return out;
  };
  const d = desktop();
  // The image comes from the cell, reduced or not, or from a single command.
  await runCell({ code: 'await win("brave", "slack"); await shot(); await at(10, 20); await shot({ scale: 0.5 }); await at(10, 20)' }, undefined, shots(d), 'bin');
  await execute({ command: 'screenshot', args: ['--window-id=w-3'], screenshot: { scale: 0.25 } }, undefined, shots(d), 'bin');
  const r1 = await runCell({ code: 'await at(10, 20)' }, undefined, shots(d), 'bin');
  assert.equal(r1.isError, false, r1.text);
  assert.deepEqual(d.calls.filter(c => c[0] === 'mouse-click').map(c => c.slice(1)), ['17,20', '27,40', '47,80'].map(p => ['--window-id', 'w-3', `--window-xy=${p}`]));
  assert.ok(!d.names().includes('focus-window'));

  // A point of an image that no longer fits the window, or of none, would press something else.
  const moved = desktop();
  const late = await runCell({ code: 'await win("brave", "slack"); await shot(); await at(10, 20)' }, undefined, shots(moved, 600, 500), 'bin');
  assert.match(late.text, /changed size since its last screenshot/);
  assert.ok(!moved.names().includes('mouse-click'));

  const refused = desktop();
  const r2 = await runCell({ code: 'await win("brave", "slack"); await wheel(3)' }, undefined, refused.runner, 'bin');
  assert.match(r2.text, /mouse-wheel refused, not run: .*headed/);
  assert.ok(!refused.names().includes('mouse-wheel'));

  resetCells();
  const h = desktop();
  const r3 = await runCell({ code: 'await win("brave", "slack"); await shot(); await at(3, 20)', headed: true }, undefined, shots(h), 'bin');
  assert.equal(r3.isError, false, r3.text);
  assert.deepEqual(h.calls.find(c => c[0] === 'focus-window'), ['focus-window', '--window-id', 'w-3', '--headed']);
  // A negative coordinate stays one token: --xy=-90,30, as the binary requires.
  assert.deepEqual(h.calls.find(c => c[0] === 'mouse-click'), ['mouse-click', '--xy=-90,30', '--headed']);
});

test('a window chosen on one PC is never the target on another', async () => {
  const d = desktop();
  await runCell({ code: 'await win("brave")' }, undefined, d.runner, 'bin');
  const r = await runCell({ code: 'await press("tab")', host: 'other' }, undefined, d.runner, 'bin');
  assert.match(r.text, /no window selected/);
  assert.deepEqual(d.names(), ['list-windows']);
});

test('an acting cell comes back with a screenshot of its window; an observing one does not', async () => {
  const d = desktop();
  const acting = await runCell({ code: 'await win("brave"); await press("tab")' }, undefined, d.runner, 'bin');
  assert.equal(acting.image, Buffer.from('png').toString('base64'));
  assert.deepEqual(d.calls.at(-1)!.slice(0, 3), ['screenshot', '--window-id', 'w-2']);

  const o = desktop();
  const observing = await runCell({ code: 'await win("brave"); await snap()' }, undefined, o.runner, 'bin');
  assert.equal(observing.image, undefined);
  assert.ok(!o.names().includes('screenshot'));
  // Observing commands never carry --headed, even in a headed cell.
  const h = desktop();
  await runCell({ code: 'await win("brave")', headed: true }, undefined, h.runner, 'bin');
  assert.deepEqual(h.calls[0], ['list-windows']);
});

test('a failing step stops the cell, names the steps that ran and still shows the window', async () => {
  const d = desktop('click');
  const r = await runCell({ code: 'await win("brave"); await press("a"); await click("@e1"); await press("b")' }, undefined, d.runner, 'bin');
  assert.equal(r.isError, true);
  assert.match(r.text, /error: click failed: ACTION_FAILED: nope/);
  assert.match(r.text, /steps: list-windows · press a --window-id w-2 · click @e1 FAILED · screenshot/);
  assert.ok(!d.calls.some(c => c[0] === 'press' && c[1] === 'b'));
  assert.ok(r.image);
});

test('a cell past its timeout returns, and its later desktop calls are refused', async () => {
  const d = desktop();
  const r = await runCell({ code: 'await sleep(1500); await ad("status")', timeout: 1 }, undefined, d.runner, 'bin');
  assert.equal(r.isError, true);
  assert.match(r.text, /timed out after 1s/);
  await new Promise(res => setTimeout(res, 700));
  assert.ok(!d.names().includes('status'));
  // Nor can a call made after the cell reported act: every effect is in some cell's steps.
  const late = desktop();
  await runCell({ code: 'sleep(50).then(() => ad("status")).catch(() => {}); return 1' }, undefined, late.runner, 'bin');
  await new Promise(res => setTimeout(res, 200));
  assert.deepEqual(late.names(), []);
});

test('code still running after its cell timed out cannot act inside the next cell', async () => {
  const d = desktop();
  const first = await runCell({ code: 'n = 1; await sleep(1200); await ad("status")', timeout: 1 }, undefined, d.runner, 'bin');
  assert.match(first.text, /timed out after 1s/);
  assert.match(first.text, /variables were dropped/);
  // The leftover wakes up while this cell runs: it must hit its own ended cell, not borrow this one.
  const next = await runCell({ code: 'await sleep(600); return typeof n' }, undefined, d.runner, 'bin');
  assert.equal(next.isError, false, next.text);
  assert.match(next.text, /=> undefined/);
  assert.deepEqual(d.names(), []);
});

test('keys and press without a chosen window are refused, never sent to whatever has focus', async () => {
  const d = desktop();
  const r = await runCell({ code: 'await keys("ab")' }, undefined, d.runner, 'bin');
  assert.equal(r.isError, true);
  assert.match(r.text, /call win\(app\) first/);
  const p = await runCell({ code: 'await press("return")' }, undefined, d.runner, 'bin');
  assert.equal(p.isError, true);
  assert.deepEqual(d.names(), []);
});

test('a call the cell started without await finishes before the answer and is listed in its steps', async () => {
  const d = desktop();
  const slow: Runner = async (bin, args, signal) => { await new Promise(res => setTimeout(res, 30)); return d.runner(bin, args, signal); };
  const r = await runCell({ code: 'ad("status"); return 1' }, undefined, slow, 'bin');
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /still running when the cell ended, waited for: status/);
  assert.match(r.text, /steps: status/);
});

test('errors in the code itself come back as text, with nothing run', async () => {
  const d = desktop();
  const r = await runCell({ code: 'await nope()' }, undefined, d.runner, 'bin');
  assert.equal(r.isError, true);
  assert.match(r.text, /ReferenceError: nope is not defined/);
  assert.equal(d.calls.length, 0);
});

test('offset reads on in the output of the last cell and runs nothing', async () => {
  const d = desktop();
  const code = 'await win("brave"); await click("@e1"); await press("tab"); return "x".repeat(20000)';
  const first = await runCell({ code }, undefined, d.runner, 'bin');
  assert.equal(first.isError, false, first.text);
  const sent = d.calls.length;
  // The notice says to repeat the call with the offset: that must not click and press a second time.
  const rest = await runCell({ code, offset: 12000 }, undefined, d.runner, 'bin');
  assert.equal(d.calls.length, sent, `reading on sent ${d.calls.length - sent} more commands to the desktop`);
  assert.equal(rest.isError, false, rest.text);
  assert.equal(rest.text, 'x'.repeat(8003));
  assert.equal(rest.image, undefined);
  // The code may be left out: the offset alone asks for more of the last output.
  const again = await runCell({ offset: 12000, limit: 5 }, undefined, d.runner, 'bin');
  assert.equal(again.text, 'xxxxx\n[truncated: 20003 chars; repeat with offset 12005, which reads on in this output and runs nothing]');
  assert.equal(d.calls.length, sent);
});

test('a long output is cut before the steps, so the first page lists what ran', async () => {
  const d = desktop();
  const r = await runCell({ code: 'await win("brave"); await press("tab"); return "x".repeat(20000)' }, undefined, d.runner, 'bin');
  assert.match(r.text, /^=> x{11997}\n\[truncated: 20003 chars; repeat with offset 12000, which reads on in this output and runs nothing\]\nsteps: list-windows · press tab --window-id w-2 · screenshot --window-id w-2 \(after\)$/);
});

test('a failing cell with a long output still shows its error on the first page', async () => {
  const d = desktop('click');
  const r = await runCell({ code: 'await win("brave"); print("x".repeat(20000)); await press("a"); await click("@e1")' }, undefined, d.runner, 'bin');
  assert.equal(r.isError, true);
  assert.match(r.text, /repeat with offset 12000[^\n]*\]\nsteps: [^\n]*click @e1 FAILED[^\n]*\nerror: click failed: ACTION_FAILED: nope$/);
});

test('offset without a matching stored output is refused with the next step, never run', async () => {
  const d = desktop();
  // Nothing stored: no cell has run since the tool loaded.
  const none = await runCell({ code: 'await win("brave"); await press("tab")', offset: 12000 }, undefined, d.runner, 'bin');
  assert.equal(none.isError, true, none.text);
  assert.match(none.text, /no cell has run since the tool loaded\. Nothing ran\. Run the code without offset/);

  await runCell({ code: 'await win("brave"); return "x".repeat(20000)' }, undefined, d.runner, 'bin');
  const sent = d.calls.length;
  const other = await runCell({ code: 'await win("brave"); await press("tab")', offset: 12000 }, undefined, d.runner, 'bin');
  assert.equal(other.isError, true, other.text);
  assert.match(other.text, /this is not its code\. Nothing ran\./);
  const past = await runCell({ offset: 30000 }, undefined, d.runner, 'bin');
  assert.equal(past.isError, true, past.text);
  assert.match(past.text, /offset 30000 is past the end of the last cell's output \(20003 chars\)\. Nothing ran\./);

  resetCells();
  const forgotten = await runCell({ offset: 12000 }, undefined, d.runner, 'bin');
  assert.match(forgotten.text, /no cell has run since the tool loaded/);
  assert.equal(d.calls.length, sent);
});

test('noScreenshot skips the automatic post-action screenshot in exec cells', async () => {
  const d = desktop();
  const r = await runCell({ code: 'await win("brave"); await press("tab")', noScreenshot: true }, undefined, d.runner, 'bin');
  assert.equal(r.isError, false, r.text);
  assert.equal(r.image, undefined);
  assert.ok(!d.names().includes('screenshot'));
});

test('shot({ref}) inside exec crops to element bounds, counted from where the window is now', async () => {
  const calls: string[][] = [];
  const runner: Runner = async (_bin, args) => {
    calls.push(args);
    if (args[0] === 'list-windows') return { code: 0, stdout: JSON.stringify({ ok: true, data: WINDOWS }), stderr: '' };
    if (args[0] === 'screenshot') {
      const png = new PNG({ width: 1000, height: 800 });
      writeFileSync(args.at(-1)!, PNG.sync.write(png));
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    }
    if (args[0] === 'get') {
      // w-2 bounds are x:6, y:16, width:1000, height:800
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { value: { x: 106, y: 116, width: 200, height: 100 } } }), stderr: '' };
    }
    return { code: 0, stdout: '{"ok":true,"data":{}}', stderr: '' };
  };
  const r = await runCell({
    code: 'await win("brave", "google"); return await shot({ ref: "@e1", padding: 10, maxWidth: 110 })',
  }, undefined, runner, 'bin');
  assert.equal(r.isError, false, r.text);
  assert.equal(r.imageMimeType, 'image/png');
  // 200 + 2*10 = 220w, 100 + 2*10 = 120h -> scaled to maxWidth 110 -> 110x60
  assert.deepEqual(readPngDimensions(Buffer.from(r.image!, 'base64')), { width: 110, height: 60 });
  assert.deepEqual(calls.map(c => c[0]), ['list-windows', 'screenshot', 'get', 'list-windows']);
});

test('nonIntrusive in exec refuses focus-window and launch --activate while allowing semantic actions', async () => {
  const d = desktop();
  const r1 = await runCell({ code: 'await win("brave"); await ad("focus-window", "--window-id", W.id)', nonIntrusive: true }, undefined, d.runner, 'bin');
  assert.equal(r1.isError, true);
  assert.match(r1.text, /nonIntrusive/);
  assert.ok(!d.names().includes('focus-window'));

  const d2 = desktop();
  const r2 = await runCell({ code: 'await win("brave"); await click("@e1")', nonIntrusive: true, noScreenshot: true }, undefined, d2.runner, 'bin');
  assert.equal(r2.isError, false, r2.text);
  assert.deepEqual(d2.names(), ['list-windows', 'click']);
});
