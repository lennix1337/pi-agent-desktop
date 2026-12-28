// Runs on the Windows PC being controlled, where nothing but Node.js has to be installed. An SSH login there sees no windows, so `relay`,
// the end of the SSH connection, starts this same file as a task inside the signed-in user's session, and `serve` runs the commands there.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const IDLE_MS = 15 * 60_000;
const ROOT = join(process.env.LOCALAPPDATA ?? tmpdir(), 'pi-agent-desktop');
const pipe = id => `\\\\.\\pipe\\pi-agent-desktop-${id}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** One agent-desktop command. `png` is the position of the argument that names the caller's screenshot file. */
function perform(exe, { args, png }, signal) {
  const dir = png >= 0 ? mkdtempSync(join(tmpdir(), 'pi-agent-desktop-')) : undefined, shot = dir && join(dir, 'shot.png');
  return new Promise(resolve => {
    const env = { ...process.env, AGENT_DESKTOP_HOME: join(ROOT, 'state') };
    execFile(exe, shot ? args.with(png, shot) : args, { signal, env, maxBuffer: 64 << 20, windowsHide: true, timeout: 120_000 }, (error, stdout, stderr) => resolve({
      code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr: stderr || (error && !stdout ? error.message : ''),
      image: shot && existsSync(shot) ? readFileSync(shot, 'base64') : undefined,
    })).stdin.end();
  }).finally(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
}

/**
 * The bridge: answers every request line of every connection, and leaves after a quiet while. A second copy cannot take the pipe and exits.
 * A connection is one call, a whole cell included, and there is one screen: the next one waits until the one before it has closed.
 */
function serve(id, exe) {
  const idle = setTimeout(() => process.exit(0), IDLE_MS);
  let last = Promise.resolve();
  createServer(socket => {
    idle.refresh();
    const gone = new AbortController();
    const turn = last;
    last = new Promise(done => socket.on('close', () => turn.then(done)));
    socket.on('error', () => {}).on('close', () => gone.abort());
    createInterface({ input: socket }).on('line', async line => {
      let key, request;
      // A request cut by a lost connection is not one, and must not take the bridge away from the other callers.
      try { ({ key, ...request } = JSON.parse(line)); } catch { return; }
      await turn;
      if (gone.signal.aborted) return;
      const answer = await perform(exe, request, gone.signal).catch(error => ({ code: 1, stdout: '', stderr: error.message }));
      if (!socket.destroyed) socket.write(`${JSON.stringify({ key, ...answer })}\n`);
    });
  }).listen(pipe(id));
}

const tasks = async (...filters) => {
  const args = filters.flatMap(f => ['/fi', f]);
  const out = await new Promise(resolve => execFile('tasklist', [...args, '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 5_000 }, (_error, stdout) => resolve(stdout)));
  return [...out.matchAll(/^"[^"]*","\d+","([^"]*)","(\d+)"/gm)].map(m => ({ name: m[1], session: m[2] }));
};

/** What the state of the user's Windows session takes away. The columns of tasklist are the same in every language; its words are not. */
async function session() {
  const [[mine], locks] = await Promise.all([tasks('imagename eq sihost.exe', `username eq ${process.env.USERNAME}`), tasks('imagename eq LogonUI.exe')]);
  if (!mine) return { signedOut: true };
  if (locks.some(l => l.session === mine.session)) return { note: 'the screen of that PC is locked: screenshots and physical input do not work until someone unlocks it, and other actions may fail' };
  if (!mine.name) return { note: 'the desktop session of that PC is disconnected (remote desktop closed): screenshots and physical input do not work until someone reconnects, and other actions may fail' };
  return {};
}

async function install(id, source, bytes) {
  // Folders of other versions, but not of one whose bridge still answers: a session that has not reloaded yet works through it.
  if (existsSync(ROOT)) for (const other of readdirSync(ROOT)) if (other !== id && other !== 'state')
    await open(other).then(socket => socket.destroy(), () => rmSync(join(ROOT, other), { recursive: true, force: true })).catch(() => {});
  const dir = join(ROOT, id), exe = join(dir, 'agent-desktop.exe'), partial = `${exe}.${process.pid}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'bridge.mjs'), source);
  writeFileSync(partial, bytes);
  try { renameSync(partial, exe); } catch (error) { rmSync(partial, { force: true }); if (!existsSync(exe)) throw error; }
}

/** Starts the bridge in the signed-in user's session. The task is only the way in: it is deleted at once and the bridge lives on. */
function start(id) {
  const task = `pi-agent-desktop-${process.pid}`, quiet = { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true };
  execFileSync('schtasks', ['/create', '/f', '/tn', task, '/sc', 'once', '/st', '00:00', '/it', '/tr', `conhost.exe --headless "${process.execPath}" "${join(ROOT, id, 'bridge.mjs')}"`], quiet);
  try { execFileSync('schtasks', ['/run', '/tn', task], quiet); } finally { execFileSync('schtasks', ['/delete', '/f', '/tn', task], quiet); }
}

const open = id => new Promise((resolve, reject) => { const socket = connect(pipe(id), () => resolve(socket)).on('error', reject); });

async function reach(id, state) {
  for (let started = 0; ; await sleep(50)) {
    try { return await open(id); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let refused;
    if (!started) { started = Date.now(); try { start(id); } catch (error) { refused = error; } }
    const waited = Date.now() - started;
    if ((refused || waited > 3_000) && (await state).signedOut) throw new Error(`nobody is signed in to Windows there as ${process.env.USERNAME}, so there is no screen to use. Someone has to sign in at the PC or by remote desktop; SSH cannot`);
    if (refused) throw refused;
    if (waited > 20_000) throw new Error('someone is signed in, but the helper did not start in their session in 20 s (Windows does not start such tasks on battery power)');
  }
}

/** The end of the SSH connection. `lines` are the lines the caller sends: first who it is, then one command each. */
export async function relay(lines) {
  const say = message => process.stdout.write(`${JSON.stringify(message)}\n`);
  try {
    if (process.platform !== 'win32') throw new Error(`it runs ${process.platform}, and only a Windows PC can be used this way`);
    const { id, sums } = JSON.parse((await lines.next()).value);
    const state = session();
    if (!existsSync(join(ROOT, id, 'agent-desktop.exe'))) {
      say({ need: process.arch });
      const bytes = Buffer.from((await lines.next()).value, 'base64');
      if (createHash('sha256').update(bytes).digest('hex') !== sums[process.arch]) throw new Error('the agent-desktop program arrived damaged; call again');
      await install(id, Buffer.from(import.meta.url.split(',')[1], 'base64'), bytes);
    }
    const socket = await reach(id, state);
    // Whole lines, so that the note never lands inside a long answer.
    createInterface({ input: socket }).on('line', line => process.stdout.write(`${line}\n`)).on('close', () => process.exit(0));
    say({ ready: true });
    state.then(({ note }) => say({ note: note ?? null }));
    for await (const line of lines) socket.write(`${line}\n`);
    process.exit(0);
  } catch (error) { process.stdout.write(`${JSON.stringify({ fatal: error.message })}\n`, () => process.exit(0)); }
}

if (basename(process.argv[1] ?? '') === 'bridge.mjs') serve(basename(dirname(process.argv[1])), join(dirname(process.argv[1]), 'agent-desktop.exe'));
