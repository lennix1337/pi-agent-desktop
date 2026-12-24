// Runs on the Windows PC being controlled, with no install beyond agent-desktop. An SSH login there has no windows to see, so the first
// call starts this same file as a task inside the signed-in user's session, and the calls after it reach that copy through a named pipe.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const IDLE_MS = 15 * 60_000;

function binary() {
  const name = join('agent-desktop', 'bin', `agent-desktop-win32-${process.arch}.exe`);
  const found = [process.env.PI_AGENT_DESKTOP_BIN, join(homedir(), '.pi', 'agent', 'npm', 'node_modules', name), join(process.env.APPDATA ?? '', 'npm', 'node_modules', name)].find(p => p && existsSync(p));
  if (!found) throw new Error('agent-desktop is not installed on this PC: npm install -g agent-desktop');
  return found;
}

/** One agent-desktop command. `png` is the position of the argument that names the caller's screenshot file. */
function perform({ args, png }) {
  const dir = png >= 0 ? mkdtempSync(join(tmpdir(), 'pi-agent-desktop-')) : undefined, shot = dir && join(dir, 'shot.png');
  return new Promise(resolve => {
    execFile(binary(), shot ? args.with(png, shot) : args, { maxBuffer: 64 << 20, windowsHide: true, timeout: 120_000 }, (error, stdout, stderr) => resolve({
      code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr: stderr || (error && !stdout ? error.message : ''),
      image: shot && existsSync(shot) ? readFileSync(shot, 'base64') : undefined,
    }));
  }).finally(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
}

/** Resolves with the first line a socket sends. */
const line = socket => new Promise((resolve, reject) => {
  let text = '';
  socket.setEncoding('utf8').on('data', part => { text += part; if (part.includes('\n')) resolve(text); }).on('error', reject).on('close', () => reject(new Error('the desktop bridge closed before it answered')));
});

export function serve(pipe) {
  const idle = setTimeout(() => process.exit(0), IDLE_MS);
  createServer(async socket => {
    idle.refresh();
    try { socket.end(`${JSON.stringify(await perform(JSON.parse(await line(socket))))}\n`); }
    catch (error) { if (!socket.destroyed) socket.end(`${JSON.stringify({ code: 1, stdout: '', stderr: error.message })}\n`); }
  }).listen(pipe);
}

async function ask(pipe, request) {
  const socket = connect(pipe), answer = line(socket);
  socket.on('connect', () => socket.write(`${request}\n`));
  try { return await answer; } finally { socket.destroy(); }
}

function start(pipe, source) {
  const dir = join(process.env.LOCALAPPDATA, 'pi-agent-desktop'), file = join(dir, 'bridge.mjs'), task = `pi-agent-desktop-${process.pid}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, source);
  const quiet = { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true };
  execFileSync('schtasks', ['/create', '/f', '/tn', task, '/sc', 'once', '/st', '00:00', '/it', '/tr', `conhost.exe --headless "${process.execPath}" "${file}" ${pipe}`], quiet);
  try { execFileSync('schtasks', ['/run', '/tn', task], quiet); } finally { execFileSync('schtasks', ['/delete', '/f', '/tn', task], quiet); }
}

/** Runs one request in the signed-in user's session, starting the bridge there when it is not up, and prints the answer. */
export async function relay(pipe, source, request) {
  let started = 0;
  for (;;) {
    try { process.stdout.write(await ask(pipe, request)); return; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!started) { started = Date.now(); start(pipe, source); }
      if (Date.now() - started > 20_000) throw new Error('no bridge after 20 s: is someone signed in on that PC?');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

if (process.argv[2]?.startsWith('\\\\.\\pipe\\')) serve(process.argv[2]);
