import { createContext } from 'node:vm';
import type { Result, Runner } from './cli.ts';
import { runCell, type CellParams } from './exec.ts';

export interface WatchParams { every?: number; minutes?: number; label?: string }
/** A PC that sleeps or a window that is being redrawn fails a check now and then; this many in a row means that nobody is watching any more. */
const FAILURES = 5;
const active = new Map<string, AbortController>();

export function stopWatches(): void { for (const stop of active.values()) stop.abort(); active.clear(); }

/**
 * Runs the cell now and then every few seconds until it returns something truthy, and calls `done` once with how it ended. Each check opens and closes its
 * own connection: a PC serves one call at a time, and a wait held open there would keep every other call out.
 */
export async function watchCell(p: CellParams & { watch?: WatchParams }, done: (text: string) => void, connect: () => { run?: Runner; close?(): Promise<unknown> }, bin?: string): Promise<Result> {
  const { every = 10, minutes = 60, label = 'watch' } = p.watch ?? {};
  const stop = new AbortController(), context = createContext({});
  let later: NodeJS.Timeout | undefined;
  // Registered before the first check: a session that closes, or a new watch with this label, ends this one even then.
  active.get(label)?.abort();
  active.set(label, stop);
  const limit = setTimeout(() => finish(`stopped: not seen in ${minutes} min.`), minutes * 60_000).unref();
  stop.signal.addEventListener('abort', () => { clearTimeout(limit); clearTimeout(later); if (active.get(label) === stop) active.delete(label); }, { once: true });
  const finish = (text: string) => {
    if (stop.signal.aborted) return;
    stop.abort();
    done(`[desktop-watch] "${label}": ${text}`);
  };
  const check = async () => {
    const there = connect();
    try { return await runCell({ ...p, watching: context }, stop.signal, there.run, bin); } finally { await there.close?.(); }
  };
  let first: Result;
  try { first = await check(); } catch (e) { stop.abort(); throw e; }
  if (first.isError || (first.value as { value?: unknown }).value) { stop.abort(); return first; }
  if (stop.signal.aborted) return { value: { ok: false, stopped: label }, text: `"${label}" ended during its first check; nothing is watching.`, isError: true };

  let failures = 0;
  const next = () => {
    later = setTimeout(async () => {
      const r = await check().catch((e: Error): Result => ({ value: {}, text: e.message, isError: true }));
      if (stop.signal.aborted) return;
      if (!r.isError && (r.value as { value?: unknown }).value) return finish(`happened.\n${r.text}`);
      failures = r.isError ? failures + 1 : 0;
      if (failures === FAILURES) return finish(`stopped: the check failed ${FAILURES} times in a row.\n${r.text}`);
      next();
    }, every * 1000).unref();
  };
  next();
  const text = `watching "${label}" every ${every} s for up to ${minutes} min; a message arrives when it happens. Go on or end the turn, do not poll. A new watch with this label replaces it.`;
  return { value: { ok: true, watching: label }, text, isError: false };
}
