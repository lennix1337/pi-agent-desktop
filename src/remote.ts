import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { OBSERVE, type Runner } from './cli.ts';

const BRIDGE = readFileSync(new URL('./bridge.mjs', import.meta.url));
/** Imports the bridge, sent as the first line, and hands it the lines after it. Nothing here means anything to cmd, PowerShell or sh inside double quotes. */
const BOOT = `node -e "const l=require('node:readline').createInterface({input:process.stdin})[Symbol.asyncIterator]();l.next().then(({value})=>import('data:text/javascript;base64,'+value)).then(m=>m.relay(l))"`;
const FIRST_ANSWER_MS = 30_000, ANSWER_MS = 150_000;

type Answer = Awaited<ReturnType<Runner>>;
type Message = Partial<Answer & { key: number; image: string; need: string; ready: boolean; note: string | null; fatal: string }>;

/** This package's own copy of agent-desktop is what runs on the other PC, whatever that PC has installed. */
function windowsBinaries() {
  const file = (cpu: string) => join(dirname(createRequire(import.meta.url).resolve('agent-desktop/package.json')), 'bin', `agent-desktop-win32-${cpu}.exe`);
  const sums = Object.fromEntries(['x64', 'arm64'].map(cpu => [cpu, readFileSync(`${file(cpu)}.sha256`, 'utf8').trim()]));
  return { file, sums, id: createHash('sha256').update(BRIDGE).update(JSON.stringify(sums)).digest('hex').slice(0, 12) };
}

/** agent-desktop in the signed-in session of a Windows PC reached by SSH. The commands of one call share a connection, opened by the first of them. */
export function remote(host: string): { run: Runner; close(): Promise<string | undefined> } {
  let line: ReturnType<typeof dial> | undefined;
  return { run: (_bin, args, signal) => (line ??= dial(host)).run(args, signal), close: async () => line?.close() };
}

function dial(host: string) {
  const { file, sums, id } = windowsBinaries();
  const ssh = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', host, BOOT], { windowsHide: true });
  const send = (line: string) => ssh.stdin.write(`${line}\n`);
  const waiting = new Map<number, (answer: Message) => void>();
  let count = 0, ended = '', errors = '', opened!: () => void, noted!: (text?: string) => void;
  const ready = new Promise<void>(resolve => { opened = resolve; }), note = new Promise<string | undefined>(resolve => { noted = resolve; });

  const end = (why: string) => {
    if (ended) return;
    ended = why;
    clearTimeout(first);
    opened();
    noted();
    for (const settle of [...waiting.values()]) settle({});
    // The helper leaves, and stops what it is running, when its input ends. Killing ssh instead could take down a connection shared with other sessions.
    ssh.stdin.end();
    for (const part of [ssh, ssh.stdout, ssh.stderr] as { unref(): void }[]) part.unref();
  };
  const first = setTimeout(() => end(`no answer over SSH in ${FIRST_ANSWER_MS / 1000} s; the PC may be off, asleep or off the network`), FIRST_ANSWER_MS);
  ssh.stdin.on('error', () => {});
  ssh.stderr.setEncoding('utf8').on('data', part => { errors += part; });
  ssh.on('error', error => end(error.message)).on('close', code => end(count ? 'the SSH connection closed'
    : code === 255 ? `SSH could not reach it (${errors.trim()}); the PC may be off, asleep or off the network, or the name is wrong`
    : `the helper did not start there (${errors.trim() || `exit code ${code}`}); that PC needs Node.js 22 or later`));
  createInterface({ input: ssh.stdout }).on('line', line => {
    let message: Message;
    // What the login shell prints, or an answer cut by a lost connection.
    try { message = JSON.parse(line) ?? {}; } catch { return; }
    clearTimeout(first);
    if (message.fatal) end(message.fatal);
    else if (message.need) {
      let program: string;
      try { program = readFileSync(file(message.need), 'base64'); } catch { return end(`agent-desktop has no program for its Node.js (${message.need}); that PC needs the 64-bit one`); }
      send(program);
    }
    else if (message.ready) opened();
    else if (message.note !== undefined) noted(message.note ?? undefined);
    else waiting.get(message.key!)?.(message);
  });
  send(BRIDGE.toString('base64'));
  send(JSON.stringify({ id, sums }));

  const run = async (args: string[], signal?: AbortSignal): Promise<Answer> => {
    const stop = () => end('the call was stopped');
    const timer = setTimeout(() => end(`no answer in ${ANSWER_MS / 1000} s`), ANSWER_MS);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    await ready;
    const sent = !ended, key = count++;
    const png = args[0] === 'screenshot' ? args.findIndex(a => !a.startsWith('-') && /\.png$/i.test(a)) : -1;
    const answer = sent ? await new Promise<Message>(resolve => { waiting.set(key, resolve); send(JSON.stringify({ key, args, png })); }) : {};
    waiting.delete(key);
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    if (answer.image) writeFileSync(args[png], Buffer.from(answer.image, 'base64'));
    if (answer.code !== undefined) return { code: answer.code, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' };
    const outcome = !sent ? 'Nothing was done there.' : OBSERVE.has(args[0]) ? `${args[0]} only reads, so it is safe to run again.`
      : `${args[0]} was already sent and may have happened: look at the window before doing it again.`;
    return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'REMOTE', message: `${host}: ${ended}. ${outcome}` } }), stderr: '' };
  };
  return { run, close: async () => { const text = await note; end('the call ended'); return text; } };
}
