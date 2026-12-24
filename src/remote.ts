import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { execute, type Runner } from './cli.ts';
import { runCell } from './exec.ts';

const BRIDGE = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8');
const PIPE = `\\\\.\\pipe\\pi-agent-desktop-${createHash('sha256').update(BRIDGE).digest('hex').slice(0, 12)}`;

/** Runs agent-desktop in the signed-in session of a Windows PC reached by SSH. Screenshots come back as local files. */
export const remote = (host: string): Runner => (_bin, args, signal) => new Promise(resolve => {
  const png = args[0] === 'screenshot' ? args.findIndex(a => !a.startsWith('-') && /\.png$/i.test(a)) : -1;
  const child = execFile('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', host, 'node --input-type=module -'], { signal, maxBuffer: 128 << 20, timeout: 150_000 }, (error, stdout, stderr) => {
    try {
      const { image, ...answer } = JSON.parse(stdout) as { code: number; stdout: string; stderr: string; image?: string };
      if (image) writeFileSync(args[png], Buffer.from(image, 'base64'));
      resolve(answer);
    } catch { resolve({ code: 1, stdout: '', stderr: `${host}: ${stderr.trim() || error?.message || 'no answer'}` }); }
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(`${BRIDGE}\nawait relay(${JSON.stringify(PIPE)}, ${JSON.stringify(BRIDGE)}, ${JSON.stringify(JSON.stringify({ args, png }))});\n`);
});

const USAGE = `usage: node src/remote.ts HOST exec [--headed] [--timeout S] < cell.js
       node src/remote.ts HOST COMMAND [ARGS...] [--headed]
HOST is an SSH name of a Windows PC with someone signed in. Cells and commands are those of the desktop tool (skills/pi-agent-desktop/SKILL.md).`;

async function main([host, command, ...rest]: string[]): Promise<number> {
  if (!host || !command) { console.error(USAGE); return 2; }
  const headed = rest.includes('--headed') || undefined, args = rest.filter(a => a !== '--headed');
  const result = command === 'exec'
    ? await runCell({ code: await text(process.stdin), headed, timeout: args[0] === '--timeout' ? Number(args[1]) : undefined }, undefined, remote(host), '')
    : await execute({ command, args, headed }, undefined, remote(host), '');
  console.log(result.text);
  if (result.image) {
    const file = join(mkdtempSync(join(tmpdir(), 'desktop-')), 'shot.png');
    writeFileSync(file, Buffer.from(result.image, 'base64'));
    console.log(`screenshot: ${file}`);
  }
  return result.isError ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await main(process.argv.slice(2));
