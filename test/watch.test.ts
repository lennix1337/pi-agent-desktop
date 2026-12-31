import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Runner } from '../src/cli.ts';
import { stopWatches, watchCell } from '../src/watch.ts';

const code = 'return (await ad("list-windows")).some(w => w.title === "Done")';

test('a watch wakes once when the state arrives, and refuses to act', async () => {
  let checks = 0;
  const run: Runner = async () => ({ code: 0, stdout: JSON.stringify({ ok: true, data: ++checks > 2 ? [{ title: 'Done' }] : [] }), stderr: '' });
  let told!: (text: string) => void;
  const message = new Promise<string>((resolve, reject) => { told = resolve; setTimeout(() => reject(new Error('no message in 5 s')), 5000); });
  const started = await watchCell({ code, watch: { every: 0.01, label: 'export' } }, told, () => ({ run }), 'bin');
  assert.deepEqual(started.value, { ok: true, watching: 'export' });
  const text = await message;
  assert.match(text, /^\[desktop-watch\] "export": happened/);
  assert.equal(checks, 3);
  const act = await watchCell({ code: 'await click("@s:e1")' }, () => assert.fail('nothing may stay running'), () => ({ run }), 'bin');
  assert.equal(act.isError, true);
  assert.match(act.text, /only reads/);
  assert.equal(checks, 3);
});

test('a watch ends at its limit even between checks, and nothing starts once the session closed', async () => {
  const run: Runner = async () => ({ code: 0, stdout: JSON.stringify({ ok: true, data: [] }), stderr: '' });
  const keep = setTimeout(() => {}, 5000);
  const text = await new Promise<string>(resolve => { void watchCell({ code, watch: { every: 3600, minutes: 0.001, label: 'late' } }, resolve, () => ({ run }), 'bin'); });
  clearTimeout(keep);
  assert.match(text, /"late": stopped/);
  const closing: Runner = async (...a) => { stopWatches(); return run(...a); };
  const r = await watchCell({ code, watch: { label: 'closed' } }, () => assert.fail('nobody is listening'), () => ({ run: closing }), 'bin');
  assert.equal(r.isError, true);
});
